'use strict';
/**
 * enrich.js — DOM 伴生载体（T-41 / ADR-003 方案 A1：录后重放采集）
 *
 * 输入：codegen 原始 spec（.js，javascript/library 模板）
 * 输出：同目录 rec-<ts>.dom.json（伴生载体） + manifest.json（旁挂元数据）
 *
 * 机制：
 *   1. 离线解析 spec → 动作步骤模型（页面别名 / 调用链 / 动作 / 参数）
 *   2. 启动浏览器重放：每步先对目标 locator 取 ariaSnapshot({ mode:'ai', depth })，再执行动作；
 *   3. 导航（goto/goBack/goForward/reload）后取页面级快照；导航后的首个非导航步再取一次页面级快照
 *   4. 失败步标 kind='missing'，不中断后续步骤
 *   5. 事件流超 2MB（E-DOM-02）或超 100 条 → 截断（truncated=true），保留前 100 条
 *   6. 原 .js 只读不改：开跑前后双 hash 自证（红线）
 *
 * data-pw 失配对策（任务单「二选一」，本实现实现 ①）：
 *   ① addInitScript 注入 data-pw 属性 —— 任务单的风险描述是「codegen 用 data-pw 选择器，
 *      真实页面无此属性导致 locator 失配」。对本机 playwright-core 1.65.2 源码核实的结论：
 *      JavaScript 语言生成器输出 getByRole/getByLabel/locator(css) 等语义选择器
 *      （coreBundle.js locatorGenerators.ts JavaScriptLocatorFactory），生成器不向页面写 data-pw；
 *      coreBundle 中 'data-pw' 仅出现于录制器光标样式（data-pw-cursor）。
 *      本实现保留 addInitScript 注入入口（dataPwMap 选项，实现任务单的对策①），默认不启用；
 *      真实失配（DOM 漂移）由步骤级 try/catch 兜底为 kind='missing'，不中断。
 *   （② 内存 Proxy 记录调用链：未采用，见《实现偏差报告》。）
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_JSON_BYTES = 2 * 1024 * 1024; // E-DOM-02：载体超 2MB 截断
const MAX_KEEP = 100;                   // 截断保留前 100 条
const DEFAULT_DEPTH = 6;
// 官方指引（playwright-core 自带 agent skill）：快照"按元素/区域拍、限深度、不拍整页"。
// 整页基线只拍浅层结构（默认 3）；动作步拍目标元素 + 其所在容器（不超过 scopeMaxChars）
const DEFAULT_PAGE_DEPTH = 3;
const DEFAULT_SCOPE_MAX_CHARS = 6000;
const ACTION_TIMEOUT_MS = 60000;

// 错误目录（T-38 ADR-003）：E-DOM-01 重放失败；E-DOM-02 载体超限
const ERR = { DOM01: 'E-DOM-01', DOM02: 'E-DOM-02' };

module.exports = {
  parseSteps,
  enrichFile,
  buildManifest,
  sha256File,
  ts,
  ERR,
  MAX_JSON_BYTES,
  MAX_KEEP,
  DEFAULT_DEPTH,
  DEFAULT_PAGE_DEPTH,
  DEFAULT_SCOPE_MAX_CHARS,
};

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase();
}

function ts() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// ================= 源码解析 =================
// codegen javascript/library 模板（playwright-core 1.65.2，coreBundle.js javascript.ts）：
//   const { chromium } = require('playwright');
//   (async () => {
//     const browser = await chromium.launch();
//     const context = await browser.newContext();
//     const page = await context.newPage();        // openPage：可能跟 await page.goto(url);
//     await page.<链>.<动作>(<参数>);
//     ...
//     await context.close();
//     await browser.close();
//   })();
// 多页面别名 page / page1 / page2…；openPage 生成 const pageN = await context.newPage();
// 弹窗信号生成：const page1Promise = page.waitForEvent('popup'); … const page1 = await page1Promise;
//
// 解析策略：逐行剥注释 → 匹配「await <alias>.<链>」→ 用正向状态机把链拆成调用段数组
// [{ ident, args }...]，末段为动作，其余为 locator 滤链（原样回放）。

const PAGE_VAR_RE = /^[A-Za-z_$][\w$]*$/;

function parseSteps(source) {
  const lines = source.split('\n');
  const steps = [];
  let inBlock = false; // 跨行块注释状态

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const r = stripComments(line);
    if (r.blockEntered) { inBlock = true; }
    if (r.blockExited) { inBlock = false; }
    if (inBlock || r.blockEntered) continue; // 注释行（进入块且未闭合 → 后续行由 inBlock 消化）
    const trimmed = r.text.trim();
    if (!trimmed) continue;

    // 跳过非动作形态
    if (/^const\s+[\w$]+\s*=\s*await\s+context\.newPage\(\)/.test(trimmed)) continue;   // openPage 声明
    if (/^const\s+[\w$]*Promise\s*=/.test(trimmed)) continue;                            // waitForEvent 声明
    if (/^const\s+download\w*\s*=\s*await/.test(trimmed)) continue;
    if (/^const\s+[\w$]+\s*=\s*await\s+[\w$]*Promise/.test(trimmed)) continue;           // const page1 = await page1Promise;
    if (/^await\s+context\.(close|storageState)/.test(trimmed)) continue;
    if (/^await\s+browser\.close/.test(trimmed)) continue;
    if (/^\(\async|^\(async|^\}\)\(\);?/.test(trimmed)) continue;

    // 主形态：await <alias>.<rest>
    const m = trimmed.match(/^await\s+([A-Za-z_$][\w$]*)\.(.+?);?\s*$/);
    if (!m) continue;
    const alias = m[1];
    if (!PAGE_VAR_RE.test(alias)) continue;
    const rest = m[2];

    // 链解析（正向状态机，正确处理字符串/嵌套括号）
    const calls = parseCallChain(rest);
    if (!calls.length) continue;
    const last = calls[calls.length - 1];
    if (!/^[\w$]+$/.test(last.ident)) continue; // 动作必须是简单标识符

    // 滤链 = 除末段外的调用段（还原原文）
    const chainSrc = calls.slice(0, -1).map(callSrc).join('.');
    // 参数 = 末段参数原文（可能为空）
    const argsSrc = last.args.trim();

    steps.push({
      lineNo: idx + 1,
      alias,
      chainSrc,
      action: last.ident,
      argsSrc,
      raw: trimmed,
    });
  }
  return steps;

  function callSrc(c) { return c.args !== null ? `${c.ident}(${c.args})` : c.ident; }

  function stripComments(text) {
    let out = '';
    let i = 0;
    let inStr = null;
    let blockEntered = false;
    let blockExited = false;
    while (i < text.length) {
      const c = text[i];
      if (inStr) {
        out += c;
        if (c === '\\') { out += text[i + 1] || ''; i += 2; continue; }
        if (c === inStr) inStr = null;
        i++;
        continue;
      }
      if (c === '\'' || c === '"') { inStr = c; out += c; i++; continue; }
      if (c === '/' && text[i + 1] === '/') return { text: out, blockEntered, blockExited }; // 行注释：丢弃行尾
      if (c === '/' && text[i + 1] === '*') {
        const end = text.indexOf('*/', i + 2);
        if (end === -1) { blockEntered = true; return { text: out, blockEntered, blockExited }; }
        blockExited = true;
        i = end + 2;
        continue;
      }
      out += c;
      i++;
    }
    return { text: out, blockEntered, blockExited };
  }

  // 正向状态机：拆「ident(args).ident(args)...」链
  // 返回 [{ ident, args }...]，args 为参数原文（无括号调用如 first() args=''）
  function parseCallChain(rest) {
    const calls = [];
    let cur = '';
    let i = 0;
    while (i < rest.length) {
      const c = rest[i];
      if (c === '.') { /* 段分隔：ident 结束（后面遇 ( 才是调用；否则继续拼 ident，如 page1 */ 
        // 收尾当前 ident 为「无参段」候选：仅当后续是标识符才合法
        if (cur.trim()) { calls.push({ ident: cur.trim(), args: null }); }
        cur = '';
        i++;
        continue;
      }
      if (c === '(') {
        // 配平闭括号
        let depth = 1;
        let j = i + 1;
        let s2 = null;
        while (j < rest.length) {
          const d = rest[j];
          if (s2) { if (d === '\\') { j += 2; continue; } if (d === s2) s2 = null; j++; continue; }
          if (d === '\'' || d === '"') { s2 = d; j++; continue; }
          if (d === '(') depth++;
          else if (d === ')') { depth--; if (depth === 0) break; }
          j++;
        }
        if (depth !== 0) return []; // 括号不闭合（跨行等复杂形态）→ 放弃该行
        calls.push({ ident: cur.trim(), args: rest.slice(i + 1, j) });
        cur = '';
        i = j + 1;
        // 跳过尾随 ; 与空白
        while (i < rest.length && /\s/.test(rest[i])) i++;
        if (rest[i] === ';') i++;
        continue;
      }
      if (c === ';') { i++; continue; }
      cur += c;
      i++;
    }
    if (cur.trim()) calls.push({ ident: cur.trim(), args: null });
    // 清洗：过滤空 ident
    return calls.filter((c) => c.ident);
  }
}

