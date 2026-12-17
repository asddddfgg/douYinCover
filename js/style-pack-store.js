/* ============================================================
   style-pack-store.js — 对象级风格包（Style Pack）
   范围：
     ✅ 行内样式 + 文字样式 + 图层特效 + 底衬 + 色块 + 背景
     ✅ 保存时默认不保存正文，只保存文字形状与行内模式
     ✅ 应用时全通道替换，旧样式不残留
     ✅ IndexedDB 存储，版本化
   不做：
     ❌ 页面大样
     ❌ AI 选风格包
     ❌ 自动删除/自动改写（反馈学习只做排序加权）
   ============================================================ */
(function (w) {
  'use strict';

  var DB_NAME = 'douyin_style_packs_db';
  var DB_VERSION = 1;
  var STORE = 'packs';
  var VERSION = 1;
  var CATEGORY_KEY = 'douyin_style_pack_categories_v1';
  var dbPromise = null;
  var DEFAULT_CATEGORY_ID = 'uncategorized';
  function assertStylePackRestoreUnlocked() {
    var raw;
    try { raw = w.localStorage && w.localStorage.getItem('douyin_local_backup_center_pending_restore_v1'); }
    catch (e) { throw new Error('无法确认样式包恢复状态，暂时禁止修改样式包。'); }
    if (raw == null) return;
    var journal;
    try { journal = JSON.parse(raw); }
    catch (e) { throw new Error('样式包恢复状态记录异常，暂时禁止修改样式包。'); }
    if (!journal || journal.version !== 1 || !['backdrops', 'style_packs'].includes(journal.category) ||
        !['applying', 'rollback-required', 'completed', 'rolled-back'].includes(journal.phase)) {
      throw new Error('本地恢复状态记录无法识别，暂时禁止修改样式包。');
    }
    if (journal.category === 'style_packs' &&
        (journal.phase === 'applying' || journal.phase === 'rollback-required')) {
      throw new Error('样式包恢复尚未完成。请先打开本地备份中心，恢复对应的保护版本。');
    }
  }
  w.assertStylePackRestoreUnlocked = assertStylePackRestoreUnlocked;

  var TEXT_FIELDS = [
    'fontSize', 'fontFamily', 'color', 'bold', 'italic', 'underline', 'strike',
    'align', 'vertical', 'letterSpacing', 'lineHeight', 'opacity',
    'bgColor', 'bgRadius', 'bgPadding', 'heightMode'
  ];
  var TEXT_DEFAULTS = {
    fontSize: '28px',
    fontFamily: 'sans-serif',
    color: '#111111',
    bold: false,
    italic: false,
    underline: false,
    strike: false,
    align: 'left',
    vertical: false,
    letterSpacing: 0,
    lineHeight: 1.2,
    opacity: 1,
    bgColor: 'transparent',
    bgRadius: 0,
    bgPadding: 0,
    heightMode: 'auto'
  };

  function clone(v) {
    try { return JSON.parse(JSON.stringify(v)); } catch (e) { return null; }
  }
  function uid(prefix) {
    return String(prefix || 'pack') + '-' + Date.now().toString(36) + '-' +
      Math.random().toString(36).slice(2, 7);
  }
  function esc(s) {
    var DC = w.DesignConstants || {};
    if (typeof DC.escapeHtml === 'function') return DC.escapeHtml(s);
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      if (!w.indexedDB) { reject(new Error('IndexedDB 不可用')); return; }
      var req = w.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = function (e) {
        var db = e.target.result;
        if (!db.objectStoreNames.contains(STORE)) {
          var store = db.createObjectStore(STORE, { keyPath: 'id' });
          store.createIndex('createdAt', 'createdAt', { unique: false });
        }
      };
      req.onsuccess = function (e) { resolve(e.target.result); };
      req.onerror = function (e) { reject(e); };
    });
    return dbPromise;
  }
  function tx(mode) {
    if (mode === 'readwrite') assertStylePackRestoreUnlocked();
    return openDB().then(function (db) {
      return db.transaction(STORE, mode).objectStore(STORE);
    });
  }
  function getAll() {
    return tx('readonly').then(function (store) {
      return new Promise(function (resolve, reject) {
        var req = store.getAll();
        req.onsuccess = function () {
          var list = req.result || [];
          list.sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
          resolve(list);
        };
        req.onerror = function (e) { reject(e); };
      });
    });
  }
  function put(pack) {
    return tx('readwrite').then(function (store) {
      return new Promise(function (resolve, reject) {
        var req = store.put(pack);
        req.onsuccess = function () { resolve(pack); };
        req.onerror = function (e) { reject(e); };
      });
    });
  }
  function remove(id) {
    return tx('readwrite').then(function (store) {
      return new Promise(function (resolve, reject) {
        var req = store.delete(id);
        req.onsuccess = function () { resolve(true); };
        req.onerror = function (e) { reject(e); };
      });
    });
  }
  function clear() {
    return tx('readwrite').then(function (store) {
      return new Promise(function (resolve, reject) {
        var req = store.clear();
        req.onsuccess = function () { resolve(true); };
        req.onerror = function (e) { reject(e); };
      });
    });
  }

  function readCategories() {
    var list = [];
    try { list = JSON.parse(w.localStorage.getItem(CATEGORY_KEY) || '[]'); } catch (e) { list = []; }
    if (!Array.isArray(list)) list = [];
    list = list.filter(function (x) { return x && x.id && x.name; }).map(function (x) {
      return { id: String(x.id), name: String(x.name).slice(0, 40), builtin: !!x.builtin };
    });
    if (!list.some(function (x) { return x.id === DEFAULT_CATEGORY_ID; })) {
      list.unshift({ id: DEFAULT_CATEGORY_ID, name: '未分类', builtin: true });
    }
    return list;
  }
  function saveCategories(list) {
    assertStylePackRestoreUnlocked();
    var clean = (Array.isArray(list) ? list : []).filter(function (x) {
      return x && x.id && x.name;
    }).map(function (x) {
      return { id: String(x.id), name: String(x.name).slice(0, 40), builtin: !!x.builtin };
    });
    if (!clean.some(function (x) { return x.id === DEFAULT_CATEGORY_ID; })) {
      clean.unshift({ id: DEFAULT_CATEGORY_ID, name: '未分类', builtin: true });
    }
    try { w.localStorage.setItem(CATEGORY_KEY, JSON.stringify(clean)); } catch (e) { }
    return clean;
  }
  function getCategories() { return readCategories(); }
  function addCategory(name) {
    name = String(name || '').trim().slice(0, 40);
    if (!name) return { ok: false, reason: '分类名不能为空' };
    var list = readCategories();
    if (list.some(function (x) { return x.name === name; })) return { ok: false, reason: '分类名已存在' };
    var item = { id: 'cat-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6), name: name, builtin: false };
    list.push(item);
    saveCategories(list);
    return { ok: true, item: item, categories: list };
  }
  function renameCategory(id, name) {
    name = String(name || '').trim().slice(0, 40);
    if (!name) return { ok: false, reason: '分类名不能为空' };
    var list = readCategories();
    var item = list.filter(function (x) { return x.id === id; })[0];
    if (!item) return { ok: false, reason: '分类不存在' };
    if (list.some(function (x) { return x.id !== id && x.name === name; })) return { ok: false, reason: '分类名已存在' };
    item.name = name;
    saveCategories(list);
    return { ok: true, item: item, categories: list };
  }
  async function deleteCategory(id) {
    if (id === DEFAULT_CATEGORY_ID) return { ok: false, reason: '未分类不能删除' };
    var list = readCategories().filter(function (x) { return x.id !== id; });
    saveCategories(list);
    var packs = await getAll();
    for (var i = 0; i < packs.length; i++) {
      if (packs[i].categoryId === id) {
        packs[i].categoryId = DEFAULT_CATEGORY_ID;
        await put(packs[i]);
      }
    }
    return { ok: true, categories: readCategories() };
  }
  function getPack(id) {
    return tx('readonly').then(function (store) {
      return new Promise(function (resolve, reject) {
        var req = store.get(id);
        req.onsuccess = function () { resolve(req.result || null); };
        req.onerror = function (e) { reject(e); };
      });
    });
  }
  async function setCategory(id, categoryId) {
    var pack = await getPack(id);
    if (!pack) return { ok: false, reason: '风格包不存在' };
    pack.categoryId = categoryId || DEFAULT_CATEGORY_ID;
    pack.updatedAt = Date.now();
    await put(pack);
    return { ok: true, pack: pack };
  }
  async function markUsed(id, when) {
    var pack = await getPack(id);
    if (!pack) return { ok: false, reason: '风格包不存在' };
    pack.usageCount = Math.max(0, Number(pack.usageCount) || 0) + 1;
    pack.lastUsedAt = Number(when) || Date.now();
    pack.updatedAt = Date.now();
    await put(pack);
    return { ok: true, pack: pack };
  }
  async function toggleFavorite(id) {
    var pack = await getPack(id);
    if (!pack) return { ok: false, reason: '风格包不存在' };
    pack.favorite = !pack.favorite;
    pack.updatedAt = Date.now();
    await put(pack);
    return { ok: true, pack: pack };
  }
  async function archive(id, reason, options) {
    options = options || {};
    var pack = await getPack(id);
    if (!pack) return { ok: false, reason: '风格包不存在' };
    if (pack.archived) return { ok: true, pack: pack, already: true };
    pack.archived = true;
    pack.archiveReason = String(reason || '低转化');
    pack.archivedAt = Date.now();
    pack.autoArchived = !!options.auto;
    pack.updatedAt = Date.now();
    await put(pack);
    return { ok: true, pack: pack };
  }
  async function restoreArchived(id) {
    var pack = await getPack(id);
    if (!pack) return { ok: false, reason: '风格包不存在' };
    pack.archived = false;
    pack.archiveReason = null;
    pack.archivedAt = null;
    pack.autoArchived = false;
    pack.autoArchiveOptOut = true; // 用户手动恢复后不再被自动归档
    pack.updatedAt = Date.now();
    await put(pack);
    return { ok: true, pack: pack };
  }
  var FEEDBACK_FIELDS = ['impressions', 'tryons', 'applies', 'undos', 'skips', 'corrections'];
  var FEEDBACK_TYPES = { impression: 1, tryon: 1, apply: 1, undo: 1, skip: 1, correction: 1 };
  function incrementFeedback(f, type) {
    FEEDBACK_FIELDS.forEach(function (k) { f[k] = Math.max(0, Number(f[k]) || 0); });
    if (type === 'impression') f.impressions++;
    else if (type === 'tryon') f.tryons++;
    else if (type === 'apply') f.applies++;
    else if (type === 'undo') f.undos++;
    else if (type === 'skip') f.skips++;
    else if (type === 'correction') f.corrections++;
    return f;
  }
  function bumpFeedback(pack, type, when, contextKey) {
    if (!pack || !FEEDBACK_TYPES[type]) return false;
    var stamp = Number(when) || Date.now();
    var f = pack.feedback && typeof pack.feedback === 'object' ? pack.feedback : {};
    incrementFeedback(f, type);
    f.lastEventAt = stamp;
    pack.feedback = f;
    if (contextKey) {
      var contexts = pack.feedbackContexts && typeof pack.feedbackContexts === 'object'
        ? pack.feedbackContexts : {};
      var c = contexts[contextKey] && typeof contexts[contextKey] === 'object'
        ? contexts[contextKey] : {};
      incrementFeedback(c, type);
      c.lastEventAt = stamp;
      contexts[contextKey] = c;
      pack.feedbackContexts = contexts;
    }
    pack.updatedAt = stamp;
    return true;
  }
  async function recordFeedback(id, type, when, contextKey) {
    var key = String(type || '');
    if (!FEEDBACK_TYPES[key]) return { ok: false, reason: '未知反馈类型' };
    var pack = await getPack(id);
    if (!pack) return { ok: false, reason: '风格包不存在' };
    bumpFeedback(pack, key, when, contextKey);
    await put(pack);
    return { ok: true, pack: pack };
  }
  // 一批反馈只开一个 readwrite transaction；曝光/跳过可一次落库。
  function recordFeedbackBatch(events) {
    try { assertStylePackRestoreUnlocked(); }
    catch (error) { return Promise.resolve({ ok: false, reason: error.message, updated: 0, missing: 0 }); }
    var grouped = Object.create(null);
    (Array.isArray(events) ? events : []).forEach(function (ev) {
      if (!ev || !ev.id || !FEEDBACK_TYPES[String(ev.type || '')]) return;
      if (!grouped[ev.id]) grouped[ev.id] = { events: [], when: 0 };
      grouped[ev.id].events.push({
        type: String(ev.type),
        contextKey: String(ev.contextKey || ''),
        when: Number(ev.when) || Date.now()
      });
      grouped[ev.id].when = Math.max(grouped[ev.id].when, Number(ev.when) || Date.now());
    });
    var ids = Object.keys(grouped).slice(0, 100);
    if (!ids.length) return Promise.resolve({ ok: true, updated: 0, missing: 0 });
    return openDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE, 'readwrite');
        var store = tx.objectStore(STORE);
        var updated = 0, missing = 0;
        ids.forEach(function (id) {
          var req = store.get(id);
          req.onsuccess = function () {
            var pack = req.result;
            if (!pack) { missing++; return; }
            grouped[id].events.forEach(function (ev) {
              bumpFeedback(pack, ev.type, ev.when || grouped[id].when, ev.contextKey);
            });
            store.put(pack);
            updated++;
          };
          req.onerror = function (e) { try { tx.abort(); } catch (err) { } reject(e); };
        });
        tx.oncomplete = function () { resolve({ ok: true, updated: updated, missing: missing }); };
        tx.onerror = function (e) { reject(e); };
        tx.onabort = function (e) { reject(e); };
      });
    });
  }

  function layerPlainText(layer) {
    var content = String(layer && layer.content || '');
    try {
      if (w.RichTextRuns && typeof w.RichTextRuns.parse === 'function') {
        return w.RichTextRuns.parse(content).plainText || '';
      }
    } catch (e) { }
    return content.replace(/<[^>]*>/g, '');
  }

  function captureInline(layer) {
    var plain = layerPlainText(layer);
    var total = Array.from(plain).length;
    var out = [];
    if (!total || !w.RichTextRuns || typeof w.RichTextRuns.parse !== 'function') return out;
    var parsed = w.RichTextRuns.parse(String(layer.content || ''));
    (parsed.runs || []).forEach(function (run) {
      var styles = run.styles || {};
      if (!Object.keys(styles).length) return;
      out.push({
        startPct: total ? run.start / total : 0,
        endPct: total ? run.end / total : 0,
        styles: clone(styles) || {}
      });
    });
    return out;
  }

  function capture(layer, options) {
    options = options || {};
    if (!layer || layer.type !== 'text') {
      return { ok: false, reason: '只能保存文字图层的风格包' };
    }
    var plain = layerPlainText(layer);
    var style = {};
    TEXT_FIELDS.forEach(function (k) {
      if (layer[k] !== undefined) style[k] = clone(layer[k]);
    });
    var effects = [];
    try {
      if (w.EffectStack && typeof w.EffectStack.fromLayer === 'function') {
        effects = w.EffectStack.fromLayer(layer).map(function (x) {
          return { id: x.id, params: clone(x.params) || {} };
        });
      }
    } catch (e) { }
    return {
      ok: true,
      pack: {
        id: uid('stylepack'),
        version: VERSION,
        scope: 'object',
        name: String(options.name || '未命名风格包').slice(0, 60),
        role: String(options.role || 'any'),
        categoryId: String(options.categoryId || DEFAULT_CATEGORY_ID),
        favorite: !!options.favorite,
        usageCount: Math.max(0, Number(options.usageCount) || 0),
        lastUsedAt: Number(options.lastUsedAt) || null,
        feedback: {
          impressions: 0,
          tryons: 0,
          applies: 0,
          undos: 0,
          skips: 0,
          corrections: 0,
          lastEventAt: null
        },
        feedbackContexts: {},
        archived: false,
        archiveReason: null,
        archivedAt: null,
        autoArchived: false,
        autoArchiveOptOut: false,
        style: style,
        effects: effects,
        backdrop: clone(layer.backdrop || null),
        inline: captureInline(layer),
        textShape: {
          chars: plain.length,
          lines: plain ? plain.split(/\n/).length : 0
        },
        background: (options.includeBackground !== false && w.state && w.state.background)
          ? clone(w.state.background) : null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        tags: []
      }
    };
  }

  function applyInline(layer, pack) {
    var plain = layerPlainText(layer);
    var chars = Array.from(plain);
    var total = chars.length;
    var segments = (pack.inline || []).filter(function (s) {
      return s && Number.isFinite(s.startPct) && Number.isFinite(s.endPct) && s.endPct > s.startPct;
    });
    if (!segments.length) return esc(plain);
    var runs = [];
    var cursor = 0;
    segments.sort(function (a, b) { return a.startPct - b.startPct; }).forEach(function (seg) {
      var start = Math.max(cursor, Math.min(total, Math.round(seg.startPct * total)));
      var end = Math.max(start, Math.min(total, Math.round(seg.endPct * total)));
      if (start > cursor) {
        runs.push({ start: cursor, end: start, text: chars.slice(cursor, start).join(''), styles: {}, sig: '' });
      }
      if (end > start) {
        runs.push({ start: start, end: end, text: chars.slice(start, end).join(''), styles: clone(seg.styles) || {}, sig: '' });
      }
      cursor = Math.max(cursor, end);
    });
    if (cursor < total) {
      runs.push({ start: cursor, end: total, text: chars.slice(cursor).join(''), styles: {}, sig: '' });
    }
    return w.RichTextRuns && w.RichTextRuns.renderRuns
      ? w.RichTextRuns.renderRuns(runs)
      : esc(plain);
  }

  function apply(pack, layer, options) {
    options = options || {};
    if (!pack || !layer || layer.type !== 'text') {
      return { ok: false, reason: '需要文字图层和合法风格包' };
    }
    var before = {
      layer: clone(layer),
      background: w.state && w.state.background ? clone(w.state.background) : null
    };
    var warnings = [];
    var applied = {};
    try {
      // 历史快照必须在修改前记录；试穿传 recordHistory:false 可完全跳过。
      if (options.recordHistory !== false && w.state && typeof w.state.saveState === 'function') {
        w.state.saveState();
      }
      var style = pack.style || {};
      TEXT_FIELDS.forEach(function (k) {
        layer[k] = (style[k] !== undefined)
          ? clone(style[k])
          : (TEXT_DEFAULTS[k] !== undefined ? clone(TEXT_DEFAULTS[k]) : layer[k]);
      });
      // 全通道替换：风格包没有行内样式时也清掉旧行内样式。
      layer.content = applyInline(layer, pack);

      var effectList = (pack.effects || []).filter(function (fx) {
        if (!fx || !fx.id) return false;
        try {
          if (w.VisualRegistry && w.VisualRegistry.getPreset) return !!w.VisualRegistry.getPreset(fx.id);
        } catch (e) { }
        return true;
      });
      if (effectList.length !== (pack.effects || []).length) warnings.push('部分特效不存在，已降级');
      if (w.EffectStack && typeof w.EffectStack.apply === 'function') {
        w.EffectStack.apply(layer, effectList);
      } else {
        layer.effectClasses = effectList.map(function (x) { return x.id; });
        layer.effectClass = layer.effectClasses[0] || null;
        layer.effectParams = {};
        effectList.forEach(function (x) { layer.effectParams[x.id] = clone(x.params) || {}; });
      }
      applied.effects = effectList.length;

      if (pack.backdrop) layer.backdrop = clone(pack.backdrop);
      else delete layer.backdrop;
      applied.backdrop = !!pack.backdrop;

      if (options.applyBackground !== false && pack.background && w.state) {
        try {
          w.state.background = (typeof w.normalizeBackground === 'function')
            ? w.normalizeBackground(pack.background)
            : clone(pack.background);
          applied.background = true;
        } catch (e) {
          warnings.push('背景应用失败');
        }
      }

      // 试穿时传 recordHistory:false，避免每点一个候选都写入历史栈。
      if (options.render !== false && typeof w.applyBackgroundToCanvases === 'function' && w.state) {
        try { w.applyBackgroundToCanvases(w.state.background); } catch (e) { }
      }
      if (options.render !== false && typeof w.renderAll === 'function') w.renderAll();
      return { ok: true, applied: applied, warnings: warnings, before: before };
    } catch (e) {
      try {
        if (before.layer && layer) {
          Object.keys(layer).forEach(function (k) { delete layer[k]; });
          Object.keys(before.layer).forEach(function (k) { layer[k] = clone(before.layer[k]); });
        }
        if (before.background && w.state) w.state.background = clone(before.background);
        if (typeof w.renderAll === 'function') w.renderAll();
      } catch (e2) { }
      return { ok: false, reason: String(e && e.message ? e.message : e), before: before };
    }
  }

  w.StylePackStore = Object.freeze({
    VERSION: VERSION,
    capture: capture,
    apply: apply,
    getAll: getAll,
    put: put,
    remove: remove,
    clear: clear,
    get: getPack,
    setCategory: setCategory,
    markUsed: markUsed,
    toggleFavorite: toggleFavorite,
    archive: archive,
    restoreArchived: restoreArchived,
    recordFeedback: recordFeedback,
    recordFeedbackBatch: recordFeedbackBatch,
    getCategories: getCategories,
    addCategory: addCategory,
    renameCategory: renameCategory,
    deleteCategory: deleteCategory,
    DEFAULT_CATEGORY_ID: DEFAULT_CATEGORY_ID,
    layerPlainText: layerPlainText,
    captureInline: captureInline
  });
})(window);
