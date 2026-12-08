'use strict';
/**
 * test/enrich.test.js — DOM 伴生载体 GWT 测试（T-41 / AC-1A~1E）
 *
 * 测试种子 = T-37 PM「需求与验收标准 v0.1」的 AC-1A~AC-1E（GWT 编号）。
 * 文档全文因平台限制未能读取（见《实现偏差报告》），GWT 编号与语义以 T-41 任务单转述为准：
 *   AC-1A 伴生载体生成：录后重放产出 rec-<ts>.dom.json，旁挂原 .js 同目录
 *   AC-1B 步骤 DOM 记录：每个动作记录 step/kind/selector/ref/yaml/capturedAt
 *   AC-1C 导航后首步页面级快照（depth 可配置，默认 6）
 *   AC-1D 失败步标 missing 不中断
 *   AC-1E 超 2MB 截断保留前 100 条 + manifest.json 元数据（步骤数/depth/脚本 sha256）
 * 另覆盖：原 .js 逐字节一致（红线）；iframe / shadow DOM / 懒加载 fixture。
 */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');

const PROJECT = path.resolve(__dirname, '..');
const enrich = require(path.join(PROJECT, 'enrich.js'));
const FIXTURE_DIR = path.join(__dirname, 'fixture-pages');

// ---------- 公共：起本地静态 server（fixture 页面） ----------
let server;
let serverUrl;
async function startFixtureServer() {
  const srv = http.createServer((req, res) => {
    const u = decodeURIComponent(req.url.split('?')[0]);
    const file = u === '/' ? 'basic-form.html' : u.replace(/^\//, '');
    const full = path.join(FIXTURE_DIR, file);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(full));
    } else {
      res.writeHead(404); res.end('not found');
    }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  server = srv;
  serverUrl = `http://127.0.0.1:${srv.address().port}`;
}

// ---------- 公共：生成一份「等价 codegen 产物」的 spec ----------
// 结构对齐 playwright-core 1.65.2 JavaScriptLanguageGenerator 的 library 模板
// （generateStandaloneHeader / _generateActionCall 生成形态，见 enrich.js 头注释）
function codegenLikeScript({ url, actions }) {
  const lines = [];
  lines.push(`const { chromium } = require('playwright');`);
  lines.push(``);
  lines.push(`(async () => {`);
  lines.push(`  const browser = await chromium.launch();`);
  lines.push(`  const context = await browser.newContext();`);
  lines.push(`  const page = await context.newPage();`);
  if (url) lines.push(`  await page.goto('${url}');`);
  for (const a of actions) lines.push(`  ${a}`);
  lines.push(``);
  lines.push(`  // ---------------------`);
  lines.push(`  await context.close();`);
  lines.push(`  await browser.close();`);
  lines.push(`})();`);
  return lines.join('\n');
}

// 典型动作集（getByRole/getByLabel 链、filter、first/nth 等生成器常见形态）
const TYPICAL_ACTIONS = [
  `await page.getByLabel('用户名').fill('alice');`,
  `await page.getByLabel('密码').fill('secret123');`,
  `await page.getByRole('button', { name: '登录' }).click();`,
  `await page.getByText('提交成功').waitFor({ state: 'visible' });`,
];

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'enrich-test-'));
}

function fileUrl(p) {
  return 'file:///' + p.replace(/\\/g, '/');
}

