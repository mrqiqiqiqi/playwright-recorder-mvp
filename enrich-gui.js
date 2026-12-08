'use strict';
/**
 * enrich-gui.js — 录制 → DOM 伴生采集 → 上传 的统一编排器（CLI 壳与 GUI 壳共用）
 *
 * 编排逻辑放在 Node 而不是 bat 的原因：cmd 按系统 OEM 代码页（中文系统 936/GBK）逐字节
 * 解析批处理，UTF-8 中文 + LF 行尾会让 goto / ( ) 块的控制流错位（表现为双击闪退、
 * enrich 分支挂起）；且 ( ) 块内的 `exit /b %errorlevel%` 在解析期就展开成旧值，失败被吞成 0。
 * 所以 bat / sh 只负责「启动 node + pause」，路径解析、产物定位、退出码透传全在这里做。
 *
 * 接入点（recorder.js 零改动）：
 *   - 直启录制：node recorder.js --gui record → recordFlow()，不进 CLI 菜单；关闭浏览器与
 *     Inspector 窗口即结束并落盘。
 *   - 产物权威判定：文件存在且 size>0（与 recorder.js 一致）。
 *   - 「本次是否录到」：产物 mtime ≥ 录制开始时刻（findFreshScript），绝不拿旧脚本去 enrich。
 *   - 产物目录：config.json 的 SCRIPT_DIR（与 recorder.js 同一解析规则）。
 *
 * 用法：
 *   node enrich-gui.js                           对最新 rec-*.js：enrich → upload --check
 *   node enrich-gui.js record                    录制 → 仅取本次新产物 → enrich → upload --check
 *   node enrich-gui.js enrich <spec.js>          仅做 DOM 伴生采集
 *   node enrich-gui.js check  [spec.js]          仅 upload.js --check（缺省取最新产物）
 *   node enrich-gui.js upload [spec.js] [--yes]  仅真实上传（缺省取最新产物；默认进草稿）
 *   修饰：--gui（输出加 [status] 前缀，WinForms 壳协议）
 *         --since <ms>（无子命令时：只接受 mtime ≥ 该时刻的产物；GUI 录制结束自动接链时用）
 *         --upload（无子命令 / record 链路的末步由 --check 改为真实上传）
 *
 * 退出码：0 成功；1 步骤失败或无产物；2 用法错误。子进程退出码原样透传。
 *
 * 文案：命令行模式保留技术细节；--gui 模式面向业务同事——状态行不用「伴生采集 / 重放 / 三件套」等内部术语，
 *       子进程（enrich.js / upload.js）的技术输出在 GUI 模式下被压成一句结论（见 enrichLineFilter / uploadLineFilter）。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const crypto = require('node:crypto');

const PROJECT_DIR = __dirname;
const NODE_EXE = process.execPath; // 由便携 runtime 启动时，子进程沿用同一个 node
const MODES = ['record', 'enrich', 'check', 'upload'];
// FAT 系文件系统的 mtime 粒度是 2 秒，「产物新于录制开始时刻」的判定留出容差
const FRESH_TOLERANCE_MS = 2000;
// 子进程 exit 后若后代进程仍握着 stdio 管道（close 迟迟不来），最多再等这么久就收尾
const CLOSE_GRACE_MS = 2000;
// 测试用：覆盖 config.SCRIPT_DIR（recorder.js 不读它，只影响本编排器定位产物）
const SCRIPT_DIR_ENV = 'RECORDER_SCRIPT_DIR_OVERRIDE';

const IS_GUI = process.argv.includes('--gui');
function logStatus(msg) {
  if (IS_GUI) console.log('[status] ' + msg);
  else console.log(msg);
}

const USAGE = [
  '用法: node enrich-gui.js [record|enrich|upload|check] [spec.js] [--check|--upload] [--gui] [--since <ms>] [--yes]',
  '  （无子命令）        对最新 rec-*.js：enrich → upload --check',
  '  <spec.js>           等价于：对该脚本 enrich → upload --check',
  '  record              录制（recorder.js --gui record，关闭浏览器即结束）→ 仅取本次新产物 → enrich → upload --check',
  '  enrich <spec.js>    仅对指定脚本做 DOM 伴生采集',
  '  check  [spec.js]    对指定/最新脚本执行 upload.js --check（需先 node upload.js --config）',
  '  upload [spec.js]    对指定/最新脚本真实上传（默认进草稿；疑似明文密码会被拦截，确认无误可加 --yes）',
  '  --check / --upload  无子命令或 record 链路的末步：仅预检（默认）/ 真实上传（--gui 下自动 --yes）',
  '  --gui               输出加 [status] 前缀（WinForms 壳协议）',
  '  --since <ms>        只接受 mtime ≥ 该时刻（epoch 毫秒）的产物；GUI 录制结束后自动接链时使用',
  '  --organize-only     只整理（采集 DOM 快照）不上传；GUI 用内嵌页面的登录态完成上传',
].join('\n');

// ---------- 配置与产物目录 ----------

function loadConfig() {
  const p = path.join(PROJECT_DIR, 'config.json');
  let raw = fs.readFileSync(p, 'utf8');
  raw = raw.replace(/^\s*\/\/.*$/gm, ''); // 与 recorder.js 一致：容忍手改的 // 注释
  return JSON.parse(raw);
}

function resolveScriptDir(dirTemplate) {
  let dir;
  if (!dirTemplate) dir = path.join(os.homedir(), 'Documents', 'PlaywrightScripts');
  else if (/%USERPROFILE%/i.test(dirTemplate)) dir = dirTemplate.replace(/%USERPROFILE%/gi, os.homedir());
  else if (path.isAbsolute(dirTemplate)) dir = dirTemplate;
  else dir = path.resolve(PROJECT_DIR, dirTemplate);
  // macOS 上 config.json 沿用 Windows 模板时，反斜杠不是目录分隔符（否则会建出名字里带 "\" 的目录）；
  // 与 mac/recorder.platform.js 的 resolveScriptDir 保持同一口径，录制产物和编排器才找得到同一个目录
  if (process.platform !== 'win32') dir = dir.replace(/\\/g, '/');
  return path.normalize(dir);
}

function scriptDir() {
  return resolveScriptDir(process.env[SCRIPT_DIR_ENV] || loadConfig().SCRIPT_DIR);
}

// 录制产物列表（rec-*.js，size>0），按文件名升序；rec-YYYYMMDD-HHMMSS 定宽命名，字典序即时间序
function listScripts(dir) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    if (!name.startsWith('rec-') || !name.endsWith('.js')) continue;
    const p = path.join(dir, name);
    let st;
    try { st = fs.statSync(p); } catch { continue; }
    if (!st.isFile() || st.size === 0) continue;
    out.push({ name, path: p, mtimeMs: st.mtimeMs });
  }
  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return out;
}

function latestScript(dir) {
  const files = listScripts(dir === undefined ? scriptDir() : dir);
  return files.length ? files[files.length - 1].path : null;
}

// 只接受 sinceMs 之后落盘的产物：本次没录到时返回 null，绝不拿旧脚本去 enrich
function findFreshScript(sinceMs, dir) {
  const min = sinceMs - FRESH_TOLERANCE_MS;
  const files = listScripts(dir === undefined ? scriptDir() : dir).filter((f) => f.mtimeMs >= min);
  return files.length ? files[files.length - 1].path : null;
}

// ---------- 参数解析 ----------

// 返回 { ok: true, opts } 或 { ok: false, error }
function parseArgs(argv) {
  const opts = { mode: 'enrich', explicitMode: false, spec: null, upload: false, organizeOnly: false, since: null, yes: false, help: false };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--gui' || a === '--check') continue; // --gui 模块级已生效；--check 本就是默认末步
    if (a === '--upload') { opts.upload = true; continue; }
    if (a === '--organize-only') { opts.organizeOnly = true; continue; } // 只整理（采集 DOM），不上传：GUI 用内嵌页面登录态上传
    if (a === '--yes') { opts.yes = true; continue; }
    if (a === '--since') {
      const v = argv[++i];
      if (v === undefined || !/^\d{1,15}$/.test(v)) return { ok: false, error: '--since 需要一个 epoch 毫秒整数' };
      opts.since = Number(v);
      continue;
    }
    if (a === '--help' || a === '-h' || a === '/?') { opts.help = true; continue; }
    if (a.startsWith('-') && a.length > 1) return { ok: false, error: `未知选项：${a}` };
    positional.push(a);
  }
  if (opts.help) return { ok: true, opts };
  if (positional.length > 2) return { ok: false, error: '参数过多' };
  if (positional.length && MODES.includes(positional[0].toLowerCase())) {
    opts.mode = positional.shift().toLowerCase();
    opts.explicitMode = true;
  }
  if (positional.length) {
    // 无子命令时，裸位置参数只接受脚本路径（防止把拼错的子命令当成产物路径去跑链路）
    if (!opts.explicitMode && !/\.js$/i.test(positional[0])) {
      return { ok: false, error: `未知子命令：${positional[0]}（可用：${MODES.join(' | ')}）` };
    }
    opts.spec = positional[0];
  }

  const defaultChain = !opts.explicitMode; // 无子命令 = 对最新产物 enrich → 末步
  if (opts.mode === 'enrich' && opts.explicitMode && !opts.spec) {
    return { ok: false, error: 'enrich 需要指定 <spec.js>（不带子命令 = 对最新产物执行 enrich → --check）' };
  }
  if (opts.mode === 'record' && opts.spec) {
    return { ok: false, error: 'record 不接受 spec.js 参数（产物目录来自 config.json 的 SCRIPT_DIR）' };
  }
  if (opts.upload && !defaultChain && opts.mode !== 'record') {
    return { ok: false, error: '--upload 只用于无子命令或 record 链路（upload 子命令本身就是真实上传）' };
  }
  if (opts.organizeOnly && !defaultChain) {
    return { ok: false, error: '--organize-only 只用于无子命令模式（录制后整理，不上传）' };
  }
  if (opts.since !== null && !defaultChain) {
    return { ok: false, error: '--since 只用于无子命令模式（对最新产物执行）' };
  }
  if (opts.yes && opts.mode !== 'upload' && !opts.upload) {
    return { ok: false, error: '--yes 只用于 upload 子命令或 --upload 链路' };
  }
  return { ok: true, opts };
}

// ---------- 子进程 ----------

// 逐行转发子进程输出；console 模式下剥掉 recorder.js 的 [status] 协议前缀。
// lineFilter(line)：返回 null 表示不显示，返回字符串表示替换后显示（GUI 模式用来把技术输出压成人话）
function forward(readable, writable, stripStatus, lineFilter) {
  let buf = '';
  let flushed = false;
  readable.setEncoding('utf8');
  const flush = () => {
    if (flushed) return;
    flushed = true;
    if (buf) writable.write(buf);
  };
  readable.on('data', (chunk) => {
    buf += chunk;
    while (true) {
      const m = /\r\n|\n|\r/.exec(buf);
      if (!m) break;
      if (m[0] === '\r' && m.index === buf.length - 1) break; // 可能是跨 chunk 的 CRLF，等下一块
      let line = buf.slice(0, m.index);
      buf = buf.slice(m.index + m[0].length);
      if (stripStatus) line = line.replace(/^\[status\] /, '');
      if (lineFilter) {
        const filtered = lineFilter(line);
        if (filtered === null) continue;
        if (typeof filtered === 'string') line = filtered;
      }
      writable.write(line + '\n');
    }
  });
  readable.on('end', flush);
  readable.on('close', flush);
  readable.on('error', flush);
}

// GUI 模式：enrich.js 的技术输出只留错误，步数解析出来供总结（命令行模式原样透传）
function enrichLineFilter(info) {
  if (!IS_GUI) return null;
  return (line) => {
    if (!line.startsWith('[enrich] ')) return line;
    const m = line.match(/^\[enrich\] 步骤 (\d+) \/ 事件 \d+ \/ missing (\d+)/);
    if (m) { info.steps = Number(m[1]); info.missing = Number(m[2]); return null; }
    if (/完成：|DOM 载体|manifest|spec 未改写/.test(line)) return null;
    return line;
  };
}

// GUI 模式：upload.js 的阶段/幂等键等技术行隐藏，[ok]/[error]/[warn] 前缀换成符号
function uploadLineFilter() {
  if (!IS_GUI) return null;
  const prefix = { ok: '✓ ', error: '✗ ', warn: '⚠ ', draft: '', dom: '', '回退指引': '回退指引：' };
  return (line) => {
    if (line.startsWith('[phase] ') || line.startsWith('[info] ')) return null;
    if (line.startsWith('--check 完成')) return '上传前检查通过（配置、文件、连接均正常）。';
    const m = line.match(/^\[(ok|error|warn|draft|dom|session|回退指引)\] /);
    if (!m) return line;
    if (m[1] === 'session') return null;
    const rest = m[1] === '回退指引' ? line.slice(m[0].length).replace(/^回退指引：\s*/, '') : line.slice(m[0].length);
    return prefix[m[1]] + rest;
  };
}

