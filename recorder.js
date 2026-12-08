/**
 * Playwright codegen Windows 客户端 MVP（录制 → 落盘 → 上传）
 * T-24 · Node 单文件 + 命令行菜单薄壳
 * T-26 · 新增 GUI 模式：--gui <record|stop|upload>，由 WinForms 薄壳（Playwright 录制器.exe）逐条调用
 * T-27 · 零环境开箱即用：随包携带 runtime\node.exe 便携 Node + 预装 node_modules，不依赖系统 PATH/Node；
 *         新增 --gui check 启动自检（便携 Node / playwright / Edge 通道），缺 playwright 在线补装，缺 Edge 降级装 chromium
 * T-28 · 「停止并保存」修复：优雅关闭【被录制的浏览器窗口】（按 codegen pid 认树，绝不误伤用户日常 Edge），
 *         codegen 自然退出触发 -o 落盘；15 秒未见退出才硬杀兜底（兜底时如实提示）
 *
 * 运行时策略（ADR 决策）：优先 --channel msedge 零下载开录 → 降级 npx playwright install chromium → 再失败报错
 * 注意：本进程始终由包内 runtime\node.exe（Node 18+）启动，process.execPath 即便携 node，子进程全部跟随。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execSync, execFileSync } = require('child_process');

const PROJECT_DIR = __dirname;
const CONFIG_PATH = path.join(PROJECT_DIR, 'config.json');

// ---------- 输出通道 ----------
// GUI 模式：状态行加 '[status] ' 前缀回传，WinForms 薄壳剥掉前缀后显示在状态区
// CLI 模式：原样打印到控制台（旧入口 启动.bat 保留调试用）
const IS_GUI = process.argv.includes('--gui');
function logStatus(msg) {
  if (IS_GUI) console.log('[status] ' + msg);
  else console.log(msg);
}

// ---------- 配置 ----------
function loadConfig() {
  let raw = fs.readFileSync(CONFIG_PATH, 'utf8');
  // 去掉 // 注释行，兼容手改
  raw = raw.replace(/^\s*\/\/.*$/gm, '');
  return JSON.parse(raw);
}

function resolveScriptDir(dirTemplate) {
  if (!dirTemplate) return path.join(os.homedir(), 'Documents', 'PlaywrightScripts');
  if (dirTemplate.includes('%USERPROFILE%')) {
    return dirTemplate.replace(/%USERPROFILE%/i, os.homedir());
  }
  return dirTemplate;
}

// ---------- 脚本落盘 ----------
function timestampName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function saveScript(code) {
  const dir = resolveScriptDir(cfg.SCRIPT_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rec-${timestampName()}.js`);
  fs.writeFileSync(file, code, 'utf8');
  return file;
}

// ---------- 上传（失败提示不阻塞）----------
async function uploadScript(file) {
  const endpoint = cfg.UPLOAD_ENDPOINT;
  const scriptName = path.basename(file);
  const content = fs.readFileSync(file, 'utf8');
  const recordedAt = new Date().toISOString();
  const operatorId = cfg.OPERATOR_ID || 'unknown';

  if (!endpoint) {
    logStatus(`未配置端点，仅本地保存：${file}`);
    return;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.UPLOAD_TIMEOUT_MS || 30000);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        script_name: scriptName,
        script_content: content,
        recorded_at: recordedAt,
        operator_id: operatorId,
      }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    logStatus(`上传成功 → ${endpoint}（${scriptName}）`);
  } catch (err) {
    logStatus(`上传失败（不阻塞本地保存）：${err.message}`);
    logStatus(`可稍后手动上传：${file}`);
  } finally {
    clearTimeout(timer);
  }
}

// ---------- 录制核心 ----------
const WIN_FLAGS = 'CreateNoWindow';
const STAGE_TIMEOUT_MS = 15000; // T-28：优雅关闭后等待 codegen 自然退出的观察上限，超时才走硬杀兜底

function targetScriptFile() {
  const dir = resolveScriptDir(cfg.SCRIPT_DIR);
  fs.mkdirSync(dir, { recursive: true });
  // 产物为 Node.js library 脚本（非测试用例），故用 .js 而非 .spec.js（.spec 是 Test Runner 的测试文件约定）
  return path.join(dir, `rec-${timestampName()}.js`);
}

function launchCodegen(outputFile) {
  // 复用本进程（playwright 库）的 node_modules，避免全局 npx
  const cli = path.join(PROJECT_DIR, 'node_modules', 'playwright', 'cli.js');
  if (!fs.existsSync(cli)) {
    throw new Error('playwright 未安装：请先运行首次安装（install.bat 或 npm install）');
  }

  // 优先 msedge 通道（零下载）；-o 由 codegen 把生成脚本写入目标文件
  // --target 取值必须是 Playwright 合法语言 id：Node.js library = javascript（Test Runner = playwright-test）
  // 注意 'js' 不是合法值：codegen 不报错，但会静默不落盘（无生成器匹配该 id，-o 文件永不写出）
  const CODEGEN_TARGET = 'javascript';

  // Playwright 中环境变量 TEST_INSPECTOR_LANGUAGE 的优先级高于 --target，
  // 若机器上设了它，-o 产物会被静默改成别的语言；这里清掉以保证产物恒为 Node.js library
  const childEnv = Object.assign({}, process.env);
  delete childEnv.TEST_INSPECTOR_LANGUAGE;

  const child = spawn(process.execPath, [
    cli, 'codegen',
    '--channel', 'msedge',
    '--target', CODEGEN_TARGET,
    '-o', outputFile,
  ], {
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: false,
    windowsHide: true, // T-26：子进程不弹控制台窗口（GUI 零黑窗口）
  });

  let collected = '';
  // GUI 模式下 codegen 的控制台噪音（进度条/转义字符）不进状态区，仅留作兜底校验用
  child.stdout.on('data', (c) => { collected += c.toString(); if (!IS_GUI) process.stdout.write(c); });
  child.stderr.on('data', (c) => { collected += c.toString(); if (!IS_GUI) process.stderr.write(c); });
  return { child, captured: () => collected };
}

// 录制流程：启动 → 等退出 → 校验产物（-o 文件优先，stdout 兜底）→ 落盘 → 上传
async function recordFlow() {
  const file = targetScriptFile();
  const { child, captured } = launchCodegen(file);
  writeCodegenPid(child.pid); // T-28：登记 codegen pid，「停止并保存」（另一个进程）按它认被录 Edge 进程树
  logStatus('正在录制…在弹出的浏览器中正常操作；完成后点「停止并保存」，或直接关闭浏览器与 Playwright Inspector 窗口。');

  await new Promise((resolve, reject) => {
    child.on('error', (err) => { clearCodegenPid(); reject(err); });
    child.on('exit', (code) => { clearCodegenPid(); resolve(code); });
  });

  // -o 文件为权威产物；若为空（未录任何操作/异常退出）再看 stdout 兜底
  let ok = false;
  try { ok = fs.statSync(file).size > 0; } catch { ok = false; }
  if (!ok) {
    const text = captured().trim();
    if (text) { fs.writeFileSync(file, text, 'utf8'); ok = true; }
  }
  if (!ok) {
    logStatus('本次未生成脚本内容（未录制任何操作或窗口被强关），未保存文件。');
    try { fs.unlinkSync(file); } catch {}
    return null;
  }
  logStatus(`已保存：${path.basename(file)}`);
  logStatus(`位置：${file}`);
  await uploadScript(file);
  return file;
}

// 降级：安装 chromium（约需下载，若已装则秒过）
function installChromium() {
  const cli = path.join(PROJECT_DIR, 'node_modules', 'playwright', 'cli.js');
  logStatus('Edge 通道失败，降级安装 chromium（需联网，若已装则很快）…');
  execSync(`"${process.execPath}" "${cli}" install chromium`, {
    stdio: IS_GUI ? 'pipe' : 'inherit',
    windowsHide: true,
  });
  logStatus('chromium 就绪，重新开始录制…');
}

// ---------- GUI 模式命令（由 WinForms 薄壳逐条调用）----------
// 最近一次录制的脚本（用于「上传脚本」补传）
function latestScript() {
  const dir = resolveScriptDir(cfg.SCRIPT_DIR);
  try {
    // 兼容旧版产物 .spec.js（修复前生成的文件仍可被「上传脚本」补传）
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js') && f.startsWith('rec-'));
    if (!files.length) return null;
    files.sort(); // rec-YYYYMMDD-HHMMSS 定宽命名，字典序即时间序
    return path.join(dir, files[files.length - 1]);
  } catch { return null; }
}

// ---------- T-28 · 停止并保存（重写） ----------
// 根因（对照 playwright-core 1.65.2 coreBundle.js）：只关 Inspector 窗口不结束录制——
//   codegen 的退出条件是「被录 context 最后一页关闭」（launchContext，L73033-73039）→ browser.close() →
//   codegen 进程退出；进程退出（含 process 'exit'）触发 ContextClosed → ThrottledFile.flush() 最终落盘（L36056）。
//   Inspector 窗口只是录制器 UI（_RecorderApp._init L52936：关闭仅影响自身 app context）。
// 修复思路：点「停止并保存」时优雅关闭【被录制的浏览器窗口】→ codegen 自然走完退出/flush 落盘。
//
// 进程树（GUI 三进程拓扑）：node(--gui record) → codegen 子进程(node) → {被录 Edge 主进程, Inspector app Edge}
//   被录 Edge / Inspector Edge 的父进程都是 codegen 进程，但两者互为独立浏览器实例（临时 user-data-dir，永不并入用户日常 Edge）。
//   识别口径（唯一安全口径）：父进程 = 本次 codegen 子进程 pid 的浏览器进程（msedge.exe / 降级 chromium 时的 chrome.exe），
//   且带可见主窗口；绝不按进程名通杀（会误杀用户自己开的浏览器）。
//   pid 源：录制进程（--gui record）spawn codegen 后即写 <exe>.codegen.pid，停止进程（--gui stop）读取。
//   防误杀双保险：pid 文件随录制生命周期写/清（spawn 写、exit 清）；使用前后均核验进程身份
//   （node.exe 且命令行含 cli.js + codegen），残留 pid / pid 复用自动作废，硬杀兜底绝不误杀无辜进程。
const CG_PID_FILE = path.join(PROJECT_DIR, 'playwright-recorder.codegen.pid');

function writeCodegenPid(pid) {
  try { fs.writeFileSync(CG_PID_FILE, String(pid), 'utf8'); } catch { /* 尽力而为 */ }
}
function clearCodegenPid() {
  try { fs.unlinkSync(CG_PID_FILE); } catch { /* 已不存在 */ }
}

