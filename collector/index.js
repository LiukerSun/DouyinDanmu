const amqp = require('amqplib');
const protobuf = require('protobufjs');
const WebSocket = require('ws');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { fetchRoomInfo } = require('./room-info');
const { roomCookies } = require('./auth-cookie');
const { createSettingsServer } = require('./settings-server');
const { reconnectRoom } = require('./session-control');
const { syncDirectory, syncDirectoryAsync } = require('./durable-files');

function positiveInt(value, fallback, minimum = 1) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= minimum ? Math.floor(parsed) : fallback;
}

const AMQP_URL = process.env.AMQP_URL;
const LOCAL_TRANSPORT = process.env.INGEST_TRANSPORT === 'local';
const API = process.env.BACKEND_URL || 'http://backend:8080';
const TOKEN = process.env.INTERNAL_TOKEN || 'local-collector-token';
const SPOOL = process.env.SPOOL_DIR || '/data/spool';
const RAW_CAPTURE = process.env.RAW_CAPTURE_DIR;
const MAX_RAW_CAPTURE = 64 * 1024 * 1024;
let rawCaptureBytes = 0, rawCaptureFull = false;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_SPOOL_BYTES = positiveInt(process.env.MAX_SPOOL_BYTES, 512 * 1024 * 1024);
const MAX_ROOM_SPOOL_BYTES = Math.max(MAX_FRAME_BYTES, positiveInt(process.env.MAX_ROOM_SPOOL_BYTES, 32 * 1024 * 1024));
const MAX_PENDING_BYTES = positiveInt(process.env.MAX_PENDING_BYTES, 8 * 1024 * 1024);
const SPOOL_COMMIT_MS = positiveInt(process.env.SPOOL_COMMIT_MS, 50, 0);
const SPOOL_SEGMENT_BYTES = positiveInt(process.env.SPOOL_SEGMENT_BYTES, 8 * 1024 * 1024);
const SEGMENT_HEADER = Buffer.from('DYSPOOL1');
const SEGMENT_FOOTER = Buffer.from('DYSEGEND');
const SEGMENT_FOOTER_BYTES = 12;
const SEGMENT_OVERHEAD = SEGMENT_HEADER.length + SEGMENT_FOOTER_BYTES;
const DELIVERY_CONCURRENCY = positiveInt(process.env.DELIVERY_CONCURRENCY, 8);
const DELIVERY_BATCH_LIMIT = positiveInt(process.env.DELIVERY_BATCH_LIMIT, 2048);
const DELIVERY_POLL_MS = positiveInt(process.env.DELIVERY_POLL_MS, 100);
const LOCAL_BATCH_FRAMES = positiveInt(process.env.LOCAL_BATCH_FRAMES, 64);
const LOCAL_BATCH_BYTES = positiveInt(process.env.LOCAL_BATCH_BYTES, 8 * 1024 * 1024);
const UPSTREAM_IDLE_MS = positiveInt(process.env.UPSTREAM_IDLE_MS, 600000, 0);
const ROOM_START_CONCURRENCY = positiveInt(process.env.ROOM_START_CONCURRENCY, 4);
const ROOM_START_STAGGER_MS = positiveInt(process.env.ROOM_START_STAGGER_MS, 250, 0);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const sessions = new Map(), published = new Map();
let connection, channel, root, Envelope, PushFrame, Response, BatchEnvelope;
let running = true, spoolBytes = 0, mqConnected = false, totalPublished = 0, totalReceived = 0;
let spoolQuarantine = { files: 0, bytes: 0 };
let settingsServer;
let writeBytes = 0, flushTimer, flushing = false, segmentSequence = 0;
const writeQueue = [];
const roomSpoolBytes = new Map(), roomPendingBytes = new Map();
const legacyMeta = new Map(), segmentTracked = new Map();
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitForSession(session, ms) {
  const until = Date.now() + ms;
  while (session.active && running && Date.now() < until) await sleep(Math.min(250, until - Date.now()));
}
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
const encode = (name, data) => Buffer.from(root.lookupType(name).encode(root.lookupType(name).fromObject(data)).finish());
async function api(route, body) {
  const response = await fetch(API + '/internal/' + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'X-Internal-Token': TOKEN, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) throw new Error(`Backend ${route}: ${response.status}`);
  return response.json();
}
function connectionState(session, state, detail, sequence, observedAt) {
  return { live_id: session.live_id, desired_version: session.version, session_id: session.id,
    session_seq: sequence, observed_at_ms: observedAt, status: state, detail };
}
function adjustRoom(map, liveId, delta) {
  if (!liveId) return;
  const next = Math.max(0, (map.get(liveId) || 0) + delta);
  if (next) map.set(liveId, next); else map.delete(liveId);
}
function compareSeq(a, b) {
  try {
    const left = BigInt(a || 0), right = BigInt(b || 0);
    return left < right ? -1 : left > right ? 1 : 0;
  } catch { return 0; }
}
function newerSeq(a, b) {
  return compareSeq(a, b) > 0;
}
function spoolError(message) {
  const error = new Error(message);
  error.code = 'SPOOL_FULL';
  return error;
}
function scheduleFlush(immediate = false) {
  if (flushing) return;
  if (flushTimer && !immediate) return;
  if (immediate) { clearTimeout(flushTimer); flushTimer = undefined; }
  if (!flushTimer) flushTimer = setTimeout(() => { flushTimer = undefined; void flushSpool(); }, immediate ? 0 : SPOOL_COMMIT_MS);
}
function finishRecord(record) {
  const session = record.session;
  session.pendingBytes = Math.max(0, (session.pendingBytes || 0) - record.body.length);
  if (session.pendingBytes < MAX_PENDING_BYTES / 2) session.resume?.();
}
function dropPending(record) {
  writeBytes = Math.max(0, writeBytes - record.size);
  adjustRoom(roomPendingBytes, record.room, -record.body.length);
}
function failRecord(record, error) {
  dropPending(record);
  finishRecord(record);
  record.reject(error);
}
async function mapLimit(items, limit, fn) {
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) { const item = items[index++]; await fn(item); }
  });
  await Promise.all(workers);
}
async function commitBatch(batch) {
  const name = `${Date.now()}@${String(++segmentSequence).padStart(6, '0')}@${crypto.randomUUID()}.seg`;
  const target = path.join(SPOOL, name), temporary = target + '.tmp';
  const size = SEGMENT_OVERHEAD + batch.reduce((total, record) => total + 4 + record.body.length, 0);
  let handle;
  try {
    handle = await fs.promises.open(temporary, 'wx');
    let position = 0;
    const write = async buffer => {
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, position);
        if (!bytesWritten) throw new Error('采集缓冲写入失败');
        offset += bytesWritten; position += bytesWritten;
      }
    };
    await write(SEGMENT_HEADER);
    for (const record of batch) {
      const length = Buffer.allocUnsafe(4);
      length.writeUInt32BE(record.body.length, 0);
      await write(length); await write(record.body);
    }
    const footer = Buffer.allocUnsafe(SEGMENT_FOOTER_BYTES);
    footer.writeUInt32BE(batch.length, 0); SEGMENT_FOOTER.copy(footer, 4);
    await write(footer);
    await handle.sync();
    await handle.close(); handle = undefined;
  } catch (error) {
    if (handle) { try { await handle.close(); } catch {} }
    fs.promises.unlink(temporary).catch(() => {});
    for (const record of batch) failRecord(record, error);
    return;
  }
  for (const record of batch) {
    writeBytes = Math.max(0, writeBytes - record.size);
    adjustRoom(roomPendingBytes, record.room, -record.body.length);
    adjustRoom(roomSpoolBytes, record.room, record.body.length);
  }
  spoolBytes += size;
  segmentTracked.set(name, true);
  try { await fs.promises.rename(temporary, target); }
  catch (error) {
    spoolBytes = Math.max(0, spoolBytes - size);
    segmentTracked.delete(name);
    for (const record of batch) {
      adjustRoom(roomSpoolBytes, record.room, -record.body.length);
      finishRecord(record);
      record.reject(error);
    }
    fs.promises.unlink(temporary).catch(() => {});
    return;
  }
  try { await syncDirectoryAsync(SPOOL); }
  catch (error) { console.error('[spool] directory sync failed:', error.message); }
  for (const record of batch) {
    finishRecord(record);
    totalReceived++;
    if (RAW_CAPTURE && record.kind === 'upstream_frame' && !rawCaptureFull) {
      try {
        if (rawCaptureBytes + record.body.length > MAX_RAW_CAPTURE) { rawCaptureFull = true; console.error('[capture] diagnostic archive reached 64 MiB'); }
        else {
          rawCaptureBytes += record.body.length;
          fs.promises.writeFile(path.join(RAW_CAPTURE, record.id + '.bin'), record.body, { flag: 'wx' })
            .catch(error => { rawCaptureFull = true; console.error('[capture]', error.message); });
        }
      } catch (error) { rawCaptureFull = true; console.error('[capture]', error.message); }
    }
    if (record.kind === 'upstream_frame') {
      const observation = connectionState(record.session, 'collecting', '已连接，正在接收直播数据', record.sequence, record.receivedAt);
      if (!record.session.observation || newerSeq(record.sequence, record.session.observation.session_seq)) record.session.observation = observation;
    }
    record.resolve(record.id);
  }
}
function takeSpoolBatch() {
  let count = 0, bytes = 0;
  while (count < writeQueue.length && count < 256) {
    const record = writeQueue[count];
    if (count && bytes + record.body.length > SPOOL_SEGMENT_BYTES) break;
    bytes += record.body.length; count++;
  }
  return writeQueue.splice(0, count);
}
async function flushSpool() {
  if (flushing) return;
  flushing = true;
  try {
    while (writeQueue.length) {
      const batch = takeSpoolBatch();
      await commitBatch(batch);
    }
  } finally {
    flushing = false;
    if (writeQueue.length) scheduleFlush(true);
  }
}
async function drainSpool() {
  while (writeQueue.length || flushing) {
    if (flushing) await sleep(20); else await flushSpool();
  }
}
async function persist(session, payload, kind = 'upstream_frame', observation) {
  if (payload.length > MAX_FRAME_BYTES) {
    const error = new Error('本地采集缓冲已满或帧超限');
    error.code = 'FRAME_TOO_LARGE';
    throw error;
  }
  const roomCommitted = roomSpoolBytes.get(session.live_id) || 0;
  const roomPending = roomPendingBytes.get(session.live_id) || 0;
  const id = crypto.randomUUID();
  const sequence = observation?.session_seq || String(++session.seq);
  const receivedAt = observation?.observed_at_ms || Date.now();
  const body = Buffer.from(Envelope.encode(Envelope.fromObject({
    schemaVersion: 1, frameId: id, liveId: session.live_id, roomId: session.room_id || session.live_id,
    sessionId: session.id, sessionSeq: sequence, receivedAtMs: String(receivedAt),
    payload, payloadSha256: hash(payload), source: session.source, kind, desiredVersion: String(session.version),
  })).finish());
  if (body.length > MAX_ROOM_SPOOL_BYTES - roomCommitted - roomPending) throw spoolError('本地采集缓冲已满或帧超限');
  if (spoolBytes + writeBytes + body.length + 4 > MAX_SPOOL_BYTES) throw spoolError('本地采集缓冲已满或帧超限');
  return new Promise((resolve, reject) => {
    const record = {
      id, session, room: session.live_id, kind, sequence, receivedAt, body,
      size: body.length + 4, resolve, reject,
    };
    writeQueue.push(record);
    writeBytes += record.size;
    adjustRoom(roomPendingBytes, record.room, body.length);
    session.pendingBytes = (session.pendingBytes || 0) + body.length;
    if (session.pendingBytes > MAX_PENDING_BYTES) session.pause?.();
    scheduleFlush(writeQueue.length > 256 || writeBytes > SPOOL_SEGMENT_BYTES);
  });
}
function status(session, state, detail = '') {
  if (!session.active) return;
  // Keep the same observation in the journal and the independent heartbeat.
  // Even a full spool must not hide why this session stopped receiving data.
  const observation = connectionState(session, state, detail, String(++session.seq), Date.now());
  session.observation = observation;
  persist(session, Buffer.from(JSON.stringify({ status: state, detail })), 'collector_status', observation)
    .catch(e => {
      if (e.code === 'SPOOL_FULL') { observation.status = 'backpressured'; observation.detail = e.message; }
      console.error('[status]', e.message);
    });
}
async function connectQueue() {
  const conn = await amqp.connect(AMQP_URL + '?heartbeat=15');
  conn.on('error', () => {});
  conn.on('close', () => { if (connection === conn) { channel = undefined; mqConnected = false; } });
  connection = conn;
  const ch = await conn.createConfirmChannel();
  ch.on('error', () => {});
  ch.on('close', () => { if (channel === ch) { channel = undefined; mqConnected = false; } });
  await ch.assertExchange('dy.ingest.v1', 'direct', { durable: true });
  await ch.assertExchange('dy.dead.v1', 'direct', { durable: true });
  await ch.assertQueue('dy.dead.v1.p0', { durable: true, arguments: { 'x-queue-type': 'quorum', 'x-quorum-initial-group-size': 1, 'x-delivery-limit': -1, 'x-overflow': 'reject-publish', 'x-max-length-bytes': 67108864 } });
  await ch.bindQueue('dy.dead.v1.p0', 'dy.dead.v1', 'p0');
  await ch.assertQueue('dy.raw.v1.p0', { durable: true, arguments: { 'x-queue-type': 'quorum', 'x-quorum-initial-group-size': 1, 'x-single-active-consumer': true } });
  await ch.bindQueue('dy.raw.v1.p0', 'dy.ingest.v1', 'p0');
  // Local deployment owns topology. Confirm the reliability policy before publishing.
  const u = new URL(AMQP_URL), vhost = decodeURIComponent(u.pathname.slice(1));
  const policy = await fetch(`http://${u.hostname}:15672/api/policies/${encodeURIComponent(vhost)}/raw-reliability`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: 'Basic ' + Buffer.from(decodeURIComponent(u.username) + ':' + decodeURIComponent(u.password)).toString('base64') },
    body: JSON.stringify({ pattern: '^dy\\.raw\\.v1\\.p0$', 'apply-to': 'quorum_queues', priority: 10, definition: { 'delivery-limit': 20, 'overflow': 'reject-publish', 'max-length-bytes': 134217728, 'dead-letter-exchange': 'dy.dead.v1', 'dead-letter-routing-key': 'p0', 'dead-letter-strategy': 'at-least-once' } }),
    signal: AbortSignal.timeout(5000),
  });
  if (!policy.ok) { await conn.close(); throw new Error('RabbitMQ reliability policy failed: ' + policy.status); }
  ch.returned = new Set();
  ch.on('return', message => ch.returned.add(message.properties.messageId));
  channel = ch; mqConnected = true;
  console.log('[collector] RabbitMQ confirm channel ready');
}
function spoolNameMeta(filename) {
  const stem = filename.slice(0, -4), parts = stem.split('@');
  if (parts.length === 4 && /^\d+$/.test(parts[1]) && /^\d+$/.test(parts[2])) {
    return { id: parts[3], liveId: parts[0], receivedAt: Number(parts[1]), seq: parts[2], name: filename, tracked: true };
  }
  return { id: stem, liveId: '', receivedAt: 0, seq: '0', name: filename, legacy: true, tracked: false };
}
function parseEnvelopeHeader(buffer) {
  const reader = protobuf.Reader.create(buffer), result = {};
  try {
    while (reader.pos < reader.len) {
      const tag = reader.uint32(), field = tag >>> 3, wire = tag & 7;
      if (field === 2) result.id = reader.string();
      else if (field === 3) result.liveId = reader.string();
      else if (field === 6) result.seq = String(reader.uint64());
      else if (field === 7) result.receivedAt = Number(reader.int64());
      else if (field === 8) break;
      else reader.skipType(wire);
    }
  } catch {}
  return result;
}
async function readLegacyMeta(meta) {
  if (legacyMeta.has(meta.id)) return legacyMeta.get(meta.id);
  let next = meta;
  try {
    const handle = await fs.promises.open(path.join(SPOOL, meta.name), 'r');
    let header;
    try {
      const stat = await handle.stat(), size = Math.min(stat.size, 64 * 1024), buffer = Buffer.alloc(size);
      const { bytesRead } = await handle.read(buffer, 0, size, 0);
      header = buffer.subarray(0, bytesRead);
    } finally { await handle.close(); }
    next = { ...meta, ...parseEnvelopeHeader(header) };
    if (!next.liveId) next.liveId = '';
    legacyMeta.set(meta.id, next);
  } catch {}
  return next;
}
async function publishLocal(body, id) {
  const response = await fetch(API + '/internal/ingest', {
    method: 'POST', headers: { 'X-Internal-Token': TOKEN, 'Content-Type': 'application/x-protobuf' },
    body, signal: AbortSignal.timeout(15000),
  });
  if (!response.ok || !(await response.json()).committed) throw new Error('Local commit not confirmed');
  published.set(id, Date.now()); totalPublished++;
}
async function publishRabbit(id, body) {
  const ch = channel;
  if (!ch) throw new Error('RabbitMQ channel is not ready');
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Publisher confirm timeout')), 5000);
    ch.publish('dy.ingest.v1', 'p0', body, { persistent: true, mandatory: true, contentType: 'application/x-protobuf', messageId: id }, err => {
      clearTimeout(timeout);
      if (err || ch.returned.delete(id)) reject(err || new Error('Message could not be routed'));
      else resolve();
    });
  });
  published.set(id, Date.now()); totalPublished++;
}
async function publishBatch(batch) {
  const response = await fetch(API + '/internal/ingest/batch', {
    method: 'POST', headers: { 'X-Internal-Token': TOKEN, 'Content-Type': 'application/x-protobuf' },
    body: Buffer.from(BatchEnvelope.encode(BatchEnvelope.fromObject({ envelopes: batch.map(item => item.body) })).finish()),
    signal: AbortSignal.timeout(30000),
  });
  if (response.status === 404 || response.status === 413) {
    for (const item of batch) await publishLocal(item.body, item.id);
    return;
  }
  if (!response.ok || !(await response.json()).committed) throw new Error('Local batch commit not confirmed');
  for (const item of batch) { published.set(item.id, Date.now()); totalPublished++; }
}
async function publishItems(items) {
  if (!items.length) return;
  if (LOCAL_TRANSPORT) {
    let start = 0;
    while (start < items.length) {
      let end = start, bytes = 0;
      while (end < items.length && end - start < LOCAL_BATCH_FRAMES) {
        if (end > start && bytes + items[end].body.length > LOCAL_BATCH_BYTES) break;
        bytes += items[end].body.length; end++;
      }
      await publishBatch(items.slice(start, end));
      start = end;
    }
    return;
  }
  await Promise.all(items.map(item => publishRabbit(item.id, item.body)));
}
async function publishFile(meta) {
  const body = await fs.promises.readFile(path.join(SPOOL, meta.name));
  if (LOCAL_TRANSPORT) await publishLocal(body, meta.id);
  else await publishRabbit(meta.id, body);
}
async function removeSpoolFile(meta) {
  const full = path.join(SPOOL, meta.name);
  try {
    const stat = await fs.promises.stat(full);
    await fs.promises.unlink(full);
    spoolBytes = Math.max(0, spoolBytes - stat.size);
    if (meta.tracked && meta.liveId) adjustRoom(roomSpoolBytes, meta.liveId, -stat.size);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  published.delete(meta.id);
  legacyMeta.delete(meta.id);
}
function segmentPrefix(name) {
  const parts = name.slice(0, -4).split('@');
  return { time: Number(parts[0]) || 0, counter: Number(parts[1]) || 0, id: parts[2] || name };
}
function compareSegments(a, b) {
  const left = segmentPrefix(a), right = segmentPrefix(b);
  return left.time - right.time || left.counter - right.counter || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
}
function parseSegmentBuffer(buffer) {
  if (buffer.length < SEGMENT_OVERHEAD || !buffer.subarray(0, SEGMENT_HEADER.length).equals(SEGMENT_HEADER)) throw new Error('不是采集段');
  const footerStart = buffer.length - SEGMENT_FOOTER_BYTES;
  if (footerStart < SEGMENT_HEADER.length || !buffer.subarray(footerStart + 4, footerStart + SEGMENT_FOOTER_BYTES).equals(SEGMENT_FOOTER)) throw new Error('采集段尾部不完整');
  const count = buffer.readUInt32BE(footerStart), records = [];
  let position = SEGMENT_HEADER.length;
  for (let i = 0; i < count; i++) {
    if (position + 4 > footerStart) throw new Error('采集段记录越界');
    const length = buffer.readUInt32BE(position); position += 4;
    if (!length || position + length > footerStart) throw new Error('采集段记录长度无效');
    const body = buffer.subarray(position, position + length); position += length;
    const header = parseEnvelopeHeader(body);
    if (!header.id || !header.liveId) throw new Error('采集段帧头不完整');
    records.push({ id: header.id, liveId: header.liveId, receivedAt: header.receivedAt || 0, seq: header.seq || '0', body });
  }
  if (position !== footerStart) throw new Error('采集段长度不匹配');
  return records;
}
async function readSegment(name) {
  const buffer = await fs.promises.readFile(path.join(SPOOL, name));
  return { name, size: buffer.length, records: parseSegmentBuffer(buffer) };
}
async function receiptsFor(ids) {
  const done = new Set();
  for (let i = 0; i < ids.length; i += 256) {
    const result = await api('receipts', ids.slice(i, i + 256));
    for (const id of result) done.add(id);
  }
  return done;
}
async function deleteSegment(name, size, records, tracked) {
  try { await fs.promises.unlink(path.join(SPOOL, name)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  spoolBytes = Math.max(0, spoolBytes - size);
  if (tracked) for (const record of records) adjustRoom(roomSpoolBytes, record.liveId, -record.body.length);
  for (const record of records) published.delete(record.id);
  segmentTracked.delete(name);
}
async function deliverSegments() {
  const names = (await fs.promises.readdir(SPOOL)).filter(name => name.endsWith('.seg')).sort(compareSegments);
  if (!names.length) return;
  let processed = 0;
  for (const name of names) {
    if (!running || processed >= DELIVERY_BATCH_LIMIT) return;
    let segment;
    try { segment = await readSegment(name); }
    catch (error) { console.error('[spool] invalid segment', name, error.message); continue; }
    processed += segment.records.length;
    if (!segment.records.length) { await deleteSegment(name, segment.size, [], segmentTracked.get(name) === true); continue; }
    const done = await receiptsFor(segment.records.map(record => record.id));
    if (done.size === segment.records.length) { await deleteSegment(name, segment.size, segment.records, segmentTracked.get(name) === true); continue; }
    const pending = segment.records.filter(record => !done.has(record.id) && (!published.has(record.id) || Date.now() - published.get(record.id) > 300000));
    if (pending.length) await publishItems(pending);
  }
}
async function deliverLegacyBins() {
  const names = (await fs.promises.readdir(SPOOL)).filter(name => name.endsWith('.bin'));
  if (!names.length) return;
  const metas = [];
  for (const name of names) {
    const meta = spoolNameMeta(name);
    metas.push(meta.legacy ? await readLegacyMeta(meta) : meta);
  }
  const done = new Set();
  for (let i = 0; i < metas.length; i += 256) {
    const result = await api('receipts', metas.slice(i, i + 256).map(meta => meta.id));
    for (const id of result) done.add(id);
  }
  await mapLimit(metas.filter(meta => done.has(meta.id)), 8, removeSpoolFile);
  const remaining = metas.filter(meta => !done.has(meta.id) && (!published.has(meta.id) || Date.now() - published.get(meta.id) > 300000));
  if (!remaining.length) return;
  const groups = new Map();
  for (const meta of remaining) {
    const key = meta.liveId || '@legacy';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(meta);
  }
  for (const group of groups.values()) group.sort((a, b) => a.receivedAt - b.receivedAt || compareSeq(a.seq, b.seq));
  const queues = [...groups.values()].map(files => ({ files, index: 0 }));
  const active = new Set();
  let dispatched = 0, fatalError;
  async function worker() {
    while (running && !fatalError) {
      if (dispatched >= DELIVERY_BATCH_LIMIT) return;
      const queue = queues.find(item => item.index < item.files.length && !active.has(item));
      if (!queue) {
        if (!active.size) return;
        await sleep(10);
        continue;
      }
      active.add(queue);
      try {
        if (LOCAL_TRANSPORT) {
          const batch = [];
          let bytes = 0;
          while (queue.index < queue.files.length && batch.length < LOCAL_BATCH_FRAMES && dispatched + batch.length < DELIVERY_BATCH_LIMIT) {
            const meta = queue.files[queue.index];
            let body;
            try { body = await fs.promises.readFile(path.join(SPOOL, meta.name)); }
            catch (error) { if (error.code === 'ENOENT') { queue.index++; continue; } throw error; }
            if (batch.length && bytes + body.length > LOCAL_BATCH_BYTES) break;
            queue.index++;
            batch.push({ id: meta.id, body });
            bytes += body.length;
          }
          if (batch.length) { await publishBatch(batch); dispatched += batch.length; }
        } else {
          const meta = queue.files[queue.index++];
          try { await publishFile(meta); dispatched++; }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
      } catch (error) {
        fatalError = error;
        return;
      } finally { active.delete(queue); }
    }
  }
  await Promise.all(Array.from({ length: Math.min(DELIVERY_CONCURRENCY, queues.length) }, worker));
  if (fatalError) throw fatalError;
}
async function deliveryLoop() {
  while (running) {
    try {
      if (!LOCAL_TRANSPORT && !channel) await connectQueue();
      await deliverLegacyBins();
      await deliverSegments();
      if (LOCAL_TRANSPORT) mqConnected = true;
    } catch (e) {
      console.error('[delivery]', e.message);
      if (connection) { try { await connection.close(); } catch {} }
      channel = undefined; mqConnected = false; await sleep(2000);
    }
    await sleep(DELIVERY_POLL_MS);
  }
}
const names = ['小林', '山间晚风', '橘子汽水', '阿远', '追光的人', '小满', '蓝色星球', '清晨咖啡'];
const chats = ['晚上好，今天的分享很有收获', '这个思路讲得很清楚，收藏了', '刚进直播间，赶上啦', '画面和声音都很流畅', '支持主播，继续加油！', '原来是这样，学到了', '期待下一期的内容', '一边喝咖啡一边听，舒服'];
function demoFrame(session) {
  const n = session.demoTick++, millis = Date.now(), id = BigInt(millis) * 1000n + BigInt(n % 1000);
  const common = { msgId: String(id), roomId: '9000000001', createTime: String(Math.floor(millis / 1000)) };
  const user = { id: String(9007199254740993n + BigInt(n % names.length)), nickName: names[n % names.length] };
  let type = 'ChatMessage', data = { common, user, content: chats[n % chats.length] };
  if (n % 7 === 0) { type = 'GiftMessage'; data = { common, user, gift: { name: n % 2 ? '小心心' : '玫瑰', id: '1' }, comboCount: String(n % 3 + 1), repeatEnd: 1 }; }
  else if (n % 5 === 0) { type = 'MemberMessage'; data = { common, user }; }
  else if (n % 4 === 0) { type = 'LikeMessage'; data = { common, user, count: String(n % 9 + 1) }; }
  const messagesList = [{ method: 'Webcast' + type, msgId: String(id), payload: encode(type, data) }, {
    method: 'WebcastRoomUserSeqMessage', msgId: String(id + 1n), payload: encode('RoomUserSeqMessage', { common, total: String(1200 + n % 90) }),
  }];
  const response = encode('Response', { messagesList, needAck: false });
  return encode('PushFrame', { logId: String(id), payloadType: 'msg', payloadEncoding: 'gzip', payload: zlib.gzipSync(response) });
}
async function demo(session) {
  session.room_id = '9000000001'; status(session, 'collecting', '模拟直播数据，经过完整 RabbitMQ / C++ / 数据库链路');
  while (session.active && running) {
    const started = Date.now();
    persist(session, demoFrame(session)).catch(e => status(session, 'backpressured', e.message));
    await sleep(Math.max(0, Number(process.env.DEMO_INTERVAL_MS || 1000) - (Date.now() - started)));
  }
}
const getRoom = fetchRoomInfo;
async function saveRoomInfo(session, metadata) {
  if (!session.active || !running) return;
  await persist(session, Buffer.from(JSON.stringify(metadata)), 'room_metadata');
  session.metadata = metadata;
}
async function unknownRoomInfo(session) {
  // Keep the last profile while making an unsuccessful status observation explicit.
  await saveRoomInfo(session, {
    room_id: session.metadata?.room_id || session.room_id || '', title: session.metadata?.title || '',
    anchor: session.metadata?.anchor || {id:'',sec_uid:'',nickname:'',avatar_url:'',signature:'',display_id:''},
    live_started_at_ms: session.metadata?.live_started_at_ms || null,
    live_status: 'unknown', checked_at_ms: Date.now(),
  });
}
let getSign;
function liveUrl(roomId) {
  if (!getSign) getSign = new Function('require', fs.readFileSync(fs.existsSync(path.join(__dirname, 'sign.js')) ? path.join(__dirname, 'sign.js') : path.join(__dirname, '../backend/scripts/sign.js'), 'utf8') + '\nreturn get_sign;')(require);
  const uid = String(7000000000000000000n + BigInt('0x' + crypto.randomBytes(7).toString('hex')));
  const signed = ['live_id=1','aid=6383','version_code=180800','webcast_sdk_version=1.0.14-beta.0','room_id='+roomId,'sub_room_id=','sub_channel_id=','did_rule=3','user_unique_id='+uid,'device_platform=web','device_type=','ac=','identity=audience'].join(',');
  const signature = getSign(crypto.createHash('md5').update(signed).digest('hex'));
  const params = new URLSearchParams({ aid:'6383',app_name:'douyin_web',browser_language:'zh-CN',browser_name:'Mozilla',browser_online:'true',browser_platform:'Win32',browser_version:UA.slice(8),compress:'gzip',cookie_enabled:'true',cursor:`d-1_u-1_fh-${uid}_t-${Date.now()}_r-1`,device_platform:'web',device_type:'',did_rule:'3',endpoint:'live_pc',heartbeatDuration:'0',host:'https://live.douyin.com',identity:'audience',im_path:'/webcast/im/fetch/',internal_ext:`internal_src:dim|wss_push_room_id:${roomId}|wss_push_did:${uid}|dim_log_id:${crypto.randomBytes(4).toString('hex')}`,live_id:'1',need_persist_msg_count:'15',room_id:roomId,screen_height:'864',screen_width:'1536',sub_channel_id:'',sub_room_id:'',support_wrds:'1',tz_name:'Asia/Shanghai',update_version_code:'1.0.14-beta.0',user_unique_id:uid,version_code:'180800',webcast_sdk_version:'1.0.14-beta.0',signature });
  return 'wss://webcast100-ws-web-lq.douyin.com/webcast/im/push/v2/?' + params;
}
async function live(session) {
  let attempt = 0;
  while (session.active && running) {
    let roomObserved = false;
    try {
      status(session, 'connecting', '正在连接抖音直播');
      const room = await getRoom(session.live_id); if (!session.active) return;
      session.room_id = room.roomId;
      await saveRoomInfo(session, room.metadata);
      roomObserved = true;
      if (room.metadata.live_status !== 'live') {
        const offline = room.metadata.live_status === 'offline';
        status(session, offline ? 'waiting_live' : 'failed', offline ? '主播未开播，每分钟自动检查' : '暂时无法确认开播状态，每分钟重新检查');
        attempt = 0; await waitForSession(session, 60000); continue;
      }
      await new Promise((resolve, reject) => {
        const ws = new WebSocket(liveUrl(room.roomId), { headers: { Cookie: room.cookie, 'User-Agent': UA }, handshakeTimeout: 10000, maxPayload: MAX_FRAME_BYTES });
        session.ws = ws; let heartbeat, observation, idleWatch, lastBusinessAt = Date.now(), observing = false, closed = false;
        const pause = () => { if (!closed && ws.readyState === WebSocket.OPEN) ws.pause(); };
        const resume = () => { if (!closed && ws.readyState === WebSocket.OPEN) ws.resume(); };
        const cleanup = () => {
          closed = true; clearInterval(heartbeat); clearInterval(observation); clearInterval(idleWatch);
          if (session.pause === pause) session.pause = undefined;
          if (session.resume === resume) session.resume = undefined;
        };
        const receive = async raw => {
          // Durable receipt precedes the upstream ACK. No business payload is decoded here.
          try { await persist(session, raw); }
          catch (e) { status(session, e.code === 'SPOOL_FULL' ? 'backpressured' : 'failed', e.message); ws.close(); return; }
          if (closed) return;
          try {
            const frame = PushFrame.decode(raw);
            if (frame.payloadType === 'hb' || !frame.payload.length) return;
            lastBusinessAt = Date.now();
            const payload = frame.payload[0] === 0x1f && frame.payload[1] === 0x8b ? zlib.gunzipSync(frame.payload, { maxOutputLength: 16 * 1024 * 1024 }) : frame.payload;
            const response = Response.decode(payload);
            if (response.needAck && ws.readyState === WebSocket.OPEN) ws.send(encode('PushFrame', { logId: String(frame.logId), payloadType: 'ack', payload: Buffer.from(response.internalExt) }));
          } catch (e) { status(session, e.code === 'SPOOL_FULL' ? 'backpressured' : 'failed', e.message); ws.close(); }
        };
        const refresh = async () => {
          if (observing || closed || !session.active) return;
          observing = true;
          try {
            const current = await getRoom(session.live_id);
            if (closed || !session.active) return;
            await saveRoomInfo(session, current.metadata);
            if (current.metadata.live_status === 'offline' || (current.roomId && current.roomId !== room.roomId)) ws.close();
          } catch (e) {
            if (!closed && session.active) {
              try { await unknownRoomInfo(session); } catch (error) { console.error('[room-info]', error.message); }
              console.error('[room-info]', session.live_id, e.message);
            }
          } finally { observing = false; }
        };
        ws.on('open', () => {
          if (!session.active || !running || closed) { ws.close(); return; }
          attempt = 0; status(session, 'collecting', '已连接抖音，等待直播消息');
          session.pause = pause; session.resume = resume;
          heartbeat = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send(encode('PushFrame', { payloadType: 'hb' })); }, 5000);
          observation = setInterval(refresh, 60000);
          if (UPSTREAM_IDLE_MS > 0) {
            const limit = UPSTREAM_IDLE_MS + Math.floor(Math.random() * 60000);
            idleWatch = setInterval(() => {
              if (closed || !session.active || Date.now() - lastBusinessAt < limit) return;
              status(session, 'reconnecting', '上游长时间无业务消息，正在重新连接');
              ws.close();
            }, Math.min(30000, Math.max(5000, Math.floor(limit / 2))));
          }
        });
        ws.on('message', raw => {
          if (!session.active || !running || closed) return;
          receive(Buffer.from(raw)).catch(e => console.error('[receive]', e.message));
        });
        ws.on('error', err => { cleanup(); reject(err); });
        ws.on('close', () => { cleanup(); resolve(); });
      });
    } catch (e) {
      if (!roomObserved) { try { await unknownRoomInfo(session); } catch (error) { console.error('[room-info]', error.message); } }
      status(session, e.code === 'SPOOL_FULL' ? 'backpressured' : 'failed', e.message); console.error('[live]', session.live_id, e.message);
    }
    if (session.active) { attempt++; await waitForSession(session, Math.min(30000, 2000 * attempt)); }
  }
}
let startsInFlight = 0;
const startWaiters = [];
function acquireStart() {
  if (startsInFlight < ROOM_START_CONCURRENCY) { startsInFlight++; return Promise.resolve(); }
  return new Promise(resolve => startWaiters.push(resolve));
}
function releaseStart() {
  const next = startWaiters.shift();
  if (next) next(); else startsInFlight = Math.max(0, startsInFlight - 1);
}
async function startSession(target, session) {
  await acquireStart();
  try {
    await sleep(ROOM_START_STAGGER_MS + Math.floor(Math.random() * ROOM_START_STAGGER_MS));
    if (!session.active || !running) return;
    (target.source === 'demo' ? demo(session) : live(session)).catch(e => console.error('[session]', e.message));
  } finally { releaseStart(); }
}
async function reconcileLoop() {
  while (running) {
    try {
      const targets = await api('targets');
      for (const [id, session] of sessions) {
        const target = targets.find(t => t.live_id === id);
        if (!target?.enabled || target.version !== session.version) { session.active = false; session.ws?.close(); sessions.delete(id); getRoom.clearCookieCache(id); }
      }
      for (const target of targets) {
        if (!target.enabled || sessions.has(target.live_id)) continue;
        const session = { ...target, id: crypto.randomUUID(), seq: 0, demoTick: 0, active: true };
        session.observation = connectionState(session, 'connecting', '等待建立采集连接', '0', Date.now());
        sessions.set(target.live_id, session);
        startSession(target, session).catch(e => console.error('[session]', e.message));
      }
      const roomAuth = Object.fromEntries(targets.filter(t => t.source === 'douyin').map(t => [t.live_id, roomCookies.forRoom(t.live_id).status()]));
      const roomStates = [...sessions.values()].filter(session => session.active && session.observation).map(session => session.observation);
      await api('heartbeat', { rabbitmq: mqConnected, spool_bytes: spoolBytes + writeBytes, spool_quarantine: spoolQuarantine, published: totalPublished, received: totalReceived, sessions: sessions.size, raw_capture_bytes: rawCaptureBytes, raw_capture_full: rawCaptureFull, room_auth: roomAuth, room_states: roomStates });
    } catch(e) { console.error('[control]', e.message); }
    await sleep(2000);
  }
}
function reconnectDouyinSession(liveId) {
  getRoom.clearCookieCache(liveId);
  return reconnectRoom(sessions, liveId, session => status(session, 'reconnecting', '本直播间采集身份已更新，正在重新连接'));
}
async function shutdown() {
  if (!running) return;
  running = false;
  clearTimeout(flushTimer);
  settingsServer?.close();
  for (const s of sessions.values()) { s.active = false; s.ws?.close(); }
  try { await connection?.close(); } catch {}
  await drainSpool();
}
async function main() {
  fs.mkdirSync(SPOOL, { recursive: true });
  if (RAW_CAPTURE) {
    fs.mkdirSync(RAW_CAPTURE, {recursive:true});
    rawCaptureBytes = fs.readdirSync(RAW_CAPTURE).reduce((n, file) => n + fs.statSync(path.join(RAW_CAPTURE,file)).size, 0);
    rawCaptureFull = rawCaptureBytes >= MAX_RAW_CAPTURE;
  }
  // Recover complete fsynced records left before rename after an interrupted write.
  root = await protobuf.load([path.join(__dirname,'proto/douyin.proto'),path.join(__dirname,'proto/ingest.proto')]);
  Envelope = root.lookupType('pipeline.RawFrameEnvelope'); PushFrame = root.lookupType('PushFrame'); Response = root.lookupType('Response');
  BatchEnvelope = root.lookupType('pipeline.RawFrameBatch');
  const quarantine = path.join(SPOOL, 'quarantine');
  const quarantineRecord = (full, name) => {
    // Preserve interrupted bytes for diagnosis without permanently consuming
    // capacity that only deliverable records can release.
    fs.mkdirSync(quarantine, { recursive: true });
    fs.renameSync(full, path.join(quarantine, name + '.' + crypto.randomUUID()));
    syncDirectory(quarantine); syncDirectory(SPOOL);
    console.error('[spool] incomplete record quarantined:', name);
  };
  for (const file of fs.readdirSync(SPOOL, { withFileTypes: true })) {
    const f = file.name;
    if (file.isFile() && f.endsWith('.tmp')) {
      const full = path.join(SPOOL, f), bytes = fs.readFileSync(full);
      if (bytes.subarray(0, SEGMENT_HEADER.length).equals(SEGMENT_HEADER)) {
        try { parseSegmentBuffer(bytes); }
        catch { quarantineRecord(full, f); continue; }
        fs.renameSync(full, full.replace(/\.tmp$/, '.seg'));
        syncDirectory(SPOOL);
        continue;
      }
      try { Envelope.decode(bytes); }
      catch { quarantineRecord(full, f); continue; }
      fs.renameSync(full, full.replace(/\.tmp$/, '.bin'));
      syncDirectory(SPOOL);
    }
  }
  spoolBytes = fs.readdirSync(SPOOL, { withFileTypes: true }).filter(file => file.isFile() && (file.name.endsWith('.bin') || file.name.endsWith('.seg'))).reduce((sum, file) => {
    const size = fs.statSync(path.join(SPOOL, file.name)).size;
    if (file.name.endsWith('.bin')) {
      const meta = spoolNameMeta(file.name);
      if (meta.liveId) adjustRoom(roomSpoolBytes, meta.liveId, size);
    }
    return sum + size;
  }, 0);
  if (fs.existsSync(quarantine)) {
    const files = fs.readdirSync(quarantine, { withFileTypes: true }).filter(file => file.isFile());
    spoolQuarantine = { files: files.length, bytes: files.reduce((sum, file) => sum + fs.statSync(path.join(quarantine, file.name)).size, 0) };
  }
  settingsServer = createSettingsServer({ roomCookies,
    isKnownRoom: async liveId => (await api('targets')).some(t => t.live_id === liveId && t.source === 'douyin'),
    onChange: reconnectDouyinSession,
    ...(process.env.AUTH_ORIGINS ? { allowedOrigins: process.env.AUTH_ORIGINS.split(',') } : {}),
  });
  await new Promise((resolve, reject) => {
    settingsServer.once('error', reject);
    settingsServer.listen(Number(process.env.SETTINGS_PORT || 8090), process.env.BIND_HOST || '0.0.0.0', resolve);
  });
  console.log('[collector] Started; waiting for configured live rooms');
  await Promise.all([deliveryLoop(), reconcileLoop()]);
}
for (const signal of ['SIGINT','SIGTERM']) process.on(signal, () => { void shutdown(); });
if (require.main === module) main().catch(e => { console.error(e.message); process.exitCode=1; });
module.exports = { getRoom, liveUrl };
