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
    maxOutputTokens: 32768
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

  function loadApiConfig() {
    var saved = safeRead(API_CONFIG_KEY);
    var cfg = saved && saved.version === VERSION ? saved : {};
    var key = '';
    try { key = w.localStorage.getItem(API_SECRET_KEY) || ''; } catch (e) { }
    var maxOut = Number(cfg.maxOutputTokens);
    if (!Number.isFinite(maxOut) || maxOut < 1024) maxOut = DEFAULT_API.maxOutputTokens;
    var savedModel = String(cfg.model || '');
    // 旧版本默认值是 deepseek-chat 且没有输出预算；迁移到 deepseek-flash。
    var model = (!savedModel || (savedModel === 'deepseek-chat' && !cfg.maxOutputTokens))
      ? DEFAULT_API.model
      : savedModel;
    return {
      version: VERSION,
      endpoint: DEFAULT_API.endpoint,
      model: model,
      maxOutputTokens: maxOut,
      apiKey: String(key)
    };
  }
  function saveApiConfig(apiKey, model, maxOutputTokens) {
    var key = String(apiKey || '').trim();
    var cleanModel = String(model || DEFAULT_API.model).trim() || DEFAULT_API.model;
    var maxOut = Number(maxOutputTokens);
    if (!Number.isFinite(maxOut) || maxOut < 1024) maxOut = DEFAULT_API.maxOutputTokens;
    maxOut = Math.min(131072, Math.floor(maxOut));
    if (!key) return { ok: false, reason: 'API Key 不能为空' };
    var wroteConfig = safeWrite(API_CONFIG_KEY, {
      version: VERSION,
      endpoint: DEFAULT_API.endpoint,
      model: cleanModel,
      maxOutputTokens: maxOut
    });
    var wroteKey = false;
    try {
      // 密钥按原始字符串保存，不能 JSON.stringify，否则 Authorization 会带引号。
      w.localStorage.setItem(API_SECRET_KEY, key);
      wroteKey = true;
    } catch (e) {
      wroteKey = false;
    }
    return {
      ok: wroteConfig && wroteKey,
      reason: wroteConfig && wroteKey ? '' : '浏览器本地存储不可用',
      config: loadApiConfig()
    };
  }
  function clearApiConfig() {
    safeRemove(API_CONFIG_KEY);
    safeRemove(API_SECRET_KEY);
    return loadApiConfig();
  }
  function hasApiKey() {
    return !!loadApiConfig().apiKey;
  }

  function callApi(options) {
    options = options || {};
    var cfg = loadApiConfig();
    if (!cfg.apiKey) return Promise.resolve({ ok: false, code: 'NO_KEY', reason: '未配置 DeepSeek API Key' });
    if (typeof w.fetch !== 'function') return Promise.resolve({ ok: false, code: 'NO_FETCH', reason: '当前环境没有 fetch' });
    var controller = null;
    var timer = null;
    // 三套完整 spec 的输出可能很慢；90 秒会过早 abort。
    var timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 300000;
    try {
      if (typeof w.AbortController === 'function') {
        controller = new w.AbortController();
        timer = setTimeout(function () { try { controller.abort(); } catch (e) { } }, timeoutMs);
      }
    } catch (e) { }
    var body = {
      model: String(options.model || cfg.model || DEFAULT_API.model),
      messages: options.messages || [
        { role: 'system', content: String(options.system || '') },
        { role: 'user', content: String(options.user || '') }
      ],
      temperature: Number.isFinite(Number(options.temperature)) ? Number(options.temperature) : 0.35,
      max_tokens: Number.isFinite(Number(options.maxTokens))
        ? Number(options.maxTokens)
        : (Number.isFinite(Number(cfg.maxOutputTokens)) ? Number(cfg.maxOutputTokens) : DEFAULT_API.maxOutputTokens),
      stream: false
    };
    var request = {
      method: 'POST',
      mode: 'cors',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + cfg.apiKey
      },
      body: JSON.stringify(body)
    };
    if (controller) request.signal = controller.signal;
    return w.fetch(DEFAULT_API.endpoint, request).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { }
        if (!res.ok) {
          var message = (data && data.error && (data.error.message || data.error.type)) || text || ('HTTP ' + res.status);
          return { ok: false, code: 'HTTP_' + res.status, status: res.status, reason: String(message).slice(0, 500) };
        }
        var choice = data && data.choices && data.choices[0] || {};
        var content = choice && choice.message ? choice.message.content : '';
        if (Array.isArray(content)) {
          content = content.map(function (part) { return part && part.text ? part.text : ''; }).join('');
        }
        var finishReason = choice && choice.finish_reason ? String(choice.finish_reason) : '';
        if (!content) {
          return {
            ok: false, code: 'EMPTY', reason: 'API 返回为空',
            finishReason: finishReason, usage: data && data.usage
          };
        }
        return {
          ok: true,
          content: String(content),
          usage: data && data.usage,
          model: body.model,
          finishReason: finishReason,
          truncated: finishReason === 'length'
        };
      });
    }).catch(function (err) {
      var raw = String(err && err.message ? err.message : err);
      var aborted = !!(err && err.name === 'AbortError') || /aborted|abort/i.test(raw);
      return {
        ok: false,
        code: aborted ? 'TIMEOUT' : 'NETWORK',
        reason: aborted
          ? '请求被中止（超时/网络/浏览器中断）；本次超时设置为 ' + Math.round(timeoutMs / 1000) + ' 秒。'
          : '请求失败（可能是 CORS/网络）：' + raw
      };
    }).then(function (result) {
      if (timer) clearTimeout(timer);
      return result;
    });
  }

  function testApiKey() {
    return callApi({
      messages: [
        { role: 'system', content: '只回复 OK。' },
        { role: 'user', content: 'OK' }
      ],
      maxTokens: 1,
      temperature: 0,
      timeoutMs: 30000
    }).then(function (res) {
      if (res.ok) return { ok: true, reason: 'API Key 可用', usage: res.usage };
      return { ok: false, code: res.code, status: res.status, reason: res.reason };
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
    saveApiConfig: saveApiConfig,
    clearApiConfig: clearApiConfig,
    hasApiKey: hasApiKey,
    callApi: callApi,
    testApiKey: testApiKey
  });
})(window);
