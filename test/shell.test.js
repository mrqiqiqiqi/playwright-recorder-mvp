'use strict';
/**
 * test/shell.test.js — 壳脚本与编排器测试（T-41）
 *
 * 覆盖：
 *   - record-and-enrich.bat 是纯 ASCII + CRLF 的薄启动器，无 goto（cmd 按 OEM 代码页逐字节解析批处理，
 *     UTF-8 中文 + LF 会破坏 goto / ( ) 块 / %errorlevel% 展开——这正是旧版的故障根因）
 *   - enrich-gui.js 编排器：用法与退出码、子进程退出码透传、只取本次新产物、record 直启参数
 *   - recorder.js 零改动红线（SHA256 基线）
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');

const PROJECT = path.resolve(__dirname, '..');
const NODE = process.execPath;
const ORCH = path.join(PROJECT, 'enrich-gui.js');
const BAT = path.join(PROJECT, 'record-and-enrich.bat');
const SH = path.join(PROJECT, 'record-and-enrich.sh');
// 与 enrich-gui.js 约定的测试缝：覆盖产物目录（recorder.js 不读它）
const SCRIPT_DIR_ENV = 'RECORDER_SCRIPT_DIR_OVERRIDE';

const RECORDER_SHA_BASELINE = '4BF7461E8546B0BB9E1F07601294B9BC6F0A13F12BF33CE81506DA98980F60F3';
const RECORDER_BYTES = 23563;

// 纯 Node 计算 SHA256：不依赖 PowerShell 模块自动加载（从 pwsh 7 派生 powershell.exe 时 PSModulePath 可能不含系统模块目录）
function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase();
}

function tmpDir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-shell-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

function run(args, opts) {
  return spawnSync(NODE, [ORCH, ...args], Object.assign({
    cwd: PROJECT, encoding: 'utf8', timeout: 120000, windowsHide: true,
  }, opts || {}));
}

describe('壳脚本与红线（T-41）', () => {
  test('红线：recorder.js 与基线 SHA256 / 字节数一致（交付时点）', () => {
    const f = path.join(PROJECT, 'recorder.js');
    assert.strictEqual(fs.statSync(f).size, RECORDER_BYTES, '字节数 23,563');
    const h = sha256(f);
    assert.strictEqual(h.toUpperCase(), RECORDER_SHA_BASELINE, 'SHA256 与任务单基线一致');
  });

  test('红线：recorder.js 现场基线 = 任务单基线（现场不一致时按现场为准并记录——本测试即记录点）', () => {
    // 任务单：现场不一致按现场为准。当前现场 = 基线（第0步取证已核）。
    // 此测试固定住「本交付不改动 recorder.js」：如未来现场变更，此测试失败即提示需更新基线记录。
    const f = path.join(PROJECT, 'recorder.js');
    const h = sha256(f).toUpperCase();
    assert.ok([RECORDER_SHA_BASELINE].includes(h), `现场 hash=${h}（若变更请在偏差报告记录）`);
  });

  test('壳脚本就位；bat 为纯 ASCII + CRLF 薄启动器（无 goto），编排逻辑在 enrich-gui.js', () => {
    for (const f of ['record-and-enrich.bat', 'record-and-enrich.sh', 'enrich-gui.js', 'enrich.js', 'upload.js']) {
      const p = path.join(PROJECT, f);
      assert.ok(fs.existsSync(p), `${f} 应存在`);
      assert.ok(fs.statSync(p).size > 0, `${f} 非空`);
    }
    const buf = fs.readFileSync(BAT);
    assert.ok(buf.every((b) => b < 0x80), 'bat 纯 ASCII（cmd 按 OEM 代码页解析，UTF-8 中文会错位吞掉引号/括号）');
    const bat = buf.toString('ascii');
    const crlf = (bat.match(/\r\n/g) || []).length;
    assert.strictEqual(crlf, (bat.match(/\n/g) || []).length, 'bat 行尾全部 CRLF（LF-only 会破坏 goto/标签）');
    const code = bat.split(/\r?\n/).filter((l) => !/^\s*rem\b/i.test(l)).join('\n');
    assert.ok(!/\bgoto\b/i.test(code), 'bat 代码不再使用 goto（注释不计）');
    assert.ok(/^\s*pause\s*$/im.test(bat), 'bat 结尾 pause（出错不闪退）');
    assert.ok(bat.includes('enrich-gui.js'), 'bat 只负责启动 enrich-gui.js');
    assert.ok(bat.includes('%*'), 'bat 透传全部参数');
    assert.ok(bat.includes('set "ARGS=record"'), '无参（双击）= record');
    assert.ok(/exit \/b %RC%/i.test(bat), 'bat 原样返回 node 退出码');

    const sh = fs.readFileSync(SH, 'utf8');
    assert.ok(!sh.includes('\r'), 'sh 行尾 LF（CRLF 会破坏 bash）');
    assert.ok(sh.includes('enrich-gui.js'), 'sh 同样只启动 enrich-gui.js');
    assert.ok(sh.includes('set -- record'), 'sh 无参 = record');

    const orch = fs.readFileSync(ORCH, 'utf8');
    for (const s of ['recorder.js', "'--gui', 'record'", 'enrich.js', 'upload.js', "'--check'", 'findFreshScript', 'SCRIPT_DIR']) {
      assert.ok(orch.includes(s), `编排器包含 ${s}`);
    }
    assert.ok(!orch.includes("require('./recorder.js')"), '不 import recorder.js（零改动）');
    assert.ok(orch.includes('process.exitCode = code'), '退出码用 exitCode 透传（不被吞成 0）');
  });

  test('record-and-enrich.bat 实跑：enrich 无参 → 打印用法并立即退出码 2（不再挂起）', { timeout: 30000 }, () => {
    let status = 0;
    let stdout = '';
    const t0 = Date.now();
    try {
      stdout = execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'record-and-enrich.bat', 'enrich'], {
        cwd: PROJECT, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], input: '',
        timeout: 20000, windowsHide: true,
      });
    } catch (e) {
      status = e.status;
      stdout = String(e.stdout || '') + String(e.stderr || '');
    }
    assert.ok(Date.now() - t0 < 15000, '应立即返回，而不是挂起');
    assert.strictEqual(status, 2, `退出码 2（实际 ${status}）\n输出：${stdout.slice(0, 400)}`);
    assert.ok(stdout.includes('用法'), '打印用法');
    assert.ok(stdout.includes('enrich <spec.js>'), '用法列出 enrich 子命令');
    assert.ok(stdout.includes('[exit code 2]'), '窗口停留前显示退出码');
  });

  test('enrich-gui.js 用法与退出码：无产物 → 1；用法错误 → 2；--help → 0', (t) => {
    const dir = tmpDir(t);
    const env = Object.assign({}, process.env, { [SCRIPT_DIR_ENV]: dir });
    const none = run([], { env });
    assert.strictEqual(none.status, 1, '无产物退出码 1');
    assert.ok(none.stdout.includes('暂无录制产物'), '如实报告无产物');
    const usage = run(['enrich'], { env });
    assert.strictEqual(usage.status, 2, 'enrich 缺 spec → 用法错误');
    assert.ok(usage.stdout.includes('用法'));
    const help = run(['--help'], { env });
    assert.strictEqual(help.status, 0);
    const bogus = run(['--bogus'], { env });
    assert.strictEqual(bogus.status, 2, '未知选项');
    const typo = run(['frobnicate'], { env });
    assert.strictEqual(typo.status, 2, '拼错的子命令不得被当成产物路径去跑链路');
    assert.ok(typo.stdout.includes('未知子命令'));
    const since = run(['upload', '--since', '1'], { env });
    assert.strictEqual(since.status, 2, '--since 不允许用于 upload 子命令');
    const recSpec = run(['record', 'x.js'], { env });
    assert.strictEqual(recSpec.status, 2, 'record 不接受 spec');
  });

  test('findFreshScript：只接受 since 之后落盘的产物；旧产物不被选中；空文件忽略；目录不存在 → null', (t) => {
    const dir = tmpDir(t);
    const { findFreshScript, latestScript, listScripts } = require(ORCH);
    const T = 1700000000000; // 固定 epoch ms
    const mk = (name, mtimeMs, size) => {
      const p = path.join(dir, name);
      fs.writeFileSync(p, 'x'.repeat(size === undefined ? 10 : size));
      fs.utimesSync(p, mtimeMs / 1000, mtimeMs / 1000);
      return p;
    };
    assert.strictEqual(findFreshScript(T, dir), null, '目录为空 → null');
    const old = mk('rec-20260101-000000.js', T - 60000);
    assert.strictEqual(findFreshScript(T, dir), null, 'since 之前的旧产物不算本次录制');
    assert.strictEqual(findFreshScript(T - 120000, dir), old, 'since 更早时旧产物可选');
    assert.strictEqual(latestScript(dir), old, '无 since 时取最新');
    const fresh = mk('rec-20260102-000000.js', T + 1000);
    assert.strictEqual(findFreshScript(T, dir), fresh, '新产物被选中');
    mk('rec-20260103-000000.js', T + 2000, 0);
    assert.strictEqual(findFreshScript(T, dir), fresh, 'size=0 的产物忽略（与 recorder.js 判定一致）');
    fs.writeFileSync(path.join(dir, 'rec-20260104-000000.dom.json'), '{}');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
    assert.strictEqual(listScripts(dir).length, 2, '只认 rec-*.js，不含 .dom.json / 其它文件');
    assert.strictEqual(findFreshScript(T, path.join(dir, 'missing')), null, '目录不存在 → null');
  });

  test('parseArgs：record 直启链路、--since 解析、各模式约束', () => {
    const { parseArgs } = require(ORCH);
    const p = (a) => parseArgs(a);
    assert.deepStrictEqual(p([]).opts, { mode: 'enrich', explicitMode: false, spec: null, upload: false, organizeOnly: false, since: null, yes: false, help: false });
    assert.strictEqual(p(['record']).opts.mode, 'record');
    assert.strictEqual(p(['--since', '1700000000000']).opts.since, 1700000000000);
    assert.strictEqual(p(['--since', 'abc']).ok, false);
    assert.strictEqual(p(['--since']).ok, false);
    assert.strictEqual(p(['enrich', 'a.js']).opts.spec, 'a.js');
    assert.strictEqual(p(['a.js']).opts.mode, 'enrich');
    assert.strictEqual(p(['a.js']).opts.spec, 'a.js', '无子命令的裸 .js 路径 = 对该脚本跑链路');
    assert.strictEqual(p(['CHECK']).opts.mode, 'check', '子命令大小写不敏感');
    assert.strictEqual(p(['record', '--upload']).opts.upload, true);
    assert.strictEqual(p(['--organize-only']).opts.organizeOnly, true, '--organize-only 只用于无子命令模式');
    assert.strictEqual(p(['upload', '--organize-only']).ok, false, 'upload 子命令不接受 --organize-only');
    assert.strictEqual(p(['--upload', '--yes']).opts.yes, true);
    assert.strictEqual(p(['enrich', 'a.js', 'extra']).ok, false, 'enrich 不接受第三个参数');
  });

  test('退出码透传 + 链路中止：enrich 失败 → 非零退出且不再进入上传环节（不再被吞成 0）', { timeout: 120000 }, (t) => {
    const dir = tmpDir(t);
    fs.writeFileSync(path.join(dir, 'rec-20260101-000000.js'), 'this is not javascript {{{\n', 'utf8');
    const r = run([], { env: Object.assign({}, process.env, { [SCRIPT_DIR_ENV]: dir }) });
    assert.notStrictEqual(r.status, 0, `失败必须非零（实际 ${r.status}）\n输出：${(r.stdout + r.stderr).slice(0, 600)}`);
    const out = r.stdout + r.stderr;
    assert.ok(out.includes('enrich 失败'), '报告 enrich 失败及退出码');
    assert.ok(!out.includes('上传预检') && !out.includes('跳过上传预检'), 'enrich 失败后不进入上传环节');
  });

  test('check / upload 子命令：未配置 Windmill 时如实非零退出（不再静默 0）', (t) => {
    if (fs.existsSync(path.join(PROJECT, 'windmill.config.json'))) { t.skip('现场已配置 windmill.config.json'); return; }
    const dir = tmpDir(t);
    const spec = path.join(dir, 'rec-20260101-000000.js');
    fs.writeFileSync(spec, '// empty\n', 'utf8');
    const env = Object.assign({}, process.env, { [SCRIPT_DIR_ENV]: dir });
    const chk = run(['check', spec], { env });
    assert.strictEqual(chk.status, 1);
    assert.ok(chk.stdout.includes('未配置 Windmill'), '如实提示未配置');
    const up = run(['upload', spec], { env });
    assert.strictEqual(up.status, 1);
    assert.ok(up.stdout.includes('未配置 Windmill'));
    const missing = run(['check', path.join(dir, 'nope.js')], { env });
    assert.strictEqual(missing.status, 1);
    assert.ok(missing.stdout.includes('产物不存在'));
  });

  test('isEnriched：manifest 同源且同目录有 DOM 快照才算已整理（上传时据此跳过重复整理）', (t) => {
    const dir = tmpDir(t);
    const { isEnriched } = require(ORCH);
    const spec = path.join(dir, 'rec-20260101-000000.js');
    fs.writeFileSync(spec, 'const x = 1;\n', 'utf8');
    assert.strictEqual(isEnriched(spec), false, '无 manifest → 未整理');
    const sha = crypto.createHash('sha256').update(fs.readFileSync(spec)).digest('hex');
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ version: 1, script: path.basename(spec), scriptSha256: sha.toUpperCase() }), 'utf8');
    assert.strictEqual(isEnriched(spec), false, '有 manifest 但没有 DOM 快照 → 未整理');
    fs.writeFileSync(path.join(dir, 'rec-20260101-000001.dom.json'), '{}', 'utf8');
    assert.strictEqual(isEnriched(spec), true, '三件套同源 → 已整理（hash 大小写不敏感）');
    fs.writeFileSync(spec, 'const x = 2;\n', 'utf8');
    assert.strictEqual(isEnriched(spec), false, '脚本改动后 hash 失配 → 需重新整理');
  });
  test('enrich-gui.js 端到端：有产物时跑通 enrich →（未配置 windmill）提示跳过上传', { timeout: 120000 }, (t) => {
    // 产物目录用测试缝指到临时目录，不污染用户真实的 SCRIPT_DIR
    const dir = tmpDir(t);
    const spec = path.join(dir, 'rec-20260102-120000.js');
    const fixture = path.join(PROJECT, 'test', 'fixture-pages', 'basic-form.html').replace(/\\/g, '/');
    const content = [
      `const { chromium } = require('playwright');`, ``,
      `(async () => {`, `  const browser = await chromium.launch();`,
      `  const context = await browser.newContext();`, `  const page = await context.newPage();`,
      `  await page.goto('file:///${fixture}');`,
      `  await page.getByRole('button', { name: '取消' }).click();`,
      ``, `  // ---------------------`, `  await context.close();`, `  await browser.close();`, `})();`,
    ].join('\n');
    fs.writeFileSync(spec, content, 'utf8');
    const r = run([], { env: Object.assign({}, process.env, { [SCRIPT_DIR_ENV]: dir }) });
    const out = String(r.stdout || '') + String(r.stderr || '');
    assert.strictEqual(r.status, 0, `enrich-gui 退出码 0（实际 ${r.status}）\n输出：${out.slice(0, 600)}`);
    assert.ok(out.includes('enrich 完成'), 'enrich 环节完成');
    assert.ok(out.includes('目标产物：' + spec), '处理的是测试目录里的产物');
    if (!fs.existsSync(path.join(PROJECT, 'windmill.config.json'))) {
      assert.ok(out.includes('跳过上传') || out.includes('未配置 Windmill'), '未配置时提示跳过上传');
    }
  });
});
