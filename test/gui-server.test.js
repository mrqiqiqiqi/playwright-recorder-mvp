'use strict';
/**
 * test/gui-server.test.js — 录制器本地服务（gui/server.js）测试
 *
 * 覆盖：
 *   - 纯函数：地址规范化、子进程输出的展示规则、提示词拼装、页面注入脚本
 *   - 本地服务（配合「假流程平台」HTTP 服务）：会话门禁、登录与选工作区、代理注入登录 Cookie、
 *     会话过期自动重登、录制 → 整理 → 上传 → 提示词事件 的编排与状态机
 *
 * 测试缝（均为 gui/server.js 的构造选项）：loginStore（内存凭据）、recorderPath / enrichPath（假入口）、
 * boot=false（不跑真实自检与真实登录）、onEvent（收集事件）；产物目录用 RECORDER_SCRIPT_DIR_OVERRIDE。
 */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('os');
const path = require('path');
const http = require('http');
const svc = require('../gui/server.js');

function tmpDir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-gui-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

// 假流程平台：登录签发 token（每登录一次换一个），其余接口只认「当前有效 token」
function startMockWindmill(t) {
  const state = { password: 'pw', token: 't0', calls: [] };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      state.calls.push({ method: req.method, path: u.pathname, cookie: req.headers.cookie || '', body });
      const json = (code, obj, headers) => {
        res.writeHead(code, Object.assign({ 'content-type': 'application/json' }, headers || {}));
        res.end(JSON.stringify(obj));
      };
      if (u.pathname === '/api/auth/login') {
        const p = JSON.parse(body || '{}');
        if (p.email !== 'a@b.c' || p.password !== state.password) return json(401, { error: 'bad credentials' });
        state.token = 't' + (Number(state.token.slice(1)) + 1);
        return json(200, {}, { 'set-cookie': ['token=' + state.token + '; Path=/; HttpOnly', 'wm_session=s1; Path=/'] });
      }
      const ok = String(req.headers.cookie || '').includes('token=' + state.token);
      if (u.pathname === '/api/workspaces/list') {
        return ok ? json(200, [{ id: 'ws-a' }, { id: 'ws-b' }, { id: 'ws-a' }]) : json(401, {});
      }
      if (!ok) return json(401, { error: 'unauthorized' });
      if (u.pathname === '/api/users/whoami') return json(200, { email: 'a@b.c' });
      if (u.pathname === '/api/w/ws-a/users/list') return json(200, [{ email: 'a@b.c', username: 'alice' }]);
      if (u.pathname === '/api/echo') return json(200, { cookie: req.headers.cookie || '' });
      if (u.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'token=from-upstream; Path=/' });
        return res.end('<!doctype html><title>MockWindmill</title><p>home</p>');
      }
      if (u.pathname.startsWith('/api/w/ws-a/drafts/update/script/')) return json(200, { status: 'saved' });
      if (u.pathname === '/api/w/ws-a/resources/create') return json(200, {});
      json(404, {});
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      t.after(() => new Promise((r) => server.close(r)));
      resolve({ state, base: 'http://127.0.0.1:' + server.address().port });
    });
  });
}

const FAKE_RECORDER = `
'use strict';
const fs = require('fs');
const path = require('path');
const cmd = process.argv[process.argv.indexOf('--gui') + 1];
if (cmd === 'check') {
  console.log('[status] 自检 1/3 · 便携 Node：✓ Node v24');
  console.log('[status] 自检完成：可以开始录制。');
  process.exit(0);
}
if (cmd === 'record') {
  console.log('[status] 正在录制…在弹出的浏览器中正常操作；完成后点「停止并保存」，或直接关闭浏览器与 Playwright Inspector 窗口。');
  if (process.env.FAKE_RECORD === 'none') process.exit(0);
  const f = path.join(process.env.RECORDER_SCRIPT_DIR_OVERRIDE, 'rec-20260102-030405.js');
  fs.writeFileSync(f, "test('demo', async ({ page }) => { await page.goto('https://example.com'); });\\n");
  console.log('[status] 已保存：rec-20260102-030405.js');
  console.log('[status] 位置：' + f);
  process.exit(0);
}
console.log('[status] 当前没有进行中的录制。');
`;

