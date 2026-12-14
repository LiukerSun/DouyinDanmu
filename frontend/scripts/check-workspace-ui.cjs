// Run with Playwright available on NODE_PATH. All API and WebSocket traffic is mocked.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const base = process.env.UI_BASE_URL || 'http://localhost:3000';
const event = { event_id: 'ui-event', seq: '1', live_id: '123', timestamp: Date.now(), received_at_ms: Date.now(), type: 'chat', method: 'WebcastChatMessage', content: '界面测试消息', user_id: '42', user_name: '测试观众', user_level: 5, parse_status: 'decoded' };
const room = { live_id: '123', source: 'douyin', enabled: true, status: 'collecting', detail: '', metadata_stale: false, stats: { chat: 1, gift: 0, enter: 1, like: 0, online: 1, total: 2 }, metadata: { room_id: '123', title: '测试直播间', live_status: 'live', checked_at_ms: Date.now(), live_started_at_ms: null, anchor: { nickname: '界面测试主播', avatar_url: '', display_id: '', signature: '' } } };
async function checkInsetFocus(field, frame = field) {
  await field.focus();
  const fits = await frame.evaluate(el => {
    const style = getComputedStyle(el);
    const width = parseFloat(style.outlineWidth);
    return width > 0 && width + parseFloat(style.outlineOffset) <= 0;
  });
  assert(fits, 'Focus outline must stay inside ' + frame);
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1329, height: 852 }, reducedMotion: 'no-preference' });
    let signedIn = true, debug = false;
    const errors = [];
    await context.route('**/api/**', route => {
      const url = new URL(route.request().url());
      assert.equal(route.request().method(), 'GET', 'UI checks must not submit data');
      let data;
      if (url.pathname === '/api/auth/session') data = { user: signedIn ? { username: 'ui-test', displayName: '界面检查', role: '管理员' } : null, setupRequired: false };
      else if (url.pathname === '/api/rooms') data = [room];
      else if (url.pathname === '/api/health') data = { frames: 1, events: 1, quarantine: 0, rabbitmq: true, redis: true, database: true, collector: { online: true, spool_bytes: 0, room_auth: { 123: { auth_status: 'anonymous' } } } };
      else if (url.pathname.endsWith('/snapshot')) data = { events: [event], state_events: [], through_seq: '1' };
      else if (url.pathname === '/api/messages/search') data = { events: [event], total: 1, next_before: null };
      else if (url.pathname === '/api/messages/detail') data = { event, debug_mode: debug, details: debug ? { decoded: { content: event.content }, payload_base64: 'AA==' } : null };
      else if (url.pathname === '/api/settings/cookies') data = { profiles: Array.from({ length: 60 }, (_, i) => ({
        id: String(i + 1), name: '采集账号' + (i + 1), state: i % 3 ? 'valid' : 'expired', rooms: i ? [] : ['123'], checkedAt: 1700000000000 + i,
      })) };
      else if (url.pathname.endsWith('/douyin-cookie')) data = { live_id: '123', auth_status: 'anonymous' };
      else throw new Error('Unexpected API: ' + url.pathname);
      return route.fulfill({ json: data });
    });
    await context.routeWebSocket('**/ws', socket => socket.close());
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base);
    await page.getByRole('heading', { name: '直播监控台', exact: true }).waitFor();
    await page.getByRole('button', { name: '收起侧边栏', exact: true }).waitFor();
    const samplesPromise = page.evaluate(() => new Promise(resolve => {
      const values = [], start = performance.now();
      function sample() {
        values.push({ width: document.querySelector('.studio-rail').getBoundingClientRect().width, edge: document.querySelector('.studio-workspace').getBoundingClientRect().left });
        if (performance.now() - start < 1000) requestAnimationFrame(sample); else resolve(values);
      }
      sample();
    }));
    await page.getByRole('button', { name: '收起侧边栏', exact: true }).click();
    const samples = await samplesPromise;
    assert(samples.some(s => s.width > 65 && s.width < 183), 'Sidebar must animate through intermediate widths: ' + JSON.stringify(samples));
    assert(samples.every(s => Math.abs(s.width - s.edge) < 2), 'Content must move with sidebar');
    assert.equal(Math.round(samples.at(-1).width), 64);
    await page.getByRole('button', { name: '展开侧边栏', exact: true }).click();
    await page.getByRole('button', { name: 'Cookie 管理' }).click();
    const accounts = page.locator('.accounts tbody');
    await accounts.first().waitFor();
    assert.equal(await accounts.count(), 20);
    await checkInsetFocus(page.getByLabel('绑定状态', { exact: true }));
    await checkInsetFocus(page.getByLabel('每页账号数', { exact: true }));
    await page.getByRole('button', { name: '下一页' }).click();
    assert.match(await accounts.first().innerText(), /采集账号21/);
    await page.getByRole('searchbox', { name: '搜索账号' }).fill('界面测试主播');
    assert.equal(await accounts.count(), 1);
    await accounts.first().getByRole('button', { name: /1 间/ }).click();
    await page.getByText('解除绑定', { exact: true }).waitFor();
    await page.getByRole('button', { name: '重置', exact: true }).click();
    await page.getByLabel('每页账号数').selectOption('100');
    assert.equal(await accounts.count(), 60);
    await page.getByRole('button', { name: /已失效或未登录/ }).click();
    assert.equal(await accounts.count(), 20);
    await page.getByRole('button', { name: '上次检测' }).click();
    assert.match(await accounts.first().innerText(), /采集账号58/);
    await page.getByRole('button', { name: '监控台', exact: true }).click();
    await page.getByRole('button', { name: '列表视图' }).click();
    await page.locator('.compact-rooms').waitFor();
    await page.getByRole('button', { name: '卡片视图' }).click();
    await page.getByRole('searchbox', { name: '搜索直播间' }).fill('不存在的主播');
    await page.getByText('没有匹配的直播间', { exact: true }).waitFor();
    await page.getByRole('button', { name: '清空房间搜索' }).click();
    assert.equal(await page.getByRole('searchbox', { name: '搜索直播间' }).inputValue(), '');
    await page.getByRole('radio', { name: '直播中', exact: true }).click();
    assert.equal(await page.getByRole('radio', { name: '直播中', exact: true }).getAttribute('aria-checked'), 'true');
    await page.getByRole('radio', { name: '直播中', exact: true }).press('ArrowLeft');
    await page.keyboard.press('Space');
    assert.equal(await page.getByRole('radio', { name: '全部', exact: true }).getAttribute('aria-checked'), 'true');
    await page.getByRole('button', { name: /添加直播间$/ }).click();
    await page.getByLabel('直播间地址', { exact: true }).fill('123');
    await checkInsetFocus(page.locator('#room-addresses'));
    await checkInsetFocus(page.locator('.cookie-picker select:enabled'));
    await page.getByRole('button', { name: '取消', exact: true }).last().click();
    await page.getByRole('button', { name: '配置 界面测试主播', exact: true }).click();
    await page.getByRole('button', { name: '配置 Cookie', exact: true }).click();
    await page.getByLabel('Cookie 请求头', { exact: true }).fill('ui-test-only');
    await checkInsetFocus(page.locator('#douyin-cookie-input'), page.locator('.cookie-input-row'));
    await page.getByRole('button', { name: '如何获取 Cookie？', exact: true }).click();
    await page.getByRole('link', { name: '抖音直播间', exact: true }).waitFor();
    await page.getByRole('button', { name: '关闭弹窗', exact: true }).click();
    await page.getByRole('button', { name: '查看 界面测试主播 的消息', exact: true }).click();
    await page.getByRole('searchbox', { name: '搜索消息', exact: true }).fill('未匹配');
    await page.getByRole('button', { name: '清空消息搜索', exact: true }).click();
    await page.getByRole('radio', { name: '关注', exact: true }).click();
    assert.equal(await page.getByRole('radio', { name: '关注', exact: true }).getAttribute('aria-checked'), 'true');
    await page.getByRole('button', { name: /主播信息$/ }).click();
    await page.getByRole('link', { name: '打开抖音直播间', exact: false }).waitFor();
    await page.getByRole('button', { name: '关闭弹窗', exact: true }).click();
    await page.getByRole('button', { name: '配色说明', exact: true }).click();
    await page.getByRole('heading', { name: '配色说明', exact: true }).waitFor();
    await page.getByRole('button', { name: '关闭弹窗', exact: true }).click();
    await page.getByRole('button', { name: '信息汇总', exact: true }).click();
    await page.getByRole('searchbox', { name: '搜索全部行为记录' }).fill('测试');
    await page.getByRole('button', { name: '清空汇总搜索' }).click();
    await page.getByRole('button', { name: '查看消息详情 · 弹幕' }).click();
    await page.getByRole('heading', { name: '消息详情' }).waitFor();
    assert.equal(await page.getByText('协议诊断', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: '导出完整记录' }).count(), 0);
    await page.getByRole('button', { name: '关闭消息详情' }).click();
    debug = true;
    await page.getByRole('button', { name: '查看消息详情 · 弹幕' }).click();
    await page.getByRole('button', { name: '协议诊断', exact: true }).click();
    await page.getByText('WebcastChatMessage', { exact: true }).waitFor();
    await page.getByRole('button', { name: /原始载荷（Base64/ }).click();
    await page.getByText('AA==', { exact: true }).waitFor();
    await page.getByRole('button', { name: '关闭消息详情' }).click();
    await page.getByRole('button', { name: '个人信息', exact: true }).click();
    await page.getByLabel('当前密码', { exact: true }).waitFor();
    await checkInsetFocus(page.getByLabel('当前密码', { exact: true }));
    assert.equal(await page.locator('.account-dialog form').count(), 1);
    await page.getByRole('button', { name: '关闭个人信息' }).click();
    await page.getByRole('button', { name: '服务管理', exact: true }).click();
    await page.getByRole('heading', { name: '服务运行状态' }).waitFor();
    await page.getByRole('button', { name: '关闭弹窗', exact: true }).click();
    await page.getByRole('button', { name: '采集故障', exact: true }).click();
    await page.getByText('暂无采集故障', { exact: true }).waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: '收起侧边栏', exact: true }).click();
    await page.getByRole('button', { name: '展开侧边栏', exact: true }).click();
    await page.getByRole('button', { name: '信息汇总', exact: true }).click();
    await page.getByRole('button', { name: '展开侧边栏', exact: true }).waitFor();
    await page.locator('.archive-view-select .select__value').waitFor();
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      const controls = page.locator('.studio-header .add-button, .archive-filter-grid .select__value');
      assert(await controls.evaluateAll(nodes => nodes.every(el => el.scrollWidth <= el.clientWidth)), 'Clipped archive controls at ' + width);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Archive overflow at ' + width);
    }
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert(await page.locator('.studio-rail').evaluate(el => parseFloat(getComputedStyle(el).transitionDuration) < .01));
    signedIn = false;
    await page.reload();
    await page.getByRole('heading', { name: '欢迎回来' }).waitFor();
    assert.equal(await page.locator('form').count(), 1);
    await page.getByLabel('密码', { exact: true }).fill('local-ui-test');
    await checkInsetFocus(page.getByLabel('密码', { exact: true }));
    await page.getByRole('button', { name: '显示密码', exact: true }).click();
    assert.equal(await page.getByLabel('密码', { exact: true }).getAttribute('type'), 'text');
    assert.deepEqual(errors, []);
    console.log('PASS: animated sidebar, synchronized layout, search/clear, keyboard filters, add-room, room feed/profile/colors, Cookie form/help, archive, debug disclosure, account, services, faults, mobile navigation, reduced motion and login. No real data submitted.');
    await context.close();
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