// ================= manifest =================
function buildManifest({ scriptPath, stepsTotal, events, depth, pageDepth, truncated, startedAt, finishedAt }) {
  return {
    version: 1,
    generator: 'enrich.js (T-41 / ADR-003 A1)',
    script: path.basename(scriptPath),
    scriptSha256: sha256File(scriptPath),
    stepCount: stepsTotal,
    domStepCount: events.filter((e) => e.kind !== 'page' && e.kind !== 'missing').length,
    pageSnapshotCount: events.filter((e) => e.kind === 'page').length,
    missingCount: events.filter((e) => e.kind === 'missing').length,
    capturedCount: events.length,
    depth,
    pageDepth,
    truncated,
    maxJsonBytes: MAX_JSON_BYTES,
    maxKeep: MAX_KEEP,
    startedAt,
    finishedAt,
    playwrightVersion: require('playwright-core/package.json').version,
  };
}

// ================= 主流程 =================
/**
 * @param {string} specPath codegen spec .js 绝对路径
 * @param {object} opts
 *   - depth      目标元素 / 容器 ariaSnapshot 深度（默认 6）
 *   - pageDepth  页面级基线快照深度（默认 3；官方指引：限深度、不拍整页）
 *   - scopeMaxChars  动作步容器快照上限字符数（默认 6000，超出则取更小的祖先）
 *   - headless   无头重放（默认 true）
 *   - channel    浏览器通道（默认 msedge，与 recorder.js 一致；测试可用 chromium）
 *   - outDir     产物目录（默认 spec 同目录）
 *   - dataPwMap  data-pw 注入映射（对策①入口，默认不启用）
 *   - logger     日志函数
 */
