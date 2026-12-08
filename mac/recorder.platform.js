'use strict';
/**
 * T-34 · Mac 版平台抽象层（ADR-002 决策 D5）
 *
 * 目的：把 recorder.js 中 Windows 专属逻辑抽为可注入的平台实现。recorder.platform.js 依
 * process.platform 返回「win32 / darwin」两套实现之一；上层核心流程（录制 → 落盘 → 上传）
 * 只依赖这里导出的接口，两平台共用同一份代码库（ADR-002「单仓库复用核心」结论）。
 *
 * 复用边界（ADR-002 交接）：
 *   - 直接复用：recorder.js 核心流程、node_modules（纯 JS）、npm install 流程、config.json
 *   - darwin 替代实现：shell 桥（ps/pgrep/osascript）、Edge 探测（/Applications）、
 *     darwin Node 运行时（runtime/node-darwin-<arch>/bin/node，mac/ 下放启动脚本）
 *
 * 「待真机确认」标记：凡标注 [待真机确认] 的行为，均未在 macOS 上验证（开发机为 Windows），
 * 只保证静态/单元可验证的部分；真机清单见 mac/交付说明.md。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const IS_DARWIN = process.platform === 'darwin';
const STAGE_TIMEOUT_MS = 15000; // 优雅关闭后等待 codegen 自然退出的观察上限（与 Windows 版 recorder.js 一致）

// ---------- GWT 1 · 脚本目录解析（跨平台化 resolveScriptDir，recorder.js L40-46 对应） ----------
function resolveScriptDir(dirTemplate) {
  if (!dirTemplate) return path.join(os.homedir(), 'Documents', 'PlaywrightScripts');
  if (dirTemplate.includes('%USERPROFILE%')) {
    // darwin 上 config.json 沿用 Windows 模板时，%USERPROFILE% 视为家目录占位（ADR-002 决策 D4 同思路）
    // darwin 上反斜杠不是目录分隔符（照搬 Windows 模板会建出名字里带 "\" 的目录），先统一成正斜杠；
    // 口径与 enrich-gui.js 的 resolveScriptDir 一致，录制产物与编排器才落在同一个目录
    return path.normalize(dirTemplate.replace(/%USERPROFILE%/i, os.homedir()).replace(/\\/g, '/'));
  }
  return dirTemplate;
}

// ---------- GWT 3/4 · codegen 启动参数（recorder.js L128-135 对应，参数跨平台恒定） ----------
function codegenArgs(outputFile) {
  return ['codegen', '--channel', 'msedge', '--target', 'javascript', '-o', outputFile];
}

// spawn 选项：win32 保留 Windows 专属选项；darwin 不携带（GWT 3 静态断言）
function spawnOptions(extra) {
  const base = Object.assign({ env: process.env, stdio: ['ignore', 'pipe', 'pipe'], detached: false }, extra || {});
  if (!IS_DARWIN) base.windowsHide = true;
  return base;
}

// ---------- GWT 5 · 产物校验/落盘（与 recorder.js 同名函数行为一致，供 Mac 入口复用） ----------
function verifyArtifact(file) {
  try { return fs.statSync(file).size > 0; } catch { return false; }
}

function timestampName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function saveScript(code, scriptDir) {
  const dir = resolveScriptDir(scriptDir);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rec-${timestampName()}.js`);
  fs.writeFileSync(file, code, 'utf8');
  return file;
}

// ---------- GWT 6 · 包内 npm 路径（recorder.js L368-384 对应） ----------
// win32：runtime\npm\bin\npm-cli.js（现状）；darwin：mac/runtime/node-darwin-<arch>/lib/node_modules/npm/bin/npm-cli.js
// darwin 运行时收拢在 mac/runtime/（T-34 产物全部落在 mac/ 独立子目录）
// [待真机确认] darwin 目录结构按 Node 官方 tar.xz 布局推导，真机需核对 npm-cli.js 相对路径
function darwinArch() {
  return process.arch === 'arm64' ? 'arm64' : 'x64';
}

function npmCliPath(projectDir) {
  if (IS_DARWIN) {
    return path.join(projectDir || path.resolve(__dirname, '..'), 'mac', 'runtime', `node-darwin-${darwinArch()}`, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  }
  return path.join(projectDir || path.resolve(__dirname, '..'), 'runtime', 'npm', 'bin', 'npm-cli.js');
}

// ---------- GWT 7 · 包内 Node 守卫（ADR-002 决策 D4：Mac 上误用系统 Node 时的明确指引） ----------
// 检查给定的 node 可执行文件路径是否位于包内 runtime；否则返回带指引的 Error（由入口打印后退出）。
// 路径参数可注入：darwin 上传 process.execPath，测试在任意平台传模拟路径验证判定逻辑。
function bundledNodeGuard(nodePath, projectDir) {
  // .app 内的包内 Node 位于 Resources/node/bin，不属于下方的开发目录约定：由原生壳设置该变量放行
  if (process.env.RECORDER_BUNDLED_NODE === '1') return null;
  const root = projectDir || path.resolve(__dirname, '..', '..');
  const expected = [path.join(root, 'mac', 'runtime', 'node-darwin-arm64', 'bin'),
                    path.join(root, 'mac', 'runtime', 'node-darwin-x64', 'bin'),
                    path.join(root, 'runtime')]; // win32 现状：runtime\node.exe
  const p = String(nodePath || process.execPath);
  if (expected.some((dir) => p.startsWith(dir))) return null;
  return new Error(
    '未使用包内 darwin Node：请双击「启动录制.command」启动（它会自动选择 mac/runtime/node-darwin-' + darwinArch() + '/bin/node），' +
    '不要用系统 PATH 里的 Node 直接运行本工具。'
  );
}

// ---------- GWT 8 · codegen 身份核验（recorder.js L276-290 对应，防 pid 复用误杀） ----------
// 跨平台同构的核验输入是「命令行字符串」：须为 node 进程且命令行含 cli.js + codegen
function verifyCodegenCommandLine(commandLine) {
  if (!commandLine) return false;
  const cl = String(commandLine);
  return /cli\.js/.test(cl) && /codegen/.test(cl);
}

// win32 实现：WMI 查询（沿用 recorder.js 逻辑）；darwin 实现：ps -o command= -p <pid>
function verifyCodegenProcess(pid) {
  if (IS_DARWIN) {
    let cmd = '';
    try {
      cmd = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }).toString().trim();
    } catch { return false; } // 查询失败 → 身份不明 → 不硬杀（与 Windows 同口径）
    return verifyCodegenCommandLine(cmd);
  }
  const psScript =
    "$cg = [int]'" + String(pid) + "'; " +
    "$p = Get-CimInstance Win32_Process -Filter \"ProcessId=$cg\" -ErrorAction SilentlyContinue; " +
    "if ($p -and $p.Name -eq 'node.exe' -and $p.CommandLine -match 'cli\\.js' -and $p.CommandLine -match 'codegen') { Write-Output 'ok' } else { Write-Output 'mismatch' }";
  try {
    return execFileSync('powershell.exe', ['-NoProfile', '-Command', psScript],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }).toString().trim() === 'ok';
  } catch { return false; }
}

// ---------- GWT 8/10 · 被录 Edge 识别与优雅关闭（recorder.js L224-262 对应） ----------
// 身份口径（两平台一致，绝不按进程名通杀）：父进程 = 本次 codegen pid 的浏览器进程。
// darwin 实现用 ps -o ppid= -o comm= 枚举；[待真机确认] Microsoft Edge 主进程 comm 输出形态（截断/全路径）
function findRecordedEdgePids(cgPid) {
  if (IS_DARWIN) {
    try {
      const out = execFileSync('ps', ['-axo', 'ppid=,comm=,pid='], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }).toString();
      const pids = [];
      for (const line of out.split('\n')) {
        const m = line.trim().match(/^(\d+)\s+(.+?)\s+(\d+)$/);
        if (!m) continue;
        const [, ppid, comm, pid] = m;
        if (Number(ppid) !== Number(cgPid)) continue;
        if (/Microsoft Edge$/.test(comm) || /Google Chrome$/.test(comm) || /Chromium$/.test(comm)) pids.push(pid);
      }
      return pids.join(' ');
    } catch { return ''; }
  }
  const psScript =
    "$cg = [int]'" + String(cgPid) + "'; " +
    "$ps = @(Get-CimInstance Win32_Process | Where-Object { $_.ParentProcessId -eq $cg -and ($_.Name -eq 'msedge.exe' -or $_.Name -eq 'chrome.exe') }); " +
    "$ids = @(); foreach ($p in $ps) { $ids += $p.ProcessId }; " +
    "$wins = @(); foreach ($i in $ids) { $w = Get-Process -Id $i -ErrorAction SilentlyContinue; if ($w -and $w.MainWindowTitle) { $wins += $i } }; " +
    "Write-Output ($wins -join ' ')";
  return execFileSync('powershell.exe', ['-NoProfile', '-Command', psScript],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }).toString().trim();
}

// 优雅关闭：win32 = CloseMainWindow；darwin = 向浏览器主进程发 SIGTERM（Chromium 收到后走正常退出流程）。
// 不用 osascript / System Events：那会触发 macOS 的自动化授权弹窗。
// 注：录制器「停止并保存」的主路径是给 codegen 进程发 SIGTERM（见 recorder-mac.js），本函数仅作兜底。
// [待真机确认] darwin 下 SIGTERM 对被录浏览器的实际效果
function gracefullyCloseEdges(pids) {
  const pidList = (String(pids).match(/\d+/g) || []);
  if (!pidList.length) return false;
  if (IS_DARWIN) {
    let closed = 0;
    for (const pid of pidList) {
      try {
        process.kill(Number(pid), 'SIGTERM');
        closed++;
      } catch { /* 单个失败不中断，尽力而为 */ }
    }
    return closed > 0;
  }
  const joined = pidList.join(',');
  const psScript =
    "$pids = '" + joined + "'.Split(',') | ForEach-Object { [int]$_ }; " +
    "$closed = 0; foreach ($p in $pids) { $proc = Get-Process -Id $p -ErrorAction SilentlyContinue; if ($proc -and $proc.MainWindowTitle) { if ($proc.CloseMainWindow()) { $closed++ } } else { $closed++ } }; " +
    "Write-Output $closed";
  try {
    const closed = execFileSync('powershell.exe', ['-NoProfile', '-Command', psScript],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }).toString().trim();
    return parseInt(closed, 10) > 0;
  } catch {
    return false;
  }
}

