'use strict';
/**
 * T-34 · Mac 版兼容 · 平台抽象层单元测试（TDD 红阶段种子）
 *
 * 测试种子 = ADR-002 GWT 1~10（转写为可执行断言；Mac-only 行为按 ADR-002 验证策略做可静态验证的子集，
 * 其余真机行为在《实现偏差报告》与交付说明中显式列为「待真机确认」）。
 *
 * 运行：node mac/test/platform.test.js（Mac 目录自包含，复用包内 node_modules）
 * 平台条件：macOS 专属用例仅 darwin 执行；Windows 上跑跨平台用例 + Mac 用例的静态形态检查。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..', '..');       // playwright-recorder-mvp
const MAC_DIR = path.resolve(__dirname, '..');
const PLATFORM_JS = path.join(MAC_DIR, 'recorder.platform.js');
const START_CMD = path.join(MAC_DIR, '启动录制.command');

let passed = 0, failed = 0;
const failures = [];
function t(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((e) => { failed++; failures.push(name); console.error(`  ✗ ${name}\n      ${e && e.message}`); });
}

(async () => {
  console.log('# T-34 平台抽象层测试（GWT 种子）');
  const plat = require(PLATFORM_JS);
  const IS_DARWIN = process.platform === 'darwin';

  // ---- GWT 1：zip 解压到任意目录，不带多余权限也能识别脚本目录 ----
  await t('GWT1 resolveScriptDir：%USERPROFILE% 模板在 Mac 上落到 ~/Documents/PlaywrightScripts', () => {
    const p = plat.resolveScriptDir('%USERPROFILE%/Documents/PlaywrightScripts');
    assert.strictEqual(p, path.join(os.homedir(), 'Documents', 'PlaywrightScripts'));
  });
  await t('GWT1 resolveScriptDir：macOS 默认模板（无 %USERPROFILE%）直接使用', () => {
    const p = plat.resolveScriptDir('~/Recordings');
    assert.strictEqual(p, '~/Recordings');
  });
  await t('GWT1 resolveScriptDir：反斜杠模板（Windows config.json 迁移）不致路径解析失败', () => {
    const p = plat.resolveScriptDir('C:\\Users\\someone\\Documents');
    assert.ok(typeof p === 'string' && p.length > 0); // Mac 上按字面目录名使用，不 throw
  });

  // ---- GWT 2：双击启动录制.command → 弹出终端窗口，见到录制菜单 ----
  await t('GWT2 启动录制.command：文件存在于 mac/ 目录', () => {
    assert.ok(fs.existsSync(START_CMD), '启动录制.command 未创建');
  });
  await t('GWT2 启动录制.command：shebang 声明可被终端执行（#!/bin/bash 起始）', () => {
    const head = fs.readFileSync(START_CMD, 'utf8').split('\n')[0].trim();
    assert.ok(/^#!\/bin\/(ba)?sh/.test(head), `shebang 异常：${head}`);
  });
  await t('GWT2 启动录制.command：双架构 darwin 节点（arm64 / x64）至少其一被声明', () => {
    const body = fs.readFileSync(START_CMD, 'utf8');
    assert.ok(/runtime\/node-darwin-arm64\/bin\/node|runtime\/node-darwin-x64\/bin\/node/.test(body),
      '未找到 darwin Node 启动引用');
  });

  // ---- GWT 3/4：菜单选择 1 → 打开 Edge 并生成 rec-<时间戳>.js ----
  await t('GWT3/4 录制入口：Mac 侧 record 命令走 msedge 通道（--channel msedge 恒定）', () => {
    assert.deepStrictEqual(plat.codegenArgs('out.js'), [
      'codegen', '--channel', 'msedge', '--target', 'javascript', '-o', 'out.js',
    ]);
  });
  await t('GWT3/4 spawn 选项：windowsHide 仅在 win32 生效（Mac 不携带 Windows 专属选项）', () => {
    const opt = plat.spawnOptions({});
    if (IS_DARWIN) assert.ok(!('windowsHide' in opt), 'darwin 不应携带 windowsHide');
    else assert.strictEqual(opt.windowsHide, true, 'win32 应保留 windowsHide: true');
  });

  // ---- GWT 5：关闭浏览器 → 自动落盘并提示保存位置 ----
  await t('GWT5 产物校验/落盘函数存在：verifyArtifact/saveScript 为函数', () => {
    assert.strictEqual(typeof plat.verifyArtifact, 'function');
    assert.strictEqual(typeof plat.saveScript, 'function');
  });

  // ---- GWT 6：playwright 未装 → 检出并在首次安装时补装 ----
  await t('GWT6 installPlaywright 检测：npm-cli 路径按运行平台 runtime 目录解析', () => {
    const npmPath = plat.npmCliPath();
    const expected = IS_DARWIN
      ? /mac\/runtime\/node-darwin-(arm64|x64)\/lib\/node_modules\/npm\/bin\/npm-cli\.js$/
      : /runtime\\npm\\bin\\npm-cli\.js$/;
    assert.ok(expected.test(npmPath), `npm-cli 路径异常：${npmPath}`);
  });

  // ---- GWT 7：Mac 用系统 Node 启动 → 明确报错 + 指引（ADR-002 决策 D4）----
  await t('GWT7 bundledNodeGuard：路径不含 darwin runtime 时给出明确错误与指引', () => {
    // 模拟包根目录：mac/runtime/node-darwin-<arch>/bin/node 为合法路径
    const fakeDir = path.join(os.tmpdir(), 'fake-launch-' + Date.now());
    fs.mkdirSync(path.join(fakeDir, 'mac', 'runtime', 'node-darwin-arm64', 'bin'), { recursive: true });
    const fakeNode = path.join(fakeDir, 'mac', 'runtime', 'node-darwin-arm64', 'bin', 'node');
    fs.writeFileSync(fakeNode, '');
    // 模拟「用系统 Node（非包内 darwin runtime）启动」：以不存在 runtime 的目录验证守卫
    const emptyDir = path.join(os.tmpdir(), 'fake-sys-' + Date.now());
    fs.mkdirSync(emptyDir, { recursive: true });
    const err = plat.bundledNodeGuard('/usr/local/bin/node', emptyDir);
    assert.ok(err instanceof Error && /runtime/.test(err.message), '守卫未返回带 runtime 指引的 Error');
    assert.ok(/启动录制\.command/.test(err.message), '指引须指向 启动录制.command');
    assert.strictEqual(plat.bundledNodeGuard(fakeNode, fakeDir), null, '包内 runtime 存在时应放行');
  });

  // ---- GWT 8：不误伤日常 Edge（身份核验逻辑）----
  await t('GWT8 codegen 身份核验：非本工具 codegen 命令行的进程不予硬杀', () => {
    assert.strictEqual(plat.verifyCodegenCommandLine('/usr/local/bin/node foo.js'), false);
    assert.strictEqual(plat.verifyCodegenCommandLine('node cli.js codegen'), true);
  });

  // ---- GWT 9：Edge 缺失 → 降级链 ----
  await t('GWT9 edgeAvailable：candidates 均为 /Applications 优先的 Mac 口径（darwin）', () => {
    const c = plat.edgeCandidatePaths();
    if (IS_DARWIN) {
      assert.ok(c.some((p) => p.startsWith('/Applications/Microsoft Edge.app')), 'darwin 候选应含 /Applications');
    } else {
      assert.ok(Array.isArray(c) && c.length >= 3, 'win32 口径应保留 3 个候选');
    }
  });

  // ---- GWT 10：残留 pid 不误杀 ----
  await t('GWT10 pid 文件键名与 Windows 一致（playwright-recorder.codegen.pid）', () => {
    assert.strictEqual(path.basename(plat.CG_PID_FILE), 'playwright-recorder.codegen.pid');
  });

  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  if (failed) { failures.forEach((f) => console.error('  失败：' + f)); process.exit(1); }
})().catch((e) => { console.error(e); process.exit(1); });
