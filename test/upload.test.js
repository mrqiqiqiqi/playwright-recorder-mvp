'use strict';
/**
 * test/upload.test.js — Windmill 上传 GWT 测试（T-41 / AC-2A~2H）
 *
 * 测试种子 = T-37 PM「需求与验收标准 v0.1」的 AC-2A~AC-2H（GWT 编号）。
 * 文档全文因平台限制未能读取（见《实现偏差报告》），GWT 编号与语义以 T-41 任务单
 * 与 T-39 接口事实表为准：
 *   AC-2A 配置校验（baseUrl/workspace/timeoutMs/retries/depth/autoDeploy）
 *   AC-2B 三件套预检（.js / .dom.json / manifest.json，hash 一致性）
 *   AC-2C 测试连接三态（成功/失败/未知）——GET /api/users/whoami
 *   AC-2D --check 模式：只校验+预检+测试连接，不上传
 *   AC-2E token 不进 config：Win=DPAPI / Mac=Keychain；token 不出现在 URL（Authorization 头）
 *   AC-2F 重试：写入类端点最多 3 次（2s/4s/8s）；4xx 不重试；失败给回退指引
 *   AC-2G 上传默认进草稿不自动部署；幂等键 = workspace + sha256（客户端本地用）
 *   AC-2H 疑似明文密码拦截确认；--yes 自动确认；成功后显示「工作区+时间戳」（会话链接恒降级）
 * 至少 1 次本地 mock server（node:http）真实调用。
 */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { spawnSync } = require('node:child_process');

const PROJECT = path.resolve(__dirname, '..');
const upload = require(path.join(PROJECT, 'upload.js'));

// ---------- 公共工具 ----------
function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'upload-test-')); }

function makeTriple(dir, { specName = 'rec-20261205-100000.js', specContent = 'const x = 1;\n' } = {}) {
  const spec = path.join(dir, specName);
  fs.writeFileSync(spec, specContent, 'utf8');
  fs.writeFileSync(path.join(dir, specName.replace(/\.js$/, '') + '.dom-alias'), '{}', 'utf8'); // 占位非目标文件
  const dom = path.join(dir, 'rec-20261205-100000.dom.json');
  fs.writeFileSync(dom, JSON.stringify({ version: 1, events: [{ step: 1, kind: 'page', yaml: '- button' }] }), 'utf8');
  const manifest = path.join(dir, 'manifest.json');
  fs.writeFileSync(manifest, JSON.stringify({
    version: 1, script: specName, scriptSha256: upload.sha256File(spec), stepCount: 3, depth: 6,
  }), 'utf8');
  return { spec, dom, manifest };
}

const VALID_CFG = {
  baseUrl: 'http://windmill.test.local',
  workspace: 'demo',
  username: 'tester',
  proxy: '',
  timeoutMs: 30000,
  retries: 3,
  depth: 6,
  autoDeploy: false,
};