// 跑 node <script> args...，逐行转发输出，返回子进程退出码（null 视为 1）
function runNode(script, args, opts) {
  const stripStatus = !!(opts && opts.stripStatus);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(NODE_EXE, [path.join(PROJECT_DIR, script), ...args], {
        cwd: PROJECT_DIR,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      logStatus(`启动 ${script} 失败：${err.message}`);
      resolve(1);
      return;
    }
    forward(child.stdout, process.stdout, stripStatus, opts && opts.lineFilter);
    forward(child.stderr, process.stderr, false, opts && opts.lineFilter); // enrich.js 的步骤汇总走 stderr

    let code = null;
    let timer = null;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(code == null ? 1 : code);
    };
    // exit 后给 stdio 一个排空窗口；若后代进程仍握着管道（close 不来），到点强制收尾
    child.on('exit', (c) => {
      code = c;
      timer = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); finish(); }, CLOSE_GRACE_MS);
    });
    child.on('close', finish);
    child.on('error', (err) => {
      logStatus(`启动 ${script} 失败：${err.message}`);
      code = 1;
      finish();
    });
  });
}
// ---------- 流程步骤 ----------
// 面向人的文案：命令行保留技术细节；GUI（--gui）给业务同事看，不用「伴生采集/重放/三件套」等内部术语。