async function enrichFile(specPath, opts = {}) {
  const log = opts.logger || (() => {});
  const depth = Number.isInteger(opts.depth) ? opts.depth : DEFAULT_DEPTH;
  const pageDepth = Number.isInteger(opts.pageDepth) ? opts.pageDepth : Math.min(depth, DEFAULT_PAGE_DEPTH);
  const scopeMaxChars = Number.isInteger(opts.scopeMaxChars) ? opts.scopeMaxChars : DEFAULT_SCOPE_MAX_CHARS;
  const headless = 'headless' in opts ? !!opts.headless : true;
  const channel = opts.channel || 'msedge';
  const outDir = opts.outDir || path.dirname(specPath);

  if (!fs.existsSync(specPath)) throw new Error(`${ERR.DOM01}: spec 不存在 ${specPath}`);
  const scriptSha = sha256File(specPath);
  const beforeBytes = fs.statSync(specPath).size;
  const source = fs.readFileSync(specPath, 'utf8');
  const steps = parseSteps(source);
  if (!steps.length) throw new Error(`${ERR.DOM01}: spec 无可解析动作步骤（未录制任何操作？）`);

  const startedAt = new Date().toISOString();
  const { chromium } = require('playwright');
  let browser = null;
  const events = [];
  let truncated = false;
  const pages = new Map();

  const failSoft = (step, phase, err) => {
    events.push({
      step: events.length + 1,
      kind: 'missing',
      line: step.lineNo,
      alias: step.alias,
      action: step.action,
      phase,
      reason: String(err && err.message || err).slice(0, 500),
      capturedAt: new Date().toISOString(),
    });
  };

  try {
    const launchOpts = { headless };
    if (channel) launchOpts.channel = channel;
    browser = await chromium.launch(launchOpts);
    const context = await browser.newContext();
    // 对策①：data-pw 属性注入（调用方提供映射才启用）
    if (opts.dataPwMap && typeof opts.dataPwMap === 'object') {
      const map = { ...opts.dataPwMap };
      await context.addInitScript((m) => {
        const apply = () => {
          for (const [sel, pw] of Object.entries(m)) {
            try { document.querySelectorAll(sel).forEach((el) => el.setAttribute('data-pw', pw)); } catch { /* 忽略 */ }
          }
        };
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', apply, { once: true });
        else apply();
      }, map);
    }
    const firstPage = await context.newPage();
    pages.set('page', firstPage);

    let afterNavigation = true; // 首步前视为「导航后」——先拍页面级基线快照
    let lastYaml = null;         // 上一步的快照内容（用于去重）
    let lastYamlStep = 0;

    for (const step of steps) {
      if (truncated) break;

      // 按需补建页面别名（page1/page2…）
      if (!pages.has(step.alias)) {
        try { pages.set(step.alias, await context.newPage()); }
        catch (err) { failSoft(step, 'openPage', err); continue; }
      }
      const page = pages.get(step.alias);

      try {
        const ev = await replayStep(page, step, { depth, pageDepth, scopeMaxChars, afterNavigation, log });
        if (ev) {
          ev.step = events.length + 1; // 统一编号（1 起）
          // 整页基线去重（Playwright 的 agent 用法：整页 AI 快照每个页面只拍一次）：
          // 「导航后首步」的页面级基线若与上一步（导航步）完全相同，只记引用 sameAsStep；动作步自身的元素快照不去重
          if (ev.yaml) {
            if (ev.kind === 'page' && !ev.navigation && lastYaml === ev.yaml) { ev.yaml = ''; ev.sameAsStep = lastYamlStep; }
            else if (ev.kind === 'page') { lastYaml = ev.yaml; lastYamlStep = ev.step; }
          }
          events.push(ev);
          // 导航判定：显式导航动作，或该步动作自身触发了 URL 变化（点击链接等）
          afterNavigation = isNavAction(step.action) || !!ev.navigatedByAction;
        } else {
          afterNavigation = isNavAction(step.action);
        }
      } catch (err) {
        failSoft(step, 'replay', err);
        afterNavigation = isNavAction(step.action);
      }

      // 双门限检查（每步）
      const size = Buffer.byteLength(JSON.stringify(events), 'utf8');
      if (size > MAX_JSON_BYTES || events.length >= MAX_KEEP) {
        truncated = true;
        log(`${ERR.DOM02}: 事件流达上限（${size}B / ${events.length} 条），截断保留前 ${MAX_KEEP} 条`);
        break;
      }
    }

    try { await browser.close(); } catch { /* ignore */ }
  } finally {
    if (browser) { try { await browser.close(); } catch { /* 已关 */ } }
  }

  if (events.length > MAX_KEEP) {
    events.length = MAX_KEEP;
    truncated = true;
  }
  const finishedAt = new Date().toISOString();

  // 产物 1：rec-<ts>.dom.json
  const dom = {
    version: 1,
    script: path.basename(specPath),
    scriptSha256: scriptSha,
    depth,
    generatedAt: finishedAt,
    truncated,
    events,
  };
  fs.mkdirSync(outDir, { recursive: true });
  const domFile = path.join(outDir, `rec-${ts()}.dom.json`);
  fs.writeFileSync(domFile, JSON.stringify(dom, null, 2), 'utf8');

  // 产物 2：manifest.json（旁挂）
  const manifest = buildManifest({ scriptPath: specPath, stepsTotal: steps.length, events, depth, pageDepth, truncated, startedAt, finishedAt });
  const manifestFile = path.join(outDir, 'manifest.json');
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2), 'utf8');

  // 红线自证
  const afterSha = sha256File(specPath);
  const afterBytes = fs.statSync(specPath).size;
  const specUntouched = afterSha === scriptSha && afterBytes === beforeBytes;

  return { domFile, manifestFile, manifest, dom, stepsTotal: steps.length, specUntouched };
}