const FAKE_ENRICH = `
'use strict';
const fs = require('fs');
const path = require('path');
if (!fs.existsSync(path.join(process.env.RECORDER_SCRIPT_DIR_OVERRIDE || '.', 'rec-20260102-030405.js'))) {
  console.log('[status] 没有录到任何操作，脚本未保存。请重新录制，操作完成后再关闭浏览器。');
  process.exit(1);
}
console.log('[status] 正在自动整理脚本：重放一遍操作，采集每一步的页面 DOM 快照…');
if (process.env.FAKE_ENRICH === 'fail') {
  console.log('[status] 自动整理脚本失败（退出码 1），后续上传已跳过。可点「重新整理脚本」重试；反复失败请联系管理员。');
  process.exit(1);
}
console.log('[status] 处理的脚本：rec-20260102-030405.js');
console.log('[status] 脚本整理完成：已为 3 步采集页面 DOM 快照。');
process.exit(0);
`;

async function startApp(t, mock, extra) {
  const events = [];
  const store = { data: null, save(r) { this.data = Object.assign({}, r); }, load() { return this.data; }, clear() { this.data = null; } };
  const app = svc.createApp(Object.assign({
    port: 0, boot: false, onEvent: (e) => events.push(e), loginStore: store,
  }, extra || {}));
  await app.start();
  t.after(() => app.shutdown());
  const base = app.localBase();
  const key = new URL(app.handshakeUrl()).searchParams.get('k');
  const hs = await fetch(base + '/__recorder/?k=' + key, { redirect: 'manual' });
  const sid = /recorder_sid=([^;]+)/.exec(hs.headers.get('set-cookie') || '')[1];
  const cookie = 'recorder_sid=' + sid;
  const api = (name, body) => fetch(base + '/__recorder/api/' + name, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', cookie },
    body: body ? JSON.stringify(body) : undefined,
  }).then((r) => r.json());
  const get = (p) => fetch(base + p, { headers: { cookie }, redirect: 'manual' });
  return { app, events, store, api, get, base, key, cookie };
}

async function loginAndPick(ctx, mock, workspace) {
  const r = await ctx.api('login', { baseUrl: mock.base + '/some/path/', email: 'a@b.c', password: 'pw' });
  assert.strictEqual(r.ok, true, '登录成功');
  assert.strictEqual(r.needWorkspace, true, '两个工作区时让用户选');
  assert.deepStrictEqual(r.workspaces, ['ws-a', 'ws-b'], '工作区去重保序');
  const w = await ctx.api('workspace', { workspace });
  assert.strictEqual(w.ok, true, '选定工作区');
}

async function waitFor(fn, timeoutMs) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > (timeoutMs || 20000)) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 100));
  }
}

function texts(events) {
  return events.filter((e) => e.type === 'status').map((e) => e.text);
}