function hasWindmillConfig() {
  return fs.existsSync(path.join(PROJECT_DIR, 'windmill.config.json'));
}

// 该脚本是否已整理过：manifest.json 指向它且 hash 一致、同目录有 DOM 快照（与 upload.js 三件套预检同口径）
function isEnriched(spec) {
  try {
    const dir = path.dirname(spec);
    const manFile = path.join(dir, 'manifest.json');
    if (!fs.existsSync(manFile)) return false;
    const man = JSON.parse(fs.readFileSync(manFile, 'utf8'));
    if (!man.scriptSha256) return false;
    const actual = crypto.createHash('sha256').update(fs.readFileSync(spec)).digest('hex');
    if (String(man.scriptSha256).toLowerCase() !== actual) return false;
    return fs.readdirSync(dir).some((f) => /^rec-.*\.dom\.json$/.test(f));
  } catch { return false; }
}

// 未配置时的下一步指引：GUI 里点「设置」，命令行里跑向导
function configHint() {
  return IS_GUI ? '点右下角「设置」填写实例地址、工作区和 Token。' : '首次配置：node upload.js --config（token 一次粘贴、不回显）';
}

function uploadLabel(realUpload) {
  return realUpload ? '上传（upload.js，默认进草稿）…' : '上传预检（upload.js --check：校验+预检+测试连接）…';
}
// 录制入口：Windows 走 recorder.js（零改动）；macOS 走 mac/recorder-mac.js（recorder.js 的「停止并保存」
// 与自检是 Windows 专属实现，且本体不可改）。两者共用同一套 --gui <check|record|stop> 输出协议（[status] 前缀）
function recorderScript(platform) {
  return (platform || process.platform) === 'darwin' ? path.join('mac', 'recorder-mac.js') : 'recorder.js';
}
function uploadLabelGui(realUpload) {
  return realUpload ? '正在上传到 Windmill（默认存为草稿）…' : '正在检查上传环境（配置、文件、连接）…';
}
const ENRICH_LABEL_GUI = '正在自动整理脚本：重放一遍操作，采集每一步的页面 DOM 快照…';
const NO_SCRIPT_GUI = '还没有录制过脚本，请先点「开始录制」。';
const NOTHING_RECORDED_GUI = '没有录到任何操作，脚本未保存。请重新录制，操作完成后再关闭浏览器。';