// PowerShell 单引号字符串直传（内部单引号按 PS 规则写成两个单引号），由 PS 端 [int] 强转，防注入
function psQuote(s) { return "'" + String(s).replace(/'/g, "''") + "'"; }

// 查询父进程 = cgPid 的被录浏览器进程（msedge.exe / 降级 chromium 时 chrome.exe；仅这一棵进程树，绝不按进程名通杀）
function findRecordedEdgePids(cgPid) {
  const psScript =
    "$cg = [int]" + psQuote(cgPid) + "; " +
    "$ps = @(Get-CimInstance Win32_Process | Where-Object { $_.ParentProcessId -eq $cg -and ($_.Name -eq 'msedge.exe' -or $_.Name -eq 'chrome.exe') }); " +
    "$ids = @(); foreach ($p in $ps) { $ids += $p.ProcessId }; " +
    "$wins = @(); foreach ($i in $ids) { $w = Get-Process -Id $i -ErrorAction SilentlyContinue; if ($w -and $w.MainWindowTitle) { $wins += $i } }; " +
    "Write-Output ($wins -join ' ')";
  return execFileSync('powershell.exe', ['-NoProfile', '-Command', psScript], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 10000,
  }).toString().trim();
}

// 优雅关闭：WM_CLOSE → 浏览器整个窗口销毁，被录 context 最后一页关闭 → codegen 走自然退出链
// 与用户手动点 Edge 窗口右上角 X 完全等价（不含 beforeunload 交互，见 coreBundle L43810 注释）
function gracefullyCloseEdges(pids) {
  const pidList = (pids.match(/\d+/g) || []).join(',');
  if (!pidList) return false;
  const psScript =
    "$pids = '" + pidList + "'.Split(',') | ForEach-Object { [int]$_ }; " +
    "$closed = 0; foreach ($p in $pids) { $proc = Get-Process -Id $p -ErrorAction SilentlyContinue; if ($proc -and $proc.MainWindowTitle) { if ($proc.CloseMainWindow()) { $closed++ } } else { $closed++ } }; " +
    "Write-Output $closed";
  try {
    const closed = execFileSync('powershell.exe', ['-NoProfile', '-Command', psScript], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10000,
    }).toString().trim();
    return parseInt(closed, 10) > 0; // 至少关掉 1 个窗口才算成功
  } catch (err) {
    logStatus(`关闭窗口指令执行失败：${err.message}`);
    return false;
  }
}