function isNavAction(a) {
  return a === 'goto' || a === 'goBack' || a === 'goForward' || a === 'reload';
}

// ================= 单步重放 =================
// 动作步的局部快照（官方指引：snapshot an element instead of the whole page）：
// 优先目标所在的 landmark（main/nav/form/dialog…）；否则从目标向上取不超过 maxChars 的最大祖先快照
async function scopeSnapshot(page, loc, depth, maxChars) {
  const landmarkXp = 'xpath=ancestor-or-self::*[self::main or self::nav or self::form or self::section[@aria-label] or @role="main" or @role="navigation" or @role="dialog" or @role="form"][1]';
  try {
    const lm = loc.locator(landmarkXp);
    if (await lm.count() > 0) {
      const y = await lm.ariaSnapshot({ mode: 'ai', depth });
      if (y && y.length <= maxChars) return { yaml: y, level: 'landmark' };
    }
  } catch { /* 回退到祖先启发式 */ }
  let best = null;
  for (let up = 1; up <= 6; up++) {
    try {
      const anc = loc.locator(`xpath=ancestor::*[${up}]`);
      if (await anc.count() === 0) break;
      const y = await anc.ariaSnapshot({ mode: 'ai', depth });
      if (!y || y.length > maxChars) break;
      best = { yaml: y, level: up };
    } catch { break; }
  }
  return best;
}