// ① 完善脚本（enrich.js 重放）；返回 enrich.js 的退出码
async function runEnrichStep(spec, label) {
  logStatus(IS_GUI ? ENRICH_LABEL_GUI : label);
  const info = { steps: 0, missing: 0 };
  const code = await runNode('enrich.js', [spec], { lineFilter: enrichLineFilter(info) });
  if (code === 0) {
    logStatus(IS_GUI
      ? `脚本整理完成：已为 ${info.steps} 步采集页面 DOM 快照${info.missing > 0 ? `（其中 ${info.missing} 步未采集到）` : ''}。`
      : 'enrich 完成。');
  } else {
    logStatus(IS_GUI
      ? `自动整理脚本失败（退出码 ${code}），后续上传已跳过。可点「重新整理脚本」重试；反复失败请联系管理员。`
      : `enrich 失败（退出码 ${code}）：伴生载体未生成，上传环节跳过。可稍后手动重试：node enrich.js "${spec}"`);
  }
  return code;
}

// ② 末步：upload.js --check（默认）或真实上传；返回退出码。
// 真实上传时，显式 --yes 才自动确认疑似明文密码；GUI 没有控制台可补确认，按钮即意图，自动带 --yes。
async function runUploadStep(spec, realUpload, yes, label) {
  if (!hasWindmillConfig()) {
    if (realUpload) {
      logStatus(IS_GUI
        ? '还没有配置 Windmill 上传，无法上传。' + configHint()
        : '未配置 Windmill（windmill.config.json 缺失），无法上传。' + configHint());
      return 1;
    }
    logStatus(IS_GUI
      ? '尚未配置 Windmill 上传，已跳过检查；配置后即可上传。'
      : '未配置 Windmill（windmill.config.json 缺失），跳过上传预检。');
    logStatus(configHint());
    return 0;
  }
  logStatus(IS_GUI ? uploadLabelGui(realUpload) : label);
  let args;
  if (!realUpload) args = [spec, '--check'];
  else if (IS_GUI || yes) args = [spec, '--yes'];
  else args = [spec];
  return runNode('upload.js', args, { lineFilter: uploadLineFilter() });
}