// codegen 子进程存活探针（用于观察优雅关闭后是否自然退出）
function codegenAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM'; // 进程存在但无权限（管理员进程），仍算活着
  }
}

// 进程身份核验（WMI）：pid 对应进程须为 node.exe 且命令行含 cli.js + codegen，
// 防止 pid 复用/残留文件导致误杀无辜进程（「核验通过」才允许走硬杀兜底）
function verifyCodegenProcess(pid) {
  const psScript =
    "$cg = [int]" + psQuote(pid) + "; " +
    "$p = Get-CimInstance Win32_Process -Filter \"ProcessId=$cg\" -ErrorAction SilentlyContinue; " +
    "if ($p -and $p.Name -eq 'node.exe' -and $p.CommandLine -match 'cli\\.js' -and $p.CommandLine -match 'codegen') { Write-Output 'ok' } else { Write-Output 'mismatch' }";
  try {
    return execFileSync('powershell.exe', ['-NoProfile', '-Command', psScript], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10000,
    }).toString().trim() === 'ok';
  } catch {
    return false; // 查询失败 → 按身份不明处理（不硬杀）
  }
}

// 超时兜底：优雅关闭后观察最长 STAGE_TIMEOUT_MS 仍未自然退出 → 核验身份后 taskkill /T /F 连根清理
// 触发时如实记录日志（硬杀可能丢 ThrottledFile 最后 250ms 防抖窗口内的操作）
function forceKillCodegenTree(pid) {
  if (!verifyCodegenProcess(pid)) {
    logStatus(`【兜底跳过】pid ${pid} 身份核验不通过（非本工具 codegen 进程，可能 pid 已被系统复用），为避免误杀已跳过硬杀，请手动关闭录制浏览器窗口。`);
    return;
  }
  logStatus(`【兜底】超过 ${Math.round(STAGE_TIMEOUT_MS / 1000)} 秒仍未见自然退出，已硬杀 codegen 进程树（pid ${pid}），最后约 0.25 秒的操作可能丢失。`);
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } catch (err) {
    logStatus(`硬杀兜底执行失败（可能已自行退出）：${err.message}`);
  }
}

