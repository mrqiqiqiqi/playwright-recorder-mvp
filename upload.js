'use strict';
/**
 * upload.js — Windmill 上传（T-41 / ADR-003 需求② 路径 a：客户端直调 HTTP REST）
 *
 * 接口事实（T-39 集成工程师核实，源码基线 main@3924c75，本机按此实现）：
 *   - 测试连接：GET /api/users/whoami（Bearer；200 且 JSON 含 email → 判定是 Windmill）
 *     whoami 响应字段细节「未核实」——实现按「HTTP 200 + 可解析 JSON」判定，字段做尽力提取
 *   - 工作区校验：GET /api/workspaces/users（用户所属工作区列表，含 name/username）
 *   - 部署脚本：POST /api/w/{ws}/scripts/create（NewScript：path/summary/description/content/
 *     schema/language/kind/parent_hash?；201 + 脚本 hash）
 *   - 存草稿：POST /api/w/{ws}/drafts/update/script/{path}（{ value: NewScript 形状, ... }；
 *     响应 { status: 'saved'|'conflict' }）
 *   - token 传递：Authorization 头（禁止 ?token= 查询参数——T-39 安全要求）
 *
 * 小架重试策略修正（2026-12-05，与任务单冲突处以该评论为准）：
 *   - 「幂等键 = workspace + sha256；最多 3 次（2s/4s/8s）；4xx 不重试」只适用于写入类端点
 *     （scripts/create、drafts/update）——可安全重试
 *   - jobs/run 禁止盲重试（本任务不含「触发 AI 构建」，不实现 jobs/run 调用）
 *   - 幂等键仅用于客户端本地去重与日志，不假设服务端识别
 *
 * token 存储（不进 config.json）：
 *   - Windows：DPAPI（%APPDATA%\playwright-recorder-mvp\credentials.dat，
 *     powershell Add-Type System.Security; ProtectedData::Protect/Unprotect，经 spawnSync）
 *   - macOS：security add-generic-password -s playwright-recorder-mvp -a <workspace> -w <token>
 *
 * 上传默认进草稿（不自动部署，autoDeploy=false）。
 * 「成功后优先显示会话链接」：Windmill 服务端无创建/驱动 AI session 的 HTTP API（T-39 F1/F2/F3），
 * 会话链接恒不可得 → 恒降级为「工作区 + 时间戳」显示（小架评论第 3 条，偏差报告已记）。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

// 错误目录（T-38 ADR-003）：E-CFG-01 配置无效；E-SEC-01 疑似明文密码；E-UP-01~07 上传链路失败
const ERR = {
  CFG01: 'E-CFG-01',
  SEC01: 'E-SEC-01',
  UP01: 'E-UP-01', // 连接失败（网络/地址不可达）
  UP02: 'E-UP-02', // 非 Windmill 实例（whoami 不符）
  UP03: 'E-UP-03', // 鉴权失败（401/403）
  UP04: 'E-UP-04', // 工作区不存在/无权限
  UP05: 'E-UP-05', // 4xx 业务拒绝（不重试）
  UP06: 'E-UP-06', // 5xx/网络重试耗尽
  UP07: 'E-UP-07', // 上传产物缺失（三件套预检失败）
  UP08: 'E-UP-08', // DOM 快照写入 Windmill Resource 失败
  UP09: 'E-UP-09', // 无法识别录制者的 Windmill 用户名（投递路径需要）
};

const DEFAULT_CONFIG = {
  baseUrl: '',
  workspace: '',
  proxy: '',
  timeoutMs: 30000,
  retries: 3,
  depth: 6,
  autoDeploy: false,
  username: '',   // 录制者的 Windmill 用户名；留空时从本人草稿自动识别
  remotePath: '', // 远程路径模板，支持 {user}/{name}；留空 = u/{user}/recordings/{name}（工作区 AI 构建规范）
};

const RETRY_DELAYS = [2000, 4000, 8000]; // 2s/4s/8s（任务单）

// ================= 配置 =================
function configPath(projectDir) {
  return path.join(projectDir || PROJECT_DIR, 'windmill.config.json');
}
const PROJECT_DIR = path.resolve(__dirname);

function loadConfig(projectDir) {
  const p = configPath(projectDir);
  if (!fs.existsSync(p)) return { ...DEFAULT_CONFIG, __missing: true };
  let raw = fs.readFileSync(p, 'utf8');
  raw = raw.replace(/^\s*\/\/.*$/gm, ''); // 兼容手改注释（与 recorder.js loadConfig 同策略）
  const cfg = JSON.parse(raw);
  return { ...DEFAULT_CONFIG, ...cfg };
}

// 配置校验：baseUrl 必填且 http(s)；workspace 必填非空；数值项类型与范围
function validateConfig(cfg) {
  const problems = [];
  if (!cfg.baseUrl || !/^https?:\/\//.test(cfg.baseUrl)) {
    problems.push(`${ERR.CFG01}: baseUrl 缺失或非 http(s) URL（当前: ${JSON.stringify(cfg.baseUrl)}）`);
  } else if (!/^https?:\/\/[^\/\s]+\/?$/.test(cfg.baseUrl.replace(/\/+$/, ''))) {
    problems.push(`${ERR.CFG01}: baseUrl 应为实例根地址（不含路径），当前: ${cfg.baseUrl}`);
  }
  if (!cfg.workspace || !/^[\w.-]+$/.test(cfg.workspace)) {
    problems.push(`${ERR.CFG01}: workspace 缺失或含非法字符（当前: ${JSON.stringify(cfg.workspace)}）`);
  }
  const timeoutMs = Number(cfg.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > 300000) {
    problems.push(`${ERR.CFG01}: timeoutMs 应为 1000~300000 ms（当前: ${cfg.timeoutMs}）`);
  }
  const retries = Number(cfg.retries);
  if (!Number.isInteger(retries) || retries < 0 || retries > 5) {
    problems.push(`${ERR.CFG01}: retries 应为 0~5 整数（当前: ${cfg.retries}）`);
  }
  const depth = Number(cfg.depth);
  if (!Number.isInteger(depth) || depth < 1 || depth > 20) {
    problems.push(`${ERR.CFG01}: depth 应为 1~20 整数（当前: ${cfg.depth}）`);
  }
  if (typeof cfg.autoDeploy !== 'boolean') {
    problems.push(`${ERR.CFG01}: autoDeploy 应为布尔（当前: ${cfg.autoDeploy}）`);
  }
  if (cfg.username != null && cfg.username !== '' && !/^[\w-]+$/.test(cfg.username)) {
    problems.push(`${ERR.CFG01}: username 只能含字母/数字/_/-（当前: ${JSON.stringify(cfg.username)}）`);
  }
  if (cfg.remotePath != null && cfg.remotePath !== '') {
    // Windmill 规则：普通账号只能写自己的 u/<用户名>/ 命名空间或有写权限的文件夹（实测 2026-12）
    // Windmill 路径规则：u/<用户>/<名字> 或 f/<文件夹>/<名字>，每段只能含字母数字/_/-（不允许点号）
    if (typeof cfg.remotePath !== 'string' || !/^[\w@\/{}-]+$/.test(cfg.remotePath)) {
      problems.push(`${ERR.CFG01}: remotePath 只能含字母/数字/_ @ / { } -（Windmill 路径不允许点号等其它字符）（当前: ${JSON.stringify(cfg.remotePath)}）`);
    } else if (!cfg.remotePath.includes('{name}')) {
      problems.push(`${ERR.CFG01}: remotePath 必须包含 {name} 占位符，且形如 u/<用户名>/xxx/{name} 或 f/<文件夹>/xxx/{name}（Windmill 权限：只能写自己的命名空间或有写权限的文件夹）`);
    }
  }
  return { ok: problems.length === 0, problems };
}

// ================= token 存储 =================
// Windows: DPAPI（%APPDATA%\playwright-recorder-mvp\credentials.dat）
// macOS:   security add-generic-password -s playwright-recorder-mvp -a <workspace> -w <token>
const tokenStore = {
  isWindows() { return process.platform === 'win32'; },
  credFile() {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
      'playwright-recorder-mvp', 'credentials.dat');
  },
  // 保存 token（DPAPI 保护 / Keychain）
  save(token, workspace) {
    if (this.isWindows()) {
      const file = this.credFile();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // Base64 传参避免命令行引号/转义问题；PowerShell 端解码后 Protect
      const b64 = Buffer.from(token, 'utf8').toString('base64');
      const ps = [
        'Add-Type -AssemblyName System.Security',
        `$plain=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}'))`,
        `$bytes=[Text.Encoding]::UTF8.GetBytes($plain)`,
        `$enc=[Security.Cryptography.ProtectedData]::Protect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)`,
        `[IO.File]::WriteAllBytes('${file.replace(/'/g, "''")}',$enc)`,
      ].join('; ');
      const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true, timeout: 30000 });
      if (r.status !== 0) {
        throw new Error(`token 保存失败（DPAPI）: ${String(r.stderr || r.error || '未知错误').slice(0, 200)}`);
      }
      return { where: file, how: 'DPAPI(CurrentUser)' };
    }
    // macOS Keychain
    const r = spawnSync('security', ['add-generic-password', '-s', 'playwright-recorder-mvp', '-a', workspace, '-w', token, '-U'], { timeout: 30000 });
    if (r.status !== 0) {
      throw new Error(`token 保存失败（Keychain）: ${String(r.stderr || r.error || '未知错误').slice(0, 200)}`);
    }
    return { where: `Keychain(playwright-recorder-mvp/${workspace})`, how: 'security add-generic-password' };
  },
  // 读取 token
  load(workspace) {
    if (this.isWindows()) {
      const file = this.credFile();
      if (!fs.existsSync(file)) return null;
      const f = file.replace(/'/g, "''");
      const ps = [
        'Add-Type -AssemblyName System.Security',
        `$enc=[IO.File]::ReadAllBytes('${f}')`,
        `$dec=[Security.Cryptography.ProtectedData]::Unprotect($enc,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)`,
        `[Convert]::ToBase64String($dec)`,
      ].join('; ');
      const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true, timeout: 30000 });
      if (r.status !== 0 || !r.stdout) return null;
      const b64 = String(r.stdout).trim();
      if (!b64) return null;
      try { return Buffer.from(b64, 'base64').toString('utf8'); } catch { return null; }
    }
    const r = spawnSync('security', ['find-generic-password', '-s', 'playwright-recorder-mvp', '-a', workspace, '-w'], { timeout: 30000 });
    if (r.status !== 0 || !r.stdout) return null;
    return String(r.stdout).trim();
  },
  // 删除 token（重置）
  remove(workspace) {
    if (this.isWindows()) {
      try { fs.unlinkSync(this.credFile()); return true; } catch { return false; }
    }
    const r = spawnSync('security', ['delete-generic-password', '-s', 'playwright-recorder-mvp', '-a', workspace], { timeout: 30000 });
    return r.status === 0;
  },
};

// ================= 疑似明文密码拦截 =================
// 启发式：fill 值 / config / 环境变量里疑似 token 或密码 → 拦截确认（CLI --yes 自动确认）
const PASSWORD_HINTS = [
  /token\s*[:=]\s*['"][A-Za-z0-9_\-\.]{16,}['"]/i,
  /password\s*[:=]\s*['"][^'"]{6,}['"]/i,
  /secret\s*[:=]\s*['"][^'"]{6,}['"]/i,
  /api[_-]?key\s*[:=]\s*['"][^'"]{8,}['"]/i,
];

function detectPlaintextPassword(text) {
  if (typeof text !== 'string') return null;
  for (const re of PASSWORD_HINTS) {
    const m = text.match(re);
    if (m) return { matched: m[0].slice(0, 60), pattern: String(re) };
  }
  return null;
}

// ================= HTTP 客户端 =================
/**
 * createClient({ baseUrl, workspace, token, timeoutMs, proxy })
 * 封装 /api/ 与 /w/{ws}/ 前缀。fetch 走 Node 全局 fetch。
 */