function delay(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ---------- mock fetch ----------
function mockFetchLog() {
  const calls = [];
  return { calls, fetch: null };
}

describe('AC-2* Windmill 上传（upload.js）', () => {

  // ============ AC-2A 配置校验 ============
  test('AC-2A 配置校验：合法通过；非法 baseUrl/workspace/数值项各报 E-CFG-01', () => {
    const ok = upload.validateConfig(VALID_CFG);
    assert.ok(ok.ok, '合法配置通过');
    assert.strictEqual(ok.problems.length, 0);

    const bad1 = upload.validateConfig({ ...VALID_CFG, baseUrl: 'ftp://x' });
    assert.ok(!bad1.ok);
    assert.ok(bad1.problems.some((p) => p.startsWith('E-CFG-01')), '非 http(s) 报 E-CFG-01');

    const bad2 = upload.validateConfig({ ...VALID_CFG, workspace: '' });
    assert.ok(!bad2.ok);
    assert.ok(bad2.problems.some((p) => p.startsWith('E-CFG-01')));

    const bad3 = upload.validateConfig({ ...VALID_CFG, timeoutMs: 10 });
    assert.ok(!bad3.ok);

    const bad4 = upload.validateConfig({ ...VALID_CFG, retries: 'abc' });
    assert.ok(!bad4.ok);

    const bad5 = upload.validateConfig({ ...VALID_CFG, depth: 99 });
    assert.ok(!bad5.ok);

    const bad6 = upload.validateConfig({ ...VALID_CFG, autoDeploy: 'yes' });
    assert.ok(!bad6.ok);
  });

  // ============ AC-2B 三件套预检 ============
  test('AC-2B 三件套预检：齐且 hash 一致通过；缺件/失配报 E-UP-07', () => {
    const dir = tmpDir();
    const { spec, dom, manifest } = makeTriple(dir);
    const pre = upload.precheckArtifacts(spec);
    assert.ok(pre.ok, '三件套齐全通过');
    assert.ok(pre.findings.spec && pre.findings.dom && pre.findings.manifest, '三件套定位');

    // 缺 dom.json
    const dir2 = tmpDir();
    fs.writeFileSync(path.join(dir2, 'rec-x.js'), 'const a=1;', 'utf8');
    fs.writeFileSync(path.join(dir2, 'manifest.json'), JSON.stringify({ scriptSha256: upload.sha256File(path.join(dir2, 'rec-x.js')) }), 'utf8');
    const pre2 = upload.precheckArtifacts(path.join(dir2, 'rec-x.js'));
    assert.ok(!pre2.ok);
    assert.ok(pre2.problems.some((p) => p.startsWith('E-UP-07')), '缺 DOM 载体报 E-UP-07');

    // manifest hash 不一致
    const dir3 = tmpDir();
    const t3 = makeTriple(dir3);
    const man = JSON.parse(fs.readFileSync(t3.manifest, 'utf8'));
    man.scriptSha256 = '0'.repeat(64);
    fs.writeFileSync(t3.manifest, JSON.stringify(man), 'utf8');
    const pre3 = upload.precheckArtifacts(t3.spec);
    assert.ok(!pre3.ok);
    assert.ok(pre3.problems.some((p) => p.includes('不一致')), 'hash 失配报 E-UP-07');

    // 缺 spec
    const dir4 = tmpDir();
    const pre4 = upload.precheckArtifacts(path.join(dir4, 'nope.js'));
    assert.ok(!pre4.ok);
    assert.ok(pre4.problems.some((p) => p.startsWith('E-UP-07')));
  });

  // ============ AC-2C 测试连接三态（mock fetch） ============
  test('AC-2C 测试连接三态：成功（200+email）/ 失败（401 与网络错误）/ 未知（200 无形状）', async () => {
    // 成功
    const c1 = upload.createClient({ baseUrl: 'http://ok.test', workspace: 'w', token: 't-abc' });
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => ({
      status: 200, ok: true, json: async () => ({ email: 'u@corp.com', name: 'u' }),
    });
    const r1 = await c1.testConnection();
    assert.strictEqual(r1.status, 'success');
    assert.strictEqual(r1.email, 'u@corp.com');

    // 失败：401
    globalThis.fetch = async () => ({ status: 401, ok: false, json: async () => ({}) });
    const r2 = await c1.testConnection();
    assert.strictEqual(r2.status, 'failure');
    assert.ok(r2.reason.startsWith('E-UP-03'), '401 报 E-UP-03');

    // 成功（工作区级 token）：whoami 401 但 /api/w/{ws}/scripts/list 200 —— Windmill 新版界面生成 token 的真实形态
    globalThis.fetch = async (url) => (String(url).includes('/scripts/list')
      ? { status: 200, ok: true, json: async () => [{ path: 'u/a/x' }], text: async () => '[]' }
      : { status: 401, ok: false, json: async () => ({}), text: async () => '' });
    const r2b = await c1.testConnection();
    assert.strictEqual(r2b.status, 'success', '工作区级 token 应判定成功');
    assert.strictEqual(r2b.via, 'workspace-token');

    // 失败：网络错误
    globalThis.fetch = async () => { throw new Error('ENOTFOUND windmill.test'); };
    const r3 = await c1.testConnection();
    assert.strictEqual(r3.status, 'failure');
    assert.ok(r3.reason.startsWith('E-UP-01'), '网络错误报 E-UP-01');

    // 未知：200 但形状不明
    globalThis.fetch = async () => ({ status: 200, ok: true, json: async () => ({ weird: 1 }) });
    const r4 = await c1.testConnection();
    assert.strictEqual(r4.status, 'unknown');
    assert.ok(String(r4.reason).includes('E-UP-02') || String(r4.reason).includes('未知'), '形状未知标 unknown');

    globalThis.fetch = realFetch;
  });

  // ============ AC-2E token 不进 URL（Authorization 头）+ 不回显 ============
  test('AC-2E token 走 Authorization 头，绝不进 URL 查询参数', async () => {
    const c = upload.createClient({ baseUrl: 'http://tok.test', workspace: 'w', token: 'SECRET-TOKEN-123' });
    const realFetch = globalThis.fetch;
    let seenUrl = null;
    let seenHeaders = null;
    globalThis.fetch = async (url, init) => {
      seenUrl = String(url);
      seenHeaders = init.headers;
      return { status: 200, ok: true, json: async () => ({ email: 'x@y' }), text: async () => '' };
    };
    await c.testConnection();
    assert.ok(!seenUrl.includes('SECRET-TOKEN-123'), 'token 不出现在 URL');
    assert.ok(!seenUrl.includes('token='), '无 ?token= 查询参数（T-39 安全要求）');
    assert.strictEqual(seenHeaders['Authorization'], 'Bearer SECRET-TOKEN-123', 'Authorization 头携带');

    // drafts 路径前缀 /api/w/{ws}/
    await c.saveDraft('f/w/x/my-script', { path: 'f/w/x/my-script', content: 'x', language: 'javascript' });
    assert.ok(seenUrl.startsWith('http://tok.test/api/w/w/drafts/update/script/'), '工作区前缀 /api/w/{ws}/');

    // scripts/create 前缀
    await c.createScript({ path: 'f/w/x/s', content: 'x', language: 'javascript' });
    assert.ok(seenUrl.startsWith('http://tok.test/api/w/w/scripts/create'), 'createScript 前缀');

    globalThis.fetch = realFetch;
  });

  // ============ AC-2D --check 模式（本地 mock server 真实调用） ============
  test('AC-2D --check 模式：本地 mock server 真实 fetch 调用；只校验+预检+连接，不上传', async () => {
    // 起 mock Windmill server
    const hits = [];
    const srv = http.createServer((req, res) => {
      hits.push({ method: req.method, url: req.url, auth: req.headers['authorization'] || '' });
      if (req.url === '/api/users/whoami') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ email: 'checker@corp.com' }));
        return;
      }
      res.writeHead(200); res.end('{}');
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.address().port}`;

    const dir = tmpDir();
    const { spec } = makeTriple(dir);
    const r = await upload.uploadFlow(spec, {
      config: { ...VALID_CFG, baseUrl: base },
      token: 'tok-check',
      checkOnly: true,
      logger: () => {},
    });

    assert.ok(r.ok, '--check 通过');
    assert.strictEqual(r.checkOnly, true);
    const connPhase = r.phases.find((p) => p.phase === 'test-connection');
    assert.strictEqual(connPhase.status, 'success', '真实调用 whoami 成功');
    assert.strictEqual(connPhase.email, 'checker@corp.com');
    // 未发生写入调用
    const writeHits = hits.filter((h) => h.url.includes('/scripts/create') || h.url.includes('/drafts/'));
    assert.strictEqual(writeHits.length, 0, '--check 不上传');
    // 真实 Authorization 头送达
    assert.ok(hits[0].auth.startsWith('Bearer tok-check'), '真实请求带 Bearer 头');

    await new Promise((r2) => srv.close(r2));
  });

  // ============ AC-2F 重试策略（mock fetch：5xx×2 后成功；4xx 立即失败） ============
  test('AC-2F 重试：写入端点 5xx 重试至成功（2s/4s/8s 退避）；4xx 不重试；失败给回退指引', async () => {
    const dir = tmpDir();
    const { spec } = makeTriple(dir);

    // 场景 1：前两次 500，第三次成功 → 重试生效
    let n500 = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/drafts/update/')) {
        n500++;
        if (n500 <= 2) return { status: 500, ok: false, text: async () => 'server error' };
        return { status: 200, ok: true, json: async () => ({ status: 'saved' }), text: async () => '{"status":"saved"}' };
      }
      return { status: 200, ok: true, json: async () => ({ email: 'r@t' }), text: async () => '' };
    };
    const t0 = Date.now();
    const r1 = await upload.uploadFlow(spec, {
      config: { ...VALID_CFG },
      token: 't',
      yes: true,
      retryDelays: [50, 50, 50], // 测试加速（退避节奏由 RETRY_DELAYS 常量定义，此处只验证次数）
      logger: () => {},
    });
    assert.ok(r1.ok, '重试后成功');
    assert.ok(n500 === 3, `第 3 次成功（实际请求 ${n500} 次）`);
    assert.ok(r1.draft && r1.draft.status === 'saved');

    // 场景 2：4xx → 立即失败不重试
    let n4xx = 0;
    globalThis.fetch = async (url) => {
      if (String(url).includes('/drafts/update/')) {
        n4xx++;
        return { status: 422, ok: false, text: async () => 'invalid path' };
      }
      return { status: 200, ok: true, json: async () => ({ email: 'r@t' }), text: async () => '' };
    };
    const r2 = await upload.uploadFlow(spec, { config: { ...VALID_CFG }, token: 't', yes: true, retryDelays: [50, 50, 50], logger: () => {} });
    assert.ok(!r2.ok, '4xx 失败');
    assert.strictEqual(n4xx, 1, '4xx 只请求 1 次（不重试）');
    assert.ok(r2.error.startsWith('E-UP-05'), '4xx 报 E-UP-05');
    assert.ok(r2.recover, '失败给回退指引');

    // 场景 3：重试耗尽（全部 5xx）
    let n5 = 0;
    globalThis.fetch = async (url) => {
      if (String(url).includes('/drafts/update/')) { n5++; return { status: 503, ok: false, text: async () => 'down' }; }
      return { status: 200, ok: true, json: async () => ({ email: 'r@t' }), text: async () => '' };
    };
    const r3 = await upload.uploadFlow(spec, { config: { ...VALID_CFG }, token: 't', yes: true, retryDelays: [10, 10, 10], logger: () => {} });
    assert.ok(!r3.ok, '重试耗尽失败');
    assert.ok(r3.error.startsWith('E-UP-06') || r3.error.includes('重试耗尽'), '耗尽报 E-UP-06');
    assert.strictEqual(n5, 3, '最多 3 次尝试');

    globalThis.fetch = realFetch;
  });

  // ============ AC-2G 默认草稿 + 幂等键 ============
  test('AC-2G 上传默认进草稿不自动部署；幂等键 = workspace + sha256', async () => {
    const dir = tmpDir();
    const { spec } = makeTriple(dir);
    const realFetch = globalThis.fetch;
    const posts = [];
    globalThis.fetch = async (url, init) => {
      if (init.method === 'POST') posts.push({ url: String(url), body: init.body });
      return { status: 200, ok: true, json: async () => ({ status: 'saved' }), text: async () => '{"status":"saved"}' };
    };

    const r = await upload.uploadFlow(spec, { config: { ...VALID_CFG }, token: 't', yes: true, logger: () => {} });
    assert.ok(r.ok);
    // 默认草稿（非部署）
    assert.ok(r.draft, '结果为草稿');
    assert.ok(!r.deploy, '未自动部署');
    // 请求打到 drafts/update 而非 scripts/create；随后 DOM 快照写入 Resource（供 Windmill 内的助手读取）
    assert.ok(posts.length === 2, '两次 POST：草稿写入 + DOM Resource');
    assert.ok(posts[0].url.includes('/drafts/update/script/'), 'POST 到草稿端点');
    assert.ok(posts[1].url.includes('/resources/create') && posts[1].url.includes('update_if_exists=true'), 'POST 到 Resource 端点（有则更新）');
    const domBody = JSON.parse(posts[1].body);
    assert.strictEqual(domBody.path, 'u/tester/recordings/rec-20261205-100000_dom', 'Resource 路径 = 脚本路径 + _dom（Windmill 路径不允许点号）');
    assert.strictEqual(r.domResource.path, 'u/tester/recordings/rec-20261205-100000_dom');
    assert.strictEqual(r.draft.path, 'u/tester/recordings/rec-20261205-100000', '投递路径规范 u/<用户名>/recordings/<名字>');
    assert.strictEqual(domBody.resource_type, 'json', 'Resource 类型为 json');
    // 幂等键 = workspace + sha256（本地去重用）
    const shaHex = upload.sha256File(spec).toLowerCase();
    assert.strictEqual(r.idempotencyKey, `wmup:demo:${shaHex}`, '幂等键=workspace+sha256');

    // autoDeploy=true 才走 scripts/create
    const r2 = await upload.uploadFlow(spec, { config: { ...VALID_CFG, autoDeploy: true }, token: 't', yes: true, logger: () => {} });
    assert.ok(r2.deploy, 'autoDeploy 走部署');
    assert.ok(!r2.draft);
    globalThis.fetch = realFetch;
  });

  // ============ AC-2I 录制者用户名识别（投递路径 u/<用户名>/recordings/ 需要） ============
  test('AC-2I 录制者用户名：配置优先；未配置时从本人草稿（mine=true）识别；都没有则报 E-UP-09', async () => {
    const dir = tmpDir();
    const { spec } = makeTriple(dir);
    const realFetch = globalThis.fetch;
    const okWrite = { status: 200, ok: true, json: async () => ({ status: 'saved' }), text: async () => '{"status":"saved"}' };
    // 配置优先
    globalThis.fetch = async () => okWrite;
    const r1 = await upload.uploadFlow(spec, { config: { ...VALID_CFG }, token: 't', yes: true, logger: () => {} });
    assert.strictEqual(r1.draft.path, 'u/tester/recordings/rec-20261205-100000');
    // 自动识别：drafts/list 返回本人草稿
    globalThis.fetch = async (url) => (String(url).includes('/drafts/list')
      ? { status: 200, ok: true, json: async () => [{ path: 'u/detected/x', mine: true, draft_users: { username: 'detected' } }], text: async () => '[]' }
      : okWrite);
    const r2 = await upload.uploadFlow(spec, { config: { ...VALID_CFG, username: '' }, token: 't', yes: true, logger: () => {} });
    assert.strictEqual(r2.draft.path, 'u/detected/recordings/rec-20261205-100000');
    // 都没有 → E-UP-09，且不写入
    const posts = [];
    globalThis.fetch = async (url, init) => {
      if (init.method === 'POST') posts.push(String(url));
      return String(url).includes('/drafts/list') ? { status: 200, ok: true, json: async () => [], text: async () => '[]' } : okWrite;
    };
    const r3 = await upload.uploadFlow(spec, { config: { ...VALID_CFG, username: '' }, token: 't', yes: true, logger: () => {} });
    assert.ok(!r3.ok && String(r3.error).startsWith('E-UP-09'), '无法识别用户名时报 E-UP-09');
    assert.strictEqual(posts.length, 0, '未识别用户名时不写入');
    globalThis.fetch = realFetch;
  });

  // ============ AC-2H 明文密码拦截 + 会话降级 ============
  test('AC-2H 疑似明文密码拦截（无 --yes 报 E-SEC-01；--yes 继续并标记）', async () => {
    const dir = tmpDir();
    const { spec } = makeTriple(dir, { specContent: `await page.getByLabel('pw').fill('token="abcdefgh12345678"');\n` });
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ status: 200, ok: true, json: async () => ({ status: 'saved' }), text: async () => '{"status":"saved"}' });

    // 无 --yes：拦截
    const r1 = await upload.uploadFlow(spec, { config: { ...VALID_CFG }, token: 't', logger: () => {} });
    assert.ok(!r1.ok);
    assert.ok(r1.error.startsWith('E-SEC-01'), '报 E-SEC-01');
    assert.ok(r1.confirmNeeded, '需确认');

    // --yes：继续
    const r2 = await upload.uploadFlow(spec, { config: { ...VALID_CFG }, token: 't', yes: true, logger: () => {} });
    assert.ok(r2.ok);
    assert.ok(r2.confirmedSuspicious, '--yes 自动确认标记');

    // 启发式单元
    assert.ok(upload.detectPlaintextPassword(`password: "hunter2secret"`), 'password 启发式');
    assert.ok(upload.detectPlaintextPassword(`token: 'eyJhbGciOiJIUzI1NiIsInR5cCI6'`), 'token 启发式');
    assert.strictEqual(upload.detectPlaintextPassword(`const a = 1;`), null, '普通内容不误报');
    globalThis.fetch = realFetch;
  });

  test('AC-2H 成功后显示「工作区+时间戳」（会话链接恒降级：服务端无 AI session HTTP API）', async () => {
    const dir = tmpDir();
    const { spec } = makeTriple(dir);
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ status: 200, ok: true, json: async () => ({ status: 'saved' }), text: async () => '{"status":"saved"}' });
    const r = await upload.uploadFlow(spec, { config: { ...VALID_CFG }, token: 't', yes: true, logger: () => {} });
    assert.ok(r.ok);
    // 会话链接不可得 → 恒降级
    assert.strictEqual(r.sessionLink, null, '会话链接不可得（恒降级）');
    assert.match(r.sessionLabel, /^workspace=demo uploadedAt=\d{4}-\d{2}-\d{2}T/, '降级为工作区+时间戳');
    globalThis.fetch = realFetch;
  });

  // ============ tokenStore 单元（Windows DPAPI 真实往返） ============
  test('token 存储往返：Windows DPAPI 加密落盘、读回一致、文件内容非明文', { skip: process.platform !== 'win32' }, async () => {
    const token = 'wm-token-' + Math.random().toString(36).slice(2);
    // 凭据文件隔离到临时 APPDATA：不能删掉使用者真实的 credentials.dat
    const appData = tmpDir();
    const savedAppData = process.env.APPDATA;
    process.env.APPDATA = appData;
    try {
    const where = upload.tokenStore.save(token, 'ws-test');
    assert.ok(where.where.endsWith('credentials.dat'), '落盘 %APPDATA%\\playwright-recorder-mvp\\credentials.dat');
    assert.ok(fs.existsSync(where.where));
    const raw = fs.readFileSync(where.where);
    assert.ok(!raw.includes(token), '密文不含明文 token');
    assert.ok(raw.length > 0, 'DPAPI 密文非空');
    const back = upload.tokenStore.load('ws-test');
    assert.strictEqual(back, token, '读回一致');
    assert.ok(upload.tokenStore.remove('ws-test'), '删除成功');
    assert.strictEqual(upload.tokenStore.load('ws-test'), null, '删除后读不到');
    } finally {
      process.env.APPDATA = savedAppData;
      fs.rmSync(appData, { recursive: true, force: true });
    }
  });

  // ============ 未知连接不阻断（--check 视角） ============
  test('连接状态 unknown：如实提示不阻断（服务端形状未知时以结果为准）', async () => {
    const dir = tmpDir();
    const { spec } = makeTriple(dir);
    const realFetch = globalThis.fetch;
    // whoami 返回 200 但非对象形状（unknown）
    globalThis.fetch = async (url) => {
      if (String(url).includes('whoami')) return { status: 200, ok: true, json: async () => { throw new Error('not json'); } };
      return { status: 200, ok: true, json: async () => ({ status: 'saved' }), text: async () => '{"status":"saved"}' };
    };
    const r = await upload.uploadFlow(spec, { config: { ...VALID_CFG }, token: 't', yes: true, logger: () => {} });
    const conn = r.phases.find((p) => p.phase === 'test-connection');
    assert.strictEqual(conn.status, 'unknown', '标记 unknown');
    assert.ok(r.ok, 'unknown 不阻断上传（结果以服务端响应为准）');
    globalThis.fetch = realFetch;
  });

  // ============ 非交互配置（GUI 壳「配置」按钮）：--config --stdin / --show ============
  // 把 upload.js 复制到临时目录运行，PROJECT_DIR 即临时目录，不碰真实 windmill.config.json
  function withUploadCopy(fn) {
    const dir = tmpDir();
    // 隔离 DPAPI 凭据文件：Windows 上 credentials.dat 是单文件，测试绝不能碰用户真实 token
    const appData = tmpDir();
    const savedAppData = process.env.APPDATA;
    process.env.APPDATA = appData;
    try {
      fs.copyFileSync(path.join(PROJECT, 'upload.js'), path.join(dir, 'upload.js'));
      fn(path.join(dir, 'upload.js'), dir);
    } finally {
      process.env.APPDATA = savedAppData;
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(appData, { recursive: true, force: true });
    }
  }
  function runCli(script, args, input) {
    return spawnSync(process.execPath, [script, ...args], { input, encoding: 'utf8', timeout: 60000, windowsHide: true });
  }

  test('AC-2A-CLI --config --stdin：JSON 入参写配置 + 加密存 token；--show 回读且不输出 token', { skip: process.platform !== 'win32' }, () => {
    withUploadCopy((script, dir) => {
        const ws = 'ws-cli-' + Date.now();
        const input = JSON.stringify({ baseUrl: 'http://windmill.test.local/', workspace: ws, token: 'cli-token-1234567890', autoDeploy: true });
        const r = runCli(script, ['--config', '--stdin'], input);
        assert.strictEqual(r.status, 0, String(r.stderr));
        const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'windmill.config.json'), 'utf8'));
        assert.strictEqual(cfg.baseUrl, 'http://windmill.test.local', '去掉尾部斜杠');
        assert.strictEqual(cfg.workspace, ws);
        assert.strictEqual(cfg.autoDeploy, true);
        assert.strictEqual(cfg.timeoutMs, 30000, '未传的数值项取默认');
        assert.strictEqual(upload.tokenStore.load(ws), 'cli-token-1234567890', 'token 已加密存储');
        const show = runCli(script, ['--config', '--show']);
        assert.strictEqual(show.status, 0, String(show.stderr));
        assert.ok(show.stdout.includes('configured=true') && show.stdout.includes('workspace=' + ws), '--show 回读配置');
        assert.ok(show.stdout.includes('autoDeploy=true') && show.stdout.includes('token=stored'), '--show 报告 token 已存');
        assert.ok(!show.stdout.includes('cli-token'), '--show 绝不输出 token');
        // 只改地址、token 留空 → 沿用已存 token
        const keep = runCli(script, ['--config', '--stdin'], JSON.stringify({ baseUrl: 'http://windmill2.test.local', workspace: ws }));
        assert.strictEqual(keep.status, 0, String(keep.stderr));
        assert.ok(keep.stdout.includes('沿用本机已保存的 token'));
        assert.strictEqual(upload.tokenStore.load(ws), 'cli-token-1234567890', 'token 未被清掉');
    });
  });

  test('AC-2A-CLI --config --stdin：非法 baseUrl / 非法 JSON → 非零且不写配置', () => {
    withUploadCopy((script, dir) => {
      const bad = runCli(script, ['--config', '--stdin'], JSON.stringify({ baseUrl: 'not-a-url', workspace: 'x', token: 't' }));
      assert.strictEqual(bad.status, 1);
      assert.ok(bad.stderr.includes('baseUrl'), '指出 baseUrl 问题');
      assert.ok(!fs.existsSync(path.join(dir, 'windmill.config.json')), '校验失败不落盘');
      const notJson = runCli(script, ['--config', '--stdin'], '{nope');
      assert.strictEqual(notJson.status, 2);
      assert.ok(!fs.existsSync(path.join(dir, 'windmill.config.json')));
    });
  });
});