// 强杀兜底：win32 = taskkill /T /F；darwin = 只杀已核验身份的 codegen 进程本身，再杀它拉起的浏览器进程组
// （Playwright 在非 Windows 平台以 detached 启动浏览器，浏览器自成进程组，kill(-pid) 只影响那一棵树）。
// 绝不按 codegen 的进程组杀：codegen 与录制器同组，那样会把录制器自己一起杀掉。
// [待真机确认] darwin 下浏览器进程组边界与 kill(-pid) 的实际覆盖范围
function forceKillCodegenTree(pid) {
  if (!verifyCodegenProcess(pid)) {
    return `【兜底跳过】pid ${pid} 身份核验不通过（非本工具 codegen 进程，可能 pid 已被系统复用），为避免误杀已跳过硬杀，请手动关闭录制浏览器窗口。`;
  }
  if (IS_DARWIN) {
    const killed = [];
    try {
      process.kill(Number(pid), 'SIGKILL');
      killed.push(String(pid));
    } catch { /* 已自行退出 */ }
    for (const bpid of findRecordedEdgePids(pid).split(' ').filter(Boolean)) {
      try { process.kill(-Number(bpid), 'SIGKILL'); killed.push(bpid); } // 浏览器进程组
      catch {
        try { process.kill(Number(bpid), 'SIGKILL'); killed.push(bpid); } catch { /* 已退出 */ }
      }
    }
    if (!killed.length) return `硬杀兜底执行失败（可能已自行退出）：pid ${pid}`;
    return `【兜底】超过 ${Math.round(STAGE_TIMEOUT_MS / 1000)} 秒仍未见自然退出，已强制结束录制进程（pid ${pid}），最后约 0.25 秒的操作可能丢失。`;
  }
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } catch (err) {
    return `硬杀兜底执行失败（可能已自行退出）：${err.message}`;
  }
  return `【兜底】已硬杀 codegen 进程树（pid ${pid}），最后约 0.25 秒的操作可能丢失。`;
}

