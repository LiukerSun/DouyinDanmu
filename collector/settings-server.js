const http = require('node:http');

const ENDPOINT = /^\/api\/settings\/rooms\/([A-Za-z0-9_][A-Za-z0-9._]{0,31})\/douyin-cookie$/;
const MAX_BODY_BYTES = 48 * 1024;

async function checkLogin(cookie, request = fetch) {
  try {
    const response = await request('https://www.douyin.com/aweme/v1/web/user/profile/self/?aid=6383&device_platform=webapp', {
      headers: { Cookie: cookie, Referer: 'https://www.douyin.com/', Accept: 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36' },
      redirect: 'error', signal: AbortSignal.timeout(7000),
    });
    if (response.status === 401) return 'expired';
    if (!response.ok) return 'unknown';
    const data = await response.json();
    if (data.status_code === 0 && /^[1-9]\d*$/.test(String(data.user?.uid))) return 'valid';
    if (data.is_login === false || /未登录|请先登录|登录已过期|登录已失效|登录状态失效/.test(data.status_msg || '')) return 'expired';
  } catch { /* A timeout or challenge does not prove that the session expired. */ }
  return 'unknown';
}

function createSettingsServer({ roomCookies, probe = checkLogin, isKnownRoom, onChange, allowedOrigins = ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000'] }) {
  const origins = new Set(allowedOrigins);
  const hosts = new Set(allowedOrigins.map(origin => new URL(origin).host));
  const send = (res, status, value) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', Pragma: 'no-cache', 'X-Content-Type-Options': 'nosniff' });
    res.end(JSON.stringify(value));
  };
  const server = http.createServer(async (req, res) => {
    // The reverse proxy preserves the browser's Host. This prevents a rebinding
    // hostname or another website from silently changing the local credential.
    if (!hosts.has(req.headers.host) || req.headers['sec-fetch-site'] === 'cross-site') return send(res, 403, { error: '仅允许本地工作台访问配置' });
    const liveId = req.url.match(ENDPOINT)?.[1];
    const library = req.url === '/api/settings/cookies';
    if (library && req.method === 'GET') {
      try { return send(res, 200, { profiles: roomCookies.list() }); }
      catch { return send(res, 500, { error: '无法读取 Cookie 列表' }); }
    }
    if (!library && !liveId) return send(res, 404, { error: '配置接口不存在' });
    if (library ? req.method !== 'POST' : !['GET', 'PUT', 'POST', 'DELETE'].includes(req.method)) return send(res, 405, { error: '不支持此操作' });
    try {
      if (!library && !await isKnownRoom(liveId)) return send(res, 404, { error: '直播间不存在，请先添加直播间' });
    } catch { return send(res, 503, { error: '暂时无法确认直播间，请稍后重试' }); }
    const cookieSource = liveId && roomCookies.forRoom(liveId);
    if (req.method === 'GET') return send(res, 200, { live_id: liveId, ...cookieSource.status() });
    const origin = req.headers.origin;
    if (!origins.has(origin) || new URL(origin).host !== req.headers.host || req.headers['x-settings-request'] !== '1') return send(res, 403, { error: '请从本地工作台提交配置' });
    if ((req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') return send(res, 415, { error: '请提交 JSON 格式配置' });
    const chunks = []; let size = 0;
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) { send(res, 413, { error: 'Cookie 内容过长' }); req.resume(); return; }
        chunks.push(chunk);
      }
    } catch { if (!res.destroyed) send(res, 400, { error: '配置请求读取失败' }); return; }
    const body = Buffer.concat(chunks).toString('utf8');
    let value;
    try { value = body ? JSON.parse(body) : {}; }
    catch { return send(res, 400, { error: '配置请求不是有效 JSON' }); }
    if (!value || Array.isArray(value) || typeof value !== 'object') return send(res, 400, { error: '配置格式不正确' });
    if (library) {
      try {
        let id, changed = [];
        switch (value.action) {
          case 'save': ({ id, changed } = roomCookies.edit(value)); break;
          case 'remove': roomCookies.remove(value.id); break;
          case 'check': await roomCookies.check(value.id, probe); break;
          case 'bind':
            if (value.room === 'demo') throw new Error('演示房间不支持 Cookie');
            roomCookies.bind(value.room, value.id);
            changed = [value.room];
            break;
          default: return send(res, 400, { error: '未知操作' });
        }
        for (const room of changed) onChange(room);
        return send(res, 200, { id, profiles: roomCookies.list() });
      } catch (error) {
        return send(res, 400, { error: error.message });
      }
    }
    if (req.method === 'POST') {
      if (value.action !== 'check') return send(res, 400, { error: '未知操作' });
      try {
        const cookie = cookieSource.read();
        if (!cookie) return send(res, 400, { error: '尚未配置 Cookie' });
        const login_state = await probe(cookie);
        if (cookie !== cookieSource.read()) return send(res, 409, { error: 'Cookie 已更新，请重新检测' });
        return send(res, 200, { live_id: liveId, login_state });
      } catch { return send(res, 503, { error: '无法检测当前账号' }); }
    }
    if (req.method === 'PUT' && (typeof value.cookie !== 'string' || !value.cookie.trim() || /^cookie\s*:\s*$/i.test(value.cookie.trim()))) return send(res, 400, { error: '请先粘贴完整 Cookie；切回游客请使用清除按钮' });
    let status;
    try { status = cookieSource.write(req.method === 'DELETE' ? '' : value.cookie); }
    catch (error) { return send(res, /格式/.test(error.message) ? 400 : 500, { error: error.message }); }
    // This callback only restarts local sessions; no upstream request is awaited.
    try {
      const reconnectingRooms = onChange(liveId);
      return send(res, 200, { live_id: liveId, ...status, saved: true, reconnecting_rooms: reconnectingRooms });
    } catch {
      return send(res, 200, { live_id: liveId, ...status, saved: true, reconnecting_rooms: 0, reconnect_pending: true });
    }
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 10000;
  return server;
}

module.exports = { createSettingsServer, checkLogin };