// 无子命令：对「最新」或「--since 之后」的产物 enrich → 末步
async function runDefaultChain(opts) {
  const spec = opts.since !== null ? findFreshScript(opts.since) : latestScript();
  if (!spec) {
    if (IS_GUI) logStatus(opts.since !== null ? NOTHING_RECORDED_GUI : NO_SCRIPT_GUI);
    else logStatus('暂无录制产物（rec-*.js），请先录制。');
    return 1;
  }
  logStatus(IS_GUI ? `处理的脚本：${path.basename(spec)}` : `目标产物：${spec}`);
  // 已整理过（manifest 同源 + 同目录有 DOM 快照）的脚本：上传或只整理模式下都不重复整理
  if ((opts.upload || opts.organizeOnly) && isEnriched(spec)) {
    if (!IS_GUI) logStatus('[跳过 enrich] 该脚本已有同源 DOM 与 manifest。');
    if (IS_GUI) logStatus('脚本已整理过。');
  } else {
    const enrichCode = await runEnrichStep(spec, '【1/2】DOM 伴生采集（enrich.js 重放）…');
    if (enrichCode !== 0) return enrichCode;
  }
  if (opts.organizeOnly) {
    if (!IS_GUI) logStatus('[完成] 脚本已整理，跳过上传。');
    return 0;
  }
  const upCode = await runUploadStep(spec, opts.upload, opts.yes, `【2/2】${uploadLabel(opts.upload)}`);
  if (upCode === 0 && IS_GUI) {
    if (opts.upload) logStatus('上传完成。');
    else if (hasWindmillConfig()) logStatus('一切就绪：脚本已整理并通过上传检查，可以点「上传脚本」。');
  }
  return upCode;
}