function createClient(opts) {
  const base = String(opts.baseUrl || '').replace(/\/+$/, '');
  const ws = String(opts.workspace || '');
  const token = String(opts.token || '');
  const timeoutMs = Number(opts.timeoutMs) || 30000;

  if (!base) throw new Error(`${ERR.CFG01}: baseUrl 为空`);
  if (!ws) throw new Error(`${ERR.CFG01}: workspace 为空`);

  function headers(extra) {
    const h = { ...(extra || {}) };
    if (token) h['Authorization'] = `Bearer ${token}`; // 禁止 ?token= 查询参数（T-39）
    return h;
  }

  async function doFetch(url, init, { timeout = timeoutMs } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      // proxy：Node fetch 原生不支持 per-request proxy；留 hook（后续可换 undici ProxyAgent）
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    baseUrl: base,
    workspace: ws,

    // 实例级 /api/*
    async apiCall(p, init, o) { return doFetch(`${base}/api${p}`, init, o); },
    // 工作区级 /api/w/{ws}/*
    async wsCall(p, init, o) { return doFetch(`${base}/api/w/${ws}${p}`, init, o); },

    // ---- 步骤 A：测试连接（三态：success / failure / unknown） ----
    async testConnection() {
      try {
        const res = await this.apiCall('/users/whoami', { method: 'GET', headers: headers() }, { timeout: 5000 });
        let body = null;
        try { body = await res.json(); } catch { body = null; }
        if (res.status === 200 && body && (typeof body === 'object')) {
          // 判定是 Windmill：200 + JSON（email 字段尽力提取，未核实项不作为硬判定）
          const email = body.email || (body.user && body.user.email) || null;
          if (email || body.name || body.id) {
            return { status: 'success', email, raw: body };
          }
          return { status: 'unknown', reason: `${ERR.UP02}: HTTP 200 但响应形状未知（whoami 响应字段未核实）`, raw: body };
        }
        // Windmill 新版在界面生成的 token 是工作区级 token，不开放 /users/whoami（401），
        // 但能正常访问 /api/w/{ws}/*：退回用工作区级接口验证 token（实测 2026-12，Windmill CE）
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          const ws = await this.wsCall('/scripts/list', { method: 'GET', headers: headers() }, { timeout: 5000 });
          if (ws.status === 200) {
            let list = null;
            try { list = await ws.json(); } catch { list = null; }
            if (Array.isArray(list)) return { status: 'success', email: null, via: 'workspace-token', raw: { scripts: list.length } };
            return { status: 'unknown', reason: `${ERR.UP02}: 工作区接口 200 但响应形状未知`, raw: list };
          }
          if (ws.status === 401 || ws.status === 403) {
            return { status: 'failure', reason: `${ERR.UP03}: 鉴权失败（HTTP ${ws.status}）——token 无效、过期，或无权访问工作区 ${this.workspace}` };
          }
          return { status: 'unknown', reason: `HTTP ${ws.status}，无法确认为 Windmill 实例` };
        }
        return { status: 'unknown', reason: `HTTP ${res.status}，无法确认为 Windmill 实例` };
      } catch (err) {
        return { status: 'failure', reason: `${ERR.UP01}: 连接失败（${String(err && err.message || err).slice(0, 120)}）` };
      }
    },

    // ---- 工作区校验 ----
    async listWorkspaces() {
      const res = await this.apiCall('/workspaces/users', { method: 'GET', headers: headers() }, { timeout: 5000 });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },

    // ---- 步骤 B：写入（草稿/部署）----
    // 草稿：POST /api/w/{ws}/drafts/update/script/{path}
    //   body { value: NewScript 形状, last_sync?, force?, legacy?, created_at? }
    async saveDraft(scriptPath, newScript, { force } = {}) {
      const p = `/drafts/update/script/${scriptPath.split('/').map(encodeURIComponent).join('/')}`;
      const res = await this.wsCall(p, {
        method: 'POST',
        headers: headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ value: newScript, force: !!force }),
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* conflict 等可能非 JSON */ }
      return { status: res.status, ok: res.ok, json, text };
    },

    // 部署：POST /api/w/{ws}/scripts/create（NewScript：{ path, summary, description, content, schema, language, kind }）
    async createScript(newScript) {
      const res = await this.wsCall('/scripts/create', {
        method: 'POST',
        headers: headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(newScript),
      });
      const text = await res.text();
      return { status: res.status, ok: res.ok, text };
    },

    // ---- 录制者用户名识别：本人草稿（mine=true）的 draft_users.username ----
    async detectUsername() {
      try {
        const res = await this.wsCall('/drafts/list', { method: 'GET', headers: headers() }, { timeout: 5000 });
        if (!res.ok) return null;
        const list = await res.json();
        if (!Array.isArray(list)) return null;
        const mine = list.find((d) => d && d.mine && d.draft_users && d.draft_users.username);
        return mine ? String(mine.draft_users.username) : null;
      } catch { return null; }
    },

    // ---- 步骤 C：DOM 快照写入 Resource（供 Windmill 内的助手 / 脚本用 windmill.getResource 读取）----
    // 接口以本机 Windmill 的 OpenAPI 为准（实测 2026-12）：POST /resources/create?update_if_exists=true，
    // 请求体 NewResource { path, value, description, resource_type }（路径在请求体，不在 URL）
    async saveResource(resourcePath, { value, description, resourceType }) {
      const res = await this.wsCall('/resources/create?update_if_exists=true', {
        method: 'POST',
        headers: headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ path: resourcePath, value, description, resource_type: resourceType }),
      });
      const text = await res.text();
      return { status: res.status, ok: res.ok, action: 'upsert', text };
    },  };
}

