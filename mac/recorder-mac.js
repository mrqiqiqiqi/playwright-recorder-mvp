'use strict';
/**
 * mac/recorder-mac.js — macOS 录制入口（与 recorder.js 同一套 --gui 输出协议）
 *
 * recorder.js（Windows 版，零改动）的「停止并保存」「自检」「脚本目录解析」是 Windows 专属实现，且顶层立即执行、
 * 无模块导出，无法在 macOS 上复用。本文件按它的行为逐项对齐，供两处调用：
 *   - gui/server.js（录制器界面）：自检 / 录制 / 停止并保存
 *   - enrich-gui.js record（命令行）：录制 → 整理 → 上传
 * 输出协议与 recorder.js 一致：--gui 模式每行以「[status] 」开头；录制没录到内容也返回 0，
 * 由调用方按「本次有没有新产物」判定（与 Windows 版相同）。
 *
 * 用法：node mac/recorder-mac.js --gui <check|record|stop>
 *      node mac/recorder-mac.js --cli <check|record|stop>   （同上，但不带 [status] 前缀，便于手工排查）
 *
 * 与 Windows 版的平台差异：
 *   - 停止并保存：Windows 是关窗口 + taskkill 兜底；这里是给 codegen 进程发 SIGTERM——Playwright 自带的信号
 *     处理器会走「关闭浏览器 → 落盘 → 退出」的正常路径，不枚举窗口，也不需要系统授权；超时才 SIGKILL 兜底。
 *   - 浏览器通道：Edge → Chrome → chromium（需联网下载）。
 *   - 产物校验：codegen 异常退出时，不把它的报错输出当成脚本保存。
 *   [待真机确认] 以上 macOS 行为在 Windows 开发机上只能做静态与 win32 分支验证，首次在 Mac 上运行时请逐项确认。
 */

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const PROJECT_DIR = path.resolve(__dirname, '..');
const plat = require('./recorder.platform.js');
const PREFIXED = process.argv.includes('--gui');
const TARGET = 'javascript'; // Node.js library（Test Runner 才是 playwright-test）
const LAUNCH_FAIL_WINDOW_MS = 30000; // 启动后这么快就退出且没有产物，视为「浏览器通道不可用」

function logStatus(msg) {
  console.log((PREFIXED ? '[status] ' : '') + msg);
}

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'config.json'), 'utf8').replace(/^\s*\/\/.*$/gm, ''));
  } catch {
    return {};
  }
}
const cfg = loadConfig();

// 包内 Node 守卫：系统 Node 误用 → 明确报错退出（.app 内由原生壳设置 RECORDER_BUNDLED_NODE 放行）
const guardErr = plat.bundledNodeGuard(process.execPath, PROJECT_DIR);
if (guardErr) {
  console.error(`[env] ${guardErr.message}`);
  process.exit(1);
}

function playwrightCli() {
  return path.join(PROJECT_DIR, 'node_modules', 'playwright', 'cli.js');
}

function targetScriptFile() {
  const dir = plat.resolveScriptDir(cfg.SCRIPT_DIR);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `rec-${plat.timestampName()}.js`);
}

function writeCodegenPid(pid) {
  try { fs.writeFileSync(plat.CG_PID_FILE, String(pid), 'utf8'); } catch { /* 尽力而为 */ }
}
function clearCodegenPid() {
  try { fs.unlinkSync(plat.CG_PID_FILE); } catch { /* 已不存在 */ }
}
function codegenAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return false;
  }
}

// 浏览器通道降级链：系统 Edge → 系统 Chrome（都零下载）→ Playwright 自带 chromium（需先下载）
function browserCandidates() {
  const list = [];
  if (plat.edgeAvailable()[0]) list.push('msedge');
  if (plat.chromeAvailable()[0]) list.push('chrome');
  list.push('chromium');
  return list;
}

