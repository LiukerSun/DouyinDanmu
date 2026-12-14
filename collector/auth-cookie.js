const fs = require('node:fs');
const { syncDirectory } = require('./durable-files');
const path = require('node:path');
const crypto = require('node:crypto');

const INVALID_COOKIE = '抖音 Cookie 配置格式不正确，请粘贴完整 Cookie 请求头值';
const COOKIE_FILE_ERROR = '无法读取抖音 Cookie 配置文件';
const MAX_COOKIE_LENGTH = 32768;

function cookieEntries(header) {
  const value = String(header).replace(/^\uFEFF/, '').trim().replace(/^cookie\s*:\s*/i, '');
  if (value.length > MAX_COOKIE_LENGTH || /[^\x20-\x7e]/.test(value)) throw new Error(INVALID_COOKIE);
  const entries = new Map();
  for (const part of value.split(';')) {
    const item = part.trim();
    if (!item) continue;
    const equal = item.indexOf('=');
    const name = item.slice(0, equal).trim(), content = item.slice(equal + 1).trim();
    if (equal < 1 || !/^[!#$%&'*+.^_`|~\da-z-]+$/i.test(name)) throw new Error(INVALID_COOKIE);
    entries.set(name, content);
  }
  return entries;
}

function mergeCookieHeaders(anonymous, configured) {
  // The operator's complete browser Cookie wins, especially its own ttwid.
  const entries = new Map([...cookieEntries(anonymous), ...cookieEntries(configured)]);
  return [...entries].map(([name, value]) => `${name}=${value}`).join('; ');
}

function hasTtwid(cookie) { return Boolean(cookieEntries(cookie).get('ttwid')); }

function persistFile(storePath, normalized) {
  const directory = path.dirname(storePath), temporary = path.join(directory, '.' + crypto.randomUUID() + '.tmp');
  let descriptor;
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    descriptor = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(descriptor, normalized); fs.fsyncSync(descriptor);
    fs.closeSync(descriptor); descriptor = undefined;
    fs.renameSync(temporary, storePath);
    syncDirectory(directory);
  } catch {
    throw new Error('无法保存 Cookie，请检查采集服务存储');
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    try { fs.unlinkSync(temporary); } catch {}
  }
}

function createCookieSource({ filePath = process.env.DOUYIN_COOKIE_FILE || '/run/secrets/douyin_cookie', storePath = process.env.DOUYIN_COOKIE_STORE || '', readFile = fs.readFileSync } = {}) {
  function read() {
    let content;
    try {
      // An explicitly empty web setting means anonymous, even if a legacy
      // read-only secret exists. Never silently reactivate a cleared account.
      if (storePath) {
        try { content = readFile(storePath, 'utf8'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      if (content === undefined) content = readFile(filePath, 'utf8');
    }
    catch (error) { if (error.code === 'ENOENT') return ''; throw new Error(COOKIE_FILE_ERROR); }
    return mergeCookieHeaders('', content);
  }
  function write(value) {
    if (typeof value !== 'string') throw new Error(INVALID_COOKIE);
    const normalized = mergeCookieHeaders('', value);
    if (!normalized && value.trim()) throw new Error(INVALID_COOKIE);
    if (!storePath) throw new Error('尚未启用网页 Cookie 存储');
    persistFile(storePath, normalized);
    return status();
  }
  function status() {
    try {
      const configured = Boolean(read());
      // This is configuration presence, not a claim that Douyin accepted a login.
      return { auth_mode: configured ? 'authenticated' : 'anonymous', auth_status: configured ? 'configured' : 'anonymous' };
    } catch {
      return { auth_mode: 'anonymous', auth_status: 'configuration_error' };
    }
  }
  return { read, status, write };
}

function createRoomCookieStore({ directory = process.env.DOUYIN_ROOM_COOKIE_DIR || '/data/config/rooms' } = {}) {
  const libraryPath = path.join(directory, 'cookie-library.json');
  let profiles;
  function library() {
    if (profiles) return profiles;
    try {
      const data = JSON.parse(fs.readFileSync(libraryPath, 'utf8'));
      if (!Array.isArray(data) || data.some(p => !p || !Array.isArray(p.rooms) || typeof p.cookie !== 'string' || !p.cookie)) throw new Error();
      return profiles = data;
    } catch (error) {
      if (error.code === 'ENOENT') return profiles = [];
      throw new Error(COOKIE_FILE_ERROR);
    }
  }
  function save(next) {
    persistFile(libraryPath, JSON.stringify(next));
    profiles = next;
  }
  function list() {
    return library().map(({ id, name, rooms, state, checkedAt }) => ({ id, name, rooms: [...rooms], state, checkedAt }));
  }
  function find(id) {
    const item = library().find(p => p.id === id);
    if (!item) throw new Error('Cookie 不存在，请刷新后重试');
    return item;
  }
  function edit({ id, name, cookie }) {
    const old = id === undefined ? null : find(id);
    name = typeof name === 'string' ? name.trim() : '';
    if (!name || name.length > 40 || /[=;\r\n]/.test(name)) throw new Error('请输入 1–40 字的账号名称，请勿填写 Cookie');
    if (library().some(p => p.id !== id && p.name === name)) throw new Error('账号名称已存在');
    const value = cookie === undefined && old ? old.cookie : typeof cookie === 'string' && mergeCookieHeaders('', cookie);
    if (!value || value.length > MAX_COOKIE_LENGTH) throw new Error(INVALID_COOKIE);
    const item = { id: old?.id || crypto.randomUUID(), rooms: old?.rooms || [], name, cookie: value,
      state: 'unchecked', checkedAt: null };
    if (value === old?.cookie) {
      item.state = old.state; item.checkedAt = old.checkedAt;
    }
    save(old ? library().map(p => p === old ? item : p) : [...library(), item]);
    return { id: item.id, changed: value !== old?.cookie ? item.rooms : [] };
  }
  function remove(id) {
    const item = find(id);
    if (item.rooms.length) throw new Error('请先解除该账号的房间绑定');
    save(library().filter(p => p !== item));
  }
  async function check(id, probe) {
    const item = find(id);
    const state = await probe(item.cookie);
    const current = find(id);
    if (current.cookie !== item.cookie) throw new Error('Cookie 已更新，请重新检测');
    save(library().map(p => p === current ? { ...p, state, checkedAt: Date.now() } : p));
  }
  function selected(room) { return library().find(p => p.rooms.includes(room)); }
  function bind(room, id) {
    forRoom(room); // Validate the room identifier before persisting it.
    const target = id === null ? null : find(id);
    const previous = selected(room);
    if ((previous || null) === target) return;
    save(library().map(p => p === target ? { ...p, rooms: [...p.rooms, room] } :
      p === previous ? { ...p, rooms: p.rooms.filter(value => value !== room) } : p));
  }
  function forRoom(liveId) {
    if (typeof liveId !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9._]{0,31}$/.test(liveId)) throw new Error('直播间 ID 格式不正确');
    const filename = path.join(directory, liveId + '.cookie');
    // Both paths refer to this room only. Never fall back to a global account.
    const local = createCookieSource({ filePath: filename, storePath: filename });
    return {
      read() { return selected(liveId)?.cookie ?? local.read(); },
      status() {
        try {
          const item = selected(liveId);
          return item ? { auth_mode: 'authenticated', auth_status: 'configured', profile_id: item.id,
            profile_name: item.name, login_state: item.state } : local.status();
        } catch { return { auth_mode: 'anonymous', auth_status: 'configuration_error' }; }
      },
      write(value) {
        library();
        const status = local.write(value);
        bind(liveId, null);
        return status;
      },
    };
  }
  return { forRoom, list, edit, check, remove, bind };
}

const roomCookies = createRoomCookieStore();
module.exports = { createCookieSource, createRoomCookieStore, mergeCookieHeaders, hasTtwid, roomCookies };
