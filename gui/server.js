'use strict';
/**
 * gui/server.js — 录制器本地服务：界面宿主 + 流程平台代理 + 业务编排
 *
 * 为什么要有它：Windows 版把界面和业务流程写在 WinForms（GuiShell.cs）里，Mac 上无法复用。
 * 这里把「壳」拆成两层——界面做成网页（gui/index.html），业务流程放在本服务（Node），
 * 两端共用；各平台只剩一个很薄的窗口壳：
 *   - Windows：现有 WinForms 壳（WebView2）保持不变，浏览器里打开本服务也可完整使用
 *   - macOS：Swift 壳（WKWebView）用 --stdio 启动本服务，只负责窗口、页签和「把提示词填进页面」
 *
 * 本服务做四件事：
 *   1. 界面与本地 API（/__recorder/…）：状态、进度（SSE）、登录、选工作区、录制/整理/上传
 *   2. 流程平台反向代理：其余路径全部转给 Windmill，并在上游请求里带上登录 Cookie——
 *      用户不用看登录页；Windmill 与界面同源，界面页可以直接把提示词填进它的对话框
 *      （Windmill 在 iframe 里会主动隐藏 AI 构建器，所以流程平台页必须顶层打开，不能内嵌）
 *   3. 业务编排：自检 → 录制 → 整理脚本（采集 DOM）→ 用登录态上传 → 生成提示词（文案与 WinForms 一致）
 *   4. 登录凭据保存：Windows 用 DPAPI（与 WinForms 同一文件、同一格式），macOS 用钥匙串
 *
 * 用法：
 *   node gui/server.js                 浏览器模式：启动后在默认浏览器打开界面
 *   node gui/server.js --stdio         壳模式：事件走 stdout（JSON 行），结果回传走 stdin
 *   选项：--port <n>（默认 47831，被占用时顺延）  --no-open（不自动开浏览器）
 *
 * 安全：只监听 127.0.0.1；本地 API 与代理都要求携带每次启动随机生成的会话 Cookie
 *      （HttpOnly + SameSite=Strict），其它网页无法借本机的登录态调用流程平台接口。
 */