async function replayStep(page, step, { depth, pageDepth, scopeMaxChars, afterNavigation }) {
  const capturedAt = new Date().toISOString();

  // ① 导航类：执行 goto 后取页面级快照
  if (isNavAction(step.action)) {
    await runAction(page, step, {});
    const yaml = await page.ariaSnapshot({ mode: 'ai', depth: pageDepth });
    return {
      kind: 'page',
      navigation: true,
      alias: step.alias,
      action: step.action,
      url: stripQuotes(step.argsSrc),
      yaml,
      capturedAt,
    };
  }

  // ② close 类：无快照
  if (step.action === 'close') {
    await runAction(page, step, {});
    return { kind: 'close', alias: step.alias, action: 'close', capturedAt };
  }

  // ③ 动作类
  const locSrc = step.chainSrc ? `${step.alias}.${step.chainSrc}` : null;

  // ③-a 导航后的首步 → 取页面级快照（导航后基线），然后照常执行动作
  // （任务单：导航后的首步取页面级快照——快照是基线，动作不丢）
  if (afterNavigation) {
    const urlBefore = page.url();
    const yaml = await page.ariaSnapshot({ mode: 'ai', depth: pageDepth });
    // 目标元素 + 所在容器的局部快照，拿 ref（Playwright agent 用法：ref → getByRef().normalize()）
    let ref = null;
    let targetYaml = null;
    let scope = null;
    if (locSrc) {
      try {
        const loc = rebuildLocator(page, locSrc);
        targetYaml = await loc.ariaSnapshot({ mode: 'ai', depth });
        ref = extractRefFromYaml(targetYaml);
        scope = await scopeSnapshot(page, loc, depth, scopeMaxChars);
      } catch { /* 元素未找到等情况：保留页面级基线 */ }
    }
    await runAction(page, step, {});
    const navByAction = page.url() !== urlBefore; // 动作触发导航（点击链接等）
    return {
      kind: 'page',
      navigation: false,
      navigatedByAction: navByAction,
      alias: step.alias,
      action: step.action,
      selector: locSrc,
      ref,
      targetYaml,
      scopeYaml: scope ? scope.yaml : null,
      scopeLevel: scope ? scope.level : null,
      yaml,
      capturedAt,
    };
  }

  // ③-b 常规动作：先对目标 locator 取快照，再执行动作
  let yaml;
  let ref = null;
  let scope = null;
  if (locSrc) {
    const loc = rebuildLocator(page, locSrc);
    yaml = await loc.ariaSnapshot({ mode: 'ai', depth });
    ref = extractRefFromYaml(yaml);
    scope = await scopeSnapshot(page, loc, depth, scopeMaxChars);
  } else {
    yaml = await page.ariaSnapshot({ mode: 'ai', depth: pageDepth });
  }
  const urlBefore = page.url();
  await runAction(page, step, {});
  const navByAction = page.url() !== urlBefore; // 动作触发导航（点击链接等）
  return {
    kind: step.action,
    alias: step.alias,
    action: step.action,
    selector: locSrc || step.alias,
    ref,
    scopeYaml: scope ? scope.yaml : null,
    scopeLevel: scope ? scope.level : null,
    navigatedByAction: navByAction,
    yaml,
    capturedAt,
  };
}