// record：直启录制 → 只认本次新产物 → enrich → 末步
async function runRecordChain(opts) {
  const startedAt = Date.now();
  logStatus(IS_GUI
    ? '正在启动录制：在弹出的浏览器里完成操作后，关闭浏览器窗口即可结束。'
    : '【1/3】启动录制（关闭浏览器与 Playwright Inspector 窗口即结束）…');
  const recCode = await runNode(recorderScript(), ['--gui', 'record'], { stripStatus: !IS_GUI });
  if (recCode !== 0) {
    logStatus(IS_GUI
      ? `录制未能正常结束（退出码 ${recCode}），请联系管理员。`
      : `录制进程异常退出（退出码 ${recCode}），伴生采集与上传已跳过。`);
    return recCode;
  }
  const spec = findFreshScript(startedAt);
  if (!spec) {
    logStatus(IS_GUI ? NOTHING_RECORDED_GUI : '【2/3】本次未生成录制产物（未录制任何操作或窗口被强关），伴生采集与上传已跳过。');
    return 1;
  }
  logStatus(IS_GUI ? `录制完成：${path.basename(spec)}` : `【2/3】录制产物：${spec}`);
  if (!IS_GUI) logStatus('       开始 DOM 伴生采集（enrich.js 重放，Edge 无头）…');
  const enrichCode = await runEnrichStep(spec, '       DOM 伴生采集中…');
  if (enrichCode !== 0) return enrichCode;
  const upCode = await runUploadStep(spec, opts.upload, opts.yes, `【3/3】${uploadLabel(opts.upload)}`);
  if (upCode === 0) {
    const checked = hasWindmillConfig();
    if (IS_GUI) {
      if (opts.upload) logStatus('上传完成。');
      else if (checked) logStatus('一切就绪：脚本已整理并通过上传检查，可以点「上传脚本」。');
    } else if (opts.upload) {
      logStatus('[完成] 已上传。');
    } else if (checked) {
      logStatus(`[完成] 三件套就绪并通过预检。上传：node enrich-gui.js upload "${spec}"`);
    } else {
      logStatus(`[完成] 三件套已生成（未配置 Windmill，跳过预检）。上传：node enrich-gui.js upload "${spec}"`);
    }
  }
  return upCode;
}

async function runEnrichOnly(opts) {
  return runEnrichStep(opts.spec, `DOM 伴生采集（enrich.js）：${opts.spec}`);
}

async function runUploadOnly(opts) {
  const realUpload = opts.mode === 'upload';
  const spec = opts.spec || latestScript();
  if (!spec) {
    logStatus(IS_GUI ? NO_SCRIPT_GUI : '暂无录制产物（rec-*.js），请先录制。');
    return 1;
  }
  if (!fs.existsSync(spec)) {
    logStatus(IS_GUI ? `找不到脚本文件：${path.basename(spec)}` : `产物不存在：${spec}`);
    return 1;
  }
  logStatus(IS_GUI ? `处理的脚本：${path.basename(spec)}` : `目标产物：${spec}`);
  if (!hasWindmillConfig()) {
    logStatus(IS_GUI
      ? `还没有配置 Windmill 上传，无法${realUpload ? '上传' : '检查'}。` + configHint()
      : `未配置 Windmill（windmill.config.json 缺失），无法执行${realUpload ? '上传' : '上传预检'}。${configHint()}`);
    return 1;
  }
  return runUploadStep(spec, realUpload, opts.yes, uploadLabel(realUpload));
}
async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed.ok) {
    logStatus(`参数错误：${parsed.error}`);
    console.log(USAGE);
    return 2;
  }
  const opts = parsed.opts;
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  switch (opts.mode) {
    case 'record': return runRecordChain(opts);
    case 'enrich': return opts.explicitMode ? runEnrichOnly(opts) : runDefaultChain(opts);
    case 'check':
    case 'upload': return runUploadOnly(opts);
    default: return 2;
  }
}

if (require.main === module) {
  // 用 exitCode 而非 exit()：让已排队的 stdout 写入刷完再退出，GUI 壳不丢最后一行状态
  main().then((code) => { process.exitCode = code; }, (e) => {
    logStatus('失败：' + (e && e.message || e));
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, findFreshScript, latestScript, listScripts, resolveScriptDir, loadConfig, isEnriched, recorderScript, USAGE };