function launchCodegen(outputFile, channel) {
  const cli = playwrightCli();
  if (!fs.existsSync(cli)) {
    throw new Error('playwright 未安装：程序目录不完整，请重新安装。');
  }
  // TEST_INSPECTOR_LANGUAGE 的优先级高于 --target：清掉，保证 -o 产物恒为 Node.js library
  const childEnv = Object.assign({}, process.env);
  delete childEnv.TEST_INSPECTOR_LANGUAGE;

  const child = spawn(process.execPath, [cli, 'codegen', '--channel', channel, '--target', TARGET, '-o', outputFile],
    plat.spawnOptions({ env: childEnv }));
  let collected = '';
  child.stdout.on('data', (c) => { collected += c.toString(); });
  child.stderr.on('data', (c) => { collected += c.toString(); });
  return { child, captured: () => collected };
}

// 跑一次 codegen 直到退出。返回 { ok } / { ok:false, launchError }（浏览器通道不可用等启动期失败）
async function runCodegen(file, channel) {
  const { child, captured } = launchCodegen(file, channel);
  writeCodegenPid(child.pid);
  const t0 = Date.now();
  const code = await new Promise((resolve, reject) => {
    child.on('error', (err) => { clearCodegenPid(); reject(err); });
    child.on('exit', (c) => { clearCodegenPid(); resolve(c); });
  });
  if (plat.verifyArtifact(file)) return { ok: true };
  // stdout 兜底：仅当输出确实像生成的脚本代码时才落盘（报错文本不能当脚本）
  const text = captured().trim();
  const looksLikeCode = /(^|\n)\s*(import |const |async |page\.|await )/.test(text) && !/\bError\b/.test(text.slice(0, 200));
  if (text && looksLikeCode) {
    fs.writeFileSync(file, text, 'utf8');
    return { ok: true };
  }
  if (code !== 0 && Date.now() - t0 < LAUNCH_FAIL_WINDOW_MS && text) {
    return { ok: false, launchError: text.slice(-400) };
  }
  return { ok: false };
}

async function recordFlow() {
  const channels = browserCandidates();
  let file = targetScriptFile();
  for (let i = 0; i < channels.length; i++) {
    logStatus('正在录制…在弹出的浏览器中正常操作；完成后点「停止并保存」，或直接关闭浏览器与 Playwright Inspector 窗口。');
    let r;
    try {
      r = await runCodegen(file, channels[i]);
    } catch (err) {
      r = { ok: false, launchError: String((err && err.message) || err) };
    }
    if (r.ok) {
      logStatus(`已保存：${path.basename(file)}`);
      logStatus(`位置：${file}`);
      return { ok: true, file };
    }
    try { fs.unlinkSync(file); } catch { /* 本就没生成 */ }
    if (r.launchError && i < channels.length - 1) {
      if (channels[i + 1] === 'chromium') installChromium();
      logStatus(`浏览器通道 ${channels[i]} 不可用，改用 ${channels[i + 1]} 重新开始录制…`);
      file = targetScriptFile();
      continue;
    }
    if (r.launchError) {
      logStatus(`录制失败：无法启动录制浏览器。${r.launchError}`);
      logStatus('请联系管理员。');
      return { ok: false, launchFailed: true };
    }
    logStatus('本次未生成脚本内容（未录制任何操作或窗口被强关），未保存文件。');
    return { ok: false };
  }
  return { ok: false };
}

// 降级：安装 chromium（约需下载，若已装则秒过）
function installChromium() {
  logStatus('Edge / Chrome 均不可用，降级安装 chromium（需联网，若已装则很快）…');
  const r = spawnSync(process.execPath, [playwrightCli(), 'install', 'chromium'], { stdio: PREFIXED ? 'pipe' : 'inherit' });
  if (r.status !== 0) logStatus('chromium 安装未成功，仍会尝试启动。');
  logStatus('继续启动录制…');
}

