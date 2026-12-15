/* ============================================================
   ai-sources.js — AI 来源与 DeepSeek API 配置
   设计原则：
     ✅ 网页来源单选，可增删
     ✅ API Key 与网页来源分离
     ✅ API 失败只返回错误，不自动重试
     ✅ 所有存储带版本号，损坏数据自动回退默认
   依赖：浏览器 localStorage / fetch
   ============================================================ */
(function (w) {
  'use strict';

  var VERSION = 1;
  var WEB_KEY = 'douyin_ai_web_sources_v1';
  var API_CONFIG_KEY = 'douyin_ai_api_config_v1';
  var API_SECRET_KEY = 'douyin_ai_api_key_v1';
  var DEFAULT_WEB = {
    id: 'deepseek-web',
    name: 'DeepSeek',
    url: 'https://chat.deepseek.com',
    builtin: true
  };
  var DEFAULT_API = {
    endpoint: 'https://api.deepseek.com/chat/completions',
    model: 'deepseek-flash',
    maxOutputTokens: 65536
  };

  function safeRead(key) {
    try {
      var raw = w.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }
  function safeWrite(key, value) {
    try {
      w.localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (e) {
      return false;
    }
  }
  function safeRemove(key) {
    try { w.localStorage.removeItem(key); } catch (e) { }
  }
  function id(prefix) {
    return String(prefix || 'src') + '-' + Date.now().toString(36) + '-' +
      Math.floor(Math.random() * 10000).toString(36);
  }
  function validHttpUrl(raw) {
    try {
      var u = new URL(String(raw || '').trim());
      return (u.protocol === 'http:' || u.protocol === 'https:') ? u.href : '';
    } catch (e) {
      return '';
    }
  }
  function normalizeWebs(list) {
    var out = [];
    var seen = {};
    (Array.isArray(list) ? list : []).forEach(function (item) {
      if (!item || !item.id || !item.name) return;
      var url = validHttpUrl(item.url);
      if (!url || seen[item.id]) return;
      seen[item.id] = true;
      out.push({
        id: String(item.id),
        name: String(item.name).slice(0, 40),
        url: url,
        builtin: !!item.builtin
      });
    });
    if (!out.some(function (x) { return x.builtin; })) out.unshift(DEFAULT_WEB);
    return out.slice(0, 12);
  }

  function loadWebState() {
    var saved = safeRead(WEB_KEY);
    var data = saved && saved.version === VERSION ? saved : null;
    var links = normalizeWebs(data ? data.links : []);
    var selectedId = data && data.selectedId ? String(data.selectedId) : DEFAULT_WEB.id;
    if (!links.some(function (x) { return x.id === selectedId; })) selectedId = DEFAULT_WEB.id;
    return { version: VERSION, links: links, selectedId: selectedId };
  }
  function saveWebState(state) {
    var links = normalizeWebs(state && state.links);
    var selectedId = state && state.selectedId;
    if (!links.some(function (x) { return x.id === selectedId; })) selectedId = DEFAULT_WEB.id;
    safeWrite(WEB_KEY, { version: VERSION, links: links, selectedId: selectedId });
    return { version: VERSION, links: links, selectedId: selectedId };
  }
  function getWebLinks() { return loadWebState().links; }
  function getSelectedWeb() {
    var state = loadWebState();
    return state.links.filter(function (x) { return x.id === state.selectedId; })[0] || DEFAULT_WEB;
  }
  function selectWeb(sourceId) {
    var state = loadWebState();
    state.selectedId = String(sourceId || '');
    return saveWebState(state);
  }
  function addWeb(name, url) {
    var cleanUrl = validHttpUrl(url);
    if (!cleanUrl) return { ok: false, reason: '链接必须是 http:// 或 https:// 地址' };
    var state = loadWebState();
    if (state.links.length >= 12) return { ok: false, reason: '最多保存 12 个网页来源' };
    var cleanName = String(name || '').trim().slice(0, 40) || (function () {
      try { return new URL(cleanUrl).hostname; } catch (e) { return 'AI 网页'; }
    })();
    var item = { id: id('web'), name: cleanName, url: cleanUrl, builtin: false };
    state.links.push(item);
    state.selectedId = item.id;
    saveWebState(state);
    return { ok: true, item: item, state: state };
  }
  function deleteWeb(sourceId) {
    var state = loadWebState();
    var item = state.links.filter(function (x) { return x.id === sourceId; })[0];
    if (!item) return { ok: false, reason: '来源不存在' };
    if (item.builtin) return { ok: false, reason: '默认 DeepSeek 来源不能删除' };
    state.links = state.links.filter(function (x) { return x.id !== sourceId; });
    state.selectedId = DEFAULT_WEB.id;
    saveWebState(state);
    return { ok: true, state: state };
  }
  function resetWeb() {
    safeRemove(WEB_KEY);
    return loadWebState();
  }

  var cachedApi = {
    configured: false,
    model: DEFAULT_API.model,
    maxOutputTokens: DEFAULT_API.maxOutputTokens
  };

  function loadApiConfig() {
    return {
      version: VERSION,
      endpoint: DEFAULT_API.endpoint,
      model: cachedApi.model || DEFAULT_API.model,
      maxOutputTokens: cachedApi.maxOutputTokens || DEFAULT_API.maxOutputTokens,
      configured: !!cachedApi.configured
    };
  }

  function nativeRequest(path, options) {
    if (!w.NativeExport || typeof w.NativeExport.request !== 'function' ||
        !w.NativeExport.isConfigured()) {
      return Promise.reject(new Error('本机安全服务未连接，请关闭页面并双击“打开设计器.vbs”重新启动'));
    }
    return w.NativeExport.request(path, options || {});
  }

  async function getApiConfig() {
    try {
      var remote = await nativeRequest('/ai/config', { timeout: 8000 });
      cachedApi = {
        configured: !!remote.configured,
        model: remote.model || DEFAULT_API.model,
        maxOutputTokens: Number(remote.maxOutputTokens) || DEFAULT_API.maxOutputTokens
      };
      // 兼容旧版：仅当后端尚无密钥时迁移；必须等 DPAPI 保存成功才清除旧值。
      if (!cachedApi.configured) {
        var legacyKey = '';
        try { legacyKey = w.localStorage.getItem(API_SECRET_KEY) || ''; } catch (e) {}
        if (legacyKey) {
          var oldCfg = safeRead(API_CONFIG_KEY) || {};
          var migrated = await nativeRequest('/ai/config', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              apiKey: legacyKey,
              model: oldCfg.model || DEFAULT_API.model,
              maxOutputTokens: oldCfg.maxOutputTokens || DEFAULT_API.maxOutputTokens
            }),
            timeout: 15000
          });
          cachedApi = {
            configured: !!migrated.configured,
            model: migrated.model || DEFAULT_API.model,
            maxOutputTokens: Number(migrated.maxOutputTokens) || DEFAULT_API.maxOutputTokens
          };
          if (cachedApi.configured) safeRemove(API_SECRET_KEY);
        }
      } else {
        // 上次迁移若在服务保存成功后被意外中断，不覆盖现有服务端密钥。
        // 保留旧值以避免未经确认地丢弃用户数据。
      }
      safeWrite(API_CONFIG_KEY, {
        version: VERSION,
        model: cachedApi.model,
        maxOutputTokens: cachedApi.maxOutputTokens
      });
      return { ok: true, config: loadApiConfig(), legacyPending: !!safeReadLegacyKey() };
    } catch (error) {
      return { ok: false, reason: String(error && error.message || '本机 AI 服务不可用'), config: loadApiConfig() };
    }
  }

  function safeReadLegacyKey() {
    try { return w.localStorage.getItem(API_SECRET_KEY) || ''; } catch (e) { return ''; }
  }

  async function saveApiConfig(apiKey, model, maxOutputTokens) {
    var key = String(apiKey || '').trim();
    var updateOnly = !key;
    if (updateOnly) {
      var current = await getApiConfig();
      if (!current.ok || !current.config.configured) return { ok: false, reason: '尚未配置 API Key；请先输入 Key 完成首次保存' };
    }
    var cleanModel = String(model || DEFAULT_API.model).trim() || DEFAULT_API.model;
    var maxOut = Number(maxOutputTokens);
    if (!Number.isFinite(maxOut) || maxOut < 1024) maxOut = DEFAULT_API.maxOutputTokens;
    maxOut = Math.min(131072, Math.floor(maxOut));
    try {
      var saved = await nativeRequest('/ai/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updateOnly
          ? { updateSettings: true, model: cleanModel, maxOutputTokens: maxOut }
          : { apiKey: key, model: cleanModel, maxOutputTokens: maxOut }),
        timeout: 15000
      });
      cachedApi = {
        configured: !!saved.configured,
        model: saved.model || cleanModel,
        maxOutputTokens: Number(saved.maxOutputTokens) || maxOut
      };
      safeWrite(API_CONFIG_KEY, {
        version: VERSION, model: cachedApi.model, maxOutputTokens: cachedApi.maxOutputTokens
      });
      // 仅在 DPAPI 保存成功后删除兼容旧版本遗留的浏览器密钥。
      if (!updateOnly) safeRemove(API_SECRET_KEY);
      return { ok: true, config: loadApiConfig(), settingsOnly: updateOnly };
    } catch (error) {
      return { ok: false, reason: String(error && error.message || '本机加密保存失败') };
    }
  }

  function hasLegacyApiKey() {
    return !!safeReadLegacyKey();
  }

  function clearLegacyApiKey() {
    safeRemove(API_SECRET_KEY);
    return { ok: !safeReadLegacyKey() };
  }

  async function clearApiConfig() {
    try {
      await nativeRequest('/ai/config', { method: 'DELETE', timeout: 8000 });
      cachedApi = { configured: false, model: DEFAULT_API.model, maxOutputTokens: DEFAULT_API.maxOutputTokens };
      safeRemove(API_CONFIG_KEY);
      safeRemove(API_SECRET_KEY);
      return { ok: true, config: loadApiConfig() };
    } catch (error) {
      return { ok: false, reason: String(error && error.message || '删除失败') };
    }
  }

  function hasApiKey() {
    return !!cachedApi.configured;
  }

  async function callApi(options) {
    options = options || {};
    var messages = options.messages || [
      { role: 'system', content: String(options.system || '') },
      { role: 'user', content: String(options.user || '') }
    ];
    try {
      var result = await nativeRequest('/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: messages,
          probe: options.probe === true,
          structuredOutput: options.structuredOutput === true,
          maxTokens: options.maxTokens,
          temperature: options.temperature,
          timeoutMs: options.timeoutMs
        }),
        timeout: Math.max(15000, Math.min(310000, Number(options.timeoutMs) || 310000))
      });
      return Object.assign({ ok: true }, result);
    } catch (error) {
      var code = error && error.code || 'AI_REQUEST_FAILED';
      return {
        ok: false,
        code: code,
        status: error && error.status,
        upstreamStatus: error && error.upstreamStatus,
        diagnostics: error && error.diagnostics || null,
        reason: String(error && error.message || 'AI 请求失败')
      };
    }
  }

  function testApiKey() {
    return callApi({
      messages: [
        { role: 'system', content: '连接测试。无需生成任何内容。' },
        { role: 'user', content: '请确认收到。' }
      ],
      probe: true,
      maxTokens: 16,
      temperature: 0,
      timeoutMs: 30000
    }).then(function (res) {
      if (res.ok) return { ok: true, reason: 'DeepSeek API 连接正常', usage: res.usage, diagnostics: res.diagnostics };
      return {
        ok: false, code: res.code, status: res.status,
        upstreamStatus: res.upstreamStatus,
        diagnostics: res.diagnostics,
        reason: res.reason
      };
    });
  }

  w.AiSources = Object.freeze({
    VERSION: VERSION,
    DEFAULT_WEB: DEFAULT_WEB,
    DEFAULT_API: DEFAULT_API,
    getWebLinks: getWebLinks,
    getSelectedWeb: getSelectedWeb,
    selectWeb: selectWeb,
    addWeb: addWeb,
    deleteWeb: deleteWeb,
    resetWeb: resetWeb,
    validHttpUrl: validHttpUrl,
    loadApiConfig: loadApiConfig,
    getApiConfig: getApiConfig,
    saveApiConfig: saveApiConfig,
    clearApiConfig: clearApiConfig,
    hasLegacyApiKey: hasLegacyApiKey,
    clearLegacyApiKey: clearLegacyApiKey,
    hasApiKey: hasApiKey,
    callApi: callApi,
    testApiKey: testApiKey
  });
})(window);