// 「停止并保存」：优雅关闭被录制的浏览器窗口（按 codegen pid 认树，不误伤用户日常 Edge）
function stopRunningRecord() {
  let cgPid = null;
  try { cgPid = parseInt(fs.readFileSync(CG_PID_FILE, 'utf8').trim(), 10); } catch { /* 无 pid 文件 → 无录制进行中 */ }

  if (!cgPid || !codegenAlive(cgPid)) {
    // 没有 pid 文件或 codegen 已退（含正常手关窗口结束）→ 提示后返回，不碰任何 Edge
    logStatus('当前没有进行中的录制。');
    clearCodegenPid();
    return;
  }

  const edgePids = findRecordedEdgePids(cgPid);
  if (!edgePids) {
    logStatus(`未找到本次录制的浏览器窗口（codegen pid ${cgPid}）。已发送停止指令，若录制未结束请手动关闭浏览器窗口。`);
  } else if (!gracefullyCloseEdges(edgePids)) {
    logStatus(`向 ${edgePids.split(' ').length} 个录制浏览器窗口发送关闭指令失败。已发送停止指令，若录制未结束请手动关闭浏览器窗口。`);
  } else {
    logStatus(`已请求关闭本次录制的浏览器窗口（${edgePids.split(' ').length} 个），录制即将结束并自动保存，请稍候…`);
  }

  // 优雅关闭后观察 codegen 是否自然退出（被录最后一页关闭 → closeBrowser → exit → flush 落盘）
  const t0 = Date.now();
  const poll = setInterval(() => {
    if (!codegenAlive(cgPid)) {
      clearInterval(poll);
      return;
    }
    if (Date.now() - t0 > STAGE_TIMEOUT_MS) {
      clearInterval(poll);
      forceKillCodegenTree(cgPid); // 兜底：硬杀 codegen 进程树，进程 exit 事件仍触发 flush
    }
  }, 500);
}