// 「停止并保存」：给 codegen 进程发 SIGTERM（身份核验前置，防 pid 复用误杀）。
// Playwright 的信号处理器会优雅关闭浏览器 → 被录 context 最后一页关闭 → codegen 自然退出并落盘。
function stopRunningRecord() {
  let cgPid = null;
  try { cgPid = parseInt(fs.readFileSync(plat.CG_PID_FILE, 'utf8').trim(), 10); } catch { /* 无 pid 文件 → 无录制进行中 */ }

  if (!cgPid || !codegenAlive(cgPid)) {
    logStatus('当前没有进行中的录制。');
    clearCodegenPid();
    return;
  }
  if (!plat.verifyCodegenProcess(cgPid)) {
    clearCodegenPid();
    logStatus(`pid ${cgPid} 身份核验不通过（非本工具 codegen 进程，可能 pid 已被系统复用），未做处理。若录制没有结束，请手动关闭录制浏览器窗口。`);
    return;
  }
  try {
    process.kill(cgPid, 'SIGTERM');
  } catch (err) {
    logStatus(`发送停止指令失败：${err.message}。请手动关闭录制浏览器窗口。`);
    return;
  }
  logStatus('已发送停止指令，录制即将结束并自动保存，请稍候…');

  const t0 = Date.now();
  const poll = setInterval(() => {
    if (!codegenAlive(cgPid)) {
      clearInterval(poll);
      return;
    }
    if (Date.now() - t0 > plat.STAGE_TIMEOUT_MS) {
      clearInterval(poll);
      logStatus(plat.forceKillCodegenTree(cgPid));
    }
  }, 500);
}

// ---------- 自检 ----------

async function installPlaywright() {
  logStatus('playwright 缺失，正在用包内 Node 在线补装（约 1~2 分钟）…');
  await new Promise((resolve) => {
    const child = spawn(process.execPath, [plat.npmCliPath(PROJECT_DIR), 'install', '--no-audit', '--no-fund', '--loglevel=error'], {
      cwd: PROJECT_DIR, stdio: ['ignore', 'pipe', 'pipe'], env: Object.assign({}, process.env),
    });
    child.stdout.on('data', () => {});
    child.stderr.on('data', () => {});
    child.on('error', () => resolve());
    child.on('exit', () => resolve());
  });
  return fs.existsSync(playwrightCli());
}

async function selfCheck() {
  logStatus(`自检 1/3 · 便携 Node：✓ Node v${process.versions.node}`);
  let pwOk = fs.existsSync(playwrightCli());
  if (!pwOk) {
    logStatus('自检 2/3 · playwright：缺失，自动补装中…');
    pwOk = await installPlaywright();
  }
  logStatus(pwOk
    ? '自检 2/3 · playwright：✓ 已就绪'
    : '自检 2/3 · playwright：✗ 补装失败，请检查网络后重开程序（会再次尝试补装）');

  const [edgeOk, edgeMsg] = plat.edgeAvailable();
  const [chromeOk, chromeMsg] = plat.chromeAvailable();
  logStatus(edgeOk ? `自检 3/3 · 浏览器：✓ ${edgeMsg}`
    : chromeOk ? `自检 3/3 · 浏览器：✓ ${chromeMsg}`
      : '自检 3/3 · 浏览器：⚠ 未检测到 Edge / Chrome，首次录制时会自动下载 chromium（需联网）');

  logStatus(pwOk ? '自检完成：可以开始录制。' : '自检完成：playwright 异常，请先处理后再录制。');
  return pwOk ? 0 : 1;
}

async function main() {
  if (Number(process.versions.node.split('.')[0]) < 18) {
    console.error(`[env] Node 版本过低：v${process.versions.node}，需要 18+。请用包内 Node 启动。`);
    return 1;
  }
  const flag = process.argv.includes('--gui') ? '--gui' : (process.argv.includes('--cli') ? '--cli' : null);
  if (!flag) {
    console.log('用法：node mac/recorder-mac.js --gui <check|record|stop>');
    return 2;
  }
  const cmd = process.argv[process.argv.indexOf(flag) + 1];
  if (cmd === 'check') return selfCheck();
  if (cmd === 'record') {
    const r = await recordFlow();
    // 没录到内容也返回 0：由调用方按「本次有没有新产物」判定（与 Windows 版一致）；浏览器根本起不来才返回 1
    return r && r.launchFailed ? 1 : 0;
  }
  if (cmd === 'stop') {
    stopRunningRecord();
    return 0;
  }
  console.log(`未知指令：${cmd}（可用：check | record | stop）`);
  return 2;
}

main().then((code) => { process.exitCode = code; }, (e) => { console.error(e); process.exitCode = 1; });