const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const os = require('os');
const path = require('path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('child_process');
const orch = require('../enrich-gui.js');

const GUI_DIR = __dirname;
const PROJECT_DIR = path.resolve(__dirname, '..');
const NODE_EXE = process.execPath;
const DEFAULT_PORT = 47831;
const PROMPT_DOM_LIMIT = 200000; // 与 WinForms 壳一致：提示词里内嵌的 DOM 快照上限
const LOG_LIMIT = 400;
const STEP = { IDLE: 0, ACTIVE: 1, DONE: 2, FAILED: 3 };
const LOGIN_ACCOUNT = 'windmill-login';
const SCRIPT_DIR_ENV = 'RECORDER_SCRIPT_DIR_OVERRIDE'; // 与 enrich-gui.js 约定的测试缝

// ---------- 品牌与联系信息 ----------
// 企业名称、产品名、支持信息、应用标识、本机数据目录名都不写死在代码里：取自程序目录的 branding.json
//（不入库，样例见 branding.example.json）。解析与缺省值统一在 branding.js，与 Mac 打包脚本共用。
const { DEFAULT_BRANDING, loadBranding } = require('../branding.js');
const BRAND = loadBranding(PROJECT_DIR);

function loginService(brand) {
  return (brand || BRAND).bundleId + '.windmill-login'; // macOS 钥匙串里的服务名
}

// ---------- 纯函数（可在测试里直接调用） ----------

// 流程平台地址规范化：补协议、去尾部斜杠与路径（Windmill 以站点根为基准）
function normalizeBase(input) {
  let b = String(input || '').trim();
  if (!b) throw new Error('请填写流程平台地址');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(b)) b = 'http://' + b;
  let u;
  try { u = new URL(b); } catch { throw new Error('流程平台地址格式不正确'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('地址需以 http:// 或 https:// 开头');
  return u.origin;
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

// 把子进程输出转成给业务同事看的状态行（移植自 WinForms 的 AppendStatus）：
// 自检只留结论与问题；内部术语替换；按语义着色。返回 null 表示不展示。
function presentLine(kind, rawLine) {
  const t = String(rawLine == null ? '' : rawLine).trim();
  if (!t) return null;
  if (kind === 'check') {
    if (/✗|失败|异常|错误/.test(t)) return { text: '✗ ' + t, level: 'err' };
    if (/⚠/.test(t)) return { text: '⚠ ' + t, level: 'warn' };
    if (t.startsWith('自检完成')) return { text: '✓ ' + t, level: 'ok' };
    return null; // 版本号、路径等技术细节不展示
  }
  const shown = t.replace(' Playwright Inspector 窗口', '录制控制小窗口');
  if (shown.startsWith('未配置端点，仅本地保存') || shown.startsWith('位置：')) return null;
  let level = 'info';
  if (/^✗|^\[错误\]|失败|未能|无法|异常|找不到|没有录到|^\[配置\] 保存失败/.test(shown)) level = 'err';
  else if (shown.startsWith('⚠')) level = 'warn';
  else if (/^✓|^已保存|^\[配置\] 已保存|^已写入|一切就绪|^上传完成|^脚本已完善|^token 已安全存储/.test(shown)) level = 'ok';
  else if (/^位置：|^处理的脚本|^录制完成：|^正在/.test(shown)) level = 'muted';
  return { text: shown, level };
}

// 给 Windmill Ask AI 的提示词：把录制脚本和 DOM 快照直接嵌进去（AI 不必再去 Windmill 读文件）。
// 文案与 WinForms 壳（GuiShell.ComposePrompt）逐字一致。
function composePrompt(remotePath, scriptText, domText) {
  const dom = String(domText || '');
  const stepTotal = (dom.match(/"step"\s*:/g) || []).length;
  const missingTotal = (dom.match(/"kind"\s*:\s*"missing"/g) || []).length;
  const withTarget = (dom.match(/"selector"\s*:\s*"/g) || []).length;
  const rp = remotePath || 'u/<用户名>/recordings/<录制名>';
  const lines = [
    '请根据下面的录制构建自动化任务（Windmill 中已同步：脚本 ' + rp + '，DOM Resource ' + rp + '_dom）。',
    '',
    '【业务说明】',
    '',
    '【录制概况】共 ' + stepTotal + ' 步；带目标元素快照的 ' + withTarget + ' 步；未采集到的（missing）' + missingTotal + ' 步——missing 步在生成的脚本里要加显式等待并标注“该步骤依据录制推断，待人工确认”。',
    '【怎么读这份 DOM 快照】它是 Playwright 的 aria 快照（AI 模式）。每步字段：selector = codegen 生成的定位表达式（运行时用它或等价的 role/name 定位）；targetYaml = 被操作元素本身；scopeYaml = 元素所在容器的局部快照；yaml = 页面级结构（深度 3，整页只保留一份，相同页面用 sameAsStep 引用）。[ref=eN] 只是本文档内的元素编号，运行时不可用，不要用 getByRef；直接依据 selector / role / name 写定位，不要再去探测页面。',
    '',
  ];
  const script = String(scriptText || '');
  if (script) lines.push('【录制脚本：Playwright 原始录制，仅表示操作意图与顺序，禁止原样部署】', script, '');
  if (dom) {
    lines.push('【DOM 快照：页面结构真相，每步含 selector / ref / targetYaml / scopeYaml / yaml（见上面的字段说明）】');
    if (dom.length > PROMPT_DOM_LIMIT) {
      lines.push(dom.slice(0, PROMPT_DOM_LIMIT), '…（DOM 快照过长已截断，完整内容见 Resource ' + rp + '_dom）');
    } else {
      lines.push(dom);
    }
  }
  return lines.join('\n');
}

// 在 Windmill 首页把提示词填进 Ask AI 输入框（移植自 WinForms 的 InjectPrompt）。
// 本函数会被序列化成脚本在页面里执行：不得引用任何外部变量。
function fillAskBox(prompt) {
  function vis(el) {
    var r = el.getBoundingClientRect();
    return r.width > 40 && r.height > 10 && getComputedStyle(el).visibility !== 'hidden';
  }
  var ta = Array.prototype.slice.call(document.querySelectorAll('textarea')).filter(vis);
  var el = ta.filter(function (e) { return /^Ask about/i.test(e.placeholder || ''); })[0] || ta[ta.length - 1];
  if (!el) {
    var ce = Array.prototype.slice.call(document.querySelectorAll('[contenteditable="true"]')).filter(function (e) {
      return vis(e) && e.id !== 'home-search-input';
    });
    el = ce[ce.length - 1];
  }
  if (!el) return 'no-input';
  el.focus();
  if (el.isContentEditable) {
    el.innerText = prompt;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, data: prompt }));
  } else {
    el.value = prompt;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  return 'ok';
}

function buildInjectJs(prompt) {
  return '(' + fillAskBox.toString() + ')(' + JSON.stringify(String(prompt || '')) + ')';
}

// 空录制：codegen 的原始模板里只有 page.close()，没有任何操作。内容每次都一样，
// 会与以前整理过的空录制撞哈希而被当成「已整理」，所以要在进整理链之前就拦下来。
function isEmptyRecording(text) {
  return !/\bpage\s*\.\s*(?!close\s*\()[A-Za-z_]+\s*\(/.test(String(text || ''));
}

// 脚本与 DOM 快照的关联：enrich.js 把快照写成独立时间戳命名的 rec-<ts>.dom.json，再写 manifest.json。
// manifest 不记快照文件名，但记了这次整理的起止时间——快照就是这段时间里落盘的那个文件。
// 对不上时（旧产物）退回「不早于脚本的最新快照」，与 WinForms 的口径一致。
function domFileFor(specPath) {
  const dir = path.dirname(specPath);
  const name = path.basename(specPath);
  let man = null;
  try { man = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')); } catch { man = null; }
  let files = [];
  try {
    files = fs.readdirSync(dir)
      .filter((f) => /^rec-.*\.dom\.json$/.test(f))
      .map((f) => ({ f, m: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => a.m - b.m);
  } catch {
    return null;
  }
  if (!files.length) return null;
  if (man && man.script === name && man.startedAt && man.finishedAt) {
    const lo = Date.parse(man.startedAt) - 2000;
    const hi = Date.parse(man.finishedAt) + 3000;
    const inRun = files.filter((x) => x.m >= lo && x.m <= hi);
    if (inRun.length) return path.join(dir, inRun[inRun.length - 1].f);
  }
  let specM = 0;
  try { specM = fs.statSync(specPath).mtimeMs; } catch { return null; }
  const newer = files.filter((x) => x.m >= specM - 2000);
  return newer.length ? path.join(dir, newer[newer.length - 1].f) : null;
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

// ---------- 登录凭据保存（Windows：DPAPI 文件，与 WinForms 同格式；macOS：钥匙串） ----------

function loginFile() {
  if (process.env.RECORDER_LOGIN_FILE) return process.env.RECORDER_LOGIN_FILE; // 便携布局 / 测试用
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(base, BRAND.dataDirName, 'windmill-login.txt');
}

// DPAPI（CurrentUser）。明文与密文都以 base64 走 stdin/stdout：不出现在命令行里，也不受控制台代码页影响。
// action: 'protect'（明文 → 加密 base64）| 'unprotect'（加密 base64 → 明文）
function dpapi(action, data) {
  // 传输层统一用 base64 包一层：protect 时 data 是明文；unprotect 时 data 本身是 base64 文本，要再解一层才是密文字节
  const ps = action === 'protect'
    ? '$b=[Convert]::FromBase64String([Console]::In.ReadToEnd());Add-Type -AssemblyName System.Security;' +
      '[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)))'
    : '$s=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()));' +
      '$b=[Convert]::FromBase64String($s);Add-Type -AssemblyName System.Security;' +
      '[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)))';
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    input: Buffer.from(String(data), 'utf8').toString('base64'),
    encoding: 'utf8', windowsHide: true, timeout: 30000,
  });
  if (r.status !== 0 || !r.stdout) {
    throw new Error('本机凭据加密失败：' + String(r.stderr || r.error || '未知错误').slice(0, 160));
  }
  const out = String(r.stdout).trim();
  if (action === 'protect') return out; // 加密结果的 base64（落盘内容，与 WinForms 壳同格式）
  return Buffer.from(out, 'base64').toString('utf8');
}

const keychain = {
  save(value, service) {
    const r = spawnSync('security', ['add-generic-password', '-U', '-s', service, '-a', LOGIN_ACCOUNT, '-w', value], { timeout: 30000 });
    if (r.status !== 0) throw new Error('钥匙串保存失败：' + String(r.stderr || r.error || '未知错误').slice(0, 160));
  },
  load(service) {
    const r = spawnSync('security', ['find-generic-password', '-s', service, '-a', LOGIN_ACCOUNT, '-w'], { timeout: 30000 });
    return r.status === 0 && r.stdout ? String(r.stdout).trim() : null;
  },
  clear(service) {
    spawnSync('security', ['delete-generic-password', '-s', service, '-a', LOGIN_ACCOUNT], { timeout: 30000 });
  },
};

function saveLogin(rec, brand) {
  if (process.platform === 'darwin') {
    keychain.save(JSON.stringify({ baseUrl: rec.baseUrl, email: rec.email, workspace: rec.workspace, password: rec.password }), loginService(brand));
    return;
  }
  const file = loginFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const enc = rec.password ? dpapi('protect', rec.password) : '';
  if (enc && !/^[A-Za-z0-9+/=]+$/.test(enc)) {
    throw new Error('加密结果不是合法的 base64，已放弃保存（原凭据未改动）');
  }
  // 先写临时文件再替换：写到一半失败也不会留下半截文件
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, [rec.baseUrl, rec.email, rec.workspace, enc].join('\n'), 'utf8');
  fs.renameSync(tmp, file);
}

function loadLogin(brand) {
  try {
    if (process.platform === 'darwin') {
      const j = JSON.parse(keychain.load(loginService(brand)) || 'null');
      return j && j.baseUrl ? j : null;
    }
    const file = loginFile();
    if (!fs.existsSync(file)) return null;
    const p = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    return { baseUrl: p[0] || '', email: p[1] || '', workspace: p[2] || '', password: p[3] ? dpapi('unprotect', p[3]) : '' };
  } catch {
    return null;
  }
}

function clearLogin(brand) {
  try {
    if (process.platform === 'darwin') keychain.clear(loginService(brand));
    else fs.unlinkSync(loginFile());
  } catch { /* 本来就没有 */ }
}

// ---------- 应用 ----------

function createApp(options) {
  const o = Object.assign({
    projectDir: PROJECT_DIR, port: DEFAULT_PORT, stdio: false, openBrowser: false, host: '127.0.0.1',
    boot: true, // 启动后自动跑自检与恢复登录（测试关闭）
    onEvent: null, // 事件回调（测试用）
    recorderPath: null, // 录制入口脚本（测试用假入口替换）
    enrichPath: null, // 整理链脚本（同上）
    loginStore: null, // 登录凭据存储（测试用内存实现替换）
    branding: null, // 品牌覆盖（测试用；正式取值来自程序目录的 branding.json）
  }, options || {});
  const brand = Object.assign({}, BRAND, o.branding || {});
  const loginStore = o.loginStore || { save: (r) => saveLogin(r, brand), load: () => loadLogin(brand), clear: () => clearLogin(brand) };
  const secret = crypto.randomBytes(24).toString('hex');
  const clients = new Set(); // 已连接的界面页（SSE）
  const children = new Set(); // 本服务派生的全部子进程（退出时统一清理）
  const log = []; // { seq, text, level }
  let seq = 0;
  let password = ''; // 登录密码只在内存里（保存时才加密落盘）
  let cookie = ''; // 流程平台会话 Cookie（token=…; wm_session=…）
  let child = null; // 当前占位子进程（自检 / 录制 / 整理上传链）
  let server = null;
  let port = o.port;
  let reloginPromise = null;
  let injecting = null; // 等待「提示词已填入」结果的计时器
  let idleTimer = null;
  let lastClientSeen = Date.now(); // 浏览器模式：界面页断开超过 30 分钟且空闲则自动退出

  const st = {
    busy: 'idle', // idle | check | record | chain | upload
    steps: [STEP.IDLE, STEP.IDLE],
    retry: null, // null | 'upload'
    baseUrl: '', email: '', workspace: '', workspaces: [],
    lastSpecName: '', lastRemotePath: '', lastPrompt: '',
    organizeFailed: false, checkSawSummary: false, checkSawProblem: false,
  };

  // ---------- 基础 ----------

  function scriptDir() {
    let tpl = '';
    try { tpl = orch.loadConfig().SCRIPT_DIR; } catch { tpl = ''; }
    return orch.resolveScriptDir(process.env[SCRIPT_DIR_ENV] || tpl);
  }

  function localBase() {
    return 'http://127.0.0.1:' + port;
  }

  function handshakeUrl() {
    return localBase() + '/__recorder/?k=' + secret + (o.stdio ? '&embedded=1' : '');
  }

  function windmillUrl() {
    return st.workspace ? localBase() + '/?workspace=' + encodeURIComponent(st.workspace) : localBase() + '/';
  }

  function recorderPath() {
    return o.recorderPath || path.join(o.projectDir, orch.recorderScript());
  }

  // 事件：推给所有界面页（SSE）；壳模式下再写一行 JSON 到 stdout 给原生壳
  function emit(evt) {
    const s = ++seq;
    const line = JSON.stringify(Object.assign({ seq: s }, evt)) + '\n';
    if (o.onEvent) {
      try { o.onEvent(JSON.parse(line)); } catch { /* 回调异常不影响推送 */ }
    }
    for (const res of clients) {
      try { res.write('data: ' + line + '\n'); } catch { clients.delete(res); }
    }
    if (o.stdio) {
      try { process.stdout.write(line); } catch { /* 壳已退出 */ }
    }
    return s;
  }

  function addStatus(text, level) {
    const s = emit({ type: 'status', text, level: level || 'info' });
    log.push({ seq: s, text, level: level || 'info' });
    if (log.length > LOG_LIMIT) log.shift();
  }

  function setBusy(kind) {
    st.busy = kind;
    emit({ type: 'busy', busy: kind });
  }

  function setStep(i, state) {
    if (st.steps[i] === state) return;
    st.steps[i] = state;
    emit({ type: 'steps', steps: st.steps.slice() });
  }

  function setRetry(mode) {
    st.retry = mode;
    emit({ type: 'retry', retry: mode });
  }

  function publicState() {
    return {
      loggedIn: !!(cookie && st.workspace),
      baseUrl: st.baseUrl, email: st.email, workspace: st.workspace, workspaces: st.workspaces.slice(),
      scriptDir: scriptDir(), lastSpecName: st.lastSpecName, lastRemotePath: st.lastRemotePath, hasPassword: !!password,
      branding: { appName: brand.appName, supportText: brand.supportText },
    };
  }

  function emitState() {
    emit({ type: 'state', state: publicState() });
  }

  function snapshot() {
    return { seq, busy: st.busy, steps: st.steps.slice(), retry: st.retry, state: publicState(), log: log.slice() };
  }

  // 子进程输出 → 状态区（同时解析链路里的事实：处理的脚本、远端路径、整理是否失败）
  function childLine(kind, rawLine, ctx) {
    let line = String(rawLine);
    if (line.startsWith('[status] ')) line = line.slice(9);
    if (kind === 'chain') {
      const m = line.match(/(u\/[A-Za-z0-9_-]+\/recordings\/[A-Za-z0-9_-]+)_dom/);
      if (m) st.lastRemotePath = m[1];
      const s = line.match(/处理的脚本：([^\s]+\.js)/);
      if (s) { st.lastSpecName = s[1]; if (ctx) ctx.specName = s[1]; }
      if (line.includes('自动整理脚本失败')) { st.organizeFailed = true; if (ctx) ctx.organizeFailed = true; }
    }
    if (kind === 'check') {
      if (/✗|失败|异常|错误|⚠/.test(line)) st.checkSawProblem = true;
      else if (/^自检完成/.test(line.trim())) st.checkSawSummary = true;
    }
    const shown = presentLine(kind, line);
    if (shown) addStatus(shown.text, shown.level);
  }

  function pipeLines(stream, onLine) {
    let buf = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        if (line) onLine(line);
      }
    });
  }

  // 跑 node <script>，逐行转发输出，返回退出码。退出后给 stdio 2 秒排空窗口（后代进程可能还握着管道）。
  function runScript(script, args, onLine) {
    return new Promise((resolve) => {
      let c;
      try {
        c = spawn(NODE_EXE, [script, ...args], { cwd: o.projectDir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      } catch (err) {
        addStatus('[错误] 启动 node 失败：' + err.message, 'err');
        resolve(1);
        return;
      }
      child = c;
      children.add(c);
      pipeLines(c.stdout, onLine);
      pipeLines(c.stderr, onLine);
      let code = null;
      let settled = false;
      let grace = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (grace) clearTimeout(grace);
        children.delete(c);
        if (child === c) child = null;
        resolve(code == null ? 1 : code);
      };
      c.on('error', (err) => { addStatus('[错误] 启动 node 失败：' + err.message, 'err'); code = 1; finish(); });
      c.on('exit', (c2) => {
        code = c2;
        grace = setTimeout(() => { c.stdout.destroy(); c.stderr.destroy(); finish(); }, 2000);
      });
      c.on('close', finish);
    });
  }

  // 非占位进程（如 stop 指令）：只转发输出，不改变按钮态
  function runDetached(script, args, onLine) {
    const c = spawn(NODE_EXE, [script, ...args], { cwd: o.projectDir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    children.add(c);
    c.on('close', () => children.delete(c));
    pipeLines(c.stdout, onLine);
    pipeLines(c.stderr, onLine);
    c.on('error', (err) => addStatus('[错误] 启动 node 失败：' + err.message, 'err'));
  }

  // ---------- 流程平台接口（带登录 Cookie；401 时自动重新登录一次） ----------

  async function wmFetch(pathname, init, retried) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 60000);
    try {
      const res = await fetch(st.baseUrl + pathname, Object.assign({}, init, {
        headers: Object.assign({}, (init && init.headers) || {}, { cookie }),
        signal: ctrl.signal,
      }));
      if (res.status === 401 && !retried && password) {
        await relogin();
        return wmFetch(pathname, init, true);
      }
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  function relogin() {
    if (!reloginPromise) {
      reloginPromise = windmillLogin(st.baseUrl, st.email, password)
        .then((r) => { cookie = r.cookie; st.workspaces = r.workspaces; return true; })
        .catch(() => false)
        .finally(() => { reloginPromise = null; });
    }
    return reloginPromise;
  }

  // 登录接口拿会话 Cookie，并拉取该账号可用的工作区列表
  async function windmillLogin(baseUrl, email, pwd) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    try {
      const res = await fetch(baseUrl + '/api/auth/login', {
        method: 'POST', signal: ctrl.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password: pwd }),
      });
      if (!res.ok) {
        const body = await res.text();
        throw new Error('HTTP ' + res.status + (body ? ' ' + body.slice(0, 120) : ''));
      }
      const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      const session = raw.map((c) => c.split(';')[0]).join('; ');
      if (!session) throw new Error('登录接口未返回会话信息');
      const wr = await fetch(baseUrl + '/api/workspaces/list', { headers: { cookie: session }, signal: ctrl.signal });
      if (!wr.ok) throw new Error('工作区列表 HTTP ' + wr.status);
      const list = await wr.json();
      const workspaces = [];
      for (const item of Array.isArray(list) ? list : []) {
        const id = item && item.id;
        if (id && !workspaces.includes(String(id))) workspaces.push(String(id));
      }
      return { cookie: session, workspaces };
    } finally {
      clearTimeout(timer);
    }
  }

  async function doLogin(opts) {
    const op = opts || {};
    let r;
    try {
      r = await windmillLogin(st.baseUrl, st.email, password);
    } catch (err) {
      cookie = '';
      addStatus('✗ 登录流程平台失败：' + (err.message || err) + '。请点右下角「设置」更新账号密码。', 'err');
      emitState();
      return { ok: false, error: err.message || String(err) };
    }
    cookie = r.cookie;
    st.workspaces = r.workspaces;
    if (!r.workspaces.length) {
      addStatus('✗ 该账号没有任何工作区权限。', 'err');
      emitState();
      return { ok: false, error: '该账号没有任何工作区权限' };
    }
    const wanted = op.workspace && r.workspaces.includes(op.workspace) ? op.workspace : '';
    const ws = wanted || (st.workspace && r.workspaces.includes(st.workspace) ? st.workspace : (r.workspaces.length === 1 ? r.workspaces[0] : ''));
    if (!ws) return { ok: true, needWorkspace: true, workspaces: r.workspaces };
    return applyWorkspace(ws, op);
  }

  function applyWorkspace(ws, opts) {
    const op = opts || {};
    st.workspace = ws;
    try {
      loginStore.save({ baseUrl: st.baseUrl, email: st.email, workspace: ws, password });
    } catch (err) {
      addStatus('[配置] 保存失败：' + err.message, 'err');
    }
    addStatus(op.switching ? '✓ 已切换到工作区：' + ws : '✓ 已登录流程平台：' + st.email + '，工作区：' + ws + '。', 'ok');
    emitState();
    if (st.retry === 'upload' && st.lastSpecName) {
      setRetry(null);
      addStatus('登录成功，自动继续上传…', 'muted');
      setStep(1, STEP.ACTIVE);
      uploadLast().catch((err) => addStatus('[错误] 上传异常：' + ((err && err.message) || err), 'err')); // 自动续传，不阻塞登录请求
    }
    return { ok: true, workspace: ws };
  }

  async function restoreLogin() {
    const saved = loginStore.load();
    if (!saved || !saved.baseUrl || !saved.email || !saved.password) {
      addStatus('首次使用请点右下角「设置」填写流程平台地址、账号和密码，之后会自动登录。', 'warn');
      emitState();
      return;
    }
    st.baseUrl = saved.baseUrl;
    st.email = saved.email;
    st.workspace = saved.workspace || '';
    password = saved.password;
    addStatus('正在登录流程平台（' + st.email + '）…', 'muted');
    await doLogin({});
  }

  // 解析当前登录用户：whoami.username → 邮箱比对 users/list → 本人草稿 draft_users.username
  async function detectUser() {
    const ws = encodeURIComponent(st.workspace);
    const r = await wmFetch('/api/users/whoami');
    if (!r.ok) return null;
    let j = null;
    try { j = await r.json(); } catch { return null; }
    let u = (j && (j.username || (j.user && j.user.username))) || '';
    const email = (j && j.email) || '';
    if (!u && email) {
      const r2 = await wmFetch('/api/w/' + ws + '/users/list');
      if (r2.ok) {
        const list = await r2.json();
        const hit = (Array.isArray(list) ? list : []).find((x) => x && x.email === email);
        if (hit) u = hit.username;
      }
    }
    if (!u) {
      const r3 = await wmFetch('/api/w/' + ws + '/drafts/list');
      if (r3.ok) {
        const d = await r3.json();
        const mine = (Array.isArray(d) ? d : []).find((x) => x && x.mine && x.draft_users && x.draft_users.username);
        if (mine) u = mine.draft_users.username;
      }
    }
    return u || null;
  }

  // 用登录态上传：脚本存草稿 + DOM 快照存 Resource（与 WinForms 的 UploadViaBrowser 同一组接口）
  async function uploadRecording(specPath, domPath) {
    const ws = encodeURIComponent(st.workspace);
    const spec = fs.readFileSync(specPath, 'utf8');
    const dom = fs.readFileSync(domPath, 'utf8');
    const user = await detectUser();
    if (!user) return { ok: false, error: '未能识别流程平台登录用户。' };
    const remotePath = 'u/' + user + '/recordings/' + path.basename(specPath, '.js');
    const segs = remotePath.split('/').map(encodeURIComponent).join('/');
    const json = { 'content-type': 'application/json' };
    const r1 = await wmFetch('/api/w/' + ws + '/drafts/update/script/' + segs, {
      method: 'POST', headers: json,
      body: JSON.stringify({
        value: {
          path: remotePath,
          summary: 'Playwright recording ' + path.basename(specPath),
          description: '由 ' + brand.appName + ' 上传（内嵌页面登录态）',
          content: spec, schema: '{"type":"object","properties":{}}', language: 'javascript', kind: 'script',
        },
        force: true,
      }),
    });
    if (!r1.ok) return { ok: false, error: 'draft|' + r1.status + '|' + (await r1.text()).slice(0, 200) };
    const r2 = await wmFetch('/api/w/' + ws + '/resources/create?update_if_exists=true', {
      method: 'POST', headers: json,
      body: JSON.stringify({
        path: remotePath + '_dom', value: dom,
        description: 'DOM 快照（伴生脚本 ' + path.basename(specPath) + '）', resource_type: 'json',
      }),
    });
    if (!r2.ok) return { ok: false, error: 'resource|' + r2.status + '|' + (await r2.text()).slice(0, 200) };
    return { ok: true, remotePath };
  }

  function onInjected(msg) {
    if (!injecting) return;
    clearTimeout(injecting.timer);
    injecting = null;
    if (msg && msg.ok) {
      addStatus('需求已填入流程平台的 AI 对话框，在“业务说明：”后补一句再发送。', 'ok');
    } else if (msg && msg.reason === 'blocked') {
      addStatus('流程平台页面未能自动打开：请点状态卡片右上角的「打开流程平台」继续。', 'warn');
    } else {
      addStatus('没找到 AI 对话输入框（内容已复制，可直接粘贴到流程平台的对话框）。', 'warn');
    }
  }

  function awaitInjected() {
    if (injecting) clearTimeout(injecting.timer);
    injecting = {
      timer: setTimeout(() => onInjected({ ok: false, reason: 'timeout' }), o.stdio ? 30000 : 300000),
    };
  }

  // ---------- 业务流程（状态机与 WinForms 壳一致） ----------

  async function uploadLast() {
    const specPath = st.lastSpecName ? path.join(scriptDir(), st.lastSpecName) : '';
    const domPath = specPath && fs.existsSync(specPath) ? domFileFor(specPath) : null;
    if (!domPath) {
      addStatus('[错误] 找不到脚本或 DOM 快照文件，无法上传。', 'err');
      setStep(1, STEP.FAILED);
      setBusy('idle');
      return false;
    }
    if (!cookie || !st.baseUrl || !st.workspace) {
      addStatus('请先点右下角「设置」确认流程平台账号密码；登录成功后会自动继续上传。', 'warn');
      setStep(1, STEP.FAILED);
      setRetry('upload');
      setBusy('idle');
      return false;
    }
    setBusy('upload');
    addStatus('正在上传到流程平台…', 'muted');
    let result;
    try {
      result = await uploadRecording(specPath, domPath);
    } catch (err) {
      result = { ok: false, error: String((err && err.message) || err) };
    }
    if (!result.ok) {
      setStep(1, STEP.FAILED);
      addStatus('✗ 上传失败：' + result.error, 'err');
      addStatus('回退指引：确认流程平台账号密码与工作区正确后重试；或改用命令行 node upload.js --config 配置 Token 后上传。', 'warn');
      setRetry('upload');
      setBusy('idle');
      return false;
    }
    st.lastRemotePath = result.remotePath;
    setStep(1, STEP.DONE);
    addStatus('✓ 已上传：' + result.remotePath + '（脚本草稿 + 页面快照）', 'ok');
    const prompt = composePrompt(result.remotePath, readText(specPath), readText(domPath));
    st.lastPrompt = prompt;
    addStatus('已上传到流程平台，并切到「流程固化」。', 'muted');
    awaitInjected();
    emit({ type: 'windmill', url: windmillUrl(), inject: buildInjectJs(prompt), prompt });
    setBusy('idle');
    return true;
  }

  // 整理链：node enrich-gui.js --gui [--since <ms>] --organize-only → 登录态上传
  async function runChain(args, sinceMs) {
    const ctx = { specName: null, organizeFailed: false };
    st.organizeFailed = false;
    setBusy('chain');
    const code = await runScript(o.enrichPath || path.join(o.projectDir, 'enrich-gui.js'), args, (l) => childLine('chain', l, ctx));
    // 本次链路处理的脚本：优先取子进程打印的「处理的脚本」，否则按「since 之后的新产物 / 最新产物」定位。
    // 录制后没有新产物时不动 st.lastSpecName（保留上一次的，重试上传仍可用）。
    const fresh = sinceMs ? orch.findFreshScript(sinceMs, scriptDir()) : orch.latestScript(scriptDir());
    const specName = ctx.specName || (fresh ? path.basename(fresh) : '');
    if (specName && (!sinceMs || fresh)) st.lastSpecName = specName;
    const nothing = sinceMs ? !fresh : !specName;
    setStep(0, st.organizeFailed || nothing ? STEP.FAILED : STEP.DONE);
    if (code !== 0 || nothing) {
      setStep(1, STEP.FAILED);
      if (!nothing) setRetry('upload');
      setBusy('idle');
      return false;
    }
    return uploadLast();
  }

  async function startRecord() {
    if (st.busy !== 'idle') {
      addStatus('有任务正在进行中，请稍候…', 'warn');
      return false;
    }
    st.steps = [STEP.IDLE, STEP.IDLE];
    st.organizeFailed = false;
    setRetry(null);
    emit({ type: 'steps', steps: st.steps.slice() });
    setStep(0, STEP.ACTIVE);
    addStatus('正在启动浏览器…', 'muted');
    setBusy('record');
    const since = Date.now();
    await runScript(recorderPath(), ['--gui', 'record'], (l) => childLine('record', l));
    const fresh = orch.findFreshScript(since, scriptDir());
    if (fresh && isEmptyRecording(readText(fresh))) {
      try { fs.unlinkSync(fresh); } catch { /* 删不掉也不影响结论 */ }
      setStep(0, STEP.FAILED);
      setStep(1, STEP.FAILED);
      setBusy('idle');
      addStatus('没有录到任何操作，脚本未保存。请重新录制，操作完成后再关闭浏览器。', 'err');
      return false;
    }
    // 录制进程退出（正常保存 / 强关）→ 只认本次新产物 → 自动整理 → 上传
    setStep(1, STEP.ACTIVE);
    return runChain(['--gui', '--since', String(since), '--organize-only'], since);
  }

  function stopRecord() {
    if (st.busy !== 'record') {
      addStatus('当前没有进行中的录制。', 'info');
      return;
    }
    addStatus('正在停止录制并保存…', 'muted');
    runDetached(recorderPath(), ['--gui', 'stop'], (l) => childLine('record', l));
  }

  async function retryUpload() {
    if (st.busy !== 'idle') return false;
    if (!st.lastSpecName) {
      addStatus('还没有录制过脚本，请先录制。', 'warn');
      return false;
    }
    setRetry(null);
    setStep(1, STEP.ACTIVE);
    return runChain(['--gui', '--organize-only'], 0);
  }

  async function runCheck() {
    st.checkSawSummary = false;
    st.checkSawProblem = false;
    setBusy('check');
    await runScript(recorderPath(), ['--gui', 'check'], (l) => childLine('check', l));
    if (!st.checkSawSummary && !st.checkSawProblem) addStatus('✗ 运行环境检查未完成，请重新解压程序后再试。', 'err');
    if (st.busy === 'check') setBusy('idle');
  }

  function openFolder() {
    const dir = scriptDir();
    try {
      fs.mkdirSync(dir, { recursive: true });
      const c = process.platform === 'darwin' ? spawn('open', [dir], { detached: true, stdio: 'ignore' })
        : spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore' });
      c.on('error', () => {});
      c.unref();
    } catch (err) {
      addStatus('[错误] 无法打开文件夹：' + err.message, 'err');
    }
  }

  // ---------- HTTP ----------

  function authorized(req) {
    return parseCookies(req.headers.cookie).recorder_sid === secret;
  }

  function hostAllowed(req) {
    const h = String(req.headers.host || '').toLowerCase();
    return h === '127.0.0.1:' + port || h === 'localhost:' + port;
  }

  function send(res, code, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(body);
  }

  function readBody(req, limit) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  async function readJson(req) {
    const buf = await readBody(req, 8 * 1024 * 1024);
    if (!buf.length) return {};
    try { return JSON.parse(buf.toString('utf8')); } catch { return {}; }
  }

  const STATIC = {
    '/__recorder/index.html': ['index.html', 'text/html; charset=utf-8'],
    '/__recorder/app.js': ['app.js', 'text/javascript; charset=utf-8'],
    '/__recorder/style.css': ['style.css', 'text/css; charset=utf-8'],
  };

  function serveStatic(res, file, type) {
    let data;
    try { data = fs.readFileSync(path.join(GUI_DIR, file)); } catch {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('界面文件缺失：' + file);
      return;
    }
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'content-length': data.length });
    res.end(data);
  }

  function refuse(res, text) {
    res.writeHead(403, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end('<!doctype html><meta charset="utf-8"><body style="font:15px/1.7 -apple-system,\'PingFang SC\',\'Microsoft YaHei UI\',sans-serif;color:#1f2937;padding:40px">' + text + '</body>');
  }

  function sse(req, res) {
    lastClientSeen = Date.now();
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache',
      connection: 'keep-alive', 'x-accel-buffering': 'no',
    });
    res.write(': connected\n\n');
    clients.add(res);
    req.on('close', () => {
      clients.delete(res);
      lastClientSeen = Date.now();
    });
  }

  function upstreamHeaders(headers, base) {
    const skip = new Set(['host', 'cookie', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection']);
    const h = {};
    for (const [k, v] of Object.entries(headers)) {
      if (!skip.has(k.toLowerCase())) h[k] = v;
    }
    h.host = base.host;
    h.cookie = cookie;
    h.connection = 'close';
    return h;
  }

  function upstreamPort(base) {
    return base.port || (base.protocol === 'https:' ? 443 : 80);
  }

  // 反向代理：请求整体读入（便于 401 后重试），响应原样流式转发；会话 Cookie 在这里注入
  async function proxy(req, res) {
    if (!st.baseUrl || !cookie) {
      res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end('<!doctype html><meta charset="utf-8"><body style="font:15px/1.7 -apple-system,\'PingFang SC\',\'Microsoft YaHei UI\',sans-serif;color:#6b7280;padding:40px">尚未登录流程平台。请回到「' + brand.appName + '」，点右下角「设置」登录。</body>');
      return;
    }
    const base = new URL(st.baseUrl);
    const mod = base.protocol === 'https:' ? https : http;
    let body;
    try { body = await readBody(req, 64 * 1024 * 1024); } catch (err) {
      res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(String(err.message || err));
      return;
    }
    for (let attempt = 1; ; attempt++) {
      const upRes = await new Promise((resolve) => {
        const up = mod.request({
          host: base.hostname, port: upstreamPort(base), method: req.method, path: req.url,
          headers: upstreamHeaders(req.headers, base),
        }, resolve);
        up.on('error', () => resolve(null));
        res.on('close', () => up.destroy());
        up.end(body);
      });
      if (!upRes) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('无法连接流程平台（' + base.host + '），请检查实例地址与网络。');
        return;
      }
      if (upRes.statusCode === 401 && attempt === 1 && password && req.url.startsWith('/api/')) {
        upRes.resume();
        if (await relogin()) continue;
      }
      const headers = Object.assign({}, upRes.headers);
      for (const k of ['set-cookie', 'connection', 'keep-alive', 'transfer-encoding']) delete headers[k];
      res.writeHead(upRes.statusCode || 502, headers);
      upRes.on('error', () => res.destroy());
      upRes.pipe(res);
      return;
    }
  }

  // WebSocket 升级：把浏览器的升级请求原样转给流程平台（Cookie 同样在这里注入）
  function onUpgrade(req, socket) {
    if (!hostAllowed(req) || !authorized(req) || !st.baseUrl || !cookie) {
      socket.destroy();
      return;
    }
    const base = new URL(st.baseUrl);
    const mod = base.protocol === 'https:' ? tls : net;
    const up = mod.connect({ host: base.hostname, port: upstreamPort(base), servername: base.hostname }, () => {
      let raw = req.method + ' ' + req.url + ' HTTP/1.1\r\n';
      for (const [k, v] of Object.entries(upstreamHeaders(req.headers, base))) {
        if (k.toLowerCase() === 'connection') continue;
        raw += k + ': ' + (Array.isArray(v) ? v.join(', ') : v) + '\r\n';
      }
      raw += 'Connection: Upgrade\r\n\r\n';
      up.write(raw);
      socket.pipe(up);
      up.pipe(socket);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
    socket.on('close', () => up.destroy());
  }

  async function api(req, res, name) {
    const body = req.method === 'POST' ? await readJson(req) : {};
    switch (name) {
      case 'state':
        return send(res, 200, snapshot());
      case 'events':
        return sse(req, res);
      case 'login': {
        let base;
        try { base = normalizeBase(body.baseUrl); } catch (err) { return send(res, 200, { ok: false, error: err.message }); }
        const email = String(body.email || '').trim();
        if (!email) return send(res, 200, { ok: false, error: '实例地址和账号不能为空。' });
        if (String(body.password || '')) password = String(body.password);
        if (!password) return send(res, 200, { ok: false, error: '请填写流程平台登录密码。' });
        if (base !== st.baseUrl || email !== st.email) st.workspace = '';
        st.baseUrl = base;
        st.email = email;
        addStatus('正在用新账号登录流程平台…', 'muted');
        return send(res, 200, await doLogin({ workspace: String(body.workspace || '') }));
      }
      case 'workspaces': {
        if (!password) return send(res, 200, { ok: false, error: '请先点「设置」填写登录密码。' });
        addStatus('正在获取工作区列表…', 'muted');
        try {
          const r = await windmillLogin(st.baseUrl, st.email, password);
          cookie = r.cookie;
          st.workspaces = r.workspaces;
          return send(res, 200, { ok: true, workspaces: r.workspaces, current: st.workspace });
        } catch (err) {
          addStatus('✗ 获取工作区列表失败：' + (err.message || err), 'err');
          return send(res, 200, { ok: false, error: err.message || String(err) });
        }
      }
      case 'workspace': {
        const ws = String(body.workspace || '');
        if (!cookie || !st.workspaces.includes(ws)) {
          return send(res, 200, { ok: false, error: '该工作区不在当前账号的可用列表里，请刷新后重试。' });
        }
        return send(res, 200, applyWorkspace(ws, { switching: body.switching === true }));
      }
      case 'record':
        if (st.busy !== 'idle') return send(res, 200, { ok: false, error: '有任务正在进行中，请稍候…' });
        startRecord(); // 进度走事件流，不阻塞请求
        return send(res, 200, { ok: true });
      case 'stop':
        stopRecord();
        return send(res, 200, { ok: true });
      case 'retry-upload':
        retryUpload();
        return send(res, 200, { ok: true });
      case 'injected':
        onInjected(body);
        return send(res, 200, { ok: true });
      case 'tab': {
        if (String(body.name || '') !== 'windmill') return send(res, 200, { ok: true });
        if (!cookie || !st.workspace) {
          addStatus('请先点右下角「设置」登录流程平台，再打开「流程固化」。', 'warn');
          return send(res, 200, { ok: false, error: '未登录' });
        }
        emit({ type: 'tab', name: 'windmill', url: windmillUrl() });
        return send(res, 200, { ok: true, url: windmillUrl() });
      }
      case 'open-folder':
        openFolder();
        return send(res, 200, { ok: true });
      case 'quit':
        setImmediate(() => shutdown().then(() => process.exit(0)));
        return send(res, 200, { ok: true });
      default:
        return send(res, 404, { ok: false, error: '未知接口：' + name });
    }
  }

  async function route(req, res) {
    const u = new URL(req.url, localBase());
    const p = u.pathname;
    if (!hostAllowed(req)) return refuse(res, '拒绝访问：只接受本机地址。');
    if (p === '/__recorder' || p === '/__recorder/') {
      if (u.searchParams.get('k') === secret) {
        const q = new URLSearchParams(u.searchParams);
        q.delete('k');
        res.writeHead(302, {
          'set-cookie': 'recorder_sid=' + secret + '; Path=/; HttpOnly; SameSite=Strict',
          'cache-control': 'no-store', location: '/__recorder/' + (q.toString() ? '?' + q.toString() : ''),
        });
        res.end();
        return;
      }
      if (!authorized(req)) return refuse(res, '请从「' + brand.appName + '」打开本页面（直接输入地址无法登录）。');
      return serveStatic(res, 'index.html', 'text/html; charset=utf-8');
    }
    if (p.startsWith('/__recorder/api/')) {
      if (!authorized(req)) return send(res, 403, { ok: false, error: '会话无效，请从录制器重新打开。' });
      return api(req, res, p.slice('/__recorder/api/'.length));
    }
    if (p.startsWith('/__recorder/')) {
      const hit = STATIC[p];
      if (!hit) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return;
      }
      return serveStatic(res, hit[0], hit[1]);
    }
    if (!authorized(req)) return refuse(res, '请从「' + brand.appName + '」打开流程平台页面。');
    return proxy(req, res);
  }

  function listen() {
    return new Promise((resolve, reject) => {
      server = http.createServer((req, res) => {
        route(req, res).catch((err) => {
          try {
            if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('内部错误：' + ((err && err.message) || err));
          } catch { /* 连接已断 */ }
        });
      });
      server.on('upgrade', onUpgrade);
      const tryPort = (n, left) => {
        port = n;
        const onError = (err) => {
          server.removeListener('listening', onListening);
          if (err.code === 'EADDRINUSE' && left > 0) tryPort(n + 1, left - 1);
          else reject(err);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          port = server.address().port; // --port 0 时取系统分配的端口
          resolve(server);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, o.host);
      };
      tryPort(o.port, 30);
    });
  }

  function openExternal(url) {
    try {
      const c = process.platform === 'darwin'
        ? spawn('open', [url], { detached: true, stdio: 'ignore' })
        : spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true });
      c.on('error', () => {});
      c.unref();
    } catch { /* 打不开浏览器时把地址打印出来 */ }
  }

  async function start() {
    await listen();
    const url = handshakeUrl();
    emit({ type: 'ready', url });
    if (o.openBrowser) openExternal(url);
    if (o.boot) {
      addStatus('正在检查运行环境…', 'muted');
      Promise.all([runCheck(), restoreLogin()]).catch((err) => addStatus('[错误] ' + ((err && err.message) || err), 'err'));
    }
    if (!o.stdio) {
      idleTimer = setInterval(() => {
        // 浏览器模式：界面页全部关掉且没有任务在跑，5 分钟后自动退出（.app 壳模式下由壳决定生命周期）
        if (clients.size === 0 && st.busy === 'idle' && Date.now() - lastClientSeen > 5 * 60000) {
          shutdown().then(() => process.exit(0));
        }
      }, 60000);
      idleTimer.unref();
    }
    return url;
  }

  async function shutdown() {
    if (idleTimer) clearInterval(idleTimer);
    if (injecting) clearTimeout(injecting.timer);
    for (const c of children) {
      try { c.kill(); } catch { /* 已退出 */ }
    }
    for (const res of clients) {
      try { res.end(); } catch { /* 已断开 */ }
    }
    await new Promise((resolve) => {
      if (!server) return resolve();
      server.close(() => resolve());
      setTimeout(resolve, 1500).unref();
    });
  }

  // 壳回传（stdin JSON 行）：{ "type": "injected", "ok": true }
  function feedLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg && msg.type === 'injected') onInjected(msg);
  }

  return { start, shutdown, feedLine, state: st, snapshot, scriptDir, localBase, handshakeUrl, windmillUrl, uploadLast, relogin, runCheck };
}

