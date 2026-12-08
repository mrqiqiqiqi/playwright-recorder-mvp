(function () {
  'use strict';

  var EMBEDDED = new URLSearchParams(location.search).get('embedded') === '1'; // 原生壳内：页签由壳提供
  if (EMBEDDED) document.body.classList.add('embedded');

  var $ = function (id) { return document.getElementById(id); };
  var el = {
    btnRecord: $('btnRecord'), btnStop: $('btnStop'), btnRetry: $('btnRetry'),
    btnOpenWindmill: $('btnOpenWindmill'), btnCopy: $('btnCopy'),
    steps: $('steps'), log: $('log'), scriptDir: $('scriptDir'), btnFolder: $('btnFolder'),
    windmillState: $('windmillState'), btnSettings: $('btnSettings'), btnSwitchWs: $('btnSwitchWs'),
    tabs: document.querySelectorAll('.seg'),
    loginOverlay: $('loginOverlay'), loginForm: $('loginForm'), loginHint: $('loginHint'),
    fBase: $('fBase'), fEmail: $('fEmail'), fPassword: $('fPassword'), wsField: $('wsField'), fWorkspace: $('fWorkspace'),
    loginError: $('loginError'), loginSubmit: $('loginSubmit'), loginCancel: $('loginCancel'),
    wsOverlay: $('wsOverlay'), wsForm: $('wsForm'), wsSelect: $('wsSelect'), wsCancel: $('wsCancel'),
  };
  var POPUP = 'recorderWindmill';
  var snapSeq = 0; // 快照里已包含的事件序号：之后到达的重复状态行不再追加
  var busy = 'idle';
  var cur = { state: null, retry: null };
  var pending = null; // 上传完成后待填入流程平台的提示词 { url, inject, prompt }
  var injectTimer = null;
  var booted = false; // 首份快照渲染前先缓存实时事件，避免被快照覆盖丢失
  var early = [];

  function api(name, body) {
    return fetch('/__recorder/api/' + name, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (r) { return r.json(); });
  }
  function show(node) { node.hidden = false; }
  function hide(node) { node.hidden = true; }

  // ---------- 渲染 ----------

  function appendLog(e) {
    var stick = el.log.scrollHeight - el.log.scrollTop - el.log.clientHeight < 40;
    var d = document.createElement('div');
    d.className = 'line';
    d.dataset.level = e.level || 'info';
    d.textContent = e.text;
    el.log.appendChild(d);
    while (el.log.childNodes.length > 500) el.log.removeChild(el.log.firstChild);
    if (stick) el.log.scrollTop = el.log.scrollHeight;
  }

  function applyBusy(kind) {
    busy = kind;
    var idle = kind === 'idle';
    el.btnRecord.disabled = !idle;
    el.btnStop.disabled = kind !== 'record';
    el.btnRetry.disabled = !idle;
  }

  function applySteps(steps) {
    var nodes = el.steps.querySelectorAll('.step');
    for (var i = 0; i < nodes.length; i++) {
      var s = Number(steps[i]) || 0;
      nodes[i].dataset.state = String(s);
      nodes[i].querySelector('.num').textContent = s === 2 ? '✓' : (s === 3 ? '×' : String(i + 1));
    }
    el.steps.classList.toggle('done-0', Number(steps[0]) === 2);
  }

  function applyRetry(mode) {
    cur.retry = mode;
    if (mode) show(el.btnRetry); else hide(el.btnRetry);
  }

  function applyState(state) {
    cur.state = state;
    // 企业名称、产品名、支持信息来自程序目录的 branding.json（由服务下发），代码里不写死
    var brand = state.branding || {};
    if (brand.appName) document.title = brand.appName;
    if (brand.supportText) document.querySelector('.support').textContent = brand.supportText;
    el.scriptDir.textContent = state.scriptDir || '';
    el.scriptDir.title = state.scriptDir || '';
    var text;
    if (state.loggedIn) text = '已登录 ' + state.email + ' · 工作区 ' + state.workspace;
    else if (state.baseUrl && state.email) text = '未登录（账号 ' + state.email + '）';
    else text = '未配置';
    el.windmillState.textContent = text;
    el.btnSettings.textContent = state.loggedIn || (state.baseUrl && state.email) ? '修改' : '设置';
    if (state.loggedIn && state.workspaces.length > 1) show(el.btnSwitchWs); else hide(el.btnSwitchWs);
  }

  function renderSnapshot(s) {
    snapSeq = s.seq;
    booted = true;
    el.log.textContent = '';
    for (var i = 0; i < s.log.length; i++) appendLog(s.log[i]);
    el.log.scrollTop = el.log.scrollHeight;
    applyBusy(s.busy);
    applySteps(s.steps);
    applyRetry(s.retry);
    applyState(s.state);
    var buffered = early;
    early = [];
    for (var k = 0; k < buffered.length; k++) handle(buffered[k]);
  }

  function handle(e) {
    if (!booted) { early.push(e); return; }
    switch (e.type) {
      case 'status': if (e.seq > snapSeq) appendLog(e); break;
      case 'busy': applyBusy(e.busy); break;
      case 'steps': applySteps(e.steps); break;
      case 'retry': applyRetry(e.retry); break;
      case 'state': applyState(e.state); break;
      case 'windmill': onWindmill(e); break;
    }
  }

  function connect() {
    var es = new EventSource('/__recorder/api/events');
    var first = true;
    es.onopen = function () {
      if (first) { first = false; return; }
      api('state').then(renderSnapshot); // 断线重连：补齐断线期间的状态
    };
    es.onmessage = function (ev) {
      try { handle(JSON.parse(ev.data)); } catch (err) { /* 忽略坏消息 */ }
    };
  }

  // ---------- 流程平台页（顶层窗口打开；同源，所以能把提示词填进去） ----------

  function injectInto(w) {
    if (injectTimer) clearInterval(injectTimer);
    var tries = 0;
    injectTimer = setInterval(function () {
      tries++;
      if (!pending || w.closed) {
        clearInterval(injectTimer);
        if (pending && w.closed) api('injected', { ok: false, reason: 'closed' });
        return;
      }
      var r = '';
      try { r = w.eval(pending.inject); } catch (err) { r = ''; }
      if (r === 'ok') {
        clearInterval(injectTimer);
        hide(el.btnOpenWindmill);
        api('injected', { ok: true });
      } else if (tries >= 60) {
        clearInterval(injectTimer);
        api('injected', { ok: false, reason: 'no-input' });
      }
    }, 500);
  }

  function onWindmill(e) {
    pending = e;
    show(el.btnCopy);
    if (EMBEDDED) return; // 原生壳负责切页签并填入
    show(el.btnOpenWindmill);
    var w = window.open(e.url, POPUP, 'width=1280,height=860');
    if (!w) { api('injected', { ok: false, reason: 'blocked' }); return; }
    injectInto(w);
  }

  function openWindmillTab() {
    api('tab', { name: 'windmill' }).then(function (r) {
      if (!r || !r.ok) return;
      var w = window.open(r.url, POPUP, 'width=1280,height=860');
      if (!w) show(el.btnOpenWindmill);
      else if (pending) injectInto(w);
    });
  }

  // ---------- 设置 / 工作区 ----------

  function fillSelect(select, list, current) {
    select.textContent = '';
    for (var i = 0; i < list.length; i++) {
      var o = document.createElement('option');
      o.value = list[i];
      o.textContent = list[i];
      select.appendChild(o);
    }
    if (current && list.indexOf(current) >= 0) select.value = current;
  }

  function openSettings() {
    var s = cur.state || {};
    el.fBase.value = s.baseUrl || 'http://localhost:8095';
    el.fEmail.value = s.email || '';
    el.fPassword.value = '';
    el.fPassword.placeholder = s.hasPassword ? '已保存，留空则沿用' : '请输入登录密码';
    hide(el.wsField);
    hide(el.loginError);
    el.loginHint.textContent = '填写流程平台的实例地址和登录账号，之后会自动登录，不用每次输入。';
    el.loginSubmit.textContent = '登录';
    show(el.loginOverlay);
    if (el.fEmail.value && !s.hasPassword) el.fPassword.focus();
    else if (!el.fEmail.value) el.fEmail.focus();
    else el.fPassword.focus();
  }

  function loginError(text) {
    el.loginError.textContent = text;
    show(el.loginError);
  }

  el.loginForm.addEventListener('submit', function (ev) {
    ev.preventDefault();
    if (!el.wsField.hidden) { // 第二步：选定工作区
      api('workspace', { workspace: el.fWorkspace.value }).then(function (r) {
        if (!r || !r.ok) loginError((r && r.error) || '工作区保存失败。');
        else hide(el.loginOverlay);
      });
      return;
    }
    hide(el.loginError);
    el.loginSubmit.disabled = true;
    el.loginSubmit.textContent = '登录中…';
    api('login', { baseUrl: el.fBase.value, email: el.fEmail.value, password: el.fPassword.value }).then(function (r) {
      el.loginSubmit.disabled = false;
      el.loginSubmit.textContent = '登录';
      if (!r || !r.ok) return loginError((r && r.error) || '登录失败。');
      if (r.needWorkspace) {
        fillSelect(el.fWorkspace, r.workspaces, cur.state ? cur.state.workspace : '');
        show(el.wsField);
        el.loginHint.textContent = '登录成功。该账号有多个工作区，请选择本次使用的（下次会记住）：';
        el.loginSubmit.textContent = '确定';
        return;
      }
      hide(el.loginOverlay);
    }).catch(function () {
      el.loginSubmit.disabled = false;
      el.loginSubmit.textContent = '登录';
      loginError('无法连接录制器本地服务，请重新打开程序。');
    });
  });
  el.loginCancel.addEventListener('click', function () { hide(el.loginOverlay); });

  el.btnSwitchWs.addEventListener('click', function () {
    api('workspaces').then(function (r) {
      if (!r || !r.ok) return;
      fillSelect(el.wsSelect, r.workspaces, r.current);
      show(el.wsOverlay);
    });
  });
  el.wsForm.addEventListener('submit', function (ev) {
    ev.preventDefault();
    api('workspace', { workspace: el.wsSelect.value, switching: true }).then(function (r) {
      if (r && r.ok) hide(el.wsOverlay);
    });
  });
  el.wsCancel.addEventListener('click', function () { hide(el.wsOverlay); });

  // ---------- 绑定 ----------

  el.btnRecord.addEventListener('click', function () { api('record'); });
  el.btnStop.addEventListener('click', function () { api('stop'); });
  el.btnRetry.addEventListener('click', function () { api('retry-upload'); });
  el.btnFolder.addEventListener('click', function () { api('open-folder'); });
  el.btnSettings.addEventListener('click', openSettings);
  el.btnOpenWindmill.addEventListener('click', openWindmillTab);
  el.btnCopy.addEventListener('click', function () {
    if (pending && navigator.clipboard) navigator.clipboard.writeText(pending.prompt);
  });
  for (var i = 0; i < el.tabs.length; i++) {
    el.tabs[i].addEventListener('click', function () {
      if (this.dataset.tab === 'windmill') openWindmillTab();
    });
  }
  window.addEventListener('beforeunload', function (e) {
    if (busy !== 'idle') { e.preventDefault(); e.returnValue = ''; }
  });

  applyBusy('check');
  connect();
  api('state').then(renderSnapshot);
})();
