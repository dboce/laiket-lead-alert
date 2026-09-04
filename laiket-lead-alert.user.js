// ==UserScript==
// @name         抖音来客·留资实时提醒（油猴版 / Tampermonkey）
// @namespace    https://github.com/dboce/laiket-lead-alert
// @version      1.1.0
// @description  抖音来客留资实时监控油猴脚本。自动扫描多账号留资线索，去重后推送钉钉通知。
// @match        https://life.douyin.com/p/liteapp/leads_cs/chat/session*
// @grant        GM_xmlhttpRequest
// @grant        GM_addStyle
// @connect      *
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // ===== 钉钉机器人配置（安装后请在面板「钉钉」块填入你自己的 Webhook/Secret）=====
  const DEFAULT_DT_WEBHOOK =
    'https://oapi.dingtalk.com/robot/send?access_token=YOUR_DINGTALK_ACCESS_TOKEN';
  const DEFAULT_DT_SECRET = 'YOUR_DINGTALK_SECRET';

  // ===== 飞书机器人（Webhook，安装后请在面板「飞书」块填入）=====
  const DEFAULT_FS_WEBHOOK = 'YOUR_FEISHU_WEBHOOK_URL';

  // ===== 企业微信机器人（Webhook，安装后请在面板「企微」块填入）=====
  const DEFAULT_WECOM_WEBHOOK = 'YOUR_WECOM_WEBHOOK_URL';

  // ===== 金山文档直连（可选二级去重；面板「金山文档」块填入 token 与文件 ID）=====
  const DEFAULT_KDOCS_TOKEN = 'YOUR_WPS_KDOCS_BEARER_TOKEN';
  const DEFAULT_KDOCS_ENDPOINT = 'https://mcp-center.wps.cn/skill_hub/api/v1/tool';
  const DEFAULT_KDOCS_FILE_ID = 'YOUR_KDOCS_FILE_ID';
  const KDOCS_COLS = 6;
  const KDOCS_CLI_VERSION = '2.5.27';
  const KDOCS_CLIENT_ID = 'a47e541a223eaf21';

  function getDtWebhook() {
    const v = (loadCfg().dtWebhook || '').trim();
    return v || DEFAULT_DT_WEBHOOK;
  }
  function getDtSecret() {
    const v = (loadCfg().dtSecret || '').trim();
    return v || DEFAULT_DT_SECRET;
  }
  function getFsWebhook() {
    return (loadCfg().fsWebhook || '').trim() || DEFAULT_FS_WEBHOOK;
  }
  function getWecomWebhook() {
    return (loadCfg().wecomWebhook || '').trim() || DEFAULT_WECOM_WEBHOOK;
  }

  // ===== 账户配置（支持多账号循环巡检；内部 ID 由面板「扫描账号」自动发现）=====
  const ACCOUNTS = [
    {
      name: '示例商家（请替换为你的门店名）',
      alias: 'example',
      groupid: '',
      root_account_id: '',
      life_biz_view_id: '22',
      ies_uid: '',
      im_account_id: '',
      expected_account: '',
      probe: 80,
      monitor: false,
    },
  ];

  const DEFAULT_POLL_MIN = 2;
  const PROBE_LOOKBACK_HOURS = 0.5; // 探针回溯窗口（分钟）
  const API_PREFIX = 'https://life.douyin.com/consult/bff/leads/imfacade/';

  // ===== 工具 =====
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function getGroupId() {
    const m = location.search.match(/groupid=([^&]+)/);
    return m ? decodeURIComponent(m[1]) : '';
  }
  function detectAccount() {
    const gid = getGroupId();
    return getAllAccounts().find((a) => a.groupid === gid) || null;
  }
  function withBiz(acc) {
    return {
      IesUid: acc.ies_uid,
      ImAccountId: acc.im_account_id,
    };
  }

  // ===== 账号自动发现：拦截页面 BFF 请求，被动采集各子账号内部 ID =====
  const DISCOVERED_KEY = 'laiket_accounts_v1';
  let discovered = loadDiscovered();
  (function purgeRemovedAliases() {
    const REMOVED = ['wufa', 'suchaguan', 'maofa'];
    try {
      const d = loadDiscovered();
      let changed = false;
      for (const k in d) { if (REMOVED.indexOf(d[k] && d[k].alias) >= 0) { delete d[k]; changed = true; } }
      if (changed) { discovered = d; saveDiscovered(); }
      const m = loadManual();
      if (REMOVED.some((a) => m[a])) { REMOVED.forEach((a) => delete m[a]); try { localStorage.setItem('laiket_manual_v1', JSON.stringify(m)); } catch (e) {} }
      const ad = loadAdded();
      if (ad.length) { const na = ad.filter((x) => REMOVED.indexOf(x.alias) < 0); if (na.length !== ad.length) saveAdded(na); }
      try {
        const raw = localStorage.getItem('laiket_monitored_v1');
        if (raw) {
          const arr = JSON.parse(raw).filter((a) => REMOVED.indexOf(a) < 0);
          localStorage.setItem('laiket_monitored_v1', JSON.stringify(arr));
        }
      } catch (e) {}
    } catch (e) {}
  })();
  let lastRootId = '';
  let lastReqHeaders = null;
  let lastMerchantRole = '';
  let templateHeaders = null;
  let templateUrl = '';
  let templateBody = null;
  let lastRawBody = '';
  let merchantRoleByAccount = loadMerchantRoles();
  let learnedRoleKey = '';
  let suppressCapture = false;
  function loadMerchantRoles() {
    try { return JSON.parse(localStorage.getItem('laiket_merchant_role_v1') || '{}') || {}; }
    catch (e) { return {}; }
  }
  function saveMerchantRoles() {
    try { localStorage.setItem('laiket_merchant_role_v1', JSON.stringify(merchantRoleByAccount)); } catch (e) {}
  }
  function loadDiscovered() {
    try { return JSON.parse(localStorage.getItem(DISCOVERED_KEY) || '{}') || {}; }
    catch (e) { return {}; }
  }
  function saveDiscovered() {
    try { localStorage.setItem(DISCOVERED_KEY, JSON.stringify(discovered)); } catch (e) {}
  }
  // 手动配置兜底
  const MANUAL_KEY = 'laiket_manual_v1';
  function loadManual() {
    try { return JSON.parse(localStorage.getItem(MANUAL_KEY) || '{}') || {}; } catch (e) { return {}; }
  }
  function setManualCfg(alias, cfg) {
    const m = loadManual();
    m[alias] = cfg;
    try { localStorage.setItem(MANUAL_KEY, JSON.stringify(m)); } catch (e) {}
    scheduleRenderAccounts();
  }
  // 用户通过网址添加的账号（仅存名称+groupid，内部 ID 由自动采集补齐）
  const ADDED_KEY = 'laiket_added_v1';
  function loadAdded() {
    try { return JSON.parse(localStorage.getItem(ADDED_KEY) || '[]') || []; } catch (e) { return []; }
  }
  function saveAdded(list) {
    try { localStorage.setItem(ADDED_KEY, JSON.stringify(list)); } catch (e) {}
  }
  // 合并 BFF 采集结果到 discovered（按 ies_uid 主键）
  function recordCapture(rootId, info) {
    const key = info.ies_uid || info.im_account_id || rootId;
    if (!key) return;
    const cur = discovered[key] || {};
    discovered[key] = {
      root_account_id: info.root_account_id || rootId || cur.root_account_id || '',
      ies_uid: info.ies_uid || cur.ies_uid || '',
      im_account_id: info.im_account_id || cur.im_account_id || '',
      name: cur.name || info.name || '',
      avatar: info.avatar || cur.avatar || '',
      groupid: info.groupid || cur.groupid || '',
      life_biz_view_id: info.life_biz_view_id || cur.life_biz_view_id || '22',
      capturedAt: Date.now(),
      alias: cur.alias || ('auto_' + (info.ies_uid || key)),
      source: cur.source || 'capture',
    };
    saveDiscovered();
    scheduleRenderAccounts();
  }
  // 拦截 fetch/XHR：只读请求参数，不改动行为
  function captureFromRequest(url, body, headers) {
    if (suppressCapture) return;
    try {
      const u = String(url || '');
      const isBff = u.indexOf('/imfacade/history/list') >= 0 || u.indexOf('/imfacade/conv/clue/list') >= 0;
      // 即便未拿到 BizInfo，也先记下本次 BFF 的 root id 与 Auth 头（供 lifeUserInfo 复用）
      if (isBff) {
        const m = u.match(/root_life_account_id=([^&]+)/);
        if (m) lastRootId = decodeURIComponent(m[1]);
        const isHistory = u.indexOf('/imfacade/history/list') >= 0;
          if (isHistory) {
            templateUrl = u; // 诊断用——页面真实 history/list URL
            lastRawBody = (typeof body === 'string') ? body : (body ? JSON.stringify(body) : '');
            try {
              if (typeof body === 'string') {
                const s = body.trim();
                if (s.indexOf('{') >= 0) { templateBody = JSON.parse(s.slice(s.indexOf('{'))) || null; }
                else if (s) templateBody = { _raw: s };
              } else if (body && typeof body === 'object') {
                templateBody = body;
              }
            } catch (e) { templateBody = null; }
          }
        if (headers) {
          const h = {};
          if (typeof headers.forEach === 'function') headers.forEach((v, k) => { h[String(k).toLowerCase()] = v; });
          else for (const k in headers) h[String(k).toLowerCase()] = headers[k];
          lastReqHeaders = h;
          templateHeaders = h; // 页面发出的真实头部（已证明可成功返回数据），脚本请求直接回放
          // 捕获「当前激活账号」的服务端开关值：rpc-persist-life-merchant-role
          const mr = h['rpc-persist-life-merchant-role'];
          if (mr) {
            lastMerchantRole = String(mr);
            const nm = (document.querySelector('.name-FUwXUB') || {}).textContent || '';
            const nmNorm = (nm || '').replace(/\s+/g, '').trim();
            if (nmNorm && !merchantRoleByAccount[nmNorm]) {
              merchantRoleByAccount[nmNorm] = lastMerchantRole;
              saveMerchantRoles();
              log('🗝️ 学到账号「' + nmNorm + '」的 merchant-role=' + lastMerchantRole + '（用于服务端切换，无需点 UI）');
            }
          }
        }
      }
      if (!isBff) return;
      const m = u.match(/root_life_account_id=([^&]+)/);
      const rootId = m ? decodeURIComponent(m[1]) : '';
      if (!rootId) return;
      let ies = '', im = '';
      if (typeof body === 'string' && body.indexOf('BizInfo') >= 0) {
        try {
          const j = JSON.parse(body);
          if (j && j.BizInfo) { ies = j.BizInfo.IesUid || ''; im = j.BizInfo.ImAccountId || ''; }
        } catch (e) {}
      }
      if (!ies && !im) return; // 没拿到 BizInfo 就不落库（避免脏数据）
      const nameEl = document.querySelector('.name-FUwXUB');
      const name = (nameEl && nameEl.textContent || '').replace(/\s+/g, '').slice(0, 30);
      const gm = location.search.match(/groupid=([^&]+)/);
      recordCapture(rootId, { ies_uid: ies, im_account_id: im, name, groupid: gm ? decodeURIComponent(gm[1]) : '' });
    } catch (e) {}
  }
  function installCaptureHook() {
    try {
      const origFetch = window.fetch ? window.fetch.bind(window) : null;
      if (origFetch) {
        window.fetch = function (url, opts) {
          try { captureFromRequest(url, opts && opts.body, opts && opts.headers); } catch (e) {}
          const p = origFetch(url, opts);
          return p;
        };
      }
    } catch (e) {}
    try {
      const origOpen = XMLHttpRequest.prototype.open;
      const origSend = XMLHttpRequest.prototype.send;
      const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
      const urlMap = new WeakMap();
      const hdrMap = new WeakMap();
      XMLHttpRequest.prototype.open = function (method, url) {
        try { urlMap.set(this, url); } catch (e) {}
        return origOpen.apply(this, arguments);
      };
      XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
        try { let o = hdrMap.get(this); if (!o) { o = {}; hdrMap.set(this, o); } o[String(k).toLowerCase()] = v; } catch (e) {}
        return origSetHeader.apply(this, arguments);
      };
      XMLHttpRequest.prototype.send = function (body) {
        try { captureFromRequest(urlMap.get(this), body, hdrMap.get(this)); } catch (e) {}
        return origSend.apply(this, arguments);
      };
    } catch (e) {}
  }
  // 合并种子 ACCOUNTS + discovered + 手动配置 → 运行时完整账号列表
  function getAllAccounts() {
    const list = [];
    const byIes = {};
    for (const a of ACCOUNTS) {
      const entry = Object.assign({}, a);
      list.push(entry);
      if (a.ies_uid) byIes[a.ies_uid] = list.length - 1;
    }
    // discovered 反补种子缺字段，未列出的账号自动追加
    for (const key in discovered) {
      const d = discovered[key];
      const ies = d.ies_uid || key;
      if (byIes[ies] != null) {
        const t = list[byIes[ies]];
        if (!t.ies_uid) t.ies_uid = d.ies_uid || '';
        if (!t.im_account_id) t.im_account_id = d.im_account_id || '';
        if (!t.root_account_id) t.root_account_id = d.root_account_id || '';
        if (!t.groupid) t.groupid = d.groupid || '';
        if (!t.name) t.name = d.name || '';
        if (!t.avatar) t.avatar = d.avatar || '';
        continue;
      }
      const entry = {
        name: d.name || ('账号' + (d.root_account_id || '').slice(-6)),
        alias: d.alias || ('auto_' + ies),
        groupid: d.groupid || '',
        root_account_id: d.root_account_id || '',
        life_biz_view_id: d.life_biz_view_id || '22',
        ies_uid: d.ies_uid || '',
        im_account_id: d.im_account_id || '',
        avatar: d.avatar || '',
        expected_account: d.name || '',
        probe: 80,
        monitor: false,
        discovered: true,
      };
      list.push(entry);
      byIes[ies] = list.length - 1;
    }
    // 合并手动配置
    const manual = loadManual();
    for (const a of list) {
      const mc = manual[a.alias];
      if (mc) {
        if (!a.ies_uid) a.ies_uid = mc.ies_uid || '';
        if (!a.im_account_id) a.im_account_id = mc.im_account_id || '';
        if (!a.root_account_id) a.root_account_id = mc.root_account_id || '';
        if (!a.groupid) a.groupid = mc.groupid || '';
      }
    }
    // 合并用户通过网址添加的账号
    const added = loadAdded();
    for (const ad of added) {
      if (!ad.groupid && !ad.name) continue;
      if (list.some((a) => (a.groupid && a.groupid === ad.groupid) || a.alias === ad.alias)) continue; // 已存在则跳过
      const byGid = Object.keys(discovered).map((k) => discovered[k]).find(
        (d) => (d.groupid && d.groupid === ad.groupid) || (d.name && ad.name && d.name === ad.name)
      );
      list.push({
        name: ad.name || ('账号' + (ad.groupid || '').slice(-6)),
        alias: ad.alias || ('added_' + (ad.groupid || ad.name || Math.random().toString(36).slice(2, 8))),
        groupid: ad.groupid || '',
        root_account_id: byGid ? byGid.root_account_id : '',
        ies_uid: byGid ? byGid.ies_uid : '',
        im_account_id: byGid ? byGid.im_account_id : '',
        expected_account: (ad.name || '').slice(0, 6),
        life_biz_view_id: '22',
        probe: 80,
        monitor: true,
      });
    }
    return list;
  }
  let _renderTimer = null;
  function scheduleRenderAccounts() {
    if (_renderTimer) return;
    _renderTimer = setTimeout(() => { _renderTimer = null; try { renderMonitoredList(); } catch (e) {} }, 400);
  }
  // ===== 账号自动枚举：调 lifeUserInfo 接口获取全部子账号 =====
  function getCurrentRootId() {
    if (lastRootId) return lastRootId;
    for (const k in discovered) {
      const d = discovered[k];
      if (d && d.root_account_id) return d.root_account_id;
    }
    return '';
  }
  // 调 lifeUserInfo（原生 fetch 自动注入 CSRF，鉴权成功率最高）
  async function callLifeUserInfo(rootId) {
    const url = 'https://life.douyin.com/consult/bff/api/auth/lifeUserInfo?root_life_account_id=' +
      encodeURIComponent(rootId || '') + '&life_biz_view_id=22&life_account_biz_ids=';
    const res = await fetch(url, { method: 'GET', credentials: 'include', headers: rpcHeaders('22') });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); }
    catch (e) { throw new Error('响应解析失败: ' + e.message + ' | ' + text.slice(0, 200)); }
    return { _status: res.status, _text: text, json };
  }
  // 解析 lifeUserInfo 响应 → 全部子账号列表（按 ies_uid 去重）
  // 响应结构：data.rootLifeAccountId/data.lifeAccountId 是商户 root；
  // data.dyList[] / data.receptionDyList[] 是关联抖音号数组（每项含 iesUid/imAccountId/name/avatar）
  function normalizeRoleValue(v) {
    if (v == null) return '';
    if (typeof v === 'number' && v > 0 && v < 1e12) return String(v);
    if (typeof v === 'string') {
      const m = v.trim().match(/\d{1,12}/);
      if (m) return m[0];
    }
    if (Array.isArray(v)) {
      for (const it of v) {
        const r = normalizeRoleValue(it);
        if (r) return r;
        if (it && typeof it === 'object') {
          const r2 = normalizeRoleValue(it.roleId || it.merchantRoleId || it.merchantRole || it.role);
          if (r2) return r2;
        }
      }
    }
    return '';
  }
  // 在 JSON 中查找值等于 val 的路径（用于反查 role 字段名）
  function findJsonPath(obj, val, path) {
    if (obj == null || val === '' || val == null) return null;
    const sv = String(val);
    if (typeof obj === 'string' || typeof obj === 'number') {
      if (String(obj) === sv) return path || '(root)';
      return null;
    }
    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) {
        const p = findJsonPath(obj[i], val, (path ? path + '[' + i + ']' : '[' + i + ']'));
        if (p) return p;
      }
      return null;
    }
    if (typeof obj === 'object') {
      for (const k of Object.keys(obj)) {
        const p = findJsonPath(obj[k], val, (path ? path + '.' + k : k));
        if (p) return p;
      }
    }
    return null;
  }
  function extractRole(obj) {
    if (!obj || typeof obj !== 'object') return '';
    // 优先用已反查到的 role 字段名
    if (learnedRoleKey && obj[learnedRoleKey] != null) {
      const r = normalizeRoleValue(obj[learnedRoleKey]);
      if (r) return r;
    }
    const keys = Object.keys(obj);
    // 1) 直接一层含 'role' 的键
    for (const k of keys) {
      if (k.toLowerCase().indexOf('role') >= 0) {
        const r = normalizeRoleValue(obj[k]);
        if (r) return r;
      }
    }
    // 2) 某些接口把 role 放在嵌套对象里（如 item.merchant / item.roleInfo）
    for (const k of keys) {
      const v = obj[k];
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        const r = extractRole(v);
        if (r) return r;
      }
    }
    return '';
  }

  // 结构级诊断——打印 lifeUserInfo.data 里所有含 role 的字段路径与值，
  // 彻底确认每个账号的 merchant-role 到底藏在响应结构的哪个位置（实测 dyList[0] 无 role 字段，
  // 故不能从 dyList 提取；这里直接把整个响应里 role 相关字段 dump 出来，便于精准定位）。
  function dumpRoleStructure(json) {
    try {
      const d = json && json.data; if (!d) return;
      const keys = Object.keys(d);
      log('🔬 lifeUserInfo.data 共 ' + keys.length + ' 个顶层键: ' + keys.join(', '));
      console.log('[laiket] data keys(' + keys.length + '):', keys);
      const hits = [];
      const walk = (obj, path) => {
        if (obj == null || typeof obj !== 'object') return;
        if (Array.isArray(obj)) { for (let i = 0; i < obj.length; i++) walk(obj[i], path + '[' + i + ']'); return; }
        for (const k of Object.keys(obj)) {
          const p = path ? path + '.' + k : k;
          if (k.toLowerCase().indexOf('role') >= 0) {
            const v = obj[k];
            hits.push(p + ' = ' + (v && typeof v === 'object' ? JSON.stringify(v).slice(0, 160) : v));
          }
          const v = obj[k];
          if (v && typeof v === 'object') walk(v, p);
        }
      };
      walk(d, 'data');
      if (hits.length) {
        log('🔬 响应中含 role 的字段（共 ' + hits.length + ' 个）：');
        for (const h of hits.slice(0, 40)) { log('   • ' + h); console.log('[laiket] role-field:', h); }
      } else {
        log('🔬 响应中未找到任何键名含 "role" 的字段 → role 不在此接口，需靠 UI 切换时由请求头捕获');
      }
    } catch (e) { log('⚠️ dumpRoleStructure 异常: ' + e.message); }
  }

  // 从响应的 roles 类数组/映射中提取 账号↔role 映射（零 UI 切换即可服务端切换）
  // 不确定抖音来客确切字段名，故做最佳努力：遍历 data.roles / data.roleList / data.roleMap 等候选，
  // 每个条目用 iesUid/imAccountId/douyinUid/accountId/uid 定位账号、用任意含 'role' 的键取值。
  function mapRolesFromResponse(json) {
    try {
      const d = json && json.data; if (!d) return;
      const candNames = ['roles', 'roleList', 'merchantRoles', 'accountRoles', 'roleMap', 'roleInfo', 'merchantRoleList', 'merchantRole'];
      let arr = null, usedKey = '';
      for (const n of candNames) {
        const v = d[n];
        if (Array.isArray(v) && v.length) { arr = v; usedKey = n; break; }
        if (v && typeof v === 'object' && !Array.isArray(v)) { arr = Object.values(v); usedKey = n; break; }
      }
      if (!arr) return;
      log('🔬 在 data.' + usedKey + ' 发现 ' + arr.length + ' 条候选 role 记录，尝试按账号映射…');
      let learned = 0;
      for (const e of arr) {
        if (!e || typeof e !== 'object') continue;
        const id = String(e.iesUid || e.imAccountId || e.douyinUid || e.accountId || e.uid || e.merchantId || '').trim();
        const role = extractRole(e);
        if (!id || !role) continue;
        let name = (discovered[id] && discovered[id].name) || '';
        if (!name) {
          for (const k in discovered) {
            if (discovered[k].im_account_id && String(discovered[k].im_account_id) === String(e.imAccountId || '')) { name = discovered[k].name; break; }
          }
        }
        const key = normName(name) || id;
        if (key && !merchantRoleByAccount[key]) {
          merchantRoleByAccount[key] = role;
          saveMerchantRoles();
          log('🗝️ 从 ' + usedKey + ' 学到「' + (name || id) + '」merchant-role=' + role);
          learned++;
        }
      }
      if (learned) log('✅ 共从响应直接学到 ' + learned + ' 个账号的 merchant-role（可零 UI 切换直接服务端切换）');
      else log('⚠️ data.' + usedKey + ' 存在但未能解析出 账号↔role（字段名可能不同；请把上面的 role-field 日志贴给我）');
    } catch (e) { log('⚠️ mapRolesFromResponse 异常: ' + e.message); }
  }

  function parseLifeUserInfo(json) {
    const data = json && json.data;
    const out = [];
    if (!data || typeof data !== 'object') return out;
    const rootId = String(data.rootLifeAccountId || data.lifeAccountId || data.userId || '');
    const seen = new Set();
    function pushAcc(ies, im, name, avatar, role) {
      ies = String(ies == null ? '' : ies).trim();
      if (!/^\d{4,}$/.test(ies)) return;          // ies_uid 必须是长数字，过滤掉非账号 ID
      if (seen.has(ies)) return;
      seen.add(ies);
      out.push({
        root_account_id: rootId,
        ies_uid: ies,
        im_account_id: String(im == null ? '' : im).trim(),
        name: String(name == null ? '' : name).trim() || ('账号' + ies.slice(-6)),
        avatar: String(avatar == null ? '' : avatar).trim(),
        merchant_role: String(role || '').trim(), // 服务端切换 role
      });
    }
    // 1) 主账号（data 顶层）
    pushAcc(data.iesUid, data.imAccountId, data.iesNickName || data.accountName || data.userNickName, data.iesAvatar || data.userAvatar, extractRole(data));
    // 2) 关联抖音号列表（dyList / receptionDyList）
    const lists = [].concat(data.dyList || [], data.receptionDyList || []);
    for (const item of lists) {
      if (!item || typeof item !== 'object') continue;
      pushAcc(item.iesUid, item.imAccountId, item.name, item.avatar, extractRole(item));
    }
    return out;
  }
  let fetchingAccounts = false;
  async function fetchAllAccounts() {
    if (fetchingAccounts) return;
    fetchingAccounts = true;
    try {
      // 收集要查询的 root id：当前页 root + 被动采集到的所有 root（跨商户枚举）。
      // 一个 root 商户下一次 lifeUserInfo 即可返回该商户下全部抖音号（data + dyList），无需逐账号二次请求。
      const roots = new Set();
      const cur = getCurrentRootId();
      if (cur) roots.add(cur);
      for (const k in discovered) {
        const d = discovered[k];
        if (d && d.root_account_id) roots.add(d.root_account_id);
      }
      if (!roots.size) {
        log('❌ 暂未获取到 root_life_account_id：请在该来客页面停留几秒（等待首次请求）或刷新页面后再点「获取全部账号」');
        return;
      }
      log('🔍 通过 lifeUserInfo 获取账号（共 ' + roots.size + ' 个商户 root）…');
      let total = 0, ok = 0, emptyRoots = 0;
      for (const rootId of roots) {
        let resp;
        try { resp = await callLifeUserInfo(rootId); }
        catch (e) { log('⚠️ root …' + rootId.slice(-6) + ' 请求失败：' + e.message); continue; }
        const json = resp.json;
        const accs = parseLifeUserInfo(json);
        // 结构级诊断 + 尽力映射（替代"靠值反查字段名"，更稳）
        try { window.__lkLifeUserInfo = json; } catch (e) {}
        dumpRoleStructure(json);
        mapRolesFromResponse(json);
        if (!accs.length) {
          emptyRoots++;
          try { console.log('[laiket] lifeUserInfo raw (root ' + rootId + ') =', json); window.__lkLifeUserInfo = json; } catch (e) {}
          log('⚠️ root …' + rootId.slice(-6) + ' 未解析出账号，原始响应已存 window.__lkLifeUserInfo');
          continue;
        }
        for (const a of accs) {
          const prev = discovered[a.ies_uid] || {};
          const nm = normName(a.name);
          discovered[a.ies_uid] = {
            root_account_id: a.root_account_id,
            ies_uid: a.ies_uid,
            im_account_id: a.im_account_id,
            name: a.name,
            avatar: a.avatar || prev.avatar || '',
            groupid: prev.groupid || '',          // groupid 仍靠被动采集/手动补（接口不返回）
            life_biz_view_id: '22',
            capturedAt: Date.now(),
            alias: prev.alias || ('auto_' + a.ies_uid),
            source: 'lifeUserInfo',
            merchant_role: a.merchant_role || prev.merchant_role || '',
          };
          // 把学到的 merchant-role 写入全局映射，供 rpcHeaders 服务端切换直接命中
          if (a.merchant_role && nm && !merchantRoleByAccount[nm]) {
            merchantRoleByAccount[nm] = a.merchant_role;
            saveMerchantRoles();
            log('🗝️ 从 lifeUserInfo 学到「' + a.name + '」merchant-role=' + a.merchant_role);
          } else if (!merchantRoleByAccount[nm]) {
            log('⚠️ 「' + a.name + '」暂未学到 merchant-role（将尝试 UI 点击切换；首次成功切换后会自动记住，无需每次点 UI）');
          }
          total++;
          if (a.ies_uid && a.im_account_id) ok++;
        }
        log('✅ root …' + rootId.slice(-6) + ' 解析到 ' + accs.length + ' 个抖音号');
      }
      saveDiscovered();
      autoEnableDiscovered();
      renderMonitoredList();
      log('🎉 获取完成：共 ' + total + ' 个抖音号，其中 ' + ok + ' 个已配齐内部 ID（可 API 巡检）' +
        (emptyRoots ? '；' + emptyRoots + ' 个 root 未解析出（请把对应 raw 响应贴给我）' : '') + '。');
    } finally {
      fetchingAccounts = false;
    }
  }
  function autoEnableDiscovered() {
    // 仅自动纳入「本次新发现的账号」（即 discovered 里、且非种子账号），保留用户对种子账号的手动勾选/取消。
    const all = getAllAccounts();
    const saved = getMonitoredAliases();
    const set = new Set(saved);
    for (const a of all) {
      const isSeed = ACCOUNTS.some((s) => s.alias === a.alias);
      if (!isSeed && a.ies_uid && a.im_account_id && a.root_account_id) set.add(a.alias);
    }
    saveMonitoredAliases(Array.from(set));
  }
  // 唯一去重键（与 WPS 种子端同源，杜绝两边不一致）
  function buildKey(name, leadTime = '', avatar = '', snippet = '') {
    name = (name || '').trim();
    if (name && name !== '匿名访客') return 'N:' + name.slice(0, 25);
    avatar = (avatar || '').trim();
    leadTime = (leadTime || '').trim();
    snippet = (snippet || '').trim().slice(0, 20);
    return 'A:' + (avatar || leadTime || snippet);
  }

  // ===== 同域 BFF 接口 =====
  function apiUrl(acc, path) {
    return (
      API_PREFIX +
      path +
      '?root_life_account_id=' +
      acc.root_account_id +
      '&life_biz_view_id=' +
      acc.life_biz_view_id +
      '&life_account_biz_ids='
    );
  }
  function rpcHeaders(bizView, acc) {
    // 优先回放页面真实请求头模板（已证明能成功返回数据），
    // 仅覆盖 BizInfo 的 ies_uid 和 merchant-role
    const knownRole = (acc && acc.merchant_role) || (acc && acc.name && merchantRoleByAccount[normName(acc.name)]) || '';
    if (templateHeaders) {
      const h = Object.assign({}, templateHeaders);
      if (knownRole) h['rpc-persist-life-merchant-role'] = knownRole;
      if (!h['content-type']) h['content-type'] = 'application/json';
      return h;
    }
    // 兜底（页面尚未发出过 BFF 请求时）：保留最小可用头，biz-view-id 用目标账号实际值
    const role = knownRole || (lastMerchantRole || '711');
    return {
      'content-type': 'application/json',
      accept: 'application/json, text/plain, */*',
      'agw-js-conv': 'str',
      'ac-tag': 'smb_l',
      'rpc-persist-life-biz-view-id': bizView || (acc && acc.life_biz_view_id) || '22',
      'rpc-persist-life-merchant-role': role,
      'rpc-persist-life-merchant-switch-role': '1',
      'rpc-persist-life-platform': 'pc',
      'rpc-persist-lite-app-id': '100253',
      'rpc-persist-session-id': '100253a0-a0d1-4676-a858-3a46c5564a93',
      'rpc-persist-terminal-type': '1',
    };
  }
  async function postJson(url, body, bizView, acc) {
    suppressCapture = true; // 标记脚本自身请求，捕获钩子跳过
    try {
      const res = await fetch(url, {
        method: 'POST',
        credentials: 'include',
        headers: rpcHeaders(bizView, acc),
        body: JSON.stringify(body),
      });
      const text = await res.text();
      try {
        const j = JSON.parse(text);
        j._status = res.status; // 透传 HTTP 状态码，便于识别伪成功
        return j;
      } catch (e) {
        return { _raw: text, _status: res.status };
      }
    } finally {
      suppressCapture = false;
    }
  }



  // 翻完当日 history/list（BizInfo 直锁子账号）+ 对最近未标记会话探 conv/clue/list 提前发现
  async function fetchLeads(acc) {
    const now = new Date();
    const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    const startTs = Math.floor(dayStart.getTime() / 1000); // 秒
    const endTs = Math.floor(now.getTime() / 1000); // 秒
    const bizInfo = withBiz(acc);
    let page = 1;
    const maxPages = 20;
    const pageSize = 300;
    const clued = [];
    const unclued = [];
    let ent = '';
    let total = 0;
    let bad = false;            // 接口返回非预期（HTTP>=400 / 非 JSON）
    let loginExpired = false;   // 真正的登录态失效（401/403 或 BaseResp 要求重登）—— 仅此才提示「刷新重登」
    let lastStatus = 0;
    while (page <= maxPages) {
      const body = {
        StartTime: startTs,
        EndTime: endTs,
        SearchType: 1,
        CraftsmanIdList: [],
        page: String(page),
        pageSize: String(pageSize),
        BizInfo: bizInfo,
      };
      const json = await postJson(apiUrl(acc, 'history/list'), body, (acc.life_biz_view_id || '22'), acc);
      if (json._status) lastStatus = json._status;
      // 严格区分「登录态失效」与「服务端/网络 5xx」——前者才需刷新重登
      if (json._raw !== undefined || (json._status && json._status >= 400)) {
        bad = true;
        if (json._status === 401 || json._status === 403) loginExpired = true;
        // 后端若在 JSON 体内返回登录失效码，同样判为登录失效
        try {
          const br = (json.data && json.data.BaseResp) || json.BaseResp || (json.data && json.data.base_resp) || json.base_resp;
          if (br && (br.status === 10003 || br.status === 10006 || /relogin|未登录|请登录|登录失效/i.test(String(br.message || br.Msg || '')))) loginExpired = true;
        } catch (e) {}
      }
      const data = json.data || {};
      const items = data.Items || [];
      if (page === 1) {
        ent = (items[0] && items[0].OriginalEnterpriseName) || '';
        total = parseInt(data.Total || 0, 10) || 0;
      }
      if (!items.length) break;
      for (const it of items) {
        const o = {
          biz: it.BizChatID,
          name: it.GuestName,
          avatar: it.GuestAvatarUrl,
          guestUid: it.GuestUID,
          create: it.CreateTime, // 毫秒
          hasClue: it.HasClue,
        };
        if (it.HasClue) clued.push(o);
        else unclued.push(o);
      }
      if (items.length < pageSize || page * pageSize >= total) break;
      page++;
    }
    // 提前发现通道：对最近未标记会话探测 conv/clue/list
    // —— 「无「已留资」标识却真的留资」类访客（案例「虎鹰」）的唯一兜底通道。
    //    history/list 的 HasClue 对这些会话要么晚 ~16 分钟才回写、要么（智能客服自动关闭类）永不回写；
    //    conv/clue/list 直读后端「线索库」，访客留资瞬间即生成线索，比 HasClue 早 ~16 分钟兜住。
    //    留资时间以 clueTime（conv/clue/list 返回的真实留资时间）为准，比会话 CreateTime 更贴近真实留资时刻。
    //    去重靠 guestUid：同一会话既 HasClue 又被 clue/list 命中只报一次（见 mergeXhr）。
    // 【虎鹰案例·判定口诀】日志里 early 比上一轮 +1 且 new=1 ≈ 被 conv/clue/list 兜住的漏标会话。
    // 时间窗探针：按最近 PROBE_LOOKBACK_HOURS 小时过滤，取前 N 条探测
    const cutoff = Date.now() - PROBE_LOOKBACK_HOURS * 3600 * 1000;
    const recentUnclued = unclued.filter((u) => (Number(u.create) || 0) >= cutoff);
    recentUnclued.sort((a, b) => (Number(b.create) || 0) - (Number(a.create) || 0));
    // history/list 已 5xx 时探针必然同样失败，跳过避免刷屏
    const probeList = bad ? [] : recentUnclued.slice(0, acc.probe || 80);
    const early = [];
    let earlyFail = 0;
    if (bad) earlyFail = recentUnclued.length;
    for (const u of probeList) {
      let hit = false;
      for (let attempt = 0; attempt < 2 && !hit; attempt++) {
        try {
          const cj = await postJson(
            apiUrl(acc, 'conv/clue/list'),
            { guestUid: u.guestUid, BizInfo: bizInfo },
            '22',
            acc
          );
          if (cj._raw !== undefined) { earlyFail++; break; } // 非 JSON（多半登录失效/接口异常）
          const cl = (cj.data || {}).clueList || [];
          if (cl.length > 0) {
            const fc = cl[0];
            early.push({ ...u, early: true, clueTime: fc.CreateTime || fc.clueTime || '' });
            hit = true;
            const ct = fc.CreateTime ? new Date(Number(fc.CreateTime)).toTimeString().slice(0, 5) : '';
            log('📡 提前发现 ' + (u.name || u.guestUid) + (ct ? '（留资 ' + ct + '）' : ''));
          }
        } catch (e) {
          if (attempt === 0) await sleep(300); // 网络抖动重试一次
          else { earlyFail++; log('⚠️ 提前发现探测失败 ' + (u.name || u.guestUid) + '：' + e.message); }
        }
      }
    }
    log(
      '🔬 探针明细：unclued=' + unclued.length +
      ' inWindow=' + recentUnclued.length +
      ' probed=' + probeList.length +
      ' withClue=' + early.length +
      ' earlyFail=' + earlyFail
    );
    return { ent, total, clued, early, earlyFail, probe_count: probeList.length, bad, loginExpired, _status: lastStatus };
  }

  function mapRow(o) {
    const create = o.create || 0;
    const clueTime = o.clueTime || 0;
    const ts = clueTime ? clueTime : create; // 毫秒
    let lt = '';
    if (ts) {
      try {
        lt = new Date(Number(ts)).toTimeString().slice(0, 5);
      } catch (e) {}
    }
    let src = o.avatar || '';
    let avatar = '';
    if (src && src.indexOf('data:image') < 0) {
      if (/^https?:\/\//.test(src)) {
        avatar = (src.split('?')[0].split('/').pop().split('.')[0] || '').slice(0, 30);
      } else {
        avatar = src.slice(0, 30);
      }
    }
    return {
      name: (o.name || '').trim().slice(0, 25),
      leadTime: lt,
      avatar: avatar,
      early: !!o.early,
      isClueTime: !!clueTime,
    };
  }

  function mergeXhr(r) {
    const merged = {};
    for (const o of r.clued || []) merged[o.guestUid] = o;
    for (const o of r.early || []) {
      const g = o.guestUid;
      if (merged[g]) merged[g].early = true;
      else merged[g] = o;
    }
    return Object.values(merged).map(mapRow);
  }

  // ===== 智能客服盲区：DOM「已留资」视图补充 =====
  //
  // 【为什么需要这个功能？】
  // 来客的智能客服通道（AI 自动接待）产生的留资，有一个已知盲区：
  //   - history/list 接口的 HasClue 字段对这些会话**永远返回 false**（即使客户已经留了电话）
  //   - conv/clue/list 提前发现接口也查不到这些线索
  //   唯一能看到它们的方式是：把页面上方的「状态」筛选从「不限」切换成「已留资」，
  //   此时列表里才会出现这些被漏掉的留资记录，通过读取 DOM 行内容补回来。
  //
  // 「深度扫描盲区」= 手动触发一次完整的"切筛选→读行→还原筛选"流程，
  // 比「自动可见行扫描」（只读当前屏幕上渲染的行）覆盖更全。

  function cleanNoise(raw) {
    return raw.replace(/^(?:\s*0\s*1\s*2\s*3\s*4\s*5\s*6\s*7\s*8\s*9)+/, '').trim();
  }

  // 从会话行 DOM 元素中提取显示的时间文本（如 "16:07"、"昨天 15:30"）。
  // 优先级：time 标签 / 时间相关 class / 行内文本正则 HH:MM。
  // 提取失败返回空字符串，不影响其他字段。
  function extractDomTime(el) {
    // 优先：找 <time> 标签或 datetime 属性
    const timeEl = el.querySelector('time');
    if (timeEl) {
      const dt = timeEl.getAttribute('datetime') || timeEl.textContent || '';
      const m = dt.match(/(\d{1,2}):(\d{2})/);
      if (m) return m[1].padStart(2, '0') + ':' + m[2];
    }
    // 次优：找含时间格式的 class 子元素
    const timeClass = el.querySelector('[class*=time], [class*=Time], [class*=date], [class*=Date]');
    if (timeClass) {
      const txt = (timeClass.textContent || '').trim();
      const m = txt.match(/(\d{1,2}):(\d{2})/);
      if (m) return m[1].padStart(2, '0') + ':' + m[2];
    }
    // 兜底：整行文本搜 HH:MM
    const text = (el.textContent || '');
    const m = text.match(/(\d{1,2}):(\d{2})(?!\d)/);
    if (m) return m[1].padStart(2, '0') + ':' + m[2];
    return '';
  }

  // 非侵入：扫描当前已渲染（用户可见）的虚拟列表行，取留资标记行
  // 新 UI 标签：[class*=leadsTag]（旧） / adTag-AKm6mG（广告源） / nativeTag-qiQAR8（经营源）
  function scanVisibleDom() {
    const rows = [];
    const items = $$("[class*='conversationItem']");
    for (const it of items) {
      if (!it.querySelector('img[src]')) continue;
      const tag = it.querySelector("[class*=leadsTag], [class*='adTag'], [class*='nativeTag']");
      if (!tag) continue;
      const tx = tag.textContent || '';
      if (tx.indexOf('已留资') < 0 && !tx.match(/广告源|经营源/)) continue;
      const cn = it.querySelector("[class*=conversationName]");
      if (!cn) continue;
      const name = cleanNoise(cn.textContent || '').replace(/\s+/g, ' ').trim();
      if (name) rows.push({ name: name.slice(0, 25), leadTime: extractDomTime(it), avatar: '', early: false, fromDom: true });
    }
    return rows;
  }


  // ---- 增强：多种选择器模式下拉选项 ----
  function findOption(text) {
    // 模式 A：标准 li / role=option
    let els = $$("li[role='option'], [role='option'], [class*=option]");
    for (const e of els) {
      if (e.textContent.trim() === text && e.offsetParent !== null) return e;
    }
    // 模式 B：byted 下拉菜单项
    els = $$("[class*=popper] li, [class*=dropdown] [class*=item], [class*=menu-item]");
    for (const e of els) {
      if (e.textContent.trim() === text && e.offsetParent !== null) return e;
    }
    // 模式 C：任意可见元素文字匹配
    els = $$('li, div, span');
    for (const e of els) {
      if (e.textContent.trim() === text && e.offsetHeight > 0 && e.offsetWidth > 0 && e.children.length <= 1) {
        return e;
      }
    }
    log('⚠️ 未找到下拉选项「' + text + '」');
    return null;
  }

  // 纯读取：当前已渲染的「已留资」行（不滚动、不改 scrollTop）。
  function harvestTopDom() {
    const rows = [];
    const items = $$("[class*='conversationItem']");
    for (const it of items) {
      if (!it.querySelector('img[src]')) continue;
      const tag = it.querySelector("[class*=leadsTag], [class*='adTag'], [class*='nativeTag']");
      if (!tag) continue;
      const tx = tag.textContent || '';
      if (tx.indexOf('已留资') < 0 && !tx.match(/广告源|经营源/)) continue;
      const cn = it.querySelector("[class*=conversationName]");
      if (!cn) continue;
      const name = cleanNoise(cn.textContent || '').replace(/\s+/g, ' ').trim();
      if (name) rows.push({ name: name.slice(0, 25), leadTime: extractDomTime(it), avatar: '', early: false, fromDom: true });
    }
    return rows;
  }

  // ===== 稳健筛选切换（移植自 skill 的 DOM_FILTER_JS）=====
  // skill 用「全文 text 搜索 + TreeWalker 兜底」而非脆弱的 class 选择器，
  // 避免来客 UI 漂移时筛选切换静默失败、导致 DOM 通道整条失效。
  function _clickByText(text) {
    const items = $$("li,[class*='option'],[class*='item'],[role='option'],[class*='menu'] span");
    for (const it of items) {
      if ((it.textContent || it.innerText || '').trim() === text) { it.click(); return true; }
    }
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) {
      if (n.textContent.trim() === text && n.parentElement) { n.parentElement.click(); return true; }
    }
    return false;
  }

  // ---- 新 UI 筛选面板（byted-popover，实测 2026-09-04）----
  // 关键结论（本页实测验证）：
  //   * 筛选触发器：div[class*='trigger-'][data-log-name='筛选浮层入口']，外层 span.byted-popper-trigger；
  //     未激活文字「筛选」/ class inactive-*，已激活文字「已筛选」/ class active-*。
  //   * 该 popover 只响应受信任鼠标事件（opencli CDP 可开，el.click()/dispatchEvent 全无效，
  //     键盘 Enter/Space/ArrowDown 也无效）。
  //   * 唯一可靠的合成通道：直接调用触发器 React fiber 的 __reactProps$.onClick(fakeEvt)。
  //     渲染有 1~2 秒延迟，需轮询等待 .conversation-filter-panel-popover 出现。
  //   * 面板内的 checkbox / 按钮（重置、确定）用普通合成 click 即可生效。
  //   * 页面刚打开时会话列表未渲染，触发器不存在 —— 需等待列表加载后再操作。
  const FILTER_PANEL_SEL = '.conversation-filter-panel-popover';
  function _filterTrigger() {
    // 模式 A（新 UI）：data-log-name 精确锚点（data-log-name="筛选浮层入口"）
    let el = $('div[class*=\'trigger-\'][data-log-name]');
    if (el && /筛选|已筛选/.test((el.textContent || '').trim())) return el;
    // 模式 A2：filterWrap 容器内找 trigger
    for (const fw of $$('[class*=filterWrap]')) {
      const t = (fw.textContent || '').trim();
      if (fw.offsetHeight > 0 && (t === '筛选' || t === '已筛选')) {
        const inner = fw.querySelector('div[class*=trigger-]');
        if (inner) return inner;
      }
    }
    // 模式 B（旧 UI）：byted 组件 span 触发器（文字"状态"）
    for (const e of $$('span.byted-popper-trigger-click.byted-dropdown-trigger')) {
      if ((e.textContent || '').trim() === '状态' && e.children.length < 3 && e.offsetParent !== null) return e;
    }
    // 模式 C：文字兜底（任意可见、唯一的"筛选"/"已筛选"/"状态"）
    for (const e of $$('span, div, button')) {
      const t = (e.textContent || '').trim();
      if ((t === '筛选' || t === '已筛选' || t === '状态') && e.offsetHeight > 0 && e.offsetWidth < 200 && e.children.length <= 2) {
        return e;
      }
    }
    return null;
  }
  // 通过 React props 直接调用 onClick（绕过 popover 的 isTrusted 检查）
  function _openFilterPanel() {
    const trig = _filterTrigger();
    if (!trig) return false;
    const propsKey = Object.keys(trig).find((k) => k.indexOf('__reactProps$') === 0);
    if (propsKey && typeof trig[propsKey].onClick === 'function') {
      try {
        trig[propsKey].onClick({
          preventDefault: () => {}, stopPropagation: () => {}, persist: () => {},
          isTrusted: true, target: trig, currentTarget: trig, clientX: 0, clientY: 0, type: 'click',
        });
        return true;
      } catch (e) { /* fallthrough */ }
    }
    // 回退：普通点击（旧版本页面可能仍响应）
    trig.click();
    return true;
  }
  // 等待面板出现（React 渲染有 1~2 秒延迟）
  async function _waitForPanel(timeoutMs) {
    const deadline = Date.now() + (timeoutMs || 3000);
    while (Date.now() < deadline) {
      if ($(FILTER_PANEL_SEL)) return true;
      await sleep(200);
    }
    return false;
  }
  // 等待筛选触发器出现（页面刚打开时会话列表未渲染，触发器不存在）
  async function _waitForTrigger(timeoutMs) {
    const deadline = Date.now() + (timeoutMs || 10000);
    while (Date.now() < deadline) {
      if (_filterTrigger()) return true;
      await sleep(500);
    }
    return false;
  }
  // 在面板内点某文字的按钮（重置 / 确定）
  function _clickPanelButton(text) {
    const panel = $(FILTER_PANEL_SEL);
    if (!panel) return false;
    for (const b of panel.querySelectorAll('button')) {
      if ((b.textContent || '').trim() === text) { b.click(); return true; }
    }
    return false;
  }
  // 在面板内勾选「已留资」checkbox（已勾选则跳过）
  function _clickCluedCheckbox() {
    const panel = $(FILTER_PANEL_SEL);
    if (!panel) return false;
    const labels = panel.querySelectorAll('.byted-checkbox');
    for (const lbl of labels) {
      if ((lbl.textContent || '').trim() !== '已留资') continue;
      const input = lbl.querySelector('input[type=checkbox]');
      if (input && !input.checked) { lbl.click(); return true; }
      return true; // 已选中
    }
    return false;
  }
  // 「已留资」筛选是否已激活：触发器文字「已筛选」即已激活（panel 打开时以 checkbox 状态为准）
  function _isCluedFilterActive() {
    // 面板打开时：以 checkbox 状态为准
    const panel = $(FILTER_PANEL_SEL);
    if (panel) {
      for (const lbl of panel.querySelectorAll('.byted-checkbox')) {
        if ((lbl.textContent || '').trim() === '已留资') {
          const input = lbl.querySelector('input[type=checkbox]');
          return !!(input && input.checked);
        }
      }
    }
    // 面板未打开时：触发器文字「已筛选」= 已激活
    const trig = _filterTrigger();
    if (trig && (trig.textContent || '').trim() === '已筛选') return true;
    return false;
  }
  async function applyCluedFilter() {
    if (_isCluedFilterActive()) return { clicked: false, active: true };
    // 等待触发器渲染（页面刚打开时列表可能还没出来）
    if (!(await _waitForTrigger(8000))) {
      log('⚠️ 筛选触发器未出现（会话列表可能未加载）');
      return { clicked: false, active: false };
    }
    // 开面板（React onClick）→ 等渲染 → 勾选 → 确定
    _openFilterPanel();
    if (!(await _waitForPanel(3000))) {
      log('⚠️ 筛选面板未能打开（React onClick 调用失败）');
      return { clicked: false, active: false };
    }
    await sleep(300);
    const checked = _clickCluedCheckbox();
    if (!checked) {
      // 回退旧 UI：文字点击
      _clickByText('已留资');
    }
    await sleep(300);
    _clickPanelButton('确定');
    await sleep(800);
    return { clicked: true, active: true };
  }
  async function resetToAllFilter() {
    // 新 UI：开面板（React onClick）→ 点「重置」→ 点「确定」
    if (!_filterTrigger()) return;
    // 已是未筛选状态则无需复位
    if (((_filterTrigger() || {}).textContent || '').trim() !== '已筛选') return;
    _openFilterPanel();
    if (!(await _waitForPanel(3000))) return;
    await sleep(300);
    _clickPanelButton('重置');
    await sleep(300);
    _clickPanelButton('确定');
    await sleep(500);
  }

  // 深度扫描（手动按钮 + 自动巡检共用）：切到「已留资」筛选后读当前已渲染（顶部）的留资行，结束后复位。
  // 新 UI：点击「筛选」→ 勾选「已留资」checkbox → 点「确定」 → 读行 → 再开筛选 → 「重置」→「确定」。
  async function deepScanDom() {
    try {
      setStatus('正在切换到「已留资」视图…', 'run');
      const filt = await applyCluedFilter();
      if (!filt.active) {
        log('❌ 深度扫描失败：无法切到「已留资」筛选（请确认当前在会话列表页）');
        setStatus('无法切到已留资筛选', 'warn');
        return [];
      }
      // 切了筛选需等虚拟列表重渲染；已处于筛选态则短等
      await sleep(filt.clicked ? 3000 : 800);

      // 列表按进入时间排序，已留资筛选后顶部即最新留资；只读当前已渲染（顶部）行，不滚动
      const rows = harvestTopDom();
      log('DOM 深度扫描发现 ' + rows.length + ' 条已留资记录（已留资筛选·顶部已渲染行）');

      await resetToAllFilter();
      await sleep(500);
      return rows;
    } catch (e) {
      log('深度DOM扫描异常:' + e.message);
      setStatus('深度扫描异常: ' + e.message, 'warn');
      // 异常时也尽量复位筛选，避免留在「已留资」视图干扰用户浏览
      try { await resetToAllFilter(); } catch (_) {}
      return [];
    }
  }

  // ===== 去重（localStorage）=====
  function seenKey(acc) {
    return 'laiket_seen_v1_' + acc.alias;
  }
  function loadSeen(acc) {
    try {
      return new Set(JSON.parse(localStorage.getItem(seenKey(acc)) || '[]'));
    } catch (e) {
      return new Set();
    }
  }
  function saveSeen(acc, set) {
    localStorage.setItem(seenKey(acc), JSON.stringify([...set]));
  }

  // ===== 配置（localStorage）=====
  function loadCfg() {
    try {
      return JSON.parse(localStorage.getItem('laiket_cfg_v1') || '{}');
    } catch (e) {
      return {};
    }
  }
  function saveCfg(c) {
    localStorage.setItem('laiket_cfg_v1', JSON.stringify(c));
  }
  function cfgGet(key, dflt) {
    const c = loadCfg();
    return key in c ? c[key] : dflt;
  }

  // ===== 钉钉推送（HMAC-SHA256 加签 + isAtAll，GM_xmlhttpRequest 跨域）=====
  //
  // 推送模板（卡片样式）：
  //   🏥 医院名
  //   本轮新增留资 N 位客户：
  //
  //   1. 客户名 | 会话时间:HH:MM
  //   ...
  //
  //   ⌚ 检测时间：YYYY-MM-DD HH:MM:SS
  //   （@所有人 由 payload.isAtAll:true 自动触发，不在文本里手写）

  async function hmacSign(secret) {
    const ts = String(Date.now());
    const data = new TextEncoder().encode(ts + '\n' + secret);
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const sig = await crypto.subtle.sign('HMAC', key, data);
    const b64 = btoa(String.fromCharCode.apply(null, new Uint8Array(sig)));
    return { ts, sign: encodeURIComponent(b64) };
  }

  async function sendDingtalk(acc, fresh) {
    try {
      const webhook = getDtWebhook();
      const secret = getDtSecret();
      let url = webhook;
      if (secret) {
        const { ts, sign } = await hmacSign(secret);
        const sep = webhook.indexOf('?') >= 0 ? '&' : '?';
        url = webhook + sep + 'timestamp=' + ts + '&sign=' + sign;
      }

      // 构建卡片样式消息
      const lines = fresh.map((f, i) => {
        const label = f.isClueTime ? '留资时间' : '会话时间';
        const t = f.leadTime ? ' | ' + label + ':' + f.leadTime : '';
        return (i + 1) + '. ' + f.name + t;
      });

      const nowStr = new Date().toLocaleString('zh-CN', {
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
        hour12: false,
      }).replace(/\//g, '-');

      const content =
        '\u{1F3E5} ' + acc.name + '\n' +
        '本轮新增留资 ' + fresh.length + ' 位客户：\n\n' +
        lines.join('\n') +
        '\n\n\u231A 检测时间：' + nowStr;

      const payload = JSON.stringify({ msgtype: 'text', text: { content }, at: { isAtAll: true } });
      GM_xmlhttpRequest({
        method: 'POST',
        url: url,
        data: payload,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        onload: (r) => log('钉钉返回: ' + (r.responseText || '').slice(0, 120)),
        onerror: (e) => log('钉钉发送失败: ' + (e.error || '')),
      });
    } catch (e) {
      log('钉钉异常: ' + e.message);
    }
  }

  // ===== 飞书推送（Webhook，富文本消息）=====
  async function sendFeishu(acc, fresh) {
    try {
      const webhook = getFsWebhook();
      if (!webhook || webhook === DEFAULT_FS_WEBHOOK) { log('飞书：未配置 Webhook，跳过'); return; }

      const lines = fresh.map((f, i) => {
        const label = f.isClueTime ? '留资时间' : '会话时间';
        return (i + 1) + '. ' + f.name + (f.leadTime ? ' | ' + label + ':' + f.leadTime : '');
      });

      const nowStr = new Date().toLocaleString('zh-CN', {
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
        hour12: false,
      }).replace(/\//g, '-');

      const payload = JSON.stringify({
        msg_type: 'interactive',
        card: {
          header: { title: { tag: 'plain_text', content: acc.name + ' - 新增留资 ' + fresh.length + ' 位' }, template: 'blue' },
          elements: [
            { tag: 'markdown', content: '**本轮新增留资 ' + fresh.length + ' 位客户：**\n' + lines.join('\n') + '\n\n⌚ 检测时间：' + nowStr },
          ],
        },
      });

      GM_xmlhttpRequest({
        method: 'POST',
        url: webhook,
        data: payload,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        onload: (r) => log('飞书返回: ' + (r.responseText || '').slice(0, 120)),
        onerror: (e) => log('飞书发送失败: ' + (e.error || '')),
      });
    } catch (e) {
      log('飞书异常: ' + e.message);
    }
  }

  // ===== 企业微信推送（Webhook，Markdown 消息）=====
  async function sendWecom(acc, fresh) {
    try {
      const webhook = getWecomWebhook();
      if (!webhook || webhook === DEFAULT_WECOM_WEBHOOK) { log('企微：未配置 Webhook，跳过'); return; }

      const lines = fresh.map((f, i) => {
        const label = f.isClueTime ? '留资时间' : '会话时间';
        return (i + 1) + '. ' + f.name + (f.leadTime ? ' | ' + label + ':' + f.leadTime : '');
      });

      const nowStr = new Date().toLocaleString('zh-CN', {
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
        hour12: false,
      }).replace(/\//g, '-');

      const content =
        '> **' + acc.name + ' - 新增留资 ' + fresh.length + ' 位**\n>\n' +
        lines.join('\n') +
        '\n>\n> ⌚ 检测时间：' + nowStr;

      const payload = JSON.stringify({ msgtype: 'markdown', markdown: { content } });

      GM_xmlhttpRequest({
        method: 'POST',
        url: webhook,
        data: payload,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        onload: (r) => log('企微返回: ' + (r.responseText || '').slice(0, 120)),
        onerror: (e) => log('企微发送失败: ' + (e.error || '')),
      });
    } catch (e) {
      log('企微异常: ' + e.message);
    }
  }

  // ===== 金山文档直连（kdocs-cli MCP API，GM_xmlhttpRequest 跨域）=====
  //
  // 真实契约（已用本机 kdocs-cli --verbose/--trace 验证，非猜测）：
  //   POST https://mcp-center.wps.cn/skill_hub/api/v1/tool
  //   Headers: Content-Type: application/json
  //            Authorization: Bearer <token>        ← 唯一认证方式
  //            X-Cli-Version / X-Client-Id / X-Client-Source / X-Request-Source（元数据，非必需）
  //   Body:   {"args":{...}, "tool":"sheet.<action>"}
  //   Response: SSE 文本 -> "event:result\ndata:{...}\n\nevent:finish\ndata:{...}"
  //             真实数据在 event:result 之后的 data: 行里的 .data 字段。
  function getKdocsToken() { return (loadCfg().kdocsToken || '').trim() || DEFAULT_KDOCS_TOKEN; }
  function getKdocsEndpoint() { return (loadCfg().kdocsEndpoint || '').trim() || DEFAULT_KDOCS_ENDPOINT; }
  // 从纯 File ID 或完整文档链接里提取 File ID（粘贴链接也能用）
  function parseKdocsFileId(raw) {
    raw = (raw || '').trim();
    if (!raw) return '';
    if (/kdocs\.cn|wps\.cn/.test(raw)) {
      const m = raw.match(/\/l\/([A-Za-z0-9_-]+)/); // 分享链接 https://www.kdocs.cn/l/<id>
      if (m) return m[1];
      const seg = raw.split('?')[0].split('#')[0].replace(/\/+$/, '').split('/').pop();
      if (seg && /[A-Za-z0-9_-]{10,}/.test(seg)) return seg; // 兜底取最后一段长串
      return '';
    }
    return raw;
  }
  function getKdocsFileId() {
    return parseKdocsFileId((loadCfg().kdocsFileId || '').trim()) || DEFAULT_KDOCS_FILE_ID;
  }
  function kdocsEnabled() { return cfgGet('wpsEnabled', false) === true; }

  function parseSSE(text) {
    if (!text) throw new Error('金山响应为空');
    const idx = text.indexOf('event:result');
    if (idx >= 0) {
      const sub = text.slice(idx);
      const di = sub.indexOf('data:');
      if (di >= 0) {
        let json = sub.slice(di + 5);
        const ei = json.indexOf('\nevent:');
        if (ei >= 0) json = json.slice(0, ei);
        json = json.trim();
        try { return JSON.parse(json); } catch (e) { /* fallthrough */ }
      }
    }
    try { return JSON.parse(text); } catch (e) { /* fallthrough */ }
    throw new Error('无法解析金山响应 SSE');
  }

  async function callKdocs(tool, args) {
    const token = getKdocsToken();
    if (!token) throw new Error('金山 Token 未配置（面板「金山文档」块填写）');
    const body = JSON.stringify({ args, tool });
    return await new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'POST',
        url: getKdocsEndpoint(),
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token,
          'X-Cli-Version': KDOCS_CLI_VERSION,
          'X-Client-Id': KDOCS_CLIENT_ID,
          'X-Client-Source': 'workbuddy',
          'X-Request-Source': 'unknown',
        },
        data: body,
        timeout: 30000,
        onload: (r) => {
          try {
            const d = parseSSE(r.responseText);
            if (d && d.code !== 0 && d.code !== undefined) {
              reject(new Error('金山 code ' + d.code + '：' + (d.message || d.msg || '')));
            } else {
              resolve(d && d.data);
            }
          } catch (e) { reject(e); }
        },
        onerror: (e) => reject(new Error('金山网络错误：' + (e.error || '未知'))),
      });
    });
  }

  async function kdocsSheetId() {
    const info = await callKdocs('sheet.get_sheets_info', { file_id: getKdocsFileId() });
    const sheets = (info && info.detail && info.detail.sheetsInfo) || [];
    if (!sheets.length) throw new Error('金山文档无 sheet');
    return sheets[0].sheetId;
  }

  async function kdocsGetRange(sheetId, rowFrom, rowTo, colFrom, colTo) {
    const data = await callKdocs('sheet.get_range_data', {
      file_id: getKdocsFileId(), sheetId, range: { rowFrom, rowTo, colFrom, colTo },
    });
    return ((data && data.detail) || {}).rangeData || [];
  }

  async function kdocsLastRow(sheetId, maxScan = 3000) {
    const cells = await kdocsGetRange(sheetId, 0, maxScan, 0, KDOCS_COLS - 1);
    let last = 0;
    for (const c of cells) {
      const txt = (c.cellText != null ? c.cellText : (c.originalCellValue || '')).toString().trim();
      if (txt) {
        const rf = c.rowFrom != null ? c.rowFrom : (c.originRow || 0);
        last = Math.max(last, rf);
      }
    }
    return last; // 0-based；空文档返回 0（表头行）
  }

  // 二级去重种子：从金山文档已有行反查「已提醒集合」（与扫描端 buildKey 同源）
  async function loadSeenFromWps(acc) {
    const sid = await kdocsSheetId();
    const cells = await kdocsGetRange(sid, 1, 3000, 0, KDOCS_COLS - 1);
    const rows = {};
    for (const c of cells) {
      const r = c.rowFrom != null ? c.rowFrom : (c.originRow || 0);
      const col = c.colFrom != null ? c.colFrom : (c.originCol || 0);
      const txt = (c.cellText != null ? c.cellText : (c.originalCellValue || '')).toString().trim();
      (rows[r] = rows[r] || {})[col] = txt;
    }
    const seen = new Set();
    for (const r in rows) {
      const row = rows[r];
      const account = (row[1] || '').trim();
      if (!account) continue;
      const name = (row[2] || '').trim() || '匿名访客';
      const leadTime = (row[4] || '').trim();
      const avatar = (row[5] || '').trim();
      seen.add(buildKey(name, leadTime, avatar, ''));
    }
    return seen;
  }

  function fmtDT(d) {
    // 匹配文档现有样式 2026/8/4 15:17（月日不补零，分钟补零）
    const mm = String(d.getMinutes()).padStart(2, '0');
    return d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate() + ' ' + d.getHours() + ':' + mm;
  }

  // 表头（仅当文档为空时写一次，方便阅读；第 0 行，数据从第 1 行起）
  async function writeWpsHeader(sheetId) {
    const header = ['检测时间', '账户', '客户名', '留资标记', '留资时间', '头像key'];
    const rangeData = [];
    for (let ci = 0; ci < header.length; ci++) {
      rangeData.push({
        opType: 'formula', rowFrom: 0, rowTo: 0, colFrom: ci, colTo: ci,
        formula: header[ci],
      });
    }
    await callKdocs('sheet.update_range_data', { file_id: getKdocsFileId(), sheetId, rangeData });
  }

  // 把新线索分批追加到金山文档末尾（单次 update_range_data 单元格上限 100）
  async function kdocsAppend(sheetId, rows) {
    if (!rows.length) return 0;
    const MAX_CELLS = 100;
    const batchRows = Math.max(1, Math.floor(MAX_CELLS / KDOCS_COLS)); // 6 列 -> 16 行/批
    let written = 0;
    let wroteHeader = false;
    for (let i = 0; i < rows.length; i += batchRows) {
      const batch = rows.slice(i, i + batchRows);
      let r0;
      if (!wroteHeader) {
        const lr = await kdocsLastRow(sheetId);
        if (lr === 0) {
          await writeWpsHeader(sheetId); // 空文档：先写表头
          wroteHeader = true;
          r0 = 1;
        } else {
          r0 = lr + 1; // 已有数据：接在末尾（兼容旧 6 列数据，逐行按列号读取）
        }
      } else {
        r0 = (await kdocsLastRow(sheetId)) + 1;
      }
      const rangeData = [];
      let r = r0;
      for (const row of batch) {
        const vals = [row.time, row.account, row.name, row.mark, row.leadTime, row.avatar];
        for (let ci = 0; ci < vals.length; ci++) {
          rangeData.push({
            opType: 'formula',
            rowFrom: r, rowTo: r, colFrom: ci, colTo: ci,
            formula: String(vals[ci] == null ? '' : vals[ci]),
          });
        }
        r++;
      }
      const res = await callKdocs('sheet.update_range_data', {
        file_id: getKdocsFileId(), sheetId, rangeData,
      });
      if (!res || (res.code !== 0 && res.code !== undefined)) {
        throw new Error('金山写入失败 code=' + (res && res.code));
      }
      written += batch.length;
      await sleep(300);
    }
    return written;
  }

  // 推送成功后追加到金山文档（失败仅告警，绝不阻塞钉钉）
  async function appendFreshToWps(acc, fresh) {
    if (!kdocsEnabled()) return 0;
    try {
      const sid = await kdocsSheetId();
      const rows = fresh.map((f) => ({
        time: fmtDT(new Date()),
        account: acc.name,
        name: (f.name || '匿名访客').slice(0, 25),
        mark: f.fromDom ? 'DOM盲区' : (f.early ? '提前发现' : '已留资'),
        leadTime: f.leadTime || '',
        avatar: (f.avatar || '').slice(0, 30),
      }));
      const n = await kdocsAppend(sid, rows);
      log('📄 已追加 ' + n + ' 行到金山文档');
      return n;
    } catch (e) {
      log('⚠️ 金山文档写入失败（不影响钉钉）：' + e.message);
      return 0;
    }
  }

  // 从金山文档合并去重种子（二级去重，清缓存/换浏览器也不丢）
  async function syncWpsSeed(acc) {
    if (!kdocsEnabled()) return;
    try {
      const wpsSeen = await loadSeenFromWps(acc);
      const local = loadSeen(acc);
      const before = local.size;
      for (const k of wpsSeen) local.add(k);
      saveSeen(acc, local);
      log('🔑 从金山文档同步去重种子 +' + (local.size - before) + ' 条');
      renderStorage();
    } catch (e) {
      log('⚠️ 同步金山去重种子失败：' + e.message);
    }
  }

  // ===== 真实账号切换 =====
  // 关键：来客 history/list 按界面当前激活账号返回数据，BizInfo 不能隔离子账号。
  // 必须真去点下拉把界面切到目标账号，再发起巡检。
  //
  // DOM 结构（byted-popover）：
  //   触发器：左侧「常用」区顶部 class=selectedWrap-mltstx
  //   下拉面板：.byted-popover-wrapper > .byted-popover > .list-dILUNs > .item-OQup55
  const ACC_NAME_SEL = '.name-FUwXUB';
  function normName(s) { return (s || '').replace(/[\s·•・．.]/g, ''); }
  function getCurrentActiveName() {
    const el = document.querySelector(ACC_NAME_SEL);
    const t0 = (el && el.textContent || '').replace(/\s+/g, '').trim();
    if (t0) return t0;
    // 回退：触发器「selectedWrap-xxx」文字形如「账号示例门店」，取其后的名字
    const trig = document.querySelector('[class*="selectedWrap"]');
    if (trig) {
      const t = (trig.textContent || '').replace(/\s+/g, '').trim();
      const m = t.match(/账号(.+)/);
      if (m && m[1]) return m[1];
    }
    return '';
  }

  // ── XPath 辅助函数 ──
  function xpathOne(expr, root) {
    try {
      const r = document.evaluate(expr, root || document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null);
      return r.singleNodeValue || null;
    } catch(e) { return null; }
  }
  function xpathAll(expr, root) {
    try {
      const r = document.evaluate(expr, root || document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      const out = [];
      for (let i = 0; i < r.snapshotLength; i++) out.push(r.snapshotItem(i));
      return out;
    } catch(e) { return []; }
  }

  // ── 找账号切换触发器（XPath 优先 + CSS 回退）──
  function findAccountTrigger() {
    // 方法 1：XPath 精确匹配 —— 找「账号」文字旁边的可点击容器
    // 用户实测 XPath 终点在 …/span/div/div[3]/div，我们用更宽松的相对路径
    let el = xpathOne(
      '//div[contains(text(),"账号") or contains(., "账号")]//' +
      'ancestor-or-self::div[@role="button" or @aria-haspopup or contains(@class,"trigger") ' +
      'or contains(@class,"select") or contains(@class,"dropdown")][1]'
    );
    if (el && el.offsetHeight > 0) { log('  触发器来源: XPath-账号旁'); return el; }

    // 方法 2：从 .name-FUwXUB 向上找触发器（XPath 版）
    el = xpathOne(
      '//span[contains(@class,"name-FUwXUB")]/' +
      'ancestor::*[self::div[@role="button"] or self::div[@aria-haspopup] or ' +
      'self::div[contains(@class,"trigger")] or self::div[contains(@class,"select")]][1]'
    );
    if (el && el.offsetHeight > 0) { log('  触发器来源: XPath-name向上'); return el; }

    // 方法 3：CSS —— 遍历所有可能的触发器类，按内容过滤
    const activeName = getCurrentActiveName();
    const candidates = document.querySelectorAll(
      '[class*="popper-trigger"], [class*="dropdown-trigger"], [class*="select-trigger"], ' +
      '[aria-haspopup="listbox"], [aria-haspopup="true"], [role="combobox"]'
    );
    for (const c of candidates) {
      if (c.offsetHeight === 0) continue;
      const t = (c.textContent || '').trim();
      if (t === activeName || t.indexOf(activeName) >= 0
          || (c.parentElement && (c.parentElement.textContent || '').indexOf('账号') >= 0)) {
        log('  触发器来源: CSS-内容匹配(' + c.tagName + '.' + (c.className||'').slice(0,40) + ')');
        return c;
      }
    }

    // 方法 4：从 name-FUwXUB 向上遍历 DOM（CSS 回退）
    const nameEl = document.querySelector(ACC_NAME_SEL);
    if (nameEl) {
      let p = nameEl.parentElement;
      while (p && p !== document.body) {
        if (p.getAttribute && (p.getAttribute('aria-haspopup') || p.getAttribute('role') === 'button'
            || /trigger|select|dropdown/i.test(p.className || ''))) {
          if (p.offsetHeight > 0) { log('  触发器来源: CSS-DOM向上'); return p; }
        }
        p = p.parentElement;
      }
    }

    return null;
  }

  // ── 记录点击前的 body 子元素数量（用于检测新出现的 teleport 浮层）──
  function getBodyChildCount() { return document.body.children.length; }

  // 判断 DOM 元素是否属于脚本自身浮层面板（#laiket-panel）
  function isOwnUI(el) {
    if (!el || typeof el.closest !== 'function') return false;
    return !!(el.closest('#laiket-panel') || el.id === 'laiket-panel');
  }

  // 账号下拉面板判定：必须「含目标账号名（或≥2个已知账号名）」且「绝不含侧边导航专属词」
  // 旧逻辑只数 item/option 数量，导致整个 App 根被误判成账号下拉面板
  const NAV_MARKERS = ['客资中心','交易查询','资质中心','违规中心','店铺管理','信息管理','商家信息',
    '门店管理','抖音号管理','合作授权','审批中心','商品与货架','商品管理','货架运营','品牌商品',
    '商品素材','商机中心','订单管理','团购券处理','预约预订处理','售后处理','订单设置','私信管理',
    '会话中心','线索经营','深度转化','配置管理','常用','留资','数据看板','客服管理','工单'];
  function getKnownAccountNames() {
    const set = new Set();
    try {
      for (const a of getAllAccounts()) if (a.name) set.add(normName(a.name));
    } catch (e) {}
    return set;
  }
  function looksLikeAccountPopper(el, target) {
    if (!el || isOwnUI(el)) return false;
    const txt = el.textContent || '';
    const nt = normName(txt);
    // 否决：含任何侧边导航专属词（只有主应用/侧边栏才有，账号下拉绝不会含）
    for (const m of NAV_MARKERS) {
      if (nt.indexOf(normName(m)) >= 0) return false;
    }
    // 必须含目标账号名，或至少 2 个已知账号名（确认这是账号选择面板而非其它浮层）
    const tn = normName(target || '');
    if (tn && nt.indexOf(tn) >= 0) return true;
    let cnt = 0;
    for (const n of getKnownAccountNames()) {
      if (n && nt.indexOf(n) >= 0) { cnt++; if (cnt >= 2) return true; }
    }
    return false;
  }

  // ── 找账号下拉浮层面板（字节 byted-popover）──
  // 结构：body 直接子元素 .byted-popover-wrapper（data-rc-id="popover___..."）
  //   > .byted-popover.byted-popover-mode-white
  //     > .byted-popover-inner > .list-dILUNs > .item-OQup55（每行=头像+账号名+抖音号）
  // 点击触发器后 wrapper 会挂载，但可能 display:none（未真正展开），
  // 故检测一律「无视 offsetHeight」，优先按 .byted-popover-wrapper + 含目标账号名判定。
  function findTeleportPopper(beforeCount, target) {
    const tn = normName(target || '');
    const children = document.body.children;

    // 策略 A（首选）：页面里所有 .byted-popover-wrapper，挑「含目标账号名」或「含 .item-OQup55 列表」的那个
    const wrappers = document.querySelectorAll('.byted-popover-wrapper');
    for (const w of wrappers) {
      if (isOwnUI(w)) continue;
      const wt = normName(w.textContent || '');
      if ((tn && wt.indexOf(tn) >= 0) || w.querySelector('.item-OQup55, .list-dILUNs')) {
        const inner = w.querySelector('.byted-popover') || w.querySelector('.list-dILUNs') || w;
        log('  面板来源: byted-popover-wrapper(' + (tn ? '含目标账号名' : '含列表') + ')');
        return inner;
      }
    }

    // 策略 B：其它 byted-popover 类节点（兜底）
    const alts = document.querySelectorAll('[class*="byted-popover"]');
    for (const a of alts) {
      if (isOwnUI(a)) continue;
      const at = normName(a.textContent || '');
      if ((tn && at.indexOf(tn) >= 0) || a.querySelector('.item-OQup55, .list-dILUNs')) {
        log('  面板来源: byted-popover类兜底');
        return a;
      }
    }

    // 策略 C：body 直接子元素「含目标账号名、且不含侧边导航词」（完全无视 offsetHeight / display）
    for (let i = children.length - 1; i >= 0; i--) {
      const c = children[i];
      if (isOwnUI(c)) continue;
      const nt2 = normName(c.textContent || '');
      if (tn && nt2.indexOf(tn) < 0) continue;
      let nav = false;
      for (const m of NAV_MARKERS) { if (nt2.indexOf(normName(m)) >= 0) { nav = true; break; } }
      if (nav) continue; // 仍是应用根/侧边栏，跳过
      log('  面板来源: 文字兜底(body[' + i + '])');
      return c;
    }
    return null;
  }


  // ── 在浮层内找目标账号选项（基于 byted-popover 结构）──
  // 选项 = .item-OQup55（每行=头像+账号名+抖音号），按账号名匹配
  function findOptionInPopper(popper, keyword) {
    const kw = normName(keyword);
    if (!kw || !popper) return [];
    if (isOwnUI(popper)) return []; // 防御——绝不把脚本自身面板当账号选项来源
    const out = [];
    const seen = new Set();

    // 策略 0（首选）：字节 byted-popover 选项 = .item-OQup55。
    const items = popper.querySelectorAll('.item-OQup55, [class*="item"], [role="option"], [class*="option"], [class*="account"]');
    for (const it of items) {
      if (seen.has(it)) continue;
      const t = normName(it.textContent || '');
      if (!t) continue;
      if (t.indexOf(kw) >= 0 || kw.indexOf(t) >= 0) { seen.add(it); out.push(it); }
    }
    if (out.length) return out;

    // 策略 1：name-FUwXUB 文字定位（向上取到选项根）
    const allNames = popper.querySelectorAll('[class*="name-FUwXUB"]');
    for (const n of allNames) {
      const t = normName(n.textContent || '');
      if (t === kw || t.indexOf(kw) >= 0 || kw.indexOf(t) >= 0) {
        let p = n.parentElement;
        while (p && p !== popper) {
          if ((p.className && /option|item|account|cell|row/i.test(p.className)) || (p.getAttribute && p.getAttribute('role') === 'option')) {
            if (!seen.has(p)) { seen.add(p); out.push(p); }
            break;
          }
          p = p.parentElement;
        }
      }
    }
    if (out.length) return out;

    // 策略 2：叶子兜底（取「自身含关键词、子不含」的最内层元素）
    const els = popper.querySelectorAll('*');
    let best = null, bestScore = -Infinity;
    for (const el of els) {
      const t = normName(el.textContent || '');
      if (!t) continue;
      const hit = t.indexOf(kw) >= 0 || kw.indexOf(t) >= 0;
      if (!hit) continue;
      let childHas = false;
      for (const ch of el.children) {
        const ct = normName(ch.textContent || '');
        if (ct.indexOf(kw) >= 0 || kw.indexOf(ct) >= 0) { childHas = true; break; }
      }
      if (childHas) continue;
      const score = t === kw ? 1000000 : 1000 - Math.abs(t.length - kw.length);
      if (score > bestScore) { bestScore = score; best = el; }
    }
    if (best) out.push(best);
    return out;
  }

  // 健壮点击：naive-ui / 自定义下拉的选项处理器常绑定在 mousedown / pointerdown 或选项根节点上，
  // 仅派发 click（.click()）可能不触发选择。这里派发完整原生鼠标事件序列并 scrollIntoView，最大化命中率。
  function robustClick(el) {
    if (!el) return;
    try { el.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch (e) {}
    const r = el.getBoundingClientRect();
    const x = r.left + Math.min(2, r.width / 2);
    const y = r.top + Math.min(2, r.height / 2);
    const fire = (type) => {
      try {
        el.dispatchEvent(new MouseEvent(type, {
          bubbles: true, cancelable: true, view: window,
          clientX: x, clientY: y, button: 0,
          detail: type === 'click' ? 1 : 0,
        }));
      } catch (e) {}
    };
    fire('pointerdown');
    fire('mousedown');
    fire('pointerup');
    fire('mouseup');
    fire('click');
    try { el.click(); } catch (e) {}
  }

  // 返回 'ok' | 'no-option' | 'no-trigger' | 'no-popper' | 'switch-failed'
  async function switchToAccount(acc) {
    const target = acc.name;
    const cur = getCurrentActiveName();
    const tn = normName(target), cn = normName(cur);
    if (cur && (cn.indexOf(tn) >= 0 || tn.indexOf(cn) >= 0)) {
      log('✅ [' + target + '] 当前已是该账号，无需切换');
      return 'ok';
    }

    // 优先：页面里是否已有账号下拉浮层（byted-popover-wrapper，可能 display:none 已挂载）
    let popper = findTeleportPopper(0, target);
    let trigger = null;

    if (!popper) {
      trigger = findAccountTrigger();
      if (!trigger) {
        log('⚠️ [' + target + '] 未找到账号切换触发器（请确认处于来客【会话/客服】页，且左侧「常用」区账号下拉可见）');
        return 'no-trigger';
      }
      log('🔍 [' + target + '] 找到触发器（tag=' + trigger.tagName + ' class=' + (trigger.className||'').slice(0,80) + '），点击一次…');
      const beforeCount = getBodyChildCount();
      // 用原生单次 click（byted-popover 对合成事件序列敏感，多事件易 toggle 关闭）
      try { trigger.click(); } catch (e) {}
      for (let i = 0; i < 25; i++) {
        await sleep(200);
        popper = findTeleportPopper(beforeCount, target);
        if (popper) break;
      }
      if (!popper) popper = findTeleportPopper(0, target);
      if (!popper) {
        log('⚠️ [' + target + '] 点击触发器后未找到下拉面板');
        return 'no-popper';
      }
    } else {
      log('📋 [' + target + '] 检测到面板已挂载，直接使用');
    }

    log('📋 [' + target + '] 下拉面板已定位（tag=' + popper.tagName + ' class=' + (popper.className||'').slice(0,60) + '）');

    // 强制面板可见（byted-popover 可能 display:none；选项 onSelect 不依赖可见性，但强制可见更稳妥）
    const wrapper = popper.closest ? (popper.closest('.byted-popover-wrapper') || popper) : popper;
    try {
      if (wrapper && wrapper.style && (wrapper.style.display === 'none' || getComputedStyle(wrapper).display === 'none')) {
        wrapper.style.display = 'block';
        log('🔧 已强制面板 display:block（原为 none）');
      }
    } catch (e) {}

    const cands = findOptionInPopper(popper, target);
    if (!cands.length) {
      log('⚠️ [' + target + '] 下拉中未找到「' + target + '」（面板文字预览：' + (popper.textContent||'').slice(0,150).replace(/\s+/g,' ') + '）');
      return 'no-option';
    }

    // 点击选项（.item-OQup55），直到界面账号名变化；中途若下拉被关（已选中错误项），重开再试。
    let switched = false;
    let candidateRole = '';
    for (let attempt = 0; attempt < cands.length && attempt < 4; attempt++) {
      const opt = cands[attempt];
      const r0 = opt.getAttribute('data-role') || opt.getAttribute('data-merchant-role') || opt.getAttribute('value') || '';
      const r1 = normalizeRoleValue(r0);
      if (r1) candidateRole = r1;
      log('🖱️ [' + target + '] 点击选项(' + (attempt + 1) + '/' + cands.length + ') text=' + (opt.textContent||'').slice(0,30).replace(/\s+/g,' ') + (candidateRole ? ' role=' + candidateRole : '') + '…');
      // 原生 .click() 即可触发 byted-popover 选项 onSelect；面板已强制可见
      try { opt.scrollIntoView({ block: 'center' }); } catch (e) {}
      try { opt.click(); } catch (e) {}
      for (let i = 0; i < 16; i++) {
        await sleep(200);
        const now = normName(getCurrentActiveName());
        if (now && (now.indexOf(tn) >= 0 || tn.indexOf(now) >= 0)) { switched = true; break; }
        if (attempt < cands.length - 1 && !document.body.contains(popper)) break;
      }
      if (switched) break;
      // 浮层已关闭但未切换成功 → 重开再试
      if (!document.body.contains(popper)) {
        if (trigger) { try { trigger.click(); } catch (e) {} }
        let p2 = null;
        for (let i = 0; i < 12; i++) { await sleep(200); p2 = findTeleportPopper(getBodyChildCount(), target); if (p2) break; }
        if (p2) {
          popper = p2;
          try { const w2 = p2.closest ? p2.closest('.byted-popover-wrapper') : p2; if (w2 && w2.style && w2.style.display === 'none') w2.style.display = 'block'; } catch (e) {}
        }
      }
    }

    if (switched) {
      const newName = getCurrentActiveName();
      const nn = (newName || '').replace(/\s+/g, '').trim();
      if (nn && lastMerchantRole && !merchantRoleByAccount[nn]) {
        merchantRoleByAccount[nn] = lastMerchantRole; saveMerchantRoles();
        log('🗝️ 已记录「' + nn + '」merchant-role=' + lastMerchantRole + '（下次将服务端切换）');
      } else if (nn && candidateRole && !merchantRoleByAccount[nn]) {
        merchantRoleByAccount[nn] = candidateRole; saveMerchantRoles();
        log('🗝️ 从选项属性学到「' + nn + '」merchant-role=' + candidateRole + '（下次将服务端切换）');
      }
      log('🔀 已切换到账号：' + target);
      return 'ok';
    }
    log('⚠️ [' + target + '] 已尝试点击选项但界面未确认切换完成，跳过巡检以免记录错误数据');
    return 'switch-failed';
  }

  // 由页面 DOM 当前显示的账号名（.name-FUwXUB）反查账号对象——UI 当前激活子账号的可靠来源
  // detectAccount() 按 URL groupid 匹配，切子账号时 groupid 不变，故不能反映 UI 切换
  function activeAccountByDom() {
    const nm = getCurrentActiveName();
    if (!nm) return null;
    const nn = normName(nm);
    return getAllAccounts().find((a) => a.name && normName(a.name) === nn) || null;
  }

  // DOM 数据指纹——取当前可见会话列表前 N 条的「客户名+时间」拼接
  // 用于切换账号后判定"页面数据是否已刷新"（UI 标签变了 ≠ 数据也变了，这是混报根因）
  function domFingerprint() {
    try {
      const items = $$("[class*='conversationItem']");
      const parts = [];
      for (let i = 0; i < Math.min(items.length, 5); i++) {
        const it = items[i];
        if (!it.querySelector('img[src]')) continue;
        const cn = it.querySelector("[class*=conversationName]");
        const name = cn ? (cn.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 20) : '';
        const time = extractDomTime(it) || '';
        if (name || time) parts.push(name + '|' + time);
      }
      return parts.join(';;') || '(empty)';
    } catch (e) { return '(err:' + e.message + ')'; }
  }

  // 公共处理函数：去重 + 推送钉钉 + 存储 + 状态更新（单账号/多账号共用）
  async function processRows(acc, rows, cycleSeenNames) {
    lastScanRows = rows;
    pushCurrentScan(rows);
    const seen = loadSeen(acc);
    const fresh = [];
    for (const row of rows) {
      const k = buildKey(row.name, row.leadTime, row.avatar, '');
      // 跨账号去重——同一轮巡检中，若该 lead 已被前一个账号报出过，
      // 说明当前账号的 DOM 数据尚未刷新（仍显示上一个账号的会话），跳过以免混报。
      if (cycleSeenNames && cycleSeenNames.has(k)) {
        log('⚠️ [' + acc.name + '] 跳过跨账号重复留资：「' + (row.name || '') + '」（本轮已由其他账号报出，DOM 可能未刷新）');
        continue;
      }
      if (!seen.has(k)) { fresh.push(row); seen.add(k); if (cycleSeenNames) cycleSeenNames.add(k); }
    }
    if (fresh.length) {
      saveSeen(acc, seen);
      // 并行推送所有已启用的通知通道
      const notifies = [];
      if (cfgGet('ding', true)) notifies.push(sendDingtalk(acc, fresh));
      if (cfgGet('fs', true)) notifies.push(sendFeishu(acc, fresh));
      if (cfgGet('wecom', true)) notifies.push(sendWecom(acc, fresh));
      await Promise.allSettled(notifies);
      log('✅ 新增 ' + fresh.length + ' 条留资（通知通道：' + (notifies.length ? notifies.length + '个' : '无') + '）');
      pushRecent(fresh);
      await appendFreshToWps(acc, fresh);
    } else {
      log('[' + acc.name + '] 本轮无新增（rows=' + rows.length + '）');
    }
    renderStorage();
    setStatus('上次 ' + new Date().toLocaleTimeString('zh-CN') + ' · 新增 ' + fresh.length, fresh.length ? 'ok' : 'idle');
  }

  // ===== 多账号监控 =====
  // 默认监控账号 = 首次进页面时抖音来客界面「当前选中」的账号
  // 检测优先级：界面激活名 → URL groupid → 返回空
  function getInitialActiveAlias() {
    const all = getAllAccounts();
    if (!all.length) return '';
    const activeName = getCurrentActiveName();
    if (activeName) {
      const n = normName(activeName);
      const hit = all.find(
        (a) => normName(a.name) === n || (a.expected_account && normName(a.expected_account) === n)
      );
      if (hit) return hit.alias;
    }
    const acc = detectAccount(); // URL groupid 即初始选中账号
    if (acc) return acc.alias;
    return '';
  }
  function getMonitoredAliases() {
    try {
      const raw = localStorage.getItem('laiket_monitored_v1');
      if (raw) return JSON.parse(raw);
    } catch (_) {}
    // 默认：首次进页面时界面当前选中的账号（+ 用户主动添加的账号 monitor:true）；不再硬编码某种子。
    // 若当前尚无法确定选中账号（如未自动发现），先返回空，待面板首次渲染持久化时再补全。
    const aliases = new Set();
    const init = getInitialActiveAlias();
    if (init) aliases.add(init);
    for (const a of getAllAccounts()) {
      if (a.monitor !== false) aliases.add(a.alias);
    }
    return Array.from(aliases);
  }
  function saveMonitoredAliases(aliases) {
    localStorage.setItem('laiket_monitored_v1', JSON.stringify(aliases));
  }
  function getMonitoredAccounts() {
    const aliases = getMonitoredAliases();
    const set = new Set(aliases);
    return getAllAccounts().filter((a) => set.has(a.alias));
  }

  // 循环巡检所有勾选账号；每轮 = 所有选中账号各扫一遍
  // 来客 history/list 按界面当前激活账号返回数据，BizInfo 不隔离子账号
  // 故切换改为「驱动真实 UI 下拉 + 读页面渲染数据」
  let currentScanAcc = null; // 当前正在扫描的账号（供 UI 展示）
  let patrolRunning = false; // 防止上轮未结束又开新一轮
  // 本轮巡检跨账号去重集合——防止"切换后 DOM 未刷新导致旧账号留资被记到新账号下"的混报
  let cycleSeenNames = null;
  async function runAllAccounts(mode) {
    if (patrolRunning) return;
    const monitored = getMonitoredAccounts();
    if (!monitored.length) {
      log('⚠️ 未选择任何监控账号，请在面板「监控账号」区勾选');
      setStatus('未选监控账号', 'warn');
      return;
    }
    patrolRunning = true;
      cycleSeenNames = new Set(); // 每轮重置
      try {
      log('🔬 巡检模式：「UI 切换 + 数据指纹等待 + 跨账号去重」三防混报');
      let prevFingerprint = ''; // 上一个账号扫描时的 DOM 指纹（用于检测数据是否已刷新）
      for (let i = 0; i < monitored.length; i++) {
        const acc = monitored[i];
        currentScanAcc = acc;
        const activeName = getCurrentActiveName();
        const isActive = acc.name && activeName && normName(acc.name) === normName(activeName);
        if (!isActive) {
          log('🔀 准备切换到账号「' + acc.name + '」（当前激活=' + (activeName || '?') + '）…');
          // 切换前记录旧指纹（用于之后判断数据是否变了）
          const oldFp = domFingerprint();
          const sw = await switchToAccount(acc);
          if (sw !== 'ok') {
            log('⚠️ 自动切换「' + acc.name + '」未成功（' + sw + '）。请手动在来客【会话/客服】页点开账号下拉、切到「' + acc.name + '」；脚本会在页面切换后自动扫描它。先跳过本账号本轮。');
            setStatus('请手动切换到「' + acc.name + '」', 'warn');
            continue;
          }
          // 核心修复——不再固定等 2500ms，而是轮询直到 DOM 数据指纹真正变化
          // UI 标签点击后立刻变，但会话列表需要 SPA 重新请求+渲染
          const MAX_DATA_WAIT = 8000; // 最多等 8 秒
          const POLL_INTERVAL = 400;  // 每 400ms 检查一次
          let dataReady = false;
          let waited = 0;
          // 先给一个最小等待（让页面开始加载）
          await sleep(1000);
          for (let w = 0; w < MAX_DATA_WAIT / POLL_INTERVAL; w++) {
            await sleep(POLL_INTERVAL);
            waited += POLL_INTERVAL;
            const newFp = domFingerprint();
            const labelOk = getCurrentActiveName() && normName(getCurrentActiveName()) === normName(acc.name);
            const dataChanged = newFp !== oldFp && newFp !== '(empty)' && newFp !== '(err:';
            // 两个条件都满足：标签对了 + 数据变了 → 真正就绪
            if (labelOk && dataChanged) {
              dataReady = true;
              log('✅ [' + acc.name + '] 数据已刷新（等待 ' + waited + 'ms，指纹已变）');
              break;
            }
            // 标签都不对（可能被外部操作切换了）→ 不再等
            if (!labelOk) {
              log('⚠️ [' + acc.name + '] 等待期间激活账号变了（当前=' + (getCurrentActiveName() || '?') + '），跳过');
              dataReady = false;
              break;
            }
          }
          if (!dataReady && waited >= MAX_DATA_WAIT) {
            log('⚠️ [' + acc.name + '] 等待 ' + MAX_DATA_WAIT + 'ms 后 DOM 数据仍未刷新（指纹未变），可能网络慢或页面卡顿。仍尝试扫描但结果可能不准。');
          }
          if (!dataReady && waited < MAX_DATA_WAIT) {
            continue; // 标签不对，跳过
          }
        } else {
          log('✓ 账号「' + acc.name + '」已是当前激活账号，直接读页面数据');
        }

        // 扫描后再次确认标签（防止扫描过程中被切换）
        const scanStartLabel = getCurrentActiveName();
        if (acc.name && scanStartLabel && normName(acc.name) !== normName(scanStartLabel)) {
          log('⚠️ 扫描前确认：页面激活账号为「' + scanStartLabel + '」≠目标「' + acc.name + '」，跳过');
          continue;
        }

        // DOM 扫描
        let rows = [];
        if (mode === 'visible') rows = scanVisibleDom();
        else if (mode === 'deep') rows = await deepScanDom();
        else { rows = scanVisibleDom(); if (cfgGet('deepInAuto', true) !== false) rows = rows.concat(await deepScanDom()); }

        // 扫描后二次确认（deepScanDom 内部会切换筛选再复位，可能影响标签）
        const scanEndLabel = getCurrentActiveName();
        if (acc.name && scanEndLabel && normName(acc.name) !== normName(scanEndLabel)) {
          log('⚠️ [' + acc.name + '] 扫描后激活账号变为「' + scanEndLabel + '」，丢弃本次结果以防混报');
          continue;
        }

        // 记录本次指纹供下一轮对比
        prevFingerprint = domFingerprint();

        // 处理行（含跨账号去重）
        await processRows(acc, rows, cycleSeenNames);
        if (i < monitored.length - 1) await sleep(600);
      }
    } finally {
      currentScanAcc = null;
      patrolRunning = false;
      cycleSeenNames = null; // 释放
    }
    log('✅ 本轮多账号巡检结束，共扫描 ' + monitored.length + ' 个账号');
  }

  // ===== 主流程 =====
  let running = false;
  let lastScanRows = []; // 当前扫描结果（供 Tab 展示）

  async function runOnce(mode, targetAcc) {
    if (running) return;
    const acc = targetAcc || activeAccountByDom() || detectAccount();
    if (!acc) {
      setStatus('未识别账户（请在此商家来客留资页打开）', 'warn');
      return;
    }
    running = true;
    try {
      setStatus('检测中[' + acc.name + ']…', 'run');
      // DOM 扫描是主通道（不受 history/list 500 影响）；
      // API 通道作为加成——成功则补充 HasClue/提前发现，失败绝不阻塞
      let rows = [];
      const hasApiConfig = acc.ies_uid && acc.im_account_id && acc.root_account_id;
      if (hasApiConfig) {
        try {
          const r = await fetchLeads(acc);
          if (acc.expected_account && r.ent && r.ent.indexOf(acc.expected_account) < 0) {
            log('⚠️ 企业名提示：接口返回企业「' + r.ent + '」不含期望昵称「' + acc.expected_account + '」（昵称≠营业执照名属正常，继续巡检）');
          }
          if (r.loginExpired) {
            acc._lastBad = true;
            log('⚠️ 接口返回 401/403（登录态失效），请刷新页面重新登录');
            setStatus('登录态可能失效，请刷新重登', 'warn');
            return; // 真·登录失效：页面也无数据，停止本轮
          }
          if (r.bad) {
            // 500 / 网络：服务端问题，非登录问题（lifeUserInfo 已证明账号仍登录中）；不 return，继续 DOM 扫描
            log('⚠️ history/list 接口暂不可用（HTTP ' + (r._status || '?') + '，服务端/网络异常），非登录问题；改用「页面 DOM 扫描」兜底');
            setStatus('接口暂不可用·改用页面扫描', 'warn');
          } else {
            rows = mergeXhr(r);
            acc._lastTotal = r.total;
            log('📊 [' + acc.name + '|ies=' + acc.ies_uid + '] API 通道：clued=' + r.clued.length + ' early=' + r.early.length + ' -> xhrRows=' + rows.length);
          }
          acc._lastBad = r.bad;
        } catch (e) {
          log('⚠️ API 通道异常: ' + e.message + '（改用页面 DOM 扫描）');
        }
      } else {
        log('⚠️ [' + acc.name + '] 无 API 配置，仅 DOM 扫描');
      }
      // DOM 扫描主通道（读页面当前激活账号渲染的留资列表，不依赖那个 500 的 API）
      const activeName = getCurrentActiveName();
      const isActive = !targetAcc || (acc.name && activeName && normName(acc.name) === normName(activeName));
      if (!isActive) {
        log('🔍 [' + acc.name + '] 非页面当前激活账号（当前=' + (activeName || '?') + '），DOM 扫描会读错账号；请先切到该账号再扫（或点「开始巡检」由脚本自动切换）');
      } else if (mode === 'visible') {
        rows = rows.concat(scanVisibleDom());
      } else if (mode === 'auto') {
        rows = rows.concat(scanVisibleDom());
        if (cfgGet('deepInAuto', true) !== false) rows = rows.concat(await deepScanDom());
      } else if (mode === 'deep') {
        rows = rows.concat(await deepScanDom());
      }
      await processRows(acc, rows);
    } catch (e) {
      log('运行异常: ' + e.message);
      setStatus('异常: ' + e.message, 'warn');
    } finally {
      running = false;
    }
  }

  // ===== 浮动面板 UI（v1.1.0：Tab 分栏 + 自动刷新）=====
  let activeTab = 'log'; // 'log' | 'recent' | 'scan'

  function buildPanel() {
    GM_addStyle(`
      #laiket-panel{position:fixed;right:12px;bottom:12px;z-index:999999;width:320px;
        font:13px/1.5 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;
        background:#fff;border:1px solid #e3e3e3;border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.15);
        color:#222;overflow:hidden;display:flex;flex-direction:column;}
      #laiket-panel .lk-head{display:flex;align-items:center;justify-content:space-between;
        padding:8px 10px;background:#1677ff;color:#fff;cursor:pointer;font-weight:600;flex-shrink:0;}
      #laiket-panel .lk-body{padding:10px;display:flex;flex-direction:column;min-height:0;}
      #laiket-panel.collapsed .lk-body{display:none;}
      #laiket-panel .lk-row{display:flex;align-items:center;justify-content:space-between;margin:6px 0;flex-shrink:0;}
      #laiket-panel .lk-status{padding:6px 8px;border-radius:6px;font-size:12px;margin-bottom:8px;flex-shrink:0;}
      #laiket-panel .lk-status.run{background:#e6f4ff;color:#1677ff;}
      #laiket-panel .lk-status.ok{background:#f6ffed;color:#52c41a;}
      #laiket-panel .lk-status.idle{background:#fafafa;color:#888;}
      #laiket-panel .lk-status.warn{background:#fffbe6;color:#faad14;}
      #laiket-panel button{font:12px sans-serif;border:1px solid #d9d9d9;background:#fff;border-radius:6px;
        padding:4px 8px;cursor:pointer;white-space:nowrap;flex-shrink:0;}
      #laiket-panel button:hover{background:#f5f5f5;}
      #laiket-panel button.primary{background:#1677ff;color:#fff;border-color:#1677ff;}
      #laiket-panel input[type=number]{width:52px;padding:2px 4px;border:1px solid #d9d9d9;border-radius:4px;}
      #laiket-panel input[type=text],#laiket-panel input[type=password]{padding:3px 5px;border:1px solid #d9d9d9;border-radius:4px;font-size:11px;}
      #laiket-panel .lk-block{margin:8px 0;padding:6px;border:1px dashed #e3e3e3;border-radius:6px;flex-shrink:0;}
      #laiket-panel .lk-block .lk-h{font-size:12px;color:#666;margin-bottom:4px;}

      /* 机器人提醒分组（钉钉 / 飞书 / 企微） */
      #laiket-panel .lk-bot-sec{margin:7px 0;padding:6px 7px;border:1px solid #ececec;border-radius:6px;background:#fafafa;flex-shrink:0;}
      #laiket-panel .lk-bot-sec.off{opacity:.5;}
      #laiket-panel .lk-bot-title{display:flex;align-items:center;gap:5px;font-size:12px;font-weight:600;color:#333;margin-bottom:5px;cursor:pointer;}
      #laiket-panel .lk-bot-title input{cursor:pointer;}
      #laiket-panel .lk-bot-sec input[type=text],#laiket-panel .lk-bot-sec input[type=password]{
        width:100%;box-sizing:border-box;font-size:11px;padding:3px 5px;border:1px solid #ddd;border-radius:4px;margin-bottom:4px;}
      #laiket-panel .lk-bot-secret{display:flex;gap:4px;align-items:center;margin-bottom:4px;}
      #laiket-panel .lk-bot-secret input{margin-bottom:0;}

      /* 配置区 Tab（监控账号 / 机器人提醒 / 金山 切换） */
      #laiket-panel .lk-cfg-tabs{display:flex;border-bottom:1px solid #eee;margin:6px 0;flex-shrink:0;}
      #laiket-panel .lk-cfg-tab{flex:1;text-align:center;padding:4px 0;font-size:12px;cursor:pointer;color:#888;
        border-bottom:2px solid transparent;transition:all .2s;}
      #laiket-panel .lk-cfg-tab:hover{color:#1677ff;}
      #laiket-panel .lk-cfg-tab.active{color:#1677ff;border-bottom-color:#1677ff;font-weight:600;}
      #laiket-panel .lk-cfg-pane{display:none;}
      #laiket-panel .lk-cfg-pane.active{display:block;}

      /* Tab 分栏 */
      #laiket-panel .lk-tabs{display:flex;border-bottom:1px solid #eee;margin-top:8px;flex-shrink:0;}
      #laiket-panel .lk-tab{flex:1;text-align:center;padding:5px 0;font-size:12px;cursor:pointer;color:#888;
        border-bottom:2px solid transparent;transition:all .2s;}
      #laiket-panel .lk-tab:hover{color:#1677ff;}
      #laiket-panel .lk-tab.active{color:#1677ff;border-bottom-color:#1677ff;font-weight:600;}
      #laiket-panel .lk-tab-pane{display:none;min-height:0;overflow:hidden;}
      #laiket-panel .lk-tab-pane.active{display:block;}

      /* 内容区 */
      #laiket-panel .lk-log{max-height:140px;overflow:auto;background:#fafafa;border-radius:6px;
        padding:6px;font-size:11px;color:#555;white-space:pre-wrap;}
      #laiket-panel .lk-recent{max-height:140px;overflow:auto;font-size:11px;color:#333;}
      #laiket-panel .lk-recent .lk-item{display:flex;justify-content:space-between;align-items:baseline;gap:8px;padding:3px 0;border-bottom:1px dashed #eee;}
      #laiket-panel .lk-recent .lk-item .lk-time{color:#999;font-size:10px;flex-shrink:0;}
      #laiket-panel .lk-scan{max-height:140px;overflow:auto;font-size:11px;color:#333;}
      #laiket-panel .lk-scan div{padding:3px 0;border-bottom:1px dashed #eee;}
      #laiket-panel .lk-scan .lk-new{color:#52c41a;font-weight:600;}
      #laiket-panel .lk-storage{max-height:140px;overflow:auto;font-size:11px;color:#555;white-space:pre-wrap;word-break:break-all;}
      #laiket-panel .lk-storage .lk-st-count{color:#999;font-size:10px;padding:2px 0 6px;border-bottom:1px solid #eee;position:sticky;top:0;background:#fff;}
      #laiket-panel .lk-storage div.lk-st-key{padding:3px 0;border-bottom:1px dashed #eee;}
      #laiket-panel label{display:flex;align-items:center;gap:4px;font-size:12px;}
    `);

    const root = document.createElement('div');
    root.id = 'laiket-panel';
    root.innerHTML = `
      <div class="lk-head"><span>留资提醒 · <b id="lk-acc">—</b></span><span id="lk-toggle">▾</span></div>
      <div class="lk-body">
        <div class="lk-status idle" id="lk-status">初始化…</div>
        <div class="lk-row">
          <label><input type="checkbox" id="lk-enable" checked> 启用自动轮询</label>
          <label>间隔 <input type="number" id="lk-poll" min="1" max="60" value="2"> 分</label>
        </div>
        <div class="lk-row">
          <label><input type="checkbox" id="lk-autorefresh"> 自动刷新页面</label>
        </div>
        <!-- 配置区 Tab：监控账号 / 钉钉 / 金山 -->
        <div class="lk-cfg-tabs">
          <div class="lk-cfg-tab active" data-cfg="acc">监控账号</div>
          <div class="lk-cfg-tab" data-cfg="bot">机器人提醒</div>
          <div class="lk-cfg-tab" data-cfg="wps">金山文档</div>
        </div>
          <div class="lk-cfg-pane active" id="cfg-pane-acc">
          <!-- 多账号监控 -->
          <div class="lk-block" id="lk-monitored-wrap">
            <div class="lk-h">监控账号 <span style="font-weight:normal;color:#999;font-size:10px;">（勾选后每轮依次巡检）</span></div>
            <div style="display:flex;gap:6px;margin:2px 0 4px;">
              <button id="lk-scan-acc" title="通过来客 lifeUserInfo 接口自动拉取你名下所有子账号并填好内部 ID（无需粘网址/手填）"
                style="flex:1;font-size:11px;padding:3px 6px;cursor:pointer;border:1px solid #1677ff;background:#1677ff;color:#fff;border-radius:5px;">🔄 获取全部账号</button>
              <button id="lk-clear-acc" title="清空自动发现的账号（恢复为仅种子账号）"
                style="font-size:11px;padding:3px 6px;cursor:pointer;border:1px solid #ddd;background:#fff;color:#999;border-radius:5px;">清空</button>
            </div>
            <label style="display:flex;align-items:center;gap:5px;font-size:11px;margin:2px 0 3px;cursor:pointer;">
              <input type="checkbox" id="lk-select-all"> <span>全选 / 取消全选</span>
            </label>
            <div id="lk-monitored-list" style="display:flex;flex-direction:column;gap:3px;max-height:120px;overflow:auto;padding:4px 0;"></div>
          </div>
        </div>
        <div class="lk-cfg-pane" id="cfg-pane-bot">
          <!-- 钉钉 -->
          <div class="lk-bot-sec" id="lk-sec-ding">
            <label class="lk-bot-title"><input type="checkbox" id="lk-ding" checked> 钉钉机器人</label>
            <input type="text" id="lk-wh" placeholder="Webhook（含 access_token）">
            <div class="lk-bot-secret">
              <input type="password" id="lk-secret" placeholder="加签 Secret（选填，留空不签名）">
              <button id="lk-show" title="显示/隐藏 Secret">👁</button>
            </div>
            <button id="lk-test" style="font-size:11px;padding:2px 8px;cursor:pointer;">测试钉钉</button>
          </div>
          <!-- 飞书 -->
          <div class="lk-bot-sec" id="lk-sec-fs">
            <label class="lk-bot-title"><input type="checkbox" id="lk-fs" checked> 飞书机器人</label>
            <input type="text" id="lk-fs-wh" placeholder="Webhook 地址">
            <button id="lk-fs-test" style="font-size:11px;padding:2px 8px;cursor:pointer;">测试飞书</button>
          </div>
          <!-- 企微 -->
          <div class="lk-bot-sec" id="lk-sec-wecom">
            <label class="lk-bot-title"><input type="checkbox" id="lk-wecom" checked> 企微机器人</label>
            <input type="text" id="lk-wecom-wh" placeholder="Webhook 地址">
            <button id="lk-wecom-test" style="font-size:11px;padding:2px 8px;cursor:pointer;">测试企微</button>
          </div>
        </div>
        <div class="lk-cfg-pane" id="cfg-pane-wps">
          <div class="lk-row">
            <label><input type="checkbox" id="lk-wps"> 写金山文档</label>
            <span id="lk-wps-status" style="font-size:11px;color:#999;"></span>
          </div>
          <div class="lk-block">
            <div class="lk-h">金山 Token（Bearer，必填）</div>
            <div style="display:flex;gap:4px;align-items:center;">
              <input type="password" id="lk-wps-token" placeholder="从 kdocs-cli 或抓包助手获取" style="flex:1;min-width:0;">
              <button id="lk-wps-show" title="显示/隐藏 Token">👁</button>
            </div>
          </div>
          <div class="lk-block">
            <div class="lk-h">文档链接 / File ID（粘贴整个链接也行）</div>
            <input type="text" id="lk-wps-fileid" placeholder="粘贴文档链接或 File ID 均可" style="width:100%;box-sizing:border-box;font-size:11px;">
          </div>
          <div class="lk-row">
            <button id="lk-wps-test">连通测试</button>
            <button id="lk-wps-sync" title="从金山文档拉取已记录的留资，合并到本地去重集合（清缓存后也不会重复提醒）">同步去重种子</button>
          </div>
        </div>
        <div class="lk-row">
          <button class="primary" id="lk-run">检测一轮</button>
          <button id="lk-deep">深度扫描盲区</button>
          <button id="lk-reset">重置去重</button>
        </div>
        <div class="lk-row">
          <label><input type="checkbox" id="lk-deep-auto" checked> 巡检也做深度扫描（切「已留资」筛选读顶部，兜底 API 盲区）</label>
        </div>

        <!-- Tab 分栏 -->
        <div class="lk-tabs">
          <div class="lk-tab active" data-tab="log">日志</div>
          <div class="lk-tab" data-tab="recent">已提醒</div>
          <div class="lk-tab" data-tab="scan">当前扫描</div>
          <div class="lk-tab" data-tab="storage">localStorage</div>
        </div>
        <div class="lk-tab-pane active" id="pane-log">
          <div class="lk-log" id="lk-log"></div>
        </div>
        <div class="lk-tab-pane" id="pane-recent">
          <div class="lk-recent" id="lk-recent"></div>
        </div>
        <div class="lk-tab-pane" id="pane-scan">
          <div class="lk-scan" id="lk-scan"></div>
        </div>
        <div class="lk-tab-pane" id="pane-storage">
          <div class="lk-storage" id="lk-storage"></div>
        </div>
      </div>`;
    document.body.appendChild(root);

    const acc = detectAccount();
    const monitored = getMonitoredAccounts();
    // 面板头部：当前视觉账号 + 监控数量
    const headEl = $('#lk-acc');
    if (headEl) {
      const base = acc ? acc.name : (monitored.length ? '多账号' : '未识别');
      headEl.textContent = monitored.length > 1 ? base + ' +' + (monitored.length - 1) : base;
      headEl.title = monitored.length ? '监控账号：\n' + monitored.map((a) => a.name + (a === acc ? ' [当前]' : '')).join('\n') : '';
    }

    // 折叠
    $('.lk-head').addEventListener('click', () => {
      root.classList.toggle('collapsed');
      $('#lk-toggle').textContent = root.classList.contains('collapsed') ? '▸' : '▾';
    });

    // Tab 切换（日志 / 已提醒 / 当前扫描）
    $$('.lk-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        const target = tab.getAttribute('data-tab');
        activeTab = target;
        $$('.lk-tab').forEach((t) => t.classList.toggle('active', t === tab));
        $$('.lk-tab-pane').forEach((p) => p.classList.toggle('active', p.id === 'pane-' + target));
      });
    });

    // 配置区 Tab 切换（监控账号 / 机器人提醒 / 金山）
    $$('.lk-cfg-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        const target = tab.getAttribute('data-cfg');
        $$('.lk-cfg-tab').forEach((t) => t.classList.toggle('active', t === tab));
        $$('.lk-cfg-pane').forEach((p) => p.classList.toggle('active', p.id === 'cfg-pane-' + target));
      });
    });

    // 配置绑定
    const enable = $('#lk-enable');
    const poll = $('#lk-poll');
    const ding = $('#lk-ding');
    const fs = $('#lk-fs');
    const wecom = $('#lk-wecom');
    const autorefresh = $('#lk-autorefresh');
    const deepAuto = $('#lk-deep-auto');
    const wh = $('#lk-wh');
    const secret = $('#lk-secret');
    const fsWh = $('#lk-fs-wh');
    const wecomWh = $('#lk-wecom-wh');
    const wps = $('#lk-wps');
    const wpsToken = $('#lk-wps-token');
    const wpsFileId = $('#lk-wps-fileid');
    const wpsStatus = $('#lk-wps-status');

    enable.checked = cfgGet('enabled', true) !== false;
    poll.value = cfgGet('pollMin', DEFAULT_POLL_MIN);
    ding.checked = cfgGet('ding', true) !== false;
    fs.checked = cfgGet('fs', true) !== false;
    wecom.checked = cfgGet('wecom', true) !== false;
    autorefresh.checked = cfgGet('autorefresh', false);
    deepAuto.checked = cfgGet('deepInAuto', true) !== false;
    wh.value = getDtWebhook();
    secret.value = getDtSecret();
    fsWh.value = getFsWebhook();
    wecomWh.value = getWecomWebhook();
    wps.checked = kdocsEnabled();
    wpsToken.value = getKdocsToken();
    wpsFileId.value = getKdocsFileId();

    const persist = () =>
      saveCfg({
        enabled: enable.checked,
        pollMin: Math.max(1, parseInt(poll.value, 10) || DEFAULT_POLL_MIN),
        ding: ding.checked,
        fs: fs.checked,
        wecom: wecom.checked,
        autorefresh: autorefresh.checked,
        deepInAuto: deepAuto.checked,
        dtWebhook: wh.value.trim(),
        dtSecret: secret.value.trim(),
        fsWebhook: fsWh.value.trim(),
        wecomWebhook: wecomWh.value.trim(),
        wpsEnabled: wps.checked,
        kdocsToken: wpsToken.value.trim(),
        kdocsFileId: wpsFileId.value.trim(),
      });

    enable.addEventListener('change', () => {
      persist();
      if (enable.checked) startScheduler();
      else stopScheduler();
    });
    poll.addEventListener('change', () => {
      persist();
      startScheduler();
    });
    ding.addEventListener('change', persist);
    deepAuto.addEventListener('change', persist);
    autorefresh.addEventListener('change', () => {
      persist();
      if (autorefresh.checked) startAutoRefresh();
      else stopAutoRefresh();
    });
    wh.addEventListener('change', persist);
    secret.addEventListener('change', persist);
    fsWh.addEventListener('change', persist);
    wecomWh.addEventListener('change', persist);

    $('#lk-show').addEventListener('click', () => {
      secret.type = secret.type === 'password' ? 'text' : 'password';
    });
    $('#lk-test').addEventListener('click', async () => {
      persist();
      setStatus('测试推送中…', 'run');
      await sendDingtalk(acc || { name: '(测试)' }, [
        { name: '测试客户·张三', leadTime: '', avatar: '', early: false, isClueTime: false },
      ]);
      log('已发送钉钉测试推送，请到群确认');
      setStatus('测试推送已发送', 'ok');
    });
    $('#lk-fs-test').addEventListener('click', async () => {
      persist();
      setStatus('飞书测试推送中…', 'run');
      await sendFeishu(acc || { name: '(测试)' }, [
        { name: '测试客户·张三', leadTime: '', avatar: '', early: false, isClueTime: false },
      ]);
      log('已发送飞书测试推送，请到群确认');
      setStatus('飞书测试推送已发送', 'ok');
    });
    $('#lk-wecom-test').addEventListener('click', async () => {
      persist();
      setStatus('企微测试推送中…', 'run');
      await sendWecom(acc || { name: '(测试)' }, [
        { name: '测试客户·张三', leadTime: '', avatar: '', early: false, isClueTime: false },
      ]);
      log('已发送企微测试推送，请到群确认');
      setStatus('企微测试推送已发送', 'ok');
    });

    // 机器人分组置灰联动：开关关闭 → 整块半透明
    const syncBotSecStyle = () => {
      $('#lk-sec-ding').classList.toggle('off', !ding.checked);
      $('#lk-sec-fs').classList.toggle('off', !fs.checked);
      $('#lk-sec-wecom').classList.toggle('off', !wecom.checked);
    };
    ding.addEventListener('change', () => { persist(); syncBotSecStyle(); });
    fs.addEventListener('change', () => { persist(); syncBotSecStyle(); });
    wecom.addEventListener('change', () => { persist(); syncBotSecStyle(); });
    syncBotSecStyle();

    // 金山文档绑定
    wps.addEventListener('change', () => {
      persist();
      if (wps.checked && acc) syncWpsSeed(acc);
    });
    wpsToken.addEventListener('change', persist);
    wpsFileId.addEventListener('change', () => {
      const parsed = parseKdocsFileId(wpsFileId.value);
      if (!parsed && wpsFileId.value.trim()) {
        log('⚠️ 无法从输入中提取 File ID，请检查链接或粘贴纯 ID');
      } else if (parsed && parsed !== wpsFileId.value.trim()) {
        wpsFileId.value = parsed; // 把链接折叠成干净 ID 存下来
        log('已从文档链接提取 File ID：' + parsed.slice(0, 12) + '...');
      }
      persist();
    });
    $('#lk-wps-show').addEventListener('click', () => {
      wpsToken.type = wpsToken.type === 'password' ? 'text' : 'password';
    });
    $('#lk-wps-test').addEventListener('click', async () => {
      persist();
      wpsStatus.textContent = '测试中…';
      try {
        const sid = await kdocsSheetId();
        const fid = getKdocsFileId().slice(0, 12) + '...';
        wpsStatus.textContent = '✅ 已连通（sheet=' + sid + '）';
        log('金山文档连通成功：file=' + fid + ' sheetId=' + sid);
      } catch (e) {
        wpsStatus.textContent = '❌ ' + e.message.slice(0, 30);
        log('金山连通失败：' + e.message);
      }
    });
    $('#lk-wps-sync').addEventListener('click', () => { if (acc) syncWpsSeed(acc); });

    $('#lk-run').addEventListener('click', () => runAllAccounts('auto'));
    $('#lk-deep').addEventListener('click', () => runOnce('deep')); // 深度扫描仅当前视觉账号
    $('#lk-reset').addEventListener('click', () => {
      // 重置所有监控账号的去重（或仅当前账号）
      const monitored = getMonitoredAccounts();
      const targets = monitored.length > 1 ? monitored : (acc ? [acc] : []);
      for (const a of targets) {
        localStorage.removeItem(seenKey(a));
        log('已重置本地去重（' + a.name + '）');
      }
      renderStorage();
      if (kdocsEnabled()) {
        log('⚠️ 金山文档已启用：下次页面加载/刷新会从金山重新载入已记录留资并覆盖本地重置。' +
          '如需彻底重测，请先关闭「写金山文档」，或直接删除金山文档中对应行。');
      }
      setStatus('去重已重置（' + targets.length + ' 个账号）', 'idle');
    });

    // ===== 监控账号多选框渲染与绑定 =====
    const monitoredContainer = $('#lk-monitored-list');
    if (monitoredContainer) {
      // change 事件绑在容器上（innerHTML 重建后依然有效）
      monitoredContainer.addEventListener('change', () => {
        const checked = Array.from(monitoredContainer.querySelectorAll('input:checked')).map((cb) => cb.value);
        saveMonitoredAliases(checked);
        const all = getAllAccounts();
        log('📋 监控账号已更新：' + (checked.length ? all.filter((a) => checked.includes(a.alias)).map((a) => a.name).join(', ') : '(无)'));
        syncSelectAll();
      });
      // 手动配置：✎配置 展开/收起 + 保存（事件委托，innerHTML 重建后仍有效）
      monitoredContainer.addEventListener('click', (e) => {
        const t = e.target;
        if (t && t.classList && t.classList.contains('lk-del-acc')) {
          const alias = t.getAttribute('data-alias');
          let added = loadAdded();
          added = added.filter((a) => a.alias !== alias);
          saveAdded(added);
          const saved = getMonitoredAliases().filter((a) => a !== alias);
          saveMonitoredAliases(saved);
          renderMonitoredList();
          log('🗑 已移除账号：' + alias);
          return;
        }
      });
    }
    // 全选 / 取消全选：联动列表内所有账号勾选并持久化
    const selectAll = document.getElementById('lk-select-all');
    if (selectAll) {
      selectAll.addEventListener('change', () => {
        const list = document.getElementById('lk-monitored-list');
        if (!list) return;
        const cbs = Array.from(list.querySelectorAll('input[type=checkbox]'));
        cbs.forEach((c) => { c.checked = selectAll.checked; });
        const checked = cbs.filter((c) => c.checked).map((c) => c.value);
        saveMonitoredAliases(checked);
        const all = getAllAccounts();
        log((selectAll.checked ? '✅ 已全选' : '⬜ 已取消全选') + '监控账号：' + (checked.length ? all.filter((a) => checked.includes(a.alias)).map((a) => a.name).join(', ') : '(无)'));
      });
    }
    renderMonitoredList();
    // 扫描账号 / 清空发现 按钮
    $('#lk-scan-acc').addEventListener('click', fetchAllAccounts);
    $('#lk-clear-acc').addEventListener('click', () => {
      discovered = {};
      try { localStorage.removeItem(DISCOVERED_KEY); } catch (e) {}
      renderMonitoredList();
      log('🧹 已清空自动发现的账号（恢复为种子账号）');
    });

    // 启动自动刷新（如果配置了）
    if (autorefresh.checked) startAutoRefresh();

    return acc;
  }

  // 同步「全选」控件状态：全部勾选→勾选；部分勾选→半选(indeterminate)；否则取消。
  function syncSelectAll() {
    const sa = document.getElementById('lk-select-all');
    const list = document.getElementById('lk-monitored-list');
    if (!sa || !list) return;
    const cbs = Array.from(list.querySelectorAll('input[type=checkbox]'));
    const allChecked = cbs.length > 0 && cbs.every((c) => c.checked);
    sa.checked = allChecked;
    sa.indeterminate = !allChecked && cbs.some((c) => c.checked);
  }

  // 渲染「监控账号」多选列表（从 getAllAccounts() 动态生成，含自动发现的账号）
  function renderMonitoredList() {
    const container = document.getElementById('lk-monitored-list');
    if (!container) return;
    const all = getAllAccounts();
    const saved = getMonitoredAliases();
    const savedSet = new Set(saved);
    container.innerHTML = '';
    for (const acc of all) {
      const hasApi = !!(acc.ies_uid && acc.im_account_id && acc.root_account_id);
      const isDiscovered = !ACCOUNTS.some((s) => s.root_account_id === acc.root_account_id);
      const isAdded = (acc.alias || '').indexOf('added_') === 0;
      const checked = savedSet.has(acc.alias) || (saved.length === 0 && acc.monitor !== false);
      const row = document.createElement('div');
      row.style.cssText = 'padding:1px 0;font-size:11px;';
      let tag = '';
      if (!hasApi) {
        tag = ' <span style="color:#fa8c16;font-size:10px;" title="内部 ID 尚未采集：点「扫描账号」或打开此账号来历客页即可自动获取">待采集</span>';
      } else if (isDiscovered || isAdded) {
        tag = ' <span style="color:#1677ff;font-size:10px;" title="内部 ID 已自动采集">🔍自动</span>';
      }
      const delBtn = isAdded ?
        ' <button class="lk-del-acc" data-alias="' + acc.alias + '" title="移除该账号" style="font-size:10px;padding:0 4px;cursor:pointer;border:1px solid #bbb;color:#999;background:#fff;border-radius:4px;">×</button>' : '';
      row.innerHTML =
        '<label style="display:flex;align-items:center;gap:4px;cursor:pointer;">' +
          '<input type="checkbox" value="' + acc.alias + '"' + (checked ? ' checked' : '') + '> ' +
          '<span>' + acc.name + '</span>' + tag +
        '</label>' + delBtn;
      container.appendChild(row);
    }
    // 初始持久化（首次使用时保存默认值——仅当已能确定初始选中账号时）
    if (!localStorage.getItem('laiket_monitored_v1')) {
      const defaults = Array.from(container.querySelectorAll('input:checked')).map((cb) => cb.value);
      if (defaults.length) saveMonitoredAliases(defaults);
    }
    syncSelectAll();
  }

  // ===== 面板状态 / 日志 / Tab 数据 =====
  let logLines = [];

  function log(msg) {
    const t = new Date().toLocaleTimeString('zh-CN');
    logLines.unshift('[' + t + '] ' + msg);
    if (logLines.length > 60) logLines.pop();
    const el = document.getElementById('lk-log');
    if (el) el.textContent = logLines.join('\n');
    console.log('[laiket]', msg);
  }

  function setStatus(text, kind) {
    const el = document.getElementById('lk-status');
    if (el) {
      el.className = 'lk-status ' + (kind || 'idle');
      el.textContent = text;
    }
  }

  // 已提醒记录 Tab（每行右侧显示提醒时间）
  function pushRecent(fresh) {
    const el = document.getElementById('lk-recent');
    if (!el) return;
    const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    for (const f of fresh.slice().reverse()) {
      const item = document.createElement('div');
      item.className = 'lk-item';
      const left = document.createElement('span');
      const t = f.leadTime ? '（' + (f.isClueTime ? '留资' : '会话') + ' ' + f.leadTime + '）' : '';
      const src = f.fromDom ? ' [DOM]' : (f.early ? ' [提前发现]' : '');
      left.textContent = '• ' + f.name + t + src;
      const right = document.createElement('span');
      right.className = 'lk-time';
      right.textContent = stamp;
      item.appendChild(left);
      item.appendChild(right);
      el.insertBefore(item, el.firstChild);
    }
    while (el.children.length > 50) el.removeChild(el.lastChild);
  }

  // 当前扫描记录 Tab（显示每轮扫描到的全量 + 标记哪些是新增）
  function pushCurrentScan(allRows) {
    const el = document.getElementById('lk-scan');
    if (!el) return;
    el.innerHTML = '';
    if (!allRows.length) {
      el.innerHTML = '<div style="color:#999;padding:8px;">（暂无数据，点「检测一轮」开始）</div>';
      return;
    }
    // 对比 seen 集合判断新旧
    const acc = detectAccount();
    const seen = acc ? loadSeen(acc) : new Set();

    for (const row of allRows) {
      const d = document.createElement('div');
      const k = buildKey(row.name, row.leadTime, row.avatar, '');
      const isNew = !seen.has(k); // pushCurrentScan 在 saveSeen 之前调用，此时新项还未加入 seen
      const t = row.leadTime ? ' | ' + (row.isClueTime ? '留资' : '会话') + ' ' + row.leadTime : '';
      const src = row.fromDom ? ' [DOM盲区]' : (row.early ? ' [提前发现]' : '');
      d.className = isNew ? 'lk-new' : '';
      d.textContent = (isNew ? '🆕 ' : '  ') + row.name + t + src;
      el.appendChild(d);
    }
  }

  // localStorage 去重集合 Tab（倒序：最新写入的在最上面）
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function renderStorage() {
    const el = document.getElementById('lk-storage');
    if (!el) return;
    const acc = detectAccount();
    if (!acc) {
      el.innerHTML = '<div class="lk-st-key" style="color:#999;">未识别账户（请在此商家来客留资页打开）</div>';
      return;
    }
    const set = loadSeen(acc);
    const arr = [...set]; // 插入顺序：最新追加在末尾
    arr.reverse(); // 倒序：最新在上
    if (!arr.length) {
      el.innerHTML = '<div class="lk-st-key" style="color:#999;">（localStorage 去重集合为空）</div>';
      return;
    }
    let html = '<div class="lk-st-count">共 ' + arr.length + ' 条去重键 · 账户：' + escapeHtml(acc.name) + '</div>';
    for (const k of arr) {
      const isName = k.indexOf('N:') === 0;
      const tag = isName ? '名' : '匿';
      html += '<div class="lk-st-key">[' + tag + '] ' + escapeHtml(k) + '</div>';
    }
    el.innerHTML = html;
  }

  // ===== 调度 =====
  let timer = null;
  function startScheduler() {
    stopScheduler();
    const min = Math.max(1, cfgGet('pollMin', DEFAULT_POLL_MIN));
    timer = setInterval(() => {
      if (cfgGet('enabled', true) !== false) runAllAccounts('auto');
    }, min * 60 * 1000);
  }
  function stopScheduler() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  // ===== 自动刷新页面（防卡死 / 内存泄漏）======
  let refreshTimer = null;
  const REFRESH_INTERVAL_MIN = 30; // 默认 30 分钟刷新一次

  function startAutoRefresh() {
    stopAutoRefresh();
    refreshTimer = setInterval(() => {
      if (cfgGet('autorefresh', false)) {
        log('♻️ 自动刷新页面（防止长时间运行卡死）');
        location.reload();
      }
    }, REFRESH_INTERVAL_MIN * 60 * 1000);
    log('♻️ 自动刷新已启用（每 ' + REFRESH_INTERVAL_MIN + ' 分钟）');
  }
  function stopAutoRefresh() {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
  }

  // ===== 启动 =====
  function init() {
    installCaptureHook(); // 挂 BFF 拦截，被动采集各账号 BizInfo（含本脚本自己发的 fetchLeads）
    const acc = buildPanel();
    renderStorage();
    const monitored = getMonitoredAccounts();
    const allAcc = getAllAccounts();
    // 不再要求当前页面 groupid 必须在 ACCOUNTS 里——多账号模式下只要有配置好的账号就能巡检
    if (!acc && !monitored.length) {
      setStatus('未识别账户且无监控账号（请在此商家来客留资页打开，或点「扫描账号」后勾选监控）', 'warn');
      log('当前页面 groupid 不在监控列表，且未选择任何监控账号。');
      return;
    }
    if (acc) {
      log('当前页面账户：' + acc.name + '（groupid=' + acc.groupid + '）');
    }
    log('已发现账号：' + allAcc.length + ' 个' + (Object.keys(discovered).length ? '（其中自动采集 ' + Object.keys(discovered).length + ' 个）' : '') + '；监控 ' + monitored.length + ' 个');
    log('监控账号：' + (monitored.length ? monitored.map((a) => a.name + (a.ies_uid ? '[XHR+DOM]' : '[仅DOM]')).join(', ') : '(无)'));
    log('提示：「深度扫描盲区」用于捕获智能客服留资（API 盲区），会临时切换状态筛选到「已留资」再复原');
    log('巡检模式：每轮包含 conv/clue/list 提前发现' + (cfgGet('deepInAuto', true) !== false ? ' + DOM 深度扫描（已开启，切「已留资」筛选读顶部）' : '；DOM 深度扫描已关闭') + '；可在面板勾选切换');
    if (kdocsEnabled() && acc) {
      log('金山文档已启用，正在同步去重种子…');
      syncWpsSeed(acc).finally(() => {
        if (cfgGet('enabled', true) !== false) {
          startScheduler();
          runAllAccounts('auto');
        }
      });
    } else if (cfgGet('enabled', true) !== false) {
      startScheduler();
      setTimeout(() => runAllAccounts('auto'), 3000); // 打开后先跑一轮
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