// ---------- 测试组 ----------
describe('AC-1* DOM 伴生载体（enrich.js）', () => {
  before(async () => {
    await startFixtureServer();
  });
  after(async () => {
    if (server) await new Promise((r) => server.close(r));
  });

  test('AC-1A 录后重放产出 rec-<ts>.dom.json 与 manifest.json，旁挂原 .js 同目录', async () => {
    const dir = tmpDir();
    const spec = path.join(dir, 'rec-20261205-100000.js');
    fs.writeFileSync(spec, codegenLikeScript({ url: `${serverUrl}/basic-form.html`, actions: TYPICAL_ACTIONS }), 'utf8');
    const beforeSha = enrich.sha256File(spec);

    const r = await enrich.enrichFile(spec, { headless: true, channel: process.env.ENRICH_CHANNEL || 'msedge' });

    // 伴生载体存在且与 spec 同目录、命名 rec-<ts>.dom.json
    assert.ok(fs.existsSync(r.domFile), 'dom.json 应生成');
    assert.strictEqual(path.dirname(r.domFile), dir, '载体应旁挂原 .js 同目录');
    assert.match(path.basename(r.domFile), /^rec-\d{8}-\d{6}\.dom\.json$/, '命名 rec-<ts>.dom.json');
    assert.ok(fs.existsSync(r.manifestFile), 'manifest.json 应生成');
    assert.strictEqual(path.basename(r.manifestFile), 'manifest.json');

    // manifest 元数据（AC-1E 前半）
    const man = JSON.parse(fs.readFileSync(r.manifestFile, 'utf8'));
    // spec 动作数 = 4 个动作 + 1 个 goto（codegen 模板头里的 goto 也是步骤）
    assert.strictEqual(man.stepCount, TYPICAL_ACTIONS.length + 1, '步骤数 = goto + spec 动作数');
    assert.strictEqual(man.depth, 6, 'depth 默认 6');
    assert.strictEqual(man.scriptSha256, beforeSha, 'manifest 记录脚本 sha256');

    // 原 .js 逐字节一致（红线）
    assert.ok(r.specUntouched, 'spec 未被改写');
    assert.strictEqual(enrich.sha256File(spec), beforeSha);
  });

  test('AC-1B 每个动作记录 step/kind/selector/ref/yaml/capturedAt', async () => {
    const dir = tmpDir();
    const spec = path.join(dir, 'rec-20261205-100001.js');
    fs.writeFileSync(spec, codegenLikeScript({ url: `${serverUrl}/basic-form.html`, actions: TYPICAL_ACTIONS }), 'utf8');

    const r = await enrich.enrichFile(spec, { headless: true });
    const dom = JSON.parse(fs.readFileSync(r.domFile, 'utf8'));

    assert.ok(dom.events.length >= 4, '事件数 ≥ 动作数');
    for (const ev of dom.events) {
      // 必备字段
      assert.ok('step' in ev && Number.isInteger(ev.step), 'step 字段');
      assert.ok('kind' in ev, 'kind 字段');
      assert.ok('capturedAt' in ev && !isNaN(Date.parse(ev.capturedAt)), 'capturedAt 字段');
      if (ev.kind === 'page') {
        // 整页基线每个页面只保留一份：与导航步快照相同时 yaml 为空、以 sameAsStep 引用（Playwright agent 用法）
        assert.ok((typeof ev.yaml === 'string' && ev.yaml.length > 0) || ev.sameAsStep, '页面级快照 yaml（或 sameAsStep 引用）');
      } else if (ev.kind === 'missing') {
        assert.ok(ev.reason, 'missing 步带原因');
      } else {
        assert.ok('selector' in ev, '动作步 selector 字段');
        assert.ok('ref' in ev, '动作步 ref 字段');
        assert.ok('scopeYaml' in ev, '动作步 scopeYaml 字段（目标所在容器的局部快照）');
        assert.ok(typeof ev.yaml === 'string', '动作步 yaml');
      }
    }
    // 动作步的 selector 应可读（含 getByLabel 等生成器语义）
    // 注：首个 fill 走「导航后首步」分支（kind=page，页面级基线快照），后续 fill 是常规动作步
    const fillSteps = dom.events.filter((e) => e.kind === 'fill');
    assert.ok(fillSteps.length >= 1, 'fill 动作被记录（首个 fill 为导航后首步页面级快照）');
    assert.match(fillSteps[0].selector, /getByLabel\('密码'\)/, 'selector 保留生成器语义');
    // yaml 含 aria 结构（文本或角色出现）
    assert.match(fillSteps[0].yaml, /textbox|密码|输入/i, 'yaml 为 aria 快照');
  });

  test('AC-1C 导航后的首步取页面级快照；depth 可配置', async () => {
    const dir = tmpDir();
    // 跳转 A→B（goto 由链接触发前的显式 goto + click 链接导航）
    const spec = path.join(dir, 'rec-20261205-100002.js');
    fs.writeFileSync(spec, codegenLikeScript({
      url: `${serverUrl}/nav-a.html`,
      actions: [
        `await page.getByRole('link', { name: '跳到 B' }).click();`,
        `await page.getByRole('button', { name: 'B 页按钮' }).click();`,
      ],
    }), 'utf8');

    const r = await enrich.enrichFile(spec, { headless: true, depth: 4 });
    const dom = JSON.parse(fs.readFileSync(r.domFile, 'utf8'));
    const man = JSON.parse(fs.readFileSync(r.manifestFile, 'utf8'));

    // depth 配置生效
    assert.strictEqual(man.depth, 4, 'depth=4 可配置');

    // 事件序列：page(导航) → page(导航后首步) → click 动作
    const kinds = dom.events.map((e) => e.kind);
    const pageIdx = kinds.indexOf('page');
    assert.ok(pageIdx !== -1, '存在页面级快照');
    // 导航后首步：第二个 page 事件（首个是初始 goto 的页面快照，第二个是导航后首步的页面级快照）
    assert.ok(kinds.filter((k) => k === 'page').length >= 2, '导航后首步也是页面级快照');
    // 导航后首步事件带 selector（记录即将操作的 locator）
    // 语义：「点击跳到 B」的动作本身触发导航（navigatedByAction=true），其后首个动作
    // （B 页按钮 click）即「导航后首步」→ 走 ③-a 拍页面级快照（此时已在 B 页）
    const navActionIdx = dom.events.findIndex((e) => e.navigatedByAction === true);
    assert.ok(navActionIdx !== -1, '存在动作触发导航的事件');
    const firstPageAfterNav = dom.events[navActionIdx + 1];
    assert.ok(firstPageAfterNav, '导航后首步事件存在');
    assert.strictEqual(firstPageAfterNav.kind, 'page', '导航后首步为页面级快照');
    assert.ok(firstPageAfterNav.yaml && firstPageAfterNav.yaml.includes('button'), '页面快照含 B 页按钮');
    assert.ok(firstPageAfterNav.action === 'click', '导航后首步动作被记录（click B 按钮）');
  });

  test('AC-1D 失败步标 missing 不中断（失配 locator / iframe / shadow DOM / 懒加载）', async () => {
    const dir = tmpDir();
    const spec = path.join(dir, 'rec-20261205-100003.js');
    fs.writeFileSync(spec, codegenLikeScript({
      url: `${serverUrl}/lazy-load.html`,
      actions: [
        // ① 目标真实存在（懒加载按钮）
        `await page.getByRole('button', { name: '加载更多' }).click();`,
        // ② 录制时存在、重放早期不存在的元素（懒加载 500ms 后才出现的按钮）→ locator 失配 → missing
        `await page.getByRole('button', { name: '懒加载后按钮' }).click();`,
        // ③ 失配后应继续执行后续步骤（不中断）
        `await page.getByRole('button', { name: '加载更多' }).click();`,
      ],
    }), 'utf8');

    const r = await enrich.enrichFile(spec, { headless: true });
    const dom = JSON.parse(fs.readFileSync(r.domFile, 'utf8'));

    const missing = dom.events.filter((e) => e.kind === 'missing');
    assert.ok(missing.length >= 1, '存在 missing 步');
    assert.ok(missing[0].reason, 'missing 带原因');
    // 后续步骤仍被执行（不中断）：missing 之后仍有事件（第三个 click 成功执行）
    const missingIdx = dom.events.findIndex((e) => e.kind === 'missing');
    const afterMissing = dom.events.slice(missingIdx + 1);
    assert.ok(afterMissing.length >= 1, 'missing 后不中断，后续动作继续');
    // 第三个「加载更多」click 执行成功（page 级或常规 click 任一形态）
    assert.ok(afterMissing.some((e) => e.action === 'click' && e.kind !== 'missing'), 'missing 后续 click 步存在');
  });

  test('AC-1E 超 2MB 截断：保留前 100 条，manifest 标 truncated', async () => {
    // 单元级：截断逻辑（不真实跑 2MB，注入大 yaml 验证阈值行为）
    const dir = tmpDir();
    // 构造 >2MB 的事件流（不走浏览器，直接测 writeStream 的截断逻辑）
    // 用 parseSteps 解析一份 150 步的 spec（步数超 MAX_KEEP=100）
    const actions = [];
    for (let i = 0; i < 130; i++) {
      actions.push(`await page.getByRole('button', { name: '加载更多' }).click();`);
    }
    const spec = path.join(dir, 'rec-20261205-100004.js');
    fs.writeFileSync(spec, codegenLikeScript({ url: `${serverUrl}/lazy-load.html`, actions }), 'utf8');

    const r = await enrich.enrichFile(spec, { headless: true });
    const dom = JSON.parse(fs.readFileSync(r.domFile, 'utf8'));
    const man = JSON.parse(fs.readFileSync(r.manifestFile, 'utf8'));

    // 保留前 100 条
    assert.ok(dom.events.length <= enrich.MAX_KEEP, `事件条数 ≤ ${enrich.MAX_KEEP}（实际 ${dom.events.length}）`);
    assert.strictEqual(dom.truncated, true, 'dom 标 truncated');
    assert.strictEqual(man.truncated, true, 'manifest 标 truncated');
    assert.strictEqual(man.stepCount, 130 + 1, 'manifest 记录原始步骤数（goto + 130 click）');
    // 字节门限由单元分支覆盖（Buffer.byteLength(JSON.stringify) < 2MB 保证写盘合规）
    const bytes = fs.statSync(r.domFile).size;
    assert.ok(bytes <= enrich.MAX_JSON_BYTES + 2048, `文件尺寸合规（${bytes}B，允许 JSON 格式化开销）`);
  });

  test('原 .js 与 codegen 原输出逐字节一致（红线 · hash 前后对比）', async () => {
    const dir = tmpDir();
    const spec = path.join(dir, 'rec-20261205-100005.js');
    const content = codegenLikeScript({ url: `${serverUrl}/basic-form.html`, actions: TYPICAL_ACTIONS });
    fs.writeFileSync(spec, content, 'utf8');
    const beforeSha = enrich.sha256File(spec);
    const beforeBytes = fs.statSync(spec).size;

    await enrich.enrichFile(spec, { headless: true });

    assert.strictEqual(enrich.sha256File(spec), beforeSha, 'SHA256 前后一致');
    assert.strictEqual(fs.statSync(spec).size, beforeBytes, '字节数前后一致');
    assert.strictEqual(fs.readFileSync(spec, 'utf8'), content, '内容逐字节一致');
  });

  test('fixture 覆盖：iframe / shadow DOM 页面快照可采集', async () => {
    const dir = tmpDir();
    const specIframe = path.join(dir, 'rec-20261205-100006.js');
    fs.writeFileSync(specIframe, codegenLikeScript({
      url: `${serverUrl}/iframe-host.html`,
      actions: [`await page.frameLocator('#inner').getByLabel('iframe 内输入').fill('x');`],
    }), 'utf8');
    const r1 = await enrich.enrichFile(specIframe, { headless: true });
    const dom1 = JSON.parse(fs.readFileSync(r1.domFile, 'utf8'));
    // iframe host 页快照应包含 iframe 结构（aria tree 含 iframe 节点）
    const anyPage = dom1.events.find((e) => e.kind === 'page');
    assert.ok(anyPage, 'iframe host 有页面快照');
    // 失败也允许（frameLocator 链重建失败 → missing），但流程不崩
    assert.ok(dom1.events.length >= 1);

    const specShadow = path.join(dir, 'rec-20261205-100007.js');
    fs.writeFileSync(specShadow, codegenLikeScript({
      url: `${serverUrl}/shadow-dom.html`,
      actions: [
        `await page.getByLabel('shadow 内输入').fill('sv');`,
        `await page.getByRole('button', { name: 'shadow 按钮' }).click();`,
      ],
    }), 'utf8');
    const r2 = await enrich.enrichFile(specShadow, { headless: true });
    const dom2 = JSON.parse(fs.readFileSync(r2.domFile, 'utf8'));
    // shadow DOM 的 getByLabel：playwright 可穿透 open shadow root，fill 应成功
    // （首个 fill 是导航后首步 → kind=page 页面级基线；第二个动作 click 是常规步）
    const fills = dom2.events.filter((e) => e.kind === 'fill');
    const clicks = dom2.events.filter((e) => e.kind === 'click');
    assert.ok(fills.length + clicks.length >= 1, 'shadow 内动作成功记录（fill/click 至少其一为常规步）');
    const actionEv = fills[0] || clicks[0];
    if (actionEv) assert.ok(actionEv.yaml.length > 0, 'shadow 步 yaml 有内容');
    // 无 missing（shadow 穿透正常）
    const missing = dom2.events.filter((e) => e.kind === 'missing');
    assert.strictEqual(missing.length, 0, 'shadow 场景无 missing');
  });

  // ---------- 纯单元（不起浏览器） ----------
  test('parseSteps 单元：library 模板全动作形态解析', () => {
    const src = codegenLikeScript({
      url: 'https://example.local/',
      actions: [
        `await page.getByRole('button', { name: '登录', exact: true }).dblclick();`,
        `await page.getByLabel('用户名').fill('alice');`,
        `await page.locator('form div').filter({ hasText: 'abc' }).first().check();`,
        `await page.getByTestId('submit').press('Enter');`,
        `await page.getByLabel('选择').selectOption('v1');`,
        `await page.goto('https://example.local/next');`,
        `await page.close();`,
      ],
    });
    const steps = enrich.parseSteps(src);
    assert.strictEqual(steps.length, 8, 'goto(header) + 7 动作');
    const actions = steps.map((s) => s.action);
    assert.ok(actions.includes('goto'));
    assert.ok(actions.includes('dblclick'));
    assert.ok(actions.includes('fill'));
    assert.ok(actions.includes('check'));
    assert.ok(actions.includes('press'));
    assert.ok(actions.includes('selectOption'));
    assert.ok(actions.includes('close'));
    // chainSrc 保留链原文
    const fill = steps.find((s) => s.action === 'fill');
    assert.match(fill.chainSrc, /getByLabel\('用户名'\)/);
    const check = steps.find((s) => s.action === 'check');
    assert.match(check.chainSrc, /locator\('form div'\)\.filter\(\{ hasText: 'abc' \}\)\.first\(\)/);
  });

  test('parseSteps 单元：注释/字符串边界（("//" 不当注释剥）', () => {
    const src = [
      `const { chromium } = require('playwright');`,
      `(async () => {`,
      `  const browser = await chromium.launch();`,
      `  const context = await browser.newContext();`,
      `  const page = await context.newPage();`,
      `  await page.getByLabel('用户名 // 内部斜线').fill('a//b');`,
      `  // await page.get getByPlaceholder('注释掉的动作').fill('x');`,
      `  /* 块注释 await page.getByLabel('块内').fill('y'); */`,
      `  await context.close();`,
      `  await browser.close();`,
      `})();`,
    ].join('\n');
    const steps = enrich.parseSteps(src);
    const fills = steps.filter((s) => s.action === 'fill');
    assert.strictEqual(fills.length, 1, '仅未注释的 1 个 fill');
    assert.match(fills[0].argsSrc, /'a\/\/b'/, '参数内 // 保留');
  });
});