// ---------- GWT 9 · Edge 探测（recorder.js L347-365 对应） ----------
function edgeCandidatePaths() {
  if (IS_DARWIN) {
    return [
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      path.join(os.homedir(), 'Applications', 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'),
    ];
  }
  return [
    path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env['ProgramFiles'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env['LOCALAPPDATA'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ];
}

function edgeAvailable() {
  if (IS_DARWIN) {
    const hit = edgeCandidatePaths().find((c) => fs.existsSync(c));
    if (hit) return [true, `系统 Edge 可用（${hit}）`];
    return [false, '未检测到系统 Edge（/Applications），录制时会自动降级安装 chromium（需联网）'];
  }
  const hit = edgeCandidatePaths().find((c) => c && fs.existsSync(c));
  if (hit) return [true, `系统 Edge 可用（${hit}）`];
  try {
    const reg = execFileSync('powershell.exe', ['-NoProfile', '-Command',
      '(Get-ItemProperty "HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe" -ErrorAction SilentlyContinue).' +
      'Path; (Get-ItemProperty "HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe" -ErrorAction SilentlyContinue).Path'],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
    const lines = reg.split('\n').map((s) => s.trim()).filter((s) => s.length);
    if (lines.length) return [true, `系统 Edge 可用（${lines[0]}）`];
  } catch { /* 走默认不可用文案 */ }
  return [false, '未检测到系统 Edge，录制时会自动降级安装 chromium（需联网）'];
}

// Chrome 探测（Edge 之后的次选通道：同样是系统已装浏览器，零下载）
function chromeCandidatePaths() {
  if (IS_DARWIN) {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      path.join(os.homedir(), 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
    ];
  }
  return [
    path.join(process.env['ProgramFiles'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['LOCALAPPDATA'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];
}

function chromeAvailable() {
  const hit = chromeCandidatePaths().find((c) => c && fs.existsSync(c));
  return hit ? [true, `Google Chrome 可用（${hit}）`] : [false, '未检测到 Google Chrome'];
}

// ---------- GWT 10 · pid 文件（与 Windows 同名同生命周期：spawn 写 / exit 清） ----------
// darwin：放到用户临时目录——.app 装在 /Applications 时程序目录可能不可写
const CG_PID_FILE = process.platform === 'darwin'
  ? path.join(os.tmpdir(), 'playwright-recorder.codegen.pid')
  : path.join(path.resolve(__dirname, '..'), 'playwright-recorder.codegen.pid');

module.exports = {
  IS_DARWIN,
  resolveScriptDir,
  codegenArgs,
  spawnOptions,
  verifyArtifact,
  saveScript,
  timestampName,
  npmCliPath,
  darwinArch,
  bundledNodeGuard,
  verifyCodegenCommandLine,
  verifyCodegenProcess,
  findRecordedEdgePids,
  gracefullyCloseEdges,
  forceKillCodegenTree,
  edgeCandidatePaths,
  edgeAvailable,
  chromeCandidatePaths,
  chromeAvailable,
  CG_PID_FILE,
  STAGE_TIMEOUT_MS,
};