// ================= 三件套预检 =================
// 启动前：.js / .dom.json / manifest.json 三件齐全
function precheckArtifacts(specPath, opts = {}) {
  const dir = path.dirname(specPath);
  const base = path.basename(specPath);
  const problems = [];
  const findings = { spec: null, dom: null, manifest: null };

  if (!fs.existsSync(specPath)) problems.push(`${ERR.UP07}: spec 缺失 ${specPath}`);
  else findings.spec = { file: specPath, bytes: fs.statSync(specPath).size };

  // dom：rec-<ts>.dom.json（同目录；--dom 可显式指定）
  const domCandidates = opts.domFile
    ? [opts.domFile]
    : fs.readdirSync(dir)
      .filter((f) => /^rec-.*\.dom\.json$/.test(f))
      .sort()
      .map((f) => path.join(dir, f));
  const domFile = domCandidates.length ? domCandidates[domCandidates.length - 1] : null;
  if (!domFile || !fs.existsSync(domFile)) {
    problems.push(`${ERR.UP07}: DOM 伴生载体缺失（同目录无 rec-<ts>.dom.json）`);
  } else {
    findings.dom = { file: domFile, bytes: fs.statSync(domFile).size };
  }

  // manifest：manifest.json（同目录旁挂）
  const manifestFile = opts.manifestFile || path.join(dir, 'manifest.json');
  if (!fs.existsSync(manifestFile)) {
    problems.push(`${ERR.UP07}: manifest.json 缺失`);
  } else {
    try {
      const man = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      if (!man.scriptSha256) problems.push(`${ERR.UP07}: manifest 缺 scriptSha256`);
      if (findings.spec && man.scriptSha256 !== sha256File(specPath)) {
        problems.push(`${ERR.UP07}: manifest.scriptSha256 与 spec 实际 hash 不一致（三件套不同源）`);
      }
      findings.manifest = { file: manifestFile, bytes: fs.statSync(manifestFile).size };
    } catch (err) {
      problems.push(`${ERR.UP07}: manifest.json 解析失败（${err.message}）`);
    }
  }

  return { ok: problems.length === 0, problems, findings };
}