// ---------- T-27 启动自检 + 初始化 ----------
// 便携 Node 路径：本进程由谁启动，execPath 就是谁（GUI 薄壳用包内 runtime\node.exe 启动本进程）
const NODE_EXE = process.execPath;
function playwrightCliPath() { return path.join(PROJECT_DIR, 'node_modules', 'playwright', 'cli.js'); }

function edgeAvailable() {
  // 按架构师降级链的探测口径：注册表 App Paths（含 per-user）+ playwright 同款标准安装路径，双管齐下
  const candidates = [
    path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env['ProgramFiles'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env['LOCALAPPDATA'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ];
  const hit = candidates.find((c) => c && fs.existsSync(c));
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

// 缺 playwright 时在线补装：用包内 npm，cwd 指向项目目录以定位 package.json
async function installPlaywright() {
  logStatus('playwright 缺失，正在用包内 Node 在线补装（约 1~2 分钟）…');
  const npmCli = path.join(path.dirname(NODE_EXE), 'npm', 'bin', 'npm-cli.js');
  await new Promise((resolve) => {
    const child = spawn(NODE_EXE, [npmCli, 'install', '--no-audit', '--no-fund', '--loglevel=error'], {
      cwd: PROJECT_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: Object.assign({}, process.env), // GUI 清 PATH 场景下继承的 env 已够（Server Core 系统盘定位无依赖）
    });
    child.stdout.on('data', (c) => { if (!IS_GUI) process.stdout.write(c); });
    child.stderr.on('data', (c) => { if (!IS_GUI) process.stderr.write(c); });
    child.on('error', () => resolve());
    child.on('exit', () => resolve());
  });
  return fs.existsSync(playwrightCliPath());
}

// 逐条自检并回传状态：便携 Node ✓ → playwright（缺失自动补装）→ Edge 通道
async function selfCheck() {
  // 1) 便携 Node（execPath 已能运行本进程，此处校验是包内 runtime 而非系统 Node——防误用）
  logStatus(`自检 1/3 · 便携 Node：✓ Node v${process.versions.node}（${NODE_EXE}）`);

  // 2) playwright：缺失则补装
  let pwOk = fs.existsSync(playwrightCliPath());
  if (!pwOk) {
    logStatus('自检 2/3 · playwright：缺失，自动补装中…');
    pwOk = await installPlaywright();
  }
  logStatus(pwOk
    ? `自检 2/3 · playwright：✓ 已就绪（${playwrightCliPath()}）`
    : '自检 2/3 · playwright：✗ 补装失败，请检查网络后重开程序（会再次尝试补装）');

  // 3) Edge 通道（仅探测，不影响可用性——降级链在录制时兜底）
  const [edgeOk, edgeMsg] = edgeAvailable();
  logStatus(`自检 3/3 · ${edgeOk ? 'Edge 通道：✓ ' : 'Edge 通道：⚠ '}${edgeMsg}`);

  logStatus(pwOk ? '自检完成：可以开始录制。' : '自检完成：playwright 异常，请先处理后再录制。');
  return pwOk;
}

async function guiDispatch(cmd) {
  if (cmd === 'check') {
    await selfCheck();
  } else if (cmd === 'record') {
    try {
      await recordFlow();
    } catch (err) {
      const msg = String(err && err.message || err);
      const msedgeFail = /msedge|channel|edge/i.test(msg) || /browserType\.launch.*channel/i.test(msg);
      if (msedgeFail) {
        try {
          installChromium();
          await recordFlow();
        } catch (err2) {
          logStatus(`降级后仍失败：${err2.message || err2}`);
          logStatus('请联系管理员。');
        }
      } else {
        logStatus(`录制失败：${msg}`);
      }
    }
  } else if (cmd === 'upload') {
    const f = latestScript();
    if (f) await uploadScript(f);
    else logStatus('暂无可上传的脚本（请先录制）。');
  } else if (cmd === 'stop') {
    stopRunningRecord();
  } else {
    logStatus(`未知 GUI 指令：${cmd}`);
  }
}

// ---------- 菜单（命令行薄壳 · 旧入口，调试用）----------
const readline = require('readline');

function ask(prompt) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(prompt, (a) => { rl.close(); resolve(a.trim()); }));
}

let cfg;

async function main() {
  cfg = loadConfig();
  const NODE_OK = Number(process.versions.node.split('.')[0]) >= 18;
  if (!NODE_OK) {
    console.error(`[env] Node 版本过低：v${process.versions.node}，需要 18+。请用包内 runtime\\node.exe 启动，勿用系统 PATH 里的旧 Node。`);
    process.exit(1);
  }

  // GUI 薄壳入口：node recorder.js --gui <check|record|stop|upload>，一条命令一个生命周期
  if (IS_GUI) {
    await guiDispatch(process.argv[3]);
    return;
  }

  while (true) {
    console.log('\n===== Playwright 录制客户端 MVP =====');
    console.log('1. 开始录制（推荐 Edge 浏览器）');
    console.log('2. 查看已录制脚本目录');
    console.log('3. 退出');
    const choice = await ask('请选择 1/2/3：');
    if (choice === '1') {
      try {
        await recordFlow();
      } catch (err) {
        const msg = String(err && err.message || err);
        const msedgeFail = /msedge|channel|edge/i.test(msg) || /browserType\.launch.*channel/i.test(msg);
        if (msedgeFail) {
          try {
            installChromium();
            await recordFlow();
          } catch (err2) {
            console.error(`[record] 降级后仍失败：${err2.message || err2}`);
            console.error('[record] 请联系管理员。');
          }
        } else {
          console.error(`[record] 录制失败：${msg}`);
        }
      }
    } else if (choice === '2') {
      const dir = resolveScriptDir(cfg.SCRIPT_DIR);
      console.log(`脚本目录：${dir}`);
      try {
        const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js') && f.startsWith('rec-'));
        files.length ? files.forEach((f) => console.log('  ' + f)) : console.log('  （暂无）');
      } catch { console.log('  （暂无）'); }
    } else if (choice === '3' || choice === '') {
      break;
    } else {
      console.log('无效输入，请输入 1/2/3。');
    }
  }
  console.log('已退出，再见。');
}

main().catch((e) => { console.error(e); process.exit(1); });