describe('gui/server.js 纯函数', () => {
  test('normalizeBase：补协议、去路径与尾斜杠；非法地址报错', () => {
    assert.strictEqual(svc.normalizeBase('localhost:8095'), 'http://localhost:8095');
    assert.strictEqual(svc.normalizeBase(' http://localhost:8095/a/b/ '), 'http://localhost:8095');
    assert.strictEqual(svc.normalizeBase('https://wm.example.com/'), 'https://wm.example.com');
    assert.throws(() => svc.normalizeBase(''), /不能为空|填写/);
    assert.throws(() => svc.normalizeBase('ftp://x'), /http/);
    assert.throws(() => svc.normalizeBase('http://'), /不正确/);
  });

  test('presentLine：自检只留结论与问题；链路输出隐藏技术行并按语义着色', () => {
    assert.strictEqual(svc.presentLine('check', '[status] 自检 1/3 · 便携 Node：✓ Node v24（C:\\runtime\\node.exe）'), null);
    assert.deepStrictEqual(svc.presentLine('check', '自检完成：可以开始录制。'), { text: '✓ 自检完成：可以开始录制。', level: 'ok' });
    assert.deepStrictEqual(svc.presentLine('check', '自检 2/3 · playwright：✗ 补装失败'), { text: '✗ 自检 2/3 · playwright：✗ 补装失败', level: 'err' });
    assert.strictEqual(svc.presentLine('chain', '位置：C:\\out\\rec-1.js'), null, '页脚已显示保存位置');
    const rec = svc.presentLine('record', '正在录制…或直接关闭浏览器与 Playwright Inspector 窗口。');
    assert.strictEqual(rec.text, '正在录制…或直接关闭浏览器与录制控制小窗口。');
    assert.strictEqual(rec.level, 'muted');
    assert.strictEqual(svc.presentLine('chain', '自动整理脚本失败（退出码 1）').level, 'err');
    assert.strictEqual(svc.presentLine('chain', '没有录到任何操作，脚本未保存。').level, 'err');
    assert.strictEqual(svc.presentLine('chain', '✓ 已上传：u/a/recordings/rec-1').level, 'ok');
  });

  test('composePrompt：录制概况计数、内嵌脚本与 DOM、超长截断', () => {
    const dom = '{"step":1,"kind":"action","selector":"#a"}\n{"step":2,"kind":"missing"}\n{"step":3,"kind":"missing","note":"x"}';
    const p = svc.composePrompt('u/alice/recordings/rec-1', 'page.goto(1)', dom);
    assert.ok(p.includes('脚本 u/alice/recordings/rec-1，DOM Resource u/alice/recordings/rec-1_dom'));
    assert.ok(p.includes('【录制概况】共 3 步；带目标元素快照的 1 步；未采集到的（missing）2 步'));
    assert.ok(p.includes('【业务说明】'), '业务说明留白给使用者补写');
    assert.ok(p.includes('page.goto(1)') && p.includes('"step":1'));
    const big = svc.composePrompt('u/x/y', '', 'x'.repeat(svc.PROMPT_DOM_LIMIT + 10));
    assert.ok(big.includes('DOM 快照过长已截断') && big.includes('u/x/y_dom'));
    assert.ok(!big.includes('【录制脚本'), '没有脚本内容时不输出该段');
  });

  test('buildInjectJs：在页面里找到 Ask AI 输入框并填入；找不到时返回 no-input', () => {
    const mk = (props) => Object.assign({
      placeholder: '', value: '', isContentEditable: false, focused: false, events: [],
      getBoundingClientRect: () => ({ width: 400, height: 80 }),
      focus() { this.focused = true; },
      dispatchEvent(e) { this.events.push(e); },
    }, props);
    const run = (textareas, editables) => {
      const document = { querySelectorAll: (sel) => (sel === 'textarea' ? textareas : editables) };
      const fn = new Function('document', 'getComputedStyle', 'InputEvent', 'Event', 'return ' + svc.buildInjectJs('第一行\n"引号" \\ 反斜杠'));
      return fn(document, () => ({ visibility: 'visible' }), function (t) { this.type = t; }, function (t) { this.type = t; });
    };
    const search = mk({ placeholder: 'Search Scripts, Flows & Apps' });
    const ask = mk({ placeholder: 'Ask about this workspace, or describe what to build…' });
    assert.strictEqual(run([search, ask], []), 'ok');
    assert.strictEqual(ask.value, '第一行\n"引号" \\ 反斜杠', '按 placeholder 选中 Ask 输入框并写入');
    assert.strictEqual(ask.events.length, 1, '触发 input 事件让前端感知');
    assert.strictEqual(run([], []), 'no-input');
    const ce = mk({ id: 'composer', isContentEditable: true });
    assert.strictEqual(run([], [ce]), 'ok');
    assert.strictEqual(ce.innerText, '第一行\n"引号" \\ 反斜杠');
  });

  test('parseCookies', () => {
    assert.deepStrictEqual(svc.parseCookies('a=1; recorder_sid=abc; b=2=x'), { a: '1', recorder_sid: 'abc', b: '2=x' });
    assert.deepStrictEqual(svc.parseCookies(''), {});
  });

  test('isEmptyRecording：只有 page.close() 的 codegen 模板算空录制；有任何操作就不算', () => {
    const empty = "const { chromium } = require('playwright');\n(async () => {\n  const page = await context.newPage();\n  await page.close();\n})();\n";
    assert.strictEqual(svc.isEmptyRecording(empty), true);
    assert.strictEqual(svc.isEmptyRecording(''), true);
    assert.strictEqual(svc.isEmptyRecording(empty.replace('await page.close();', "await page.goto('https://example.com');\n  await page.close();")), false);
  });

  test('domFileFor：按 manifest 里那次整理的时间窗口匹配快照；重试留下的多余快照不会被误配', (t) => {
    const dir = tmpDir(t);
    const T = 1700000000000;
    const mk = (name, mtimeMs) => {
      const p = path.join(dir, name);
      fs.writeFileSync(p, '{}');
      fs.utimesSync(p, mtimeMs / 1000, mtimeMs / 1000);
      return p;
    };
    const spec = mk('rec-20260101-000000.js', T);
    const own = mk('rec-20260101-000010.dom.json', T + 10000);
    mk('rec-20260101-000900.dom.json', T + 90000); // 之后另一次录制留下的快照
    mk('notes.json', T + 95000);
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
      script: 'rec-20260101-000000.js', startedAt: new Date(T + 8000).toISOString(), finishedAt: new Date(T + 12000).toISOString(),
    }));
    assert.strictEqual(svc.domFileFor(spec), own, '取整理时间窗口内的那个快照，而不是目录里最新的');
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ script: 'rec-20260101-000000.js' })); // 没有时间信息
    assert.strictEqual(path.basename(svc.domFileFor(spec)), 'rec-20260101-000900.dom.json', '此时退回不早于脚本的最新快照');
    assert.strictEqual(svc.domFileFor(path.join(dir, 'rec-20990101-000000.js')), null, '脚本不存在 → null');
  });

  test('loadBranding：缺省值；branding.json 覆盖；格式非法的字段回退；容忍 // 注释', (t) => {
    const dir = tmpDir(t);
    assert.deepStrictEqual(svc.loadBranding(path.join(dir, 'none')), svc.DEFAULT_BRANDING, '没有配置文件时全部用缺省值');
    fs.writeFileSync(path.join(dir, 'branding.json'), [
      '// 部署环境自己的品牌配置（不入库）',
      '{ "appName": "  示例企业录制器 ", "companyName": "示例企业", "supportText": "联系示例 IT", "bundleId": "com.example corp", "dataDirName": "bad name/.." }',
    ].join('\n'));
    const b = svc.loadBranding(dir);
    assert.strictEqual(b.appName, '示例企业录制器', '首尾空白去掉');
    assert.strictEqual(b.companyName, '示例企业');
    assert.strictEqual(b.supportText, '联系示例 IT');
    assert.strictEqual(b.bundleId, svc.DEFAULT_BRANDING.bundleId, '标识含非法字符 → 缺省值');
    assert.strictEqual(b.dataDirName, svc.DEFAULT_BRANDING.dataDirName, '目录名含非法字符 → 缺省值');
    fs.writeFileSync(path.join(dir, 'branding.json'), '{ not json');
    assert.deepStrictEqual(svc.loadBranding(dir), svc.DEFAULT_BRANDING, '不是合法 JSON → 缺省值');
  });

  test('Info.plist 渲染：应用名、标识、版权来自 branding；XML 特殊字符转义', () => {
    const { render } = require('../mac/app/render-info-plist.js');
    const tpl = fs.readFileSync(path.join(__dirname, '..', 'mac', 'app', 'Info.plist.template'), 'utf8');
    const out = render(tpl, { appName: 'A<B & "C"', bundleId: 'com.x.y', companyName: '甲公司', supportText: '联系IT' }, 'TaskRecorder');
    assert.ok(!/@[A-Z_]+@/.test(out), '占位符全部替换');
    assert.ok(out.includes('<string>A&lt;B &amp; "C"</string>'), '应用名做了 XML 转义');
    assert.ok(out.includes('<string>com.x.y</string>'));
    assert.ok(out.includes('<string>甲公司 联系IT</string>'), '版权 = 企业名称 + 支持信息');
    assert.ok(out.includes('<string>TaskRecorder</string>'), '可执行文件名写入 CFBundleExecutable');
    const def = render(tpl, svc.DEFAULT_BRANDING, 'TaskRecorder');
    assert.ok(def.includes('<string>' + svc.DEFAULT_BRANDING.supportText + '</string>'), '没有企业名称时版权只放支持信息');
  });

  test('登录凭据：Windows 下 DPAPI 落盘往返，文件四行且不含明文（WinForms 壳同格式）', { skip: process.platform !== 'win32' }, (t) => {
    const file = path.join(tmpDir(t), 'login.txt');
    const prev = process.env.RECORDER_LOGIN_FILE;
    process.env.RECORDER_LOGIN_FILE = file;
    t.after(() => {
      if (prev === undefined) delete process.env.RECORDER_LOGIN_FILE;
      else process.env.RECORDER_LOGIN_FILE = prev;
    });
    const rec = { baseUrl: 'http://x', email: 'a@b.c', workspace: 'w', password: 'P@ss "引号" \\9' };
    svc.saveLogin(rec);
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(!raw.includes('P@ss'), '密码不明文落盘');
    assert.strictEqual(raw.split('\n').length, 4, '四行：地址 / 账号 / 工作区 / 加密串');
    assert.deepStrictEqual(svc.loadLogin(), rec, '读回与写入一致');
    svc.clearLogin();
    assert.strictEqual(fs.existsSync(file), false, '清除后文件不存在');
  });
});