// ================= 幂等键 / 会话降级 =================
// 幂等键 = workspace + sha256（客户端本地去重与日志用，不假设服务端识别——小架评论 2）
function buildIdempotencyKey(workspace, sha256Hex) {
  return `wmup:${workspace}:${String(sha256Hex).toLowerCase()}`;
}

// 会话链接：Windmill 服务端无创建/驱动 AI session 的 HTTP API（T-39 F1/F2/F3）
// → 恒降级为「工作区 + 时间戳」
function buildSessionFallbackLabel(workspace) {
  return `workspace=${workspace} uploadedAt=${new Date().toISOString()}`;
}

// ================= 上传主流程 =================
/**
 * uploadFlow(specPath, opts)
 *   opts: { config, token, scriptPath(远端), yes, checkOnly, logger, fetchImpl, retryDelays }
 * 流程：配置校验 → 三件套预检 → 测试连接 → （--check 到此为止）→ 疑似明文密码拦截
 *       → 草稿写入（重试 2s/4s/8s，4xx 不重试）→（autoDeploy）部署
 */
async function uploadFlow(specPath, opts = {}) {
  const log = opts.logger || (() => {});
  const cfg = opts.config;
  const yes = !!opts.yes;
  const checkOnly = !!opts.checkOnly;
  const retryDelays = opts.retryDelays || RETRY_DELAYS;
  const out = { phases: [], sessionLink: null, sessionLabel: null, draft: null, deploy: null };

  // ① 配置校验
  const v = validateConfig(cfg);
  out.phases.push({ phase: 'validate-config', ok: v.ok, problems: v.problems });
  if (!v.ok) {
    out.error = `${ERR.CFG01}: 配置校验失败`;
    out.recover = '回退指引：检查 windmill.config.json（baseUrl=实例根地址、workspace=工作区名）后重试；或运行 node upload.js --config 进入首次配置向导';
    return out;
  }

  // ② 三件套预检
  const pre = precheckArtifacts(specPath, opts);
  out.phases.push({ phase: 'precheck', ok: pre.ok, problems: pre.problems, findings: pre.findings });
  if (!pre.ok) {
    out.error = `${ERR.UP07}: 三件套预检失败`;
    out.recover = `回退指引：先运行 node enrich.js ${JSON.stringify(specPath)} 生成 DOM 伴生载体与 manifest，再上传`;
    return out;
  }

  // ③ 测试连接（三态）
  const client = createClient({ baseUrl: cfg.baseUrl, workspace: cfg.workspace, token: opts.token, timeoutMs: cfg.timeoutMs, proxy: cfg.proxy });
  const conn = await client.testConnection();
  out.phases.push({ phase: 'test-connection', status: conn.status, reason: conn.reason || null, email: conn.email || null });
  if (conn.status === 'failure') {
    out.error = conn.reason;
    out.recover = '回退指引：确认实例地址可达、token 有效（401/403 请更新 token：node upload.js --config）';
    return out;
  }
  if (conn.status === 'unknown' && !opts.ignoreUnknownConn) {
    // 未知：不阻断（如实提示），继续但记录
    log(`[warn] 连接状态未知：${conn.reason}（继续上传，结果以服务端响应为准）`);
  }

  // ④ --check 模式到此为止（不上传）
  if (checkOnly) {
    out.checkOnly = true;
    out.ok = true;
    return out;
  }

  // ⑤ 疑似明文密码拦截（脚本内容/config）
  const specContent = fs.readFileSync(specPath, 'utf8');
  const suspicious = detectPlaintextPassword(specContent) || detectPlaintextPassword(JSON.stringify(cfg));
  if (suspicious && !yes) {
    out.error = `${ERR.SEC01}: 疑似明文密码（${suspicious.matched}…）`;
    out.confirmNeeded = true;
    out.recover = '确认无误请加 --yes 自动确认，或先移除敏感内容';
    return out;
  }
  if (suspicious && yes) {
    log('[warn] 检出疑似明文密码，--yes 已自动确认继续');
    out.confirmedSuspicious = true;
  }

  // ⑥ 组装 NewScript（草稿默认）
  const shaHex = sha256File(specPath).toLowerCase();
  const idemKey = buildIdempotencyKey(cfg.workspace, shaHex);
  out.idempotencyKey = idemKey;
  log(`[info] 幂等键（本地去重用）: ${idemKey}`);

  const baseName = path.basename(specPath).replace(/\.js$/, '');
  // 投递路径规范（工作区 AI 构建规范）：u/<录制者用户名>/recordings/<名字>；用户名配置优先，否则从本人草稿识别
  const username = cfg.username || await client.detectUsername();
  out.phases.push({ phase: 'detect-user', ok: !!username, username: username || null });
  if (!username) {
    out.error = `${ERR.UP09}: 无法识别 Windmill 用户名（本账号还没有任何草稿），请在「设置」里填写 Windmill 用户名`;
    out.recover = '回退指引：录制文件按规范存放在 u/<用户名>/recordings/ 下，需要知道录制者的用户名；在设置里填一次即可';
    return out;
  }
  const fill = (tpl) => String(tpl).replace(/\{user\}/g, username).replace(/\{name\}/g, baseName);
  const remotePath = opts.scriptPath || (cfg.remotePath ? fill(cfg.remotePath) : `u/${username}/recordings/${baseName}`);
  const newScript = {
    path: remotePath,
    summary: `Playwright recording ${path.basename(specPath)}（DOM 伴生载体 ${path.basename(pre.findings.dom.file)}）`,
    description: `由 playwright-recorder-mvp 上传。spec sha256=${shaHex}；manifest depth=${cfg.depth}`,
    content: specContent,
    schema: JSON.stringify({ type: 'object', properties: {} }),
    language: 'javascript',
    kind: 'script',
  };

  // ⑦ 写入（草稿 or 部署）带重试：2s/4s/8s；4xx 不重试；超时/5xx/网络错误重试
  const maxAttempts = Math.max(1, Number(cfg.retries) || 1);
  const writeFn = cfg.autoDeploy ? client.createScript.bind(client) : client.saveDraft.bind(client);
  const writeName = cfg.autoDeploy ? 'scripts/create(部署)' : 'drafts/update(草稿)';
  let lastErr = null;
  let result = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      result = cfg.autoDeploy
        ? await writeFn(newScript)
        : await writeFn(remotePath, newScript, { force: true });
      out.phases.push({ phase: `write-attempt-${attempt}`, ok: result.ok, status: result.status });
      if (result.ok) break;
      if (result.status >= 400 && result.status < 500) {
        // 4xx：不重试（业务拒绝）
        lastErr = new Error(`${ERR.UP05}: HTTP ${result.status}（4xx 不重试）: ${String(result.text || '').slice(0, 160)}`);
        break;
      }
      // 5xx → 进入重试
      lastErr = new Error(`${ERR.UP06}: HTTP ${result.status}`);
    } catch (err) {
      const msg = String(err && err.message || err);
      out.phases.push({ phase: `write-attempt-${attempt}`, ok: false, error: msg.slice(0, 120) });
      lastErr = new Error(`${ERR.UP01}: ${msg}`);
    }
    if (attempt < maxAttempts) {
      const delay = retryDelays[Math.min(attempt - 1, retryDelays.length - 1)];
      log(`[retry] 第 ${attempt} 次失败（${String(lastErr.message).slice(0, 80)}…），${delay}ms 后重试（${attempt}/${maxAttempts}）`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  if (!result || !result.ok) {
    out.error = String(lastErr && lastErr.message || `${ERR.UP06}: 重试耗尽`);
    // 冲突特殊提示（drafts conflict）
    if (result && result.json && result.json.status === 'conflict') {
      out.error = `草稿冲突（conflict）：远端草稿较新，加 --force 覆盖或先同步`;
    }
    out.recover = '回退指引：① 稍后重试（服务端可能限流）；② 确认 workspace 与 path 权限（token 需 scripts:write）；③ 保留本地三件套，可用 node upload.js --check 排查连通性';
    return out;
  }

  // ⑦-2 DOM 快照 → Resource（路径 = 脚本路径 + .dom，json 类型）：让 Windmill 里的助手能直接读到页面结构
  if (cfg.uploadDom !== false) {
    // Windmill 路径每段只允许字母数字/_/-（不允许点号），DOM 资源用 _dom 后缀
    const domPath = `${remotePath}_dom`;
    const domValue = fs.readFileSync(pre.findings.dom.file, 'utf8');
    const domRes = await client.saveResource(domPath, {
      value: domValue,
      description: `DOM 快照（伴生脚本 ${path.basename(specPath)}）`,
      resourceType: 'json',
    });
    out.phases.push({
      phase: 'dom-resource', ok: domRes.ok, status: domRes.status, path: domPath,
      problems: domRes.ok ? [] : [String(domRes.text || '').slice(0, 200)],
    });
    if (!domRes.ok) {
      out.error = `${ERR.UP08}: DOM 快照写入 Resource 失败（HTTP ${domRes.status}）: ${domPath}`;
      out.recover = '回退指引：脚本已写入 Windmill；DOM 快照写入失败——确认 token 有 resources:write 权限，或稍后用 node upload.js --check 排查';
      return out;
    }
    out.domResource = { path: domPath, action: domRes.action };
  }

  // ⑧ 成功：记录 + 会话链接（恒降级：服务端无 session API）
  if (cfg.autoDeploy) {
    out.deploy = { path: remotePath, hash: String(result.text || '').trim(), status: result.status };
  } else {
    out.draft = { path: remotePath, status: (result.json && result.json.status) || 'saved' };
  }
  // 会话链接：服务端无创建/驱动 AI session 的 HTTP API → 恒降级「工作区 + 时间戳」
  out.sessionLink = null;
  out.sessionLabel = buildSessionFallbackLabel(cfg.workspace);
  out.ok = true;
  return out;
}

// ================= 工具 =================
function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase();
}