module.exports = { createApp, composePrompt, buildInjectJs, fillAskBox, isEmptyRecording, domFileFor, normalizeBase, presentLine, parseCookies, saveLogin, loadLogin, clearLogin, loadBranding, DEFAULT_BRANDING, STEP, DEFAULT_PORT, PROMPT_DOM_LIMIT };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const stdio = argv.includes('--stdio');
  const portArg = argv.indexOf('--port');
  const port = Number(process.env.RECORDER_PORT || (portArg >= 0 ? argv[portArg + 1] : DEFAULT_PORT) || DEFAULT_PORT);
  const app = createApp({ stdio, port, openBrowser: !stdio && !argv.includes('--no-open') });
  app.start().then((url) => {
    if (stdio) {
      process.stdin.setEncoding('utf8');
      let buf = '';
      process.stdin.on('data', (c) => {
        buf += c;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          app.feedLine(buf.slice(0, i));
          buf = buf.slice(i + 1);
        }
      });
      // 壳退出时会关闭管道：随之退出，不留后台进程
      process.stdin.on('end', () => app.shutdown().then(() => process.exit(0)));
    } else {
      console.log(BRAND.appName + ' 已启动：' + url);
      console.log('（关闭本窗口即退出）');
    }
  }).catch((err) => {
    console.error('启动失败：' + ((err && err.message) || err));
    process.exit(1);
  });
  const bye = () => app.shutdown().then(() => process.exit(0));
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
}