describe('gui/server.js 本地服务', () => {
  let savedEnv;
  before(() => { savedEnv = { dir: process.env.RECORDER_SCRIPT_DIR_OVERRIDE }; });
  after(() => {
    if (savedEnv.dir === undefined) delete process.env.RECORDER_SCRIPT_DIR_OVERRIDE;
    else process.env.RECORDER_SCRIPT_DIR_OVERRIDE = savedEnv.dir;
    delete process.env.FAKE_RECORD;
    delete process.env.FAKE_ENRICH;
  });

  test('会话门禁：握手换 Cookie；无 Cookie 的页面与接口一律拒绝；非本机 Host 拒绝', async (t) => {
    const mock = await startMockWindmill(t);
    const ctx = await startApp(t, mock);
    const hs = await fetch(ctx.base + '/__recorder/?k=wrong', { redirect: 'manual' });
    assert.strictEqual(hs.status, 403, '密钥不对不放行');
    const anon = await fetch(ctx.base + '/__recorder/');
    assert.strictEqual(anon.status, 403, '界面页需要会话 Cookie');
    const anonApi = await fetch(ctx.base + '/__recorder/api/state');
    assert.strictEqual(anonApi.status, 403, '本地接口需要会话 Cookie');
    const page = await ctx.get('/__recorder/');
    assert.strictEqual(page.status, 200);
    assert.ok((await page.text()).includes('数字员工任务录制器'), '界面可访问');
    const notLoggedIn = await ctx.get('/');
    assert.strictEqual(notLoggedIn.status, 503, '未登录时代理不转发');
    const hostStatus = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: Number(ctx.base.split(':')[2]), path: '/__recorder/', headers: { host: 'evil.example', cookie: ctx.cookie } }, (r) => { r.resume(); resolve(r.statusCode); });
      req.on('error', reject);
      req.end();
    });
    assert.strictEqual(hostStatus, 403, 'Host 不是本机地址（防 DNS 重绑定）');
  });

  test('登录 → 选工作区 → 代理注入登录 Cookie；密码不进入任何输出', async (t) => {
    const mock = await startMockWindmill(t);
    const ctx = await startApp(t, mock);
    const bad = await ctx.api('login', { baseUrl: mock.base, email: 'a@b.c', password: 'wrong' });
    assert.strictEqual(bad.ok, false, '密码错误登录失败');
    await loginAndPick(ctx, mock, 'ws-a');
    assert.strictEqual(ctx.store.data.workspace, 'ws-a', '工作区已保存');
    assert.strictEqual(ctx.store.data.password, 'pw', '密码加密前的明文交给存储层（由存储层负责加密）');

    const echo = await (await ctx.get('/api/echo')).json();
    assert.strictEqual(echo.cookie, 'token=t1; wm_session=s1', '上游收到的是登录会话 Cookie');
    const home = await ctx.get('/');
    assert.strictEqual(home.status, 200);
    assert.ok((await home.text()).includes('MockWindmill'), '流程平台页面原样返回');
    assert.strictEqual(home.headers.get('set-cookie'), null, '上游的 Set-Cookie 不透传（会话由本地服务管理）');

    const snap = ctx.app.snapshot();
    assert.strictEqual(snap.state.loggedIn, true);
    assert.strictEqual(snap.state.workspace, 'ws-a');
    assert.deepStrictEqual(snap.state.workspaces, ['ws-a', 'ws-b']);
    const all = JSON.stringify([snap, ctx.events]);
    assert.ok(!all.includes('pw'), '密码不出现在状态与事件里');
    assert.ok(texts(ctx.events).some((s) => s.includes('✓ 已登录流程平台：a@b.c，工作区：ws-a')), '登录成功提示');
  });

  test('会话过期：上游返回 401 时自动重新登录并重试', async (t) => {
    const mock = await startMockWindmill(t);
    const ctx = await startApp(t, mock);
    await loginAndPick(ctx, mock, 'ws-b');
    mock.state.token = 't99'; // 模拟服务端会话失效（当前 Cookie 不再有效）
    const echo = await (await ctx.get('/api/echo')).json();
    assert.strictEqual(echo.cookie, 'token=t100; wm_session=s1', '重新登录拿到新会话后重试成功');
    const loginCalls = mock.state.calls.filter((c) => c.path === '/api/auth/login').length;
    assert.strictEqual(loginCalls, 2, '只补登录一次');
  });

  test('编排：录制 → 整理 → 上传失败可重试 → 提示词事件 → 注入回执', async (t) => {
    const mock = await startMockWindmill(t);
    const dir = tmpDir(t);
    process.env.RECORDER_SCRIPT_DIR_OVERRIDE = dir;
    const fakeDir = tmpDir(t);
    const recorderPath = path.join(fakeDir, 'fake-recorder.js');
    const enrichPath = path.join(fakeDir, 'fake-enrich.js');
    fs.writeFileSync(recorderPath, FAKE_RECORDER);
    fs.writeFileSync(enrichPath, FAKE_ENRICH);
    delete process.env.FAKE_RECORD;
    delete process.env.FAKE_ENRICH;
    const ctx = await startApp(t, mock, { recorderPath, enrichPath });
    await loginAndPick(ctx, mock, 'ws-a');

    // ① 没录到操作：步骤条两步都标失败，不出现重试入口
    process.env.FAKE_RECORD = 'none';
    let r = await ctx.api('record');
    assert.strictEqual(r.ok, true);
    await waitFor(() => ctx.app.state.busy === 'idle' && texts(ctx.events).some((s) => s.includes('没有录到任何操作')));
    assert.deepStrictEqual(ctx.app.snapshot().steps, [svc.STEP.FAILED, svc.STEP.FAILED]);
    assert.strictEqual(ctx.app.snapshot().retry, null);

    // ② 录到了，但整理产物缺 DOM 快照：上传失败，给出重试入口
    delete process.env.FAKE_RECORD;
    ctx.events.length = 0;
    r = await ctx.api('record');
    await waitFor(() => ctx.app.state.busy === 'idle' && texts(ctx.events).some((s) => s.includes('找不到脚本或 DOM 快照文件')));
    let snap = ctx.app.snapshot();
    assert.deepStrictEqual(snap.steps, [svc.STEP.DONE, svc.STEP.FAILED]);
    assert.strictEqual(snap.retry, null, '产物文件缺失时与 WinForms 壳一致：不显示重试入口');
    assert.strictEqual(snap.state.lastSpecName, 'rec-20260102-030405.js');
    const shown = texts(ctx.events);
    assert.ok(shown.includes('正在录制…在弹出的浏览器中正常操作；完成后点「停止并保存」，或直接关闭浏览器与录制控制小窗口。'), '内部术语已替换');
    assert.ok(!shown.some((s) => s.startsWith('位置：')), '保存位置不进状态区（页脚有）');

    // ③ 补上 DOM 快照后重试：上传成功，发出提示词事件
    fs.writeFileSync(path.join(dir, 'rec-20260102-030405.dom.json'), '{"step":1,"kind":"action","selector":"#a"}');
    ctx.events.length = 0;
    r = await ctx.api('retry-upload');
    const wm = await waitFor(() => ctx.events.find((e) => e.type === 'windmill' && ctx.app.state.busy === 'idle'));
    snap = ctx.app.snapshot();
    assert.deepStrictEqual(snap.steps, [svc.STEP.DONE, svc.STEP.DONE]);
    assert.strictEqual(snap.retry, null);
    assert.strictEqual(snap.state.lastRemotePath, 'u/alice/recordings/rec-20260102-030405');
    assert.strictEqual(wm.url, ctx.base + '/?workspace=ws-a');
    assert.ok(wm.inject.startsWith('(function fillAskBox(prompt) {'), '注入脚本由服务统一下发');
    assert.ok(wm.prompt.includes('【录制概况】共 1 步；带目标元素快照的 1 步；未采集到的（missing）0 步'));
    assert.ok(wm.prompt.includes("page.goto('https://example.com')"), '提示词内嵌录制脚本');
    const draft = mock.state.calls.find((c) => c.path.startsWith('/api/w/ws-a/drafts/update/script/'));
    assert.strictEqual(draft.path, '/api/w/ws-a/drafts/update/script/u/alice/recordings/rec-20260102-030405');
    assert.strictEqual(JSON.parse(draft.body).value.kind, 'script');
    const res = mock.state.calls.find((c) => c.path === '/api/w/ws-a/resources/create');
    assert.strictEqual(JSON.parse(res.body).path, 'u/alice/recordings/rec-20260102-030405_dom', 'DOM 快照存为同名 _dom Resource');

    // ④ 壳（或页面）回执：提示词已填入
    await ctx.api('injected', { ok: true });
    assert.ok(texts(ctx.events).includes('需求已填入流程平台的 AI 对话框，在“业务说明：”后补一句再发送。'));

    // ⑤ 忙碌保护：任务进行中不再接受新的录制
    process.env.FAKE_RECORD = 'none';
    r = await ctx.api('record');
    assert.strictEqual(r.ok, true);
    r = await ctx.api('record');
    assert.strictEqual(r.ok, false, '进行中拒绝重复启动');
    await waitFor(() => ctx.app.state.busy === 'idle');
  });

  test('整理失败：第一步标失败，上传不再继续', async (t) => {
    const mock = await startMockWindmill(t);
    const dir = tmpDir(t);
    process.env.RECORDER_SCRIPT_DIR_OVERRIDE = dir;
    const fakeDir = tmpDir(t);
    const recorderPath = path.join(fakeDir, 'fake-recorder.js');
    const enrichPath = path.join(fakeDir, 'fake-enrich.js');
    fs.writeFileSync(recorderPath, FAKE_RECORDER);
    fs.writeFileSync(enrichPath, FAKE_ENRICH);
    delete process.env.FAKE_RECORD;
    process.env.FAKE_ENRICH = 'fail';
    const ctx = await startApp(t, mock, { recorderPath, enrichPath });
    await loginAndPick(ctx, mock, 'ws-a');
    await ctx.api('record');
    await waitFor(() => ctx.app.state.busy === 'idle' && texts(ctx.events).some((s) => s.includes('自动整理脚本失败')));
    assert.deepStrictEqual(ctx.app.snapshot().steps, [svc.STEP.FAILED, svc.STEP.FAILED]);
    assert.strictEqual(mock.state.calls.filter((c) => c.path.startsWith('/api/w/ws-a/drafts')).length, 0, '整理失败不上传');
  });

  test('品牌配置：界面状态与提示语使用配置里的产品名和支持信息，代码里不写死', async (t) => {
    const mock = await startMockWindmill(t);
    const ctx = await startApp(t, mock, { branding: { appName: '示例企业任务录制器', supportText: '使用问题请联系示例 IT' } });
    const snap = await (await ctx.get('/__recorder/api/state')).json();
    assert.deepStrictEqual(snap.state.branding, { appName: '示例企业任务录制器', supportText: '使用问题请联系示例 IT' });
    const refused = await fetch(ctx.base + '/', { redirect: 'manual' });
    const text = await refused.text();
    assert.strictEqual(refused.status, 403);
    assert.ok(text.includes('示例企业任务录制器'), '拒绝访问的提示里用配置的产品名');
    const html = await (await ctx.get('/__recorder/')).text();
    assert.ok(html.includes('<title>数字员工任务录制器</title>'), '页面骨架是中性缺省标题，运行时再按配置替换');
    assert.ok(html.includes('请联系管理员'), '页面骨架的支持信息也是中性缺省值');
    const script = await (await ctx.get('/__recorder/app.js')).text();
    assert.ok(script.includes('state.branding'), '界面脚本从状态里取品牌配置');
  });

  test('自检：技术细节不展示，只留结论', async (t) => {
    const mock = await startMockWindmill(t);
    const fakeDir = tmpDir(t);
    const recorderPath = path.join(fakeDir, 'fake-recorder.js');
    fs.writeFileSync(recorderPath, FAKE_RECORDER);
    const app = svc.createApp({ port: 0, boot: false, recorderPath, loginStore: { save() {}, load() { return null; }, clear() {} } });
    await app.start();
    t.after(() => app.shutdown());
    await app.runCheck();
    const shown = app.snapshot().log.map((l) => l.text);
    assert.deepStrictEqual(shown, ['✓ 自检完成：可以开始录制。']);
  });
});