module.exports = {
  createClient,
  loadConfig,
  validateConfig,
  precheckArtifacts,
  sha256File,
  detectPlaintextPassword,
  tokenStore,
  uploadFlow,
  buildIdempotencyKey,
  buildSessionFallbackLabel,
  ERR,
  DEFAULT_CONFIG,
  RETRY_DELAYS,
};

// ================= CLI =================
if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    const yes = args.includes('--yes');
    const check = args.includes('--check');
    const doConfig = args.includes('--config');
    const specPath = args.find((a) => !a.startsWith('--'));
    const readline = require('readline');

    function ask(prompt) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      return new Promise((resolve) => rl.question(prompt, (a) => { rl.close(); resolve(a.trim()); }));
    }
    // token 输入：终端不回显（muted）
    function askHidden(prompt) {
      return new Promise((resolve) => {
        process.stdout.write(prompt);
        const chunks = [];
        const wasRaw = process.stdin.isTTY ? process.stdin.setRawMode(true) : null;
        process.stdin.resume();
        process.stdin.setEncoding('utf8');
        const onData = (c) => {
          if (c === '\r' || c === '\n') {
            process.stdin.removeListener('data', onData);
            if (wasRaw !== null) process.stdin.setRawMode(false);
            process.stdin.pause();
            process.stdout.write('\n');
            resolve(chunks.join(''));
          } else if (c === '\u0003') {
            process.exit(1);
          } else {
            chunks.push(c);
            process.stdout.write('*');
          }
        };
        process.stdin.on('data', onData);
      });
    }

    if (doConfig && args.includes('--stdin')) {
      // 非交互配置（GUI 壳「配置」按钮）：stdin 读 JSON { baseUrl, workspace, token?, autoDeploy?, timeoutMs?, retries?, depth?, proxy? }
      let raw = '';
      process.stdin.setEncoding('utf8');
      for await (const chunk of process.stdin) raw += chunk;
      let input;
      try { input = JSON.parse(raw); } catch { console.error(`${ERR.CFG01}: --config --stdin 的输入不是合法 JSON`); process.exitCode = 2; return; }
      const num = (v, dflt) => (v === undefined || v === null || v === '' ? dflt : Number(v));
      const cfg = {
        baseUrl: String(input.baseUrl || '').trim().replace(/\/+$/, ''),
        workspace: String(input.workspace || '').trim(),
        proxy: String(input.proxy || ''),
        timeoutMs: num(input.timeoutMs, DEFAULT_CONFIG.timeoutMs),
        retries: num(input.retries, DEFAULT_CONFIG.retries),
        depth: num(input.depth, DEFAULT_CONFIG.depth),
        autoDeploy: !!input.autoDeploy,
        // GUI 的设置对话框没有这一项：未传时沿用已有配置
        username: input.username === undefined ? String((loadConfig().username) || '') : String(input.username).trim(),
        remotePath: input.remotePath === undefined ? String((loadConfig().remotePath) || '') : String(input.remotePath).trim(),
      };
      const v = validateConfig(cfg);
      if (!v.ok) { console.error(v.problems.join('\n')); process.exitCode = 1; return; }
      const token = String(input.token || '').trim();
      const hasStored = tokenStore.isWindows() ? fs.existsSync(tokenStore.credFile()) : !!tokenStore.load(cfg.workspace);
      // token 可选：GUI 用内嵌页面的登录态上传，不需要 token；命令行 --check / 上传时再配置
      if (!token && !hasStored) console.log('token 未提供（GUI 内嵌页面登录态上传不需要 token；命令行上传/检查请用 node upload.js --config 配置 token）。');
      fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2), 'utf8');
      console.log(`已写入 ${configPath()}`);
      if (token) {
        const where = tokenStore.save(token, cfg.workspace);
        console.log(`token 已安全存储：${where.where}（${where.how}）`);
      } else {
        console.log('token 未改动（沿用本机已保存的 token）。');
      }
      return;
    }
    if (doConfig && args.includes('--show')) {
      // 非交互查询当前配置（GUI 预填用）：key=value 行，绝不输出 token 本身
      const cfg = loadConfig();
      const missing = !!cfg.__missing;
      console.log('configured=' + (missing ? 'false' : 'true'));
      console.log('baseUrl=' + (missing ? '' : cfg.baseUrl));
      console.log('workspace=' + (missing ? '' : cfg.workspace));
      console.log('autoDeploy=' + (missing ? 'false' : String(!!cfg.autoDeploy)));
      console.log('username=' + (missing ? '' : String(cfg.username || '')));
      console.log('remotePath=' + (missing || !cfg.remotePath ? '' : String(cfg.remotePath)));
      const hasToken = tokenStore.isWindows() ? fs.existsSync(tokenStore.credFile()) : (!!cfg.workspace && !!tokenStore.load(cfg.workspace));
      console.log('token=' + (hasToken ? 'stored' : 'missing'));
      return;
    }
    if (doConfig) {
      // 首次配置向导（交互式，命令行用）
      console.log('=== Windmill 上传 · 首次配置 ===');
      const baseUrl = (await ask('实例根地址 baseUrl（如 https://windmill.example.com）: ')).replace(/\/+$/, '');
      const workspace = await ask('工作区 workspace: ');
      const timeoutMs = Number(await ask('超时 ms（默认 30000）: ') || 30000);
      const retries = Number(await ask('重试次数（默认 3）: ') || 3);
      const depth = Number(await ask('快照 depth（默认 6）: ') || 6);
      const autoDeployS = (await ask('自动部署？（默认否 n，上传进草稿）: ')).toLowerCase();
      const cfg = { baseUrl, workspace, proxy: '', timeoutMs, retries, depth, autoDeploy: autoDeployS.startsWith('y') };
      const v = validateConfig(cfg);
      if (!v.ok) { console.error(v.problems.join('\n')); process.exitCode = 1; return; }
      fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2), 'utf8');
      console.log(`已写入 ${configPath()}`);
      // token 一次粘贴、不回显
      const token = await askHidden('粘贴 token（输入不回显）: ');
      if (!token) { console.error('token 为空，未保存。可重新运行 --config'); process.exitCode = 1; return; }
      const where = tokenStore.save(token, workspace);
      console.log(`token 已安全存储：${where.where}（${where.how}）`);
      console.log('配置完成。上传：node upload.js <spec.js> [--check] [--yes]');
      return;
    }

    if (!specPath) {
      console.error('用法: node upload.js <spec.js> [--check] [--yes] | node upload.js --config');
      process.exitCode = 2; return;
    }

    const cfg = loadConfig();
    if (cfg.__missing) {
      console.error(`${ERR.CFG01}: 未找到 windmill.config.json，请先运行: node upload.js --config`);
      process.exitCode = 1; return;
    }
    const v = validateConfig(cfg);
    if (!v.ok) { console.error(v.problems.join('\n')); process.exitCode = 1; return; }

    const token = tokenStore.load(cfg.workspace);
    if (!token) {
      console.error(`${ERR.CFG01}: 未找到已存储 token（workspace=${cfg.workspace}），请运行: node upload.js --config`);
      process.exitCode = 1; return;
    }

    const t0 = Date.now();
    const r = await uploadFlow(path.resolve(specPath), {
      config: cfg,
      token,
      yes,
      checkOnly: check,
      logger: (m) => console.log(m),
    });

    for (const p of r.phases) {
      console.log(`[phase] ${p.phase}: ${p.ok !== undefined ? (p.ok ? 'ok' : 'FAIL') : p.status || ''}${p.problems && p.problems.length ? ' · ' + p.problems.join('；').slice(0, 200) : ''}`);
    }
    if (r.error) {
      console.error(`\n[error] ${r.error}`);
      if (r.recover) console.error(`[回退指引] ${r.recover}`);
      process.exitCode = 1; return;
    }
    if (r.checkOnly) {
      console.log('\n--check 完成：配置 ✓ 预检 ✓ 连接 ' + (r.phases.find((p) => p.phase === 'test-connection') || {}).status);
      return;
    }
    console.log(`\n[ok] 上传完成（${Date.now() - t0}ms）`);
    if (r.domResource) console.log(`[dom] DOM 快照已写入 Resource: ${r.domResource.path}（${r.domResource.action}）`);
    if (r.draft) console.log(`[draft] 已存草稿: ${r.draft.path}（status=${r.draft.status}）`);
    if (r.deploy) console.log(`[deploy] 已部署: ${r.deploy.path} hash=${r.deploy.hash}`);
    // 会话链接：恒降级（服务端无 AI session HTTP API——T-39）
    console.log(`[session] 会话链接不可得（服务端无对应 API，恒降级）→ ${r.sessionLabel}`);
  })().catch((e) => { console.error('[upload] ' + (e && e.message || e)); process.exitCode = 1; });
}