// 重建 locator：page.<chainSrc> 原样求值（链内是生成器语义代码）
function rebuildLocator(page, locSrc) {
  const expr = locSrc.replace(/^page/, 'page');
  // eslint-disable-next-line no-new-func
  const fn = new Function('page', `return ${expr};`);
  const loc = fn(page);
  if (!loc || typeof loc.ariaSnapshot !== 'function') {
    throw new Error('locator 重建结果不是 Locator: ' + locSrc);
  }
  return loc;
}

// 执行动作：await <alias>.<chain>.<action>(<args>)
async function runAction(page, step) {
  const expr = `${step.alias}.${step.chainSrc ? step.chainSrc + '.' : ''}${step.action}(${step.argsSrc})`;
  // eslint-disable-next-line no-new-func
  const fn = new Function('page', `return (async () => { await ${expr}; })();`);
  const p = fn(page);
  // 超时定时器必须在动作结束后清理：否则事件循环不空，进程会被拖到满 60 秒才退出
  let timerId;
  const timer = new Promise((_, rej) => { timerId = setTimeout(() => rej(new Error(`动作超时 ${ACTION_TIMEOUT_MS}ms: ${expr.slice(0, 120)}`)), ACTION_TIMEOUT_MS); });
  try {
    await Promise.race([p, timer]);
  } finally {
    clearTimeout(timerId);
  }
}

function stripQuotes(s) {
  const t = String(s || '').trim();
  return t.replace(/^['"]|['"]$/g, '');
}

// yaml 首个 [ref=xxx] 提取
function extractRefFromYaml(yaml) {
  if (typeof yaml !== 'string') return null;
  const m = yaml.match(/\[ref=([^\]]+)\]/);
  return m ? m[1] : null;
}

// ================= CLI =================
if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    const specPath = args[0];
    if (!specPath) {
      console.error('用法: node enrich.js <spec.js> [--depth N] [--page-depth N] [--scope-max N] [--headed] [--out DIR] [--channel C]');
      process.exit(2);
    }
    const depth = readFlag(args, '--depth', DEFAULT_DEPTH);
    const pageDepth = readFlag(args, '--page-depth', DEFAULT_PAGE_DEPTH);
    const scopeMaxChars = readFlag(args, '--scope-max', DEFAULT_SCOPE_MAX_CHARS);
    const headless = !args.includes('--headed');
    const outDir = readFlag(args, '--out', null);
    const channel = readFlag(args, '--channel', 'msedge');
    const t0 = Date.now();
    const r = await enrichFile(path.resolve(specPath), {
      depth,
      pageDepth,
      scopeMaxChars,
      headless,
      channel,
      outDir: outDir ? path.resolve(outDir) : undefined,
      logger: (m) => console.log('[enrich] ' + m),
    });
    console.log('[enrich] 完成：' + (Date.now() - t0) + 'ms');
    console.log('[enrich] DOM 载体: ' + r.domFile);
    console.log('[enrich] manifest : ' + r.manifestFile);
    console.log(`[enrich] 步骤 ${r.stepsTotal} / 事件 ${r.dom.events.length} / missing ${r.manifest.missingCount} / truncated ${r.dom.truncated}`);
    console.log('[enrich] spec 未改写: ' + r.specUntouched);
    if (!r.specUntouched) { console.error('红线违反：spec 被改写！'); process.exit(1); }
  })().catch((e) => { console.error('[enrich] ' + (e && e.message || e)); process.exit(1); });
}

function readFlag(args, flag, dflt) {
  const i = args.indexOf(flag);
  if (i === -1) return dflt;
  const v = args[i + 1];
  if (v === undefined || String(v).startsWith('--')) return dflt;
  return /^-?\d+$/.test(v) ? Number(v) : v;
}
