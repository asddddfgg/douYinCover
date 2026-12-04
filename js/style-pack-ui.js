/* ============================================================
   style-pack-ui.js — 对象级风格包面板（Phase 2A / 2B / 3 基础）
   保存、应用、撤销、删除 + 缩略图、分类、拖拽、5 候选、试穿、反馈学习。
   不做页面级大样和 AI 选包。
   ============================================================ */
(function (w) {
  'use strict';

  var PCK = null;
  var CATEGORIES = [];
  var currentCategory = 'all';
  var draggedPackId = null;
  var LAST_PACKS = [];
  var CANDIDATES = [];
  var batchExcludeIds = [];
  var lastCandidateLayerId = null;
  var tryOnSession = null;
  var activeTryPack = null;
  var activeTryResult = null;
  var rack = [];
  var MAX_RACK = 5;
  var lastAppliedPackId = null;
  var feedbackQueue = Promise.resolve();
  var pendingFeedback = [];
  var feedbackTimer = null;
  var feedbackWaiters = [];
  var lastExposureKey = '';
  var showArchived = false;
  var autoArchiveBusy = false;
  var pageProofSession = null;
  var pageProofPack = null;
  var pageProofPrevDisplay = '';
  var pageProofNextDisplay = '';
  var candidateMode = 'adaptive';
  var aiSelectToken = 0;
  var generatorBusy = false;

  function ensurePanel() {
    var old = document.getElementById('style-pack-panel');
    if (old) return old;
    var sidebar = document.querySelector('.sidebar-left');
    if (!sidebar) return null;

    var panel = document.createElement('div');
    panel.id = 'style-pack-panel';
    panel.className = 'panel-section';
    panel.style.maxHeight = 'none';
    panel.innerHTML = [
      '<h3 style="display:flex;justify-content:space-between;align-items:center;">',
      '  <span><i class="fa-solid fa-layer-group"></i> 风格包</span>',
      '  <button id="style-pack-toggle" class="btn" style="padding:0 6px;font-size:10px;height:20px;" title="折叠/展开"><i class="fa-solid fa-chevron-up"></i></button>',
      '</h3>',
      '<div id="style-pack-body">',
      '  <div id="style-pack-selected" style="font-size:10px;color:#8b949e;line-height:1.5;margin-bottom:6px;">当前对象：未选中</div>',
      '  <div id="style-pack-categories" class="style-pack-categories"></div>',
      '  <div style="display:flex;gap:4px;margin-bottom:5px;">',
      '    <input id="style-pack-category-name" placeholder="新建分类名" style="flex:1;min-width:0;background:#fff;border:1px solid #E5E7EB;color:#1F2937;padding:3px 5px;border-radius:4px;font-size:10px;">',
      '    <button id="style-pack-category-add" class="btn" title="新建分类" style="padding:0 5px;font-size:11px;height:24px;">＋</button>',
      '    <button id="style-pack-category-rename" class="btn" title="重命名当前分类" style="padding:0 5px;font-size:11px;height:24px;">✎</button>',
      '    <button id="style-pack-category-delete" class="btn" title="删除当前分类（包会移到未分类）" style="padding:0 5px;font-size:11px;height:24px;">🗑</button>',
      '  </div>',
      '  <div style="display:flex;gap:4px;margin-bottom:5px;">',
      '    <input id="style-pack-name" placeholder="风格包名称" style="flex:1;min-width:0;background:#fff;border:1px solid #E5E7EB;color:#1F2937;padding:3px 5px;border-radius:4px;font-size:10px;">',
      '    <button id="style-pack-save" class="btn btn-primary" style="padding:0 7px;font-size:10px;height:24px;">保存当前</button>',
      '  </div>',
      '  <label style="display:flex;align-items:center;gap:5px;font-size:10px;color:#8b949e;margin-bottom:6px;cursor:pointer;">',
      '    <input type="checkbox" id="style-pack-apply-bg" checked style="accent-color:#ff2442;cursor:pointer;"> 应用时同时套用页面背景',
      '  </label>',
      '  <button id="style-pack-undo" class="btn" style="width:100%;justify-content:center;font-size:10px;height:22px;margin-bottom:6px;">撤销上次风格应用</button>',
      '  <div id="style-pack-phase2b" style="margin:8px 0 7px;">',
      '    <div style="display:flex;justify-content:space-between;align-items:center;gap:5px;margin-bottom:4px;">',
      '      <span id="style-pack-candidate-title" style="font-size:10px;color:#374151;font-weight:600;">5 套候选</span>',
      '      <button id="style-pack-ai-select" class="btn" style="padding:0 5px;font-size:9px;height:19px;" title="按正文语义选包；配置 API Key 时用 AI 复核">AI 选包</button>',
      '      <button id="style-pack-refresh-batch" class="btn" style="padding:0 5px;font-size:9px;height:19px;" title="换一批候选">换一批</button>',
      '    </div>',
      '    <div id="style-pack-candidates" class="style-pack-candidates"></div>',
      '    <button id="style-pack-generate" class="btn" style="width:100%;justify-content:center;font-size:9px;height:20px;margin-top:4px;" title="从当前候选或当前图层自动生成 3 个新风格包">✨ 自动生成新包</button>',
      '    <div id="style-pack-rack-wrap" style="display:none;margin-top:5px;">',
      '      <div style="font-size:9px;color:#6b7280;margin-bottom:3px;">试穿架 <span id="style-pack-rack-count">0/5</span></div>',
      '      <div id="style-pack-rack" class="style-pack-rack"></div>',
      '    </div>',
      '    <div id="style-pack-channels" class="style-pack-channels"></div>',
      '    <div style="display:flex;gap:4px;margin-top:5px;">',
      '      <button id="style-pack-tryon-apply" class="btn btn-primary" style="flex:1;justify-content:center;font-size:10px;height:22px;" disabled>应用这套</button>',
      '      <button id="style-pack-tryon-cancel" class="btn" style="flex:1;justify-content:center;font-size:10px;height:22px;" disabled>退出试穿</button>',
      '    </div>',
      '    <div id="style-pack-tryon-status" role="status" aria-live="polite" style="margin-top:4px;font-size:9px;color:#6b7280;line-height:1.5;"></div>',
      '  </div>',
      '  <div style="display:flex;justify-content:space-between;align-items:center;gap:4px;margin-top:7px;">',
      '    <span style="font-size:9px;color:#9CA3AF;">低效包自动归档，可恢复</span>',
      '    <button id="style-pack-archived-toggle" class="btn" style="padding:0 5px;font-size:9px;height:19px;" disabled>显示归档</button>',
      '  </div>',
      '  <div id="style-pack-evolve-stats" style="font-size:9px;color:#6B7280;line-height:1.45;margin:3px 0;"></div>',
      '  <button id="style-pack-evolve-toggle" class="btn" style="width:100%;justify-content:center;font-size:9px;height:19px;" title="配置自动归档阈值">⚙ 学习设置</button>',
      '  <div id="style-pack-evolve-settings" style="display:none;margin-top:4px;padding:5px;background:#F9FAFB;border:1px solid #E5E7EB;border-radius:6px;">',
      '    <label style="display:flex;align-items:center;gap:4px;font-size:9px;color:#4B5563;margin-bottom:4px;cursor:pointer;"><input type="checkbox" id="evolve-auto-enabled" style="accent-color:#6366F1;"> 自动归档低效包</label>',
      '    <div style="display:grid;grid-template-columns:1fr 1fr;gap:3px;">',
      '      <label style="font-size:8px;color:#6B7280;">最低曝光<input type="number" min="1" id="evolve-min-impressions" style="width:100%;font-size:9px;padding:2px 3px;"></label>',
      '      <label style="font-size:8px;color:#6B7280;">最低试穿<input type="number" min="1" id="evolve-min-tryons" style="width:100%;font-size:9px;padding:2px 3px;"></label>',
      '      <label style="font-size:8px;color:#6B7280;">应用率≤%<input type="number" min="0" max="100" id="evolve-max-apply" style="width:100%;font-size:9px;padding:2px 3px;"></label>',
      '      <label style="font-size:8px;color:#6B7280;">撤销率≥%<input type="number" min="0" max="100" id="evolve-min-undo" style="width:100%;font-size:9px;padding:2px 3px;"></label>',
      '      <label style="font-size:8px;color:#6B7280;">跳过率≥%<input type="number" min="0" max="100" id="evolve-min-skip" style="width:100%;font-size:9px;padding:2px 3px;"></label>',
      '      <label style="font-size:8px;color:#6B7280;">置信度≥%<input type="number" min="0" max="100" id="evolve-min-confidence" style="width:100%;font-size:9px;padding:2px 3px;"></label>',
      '    </div>',
      '    <div style="display:flex;gap:3px;margin-top:4px;">',
      '      <button id="style-pack-evolve-save" class="btn btn-primary" style="flex:1;justify-content:center;font-size:9px;height:19px;">保存</button>',
      '      <button id="style-pack-evolve-reset" class="btn" style="flex:1;justify-content:center;font-size:9px;height:19px;">恢复默认</button>',
      '    </div>',
      '  </div>',
      '  <div id="style-pack-list" class="style-pack-grid" style="margin-top:5px;"></div>',
      '  <div id="style-pack-status" role="status" aria-live="polite" style="margin-top:8px;font-size:10px;color:#8b949e;line-height:1.5;"></div>',
      '</div>'
    ].join('');

    var aiPanel = document.getElementById('ai-import-panel');
    if (aiPanel && aiPanel.parentNode === sidebar) sidebar.insertBefore(panel, aiPanel.nextSibling);
    else sidebar.insertBefore(panel, sidebar.firstChild);
    bind(panel);
    return panel;
  }

  function bind(panel) {
    var save = panel.querySelector('#style-pack-save');
    if (save) save.addEventListener('click', saveCurrent);
    var undo = panel.querySelector('#style-pack-undo');
    if (undo) undo.addEventListener('click', undoApply);
    var addCat = panel.querySelector('#style-pack-category-add');
    if (addCat) addCat.addEventListener('click', addCategory);
    var renameCat = panel.querySelector('#style-pack-category-rename');
    if (renameCat) renameCat.addEventListener('click', renameCategory);
    var deleteCat = panel.querySelector('#style-pack-category-delete');
    if (deleteCat) deleteCat.addEventListener('click', deleteCategory);
    var catName = panel.querySelector('#style-pack-category-name');
    if (catName) catName.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); addCategory(); }
    });
    var refreshBatch = panel.querySelector('#style-pack-refresh-batch');
    if (refreshBatch) refreshBatch.addEventListener('click', refreshCandidateBatch);
    var aiSelect = panel.querySelector('#style-pack-ai-select');
    if (aiSelect) aiSelect.addEventListener('click', aiSelectCandidates);
    var generate = panel.querySelector('#style-pack-generate');
    if (generate) generate.addEventListener('click', generateNewPacks);
    var archivedToggle = panel.querySelector('#style-pack-archived-toggle');
    if (archivedToggle) archivedToggle.addEventListener('click', function () {
      showArchived = !showArchived;
      renderCategoryBar(LAST_PACKS);
      renderList(LAST_PACKS);
    });
    var evolveToggle = panel.querySelector('#style-pack-evolve-toggle');
    if (evolveToggle) evolveToggle.addEventListener('click', toggleEvolveSettings);
    var evolveSave = panel.querySelector('#style-pack-evolve-save');
    if (evolveSave) evolveSave.addEventListener('click', saveEvolveSettings);
    var evolveReset = panel.querySelector('#style-pack-evolve-reset');
    if (evolveReset) evolveReset.addEventListener('click', resetEvolveSettings);
    var tryApply = panel.querySelector('#style-pack-tryon-apply');
    if (tryApply) tryApply.addEventListener('click', applyTryOn);
    var tryCancel = panel.querySelector('#style-pack-tryon-cancel');
    if (tryCancel) tryCancel.addEventListener('click', function () { cancelTryOn(false); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && tryOnSession) {
        e.preventDefault();
        cancelTryOn(false);
      }
    }, true);
    var toggle = panel.querySelector('#style-pack-toggle');
    if (toggle) toggle.addEventListener('click', function () {
      var body = panel.querySelector('#style-pack-body');
      if (!body) return;
      var collapsed = body.style.display === 'none';
      body.style.display = collapsed ? '' : 'none';
      toggle.innerHTML = collapsed ? '<i class="fa-solid fa-chevron-up"></i>' : '<i class="fa-solid fa-chevron-down"></i>';
    });
  }

  function selectedLayer() {
    try { return w.state && w.state.getSelectedLayer ? w.state.getSelectedLayer() : null; }
    catch (e) { return null; }
  }

  function setStatus(text, kind) {
    var el = document.getElementById('style-pack-status');
    if (!el) return;
    el.textContent = String(text || '');
    el.style.color = kind === 'error' ? '#f85149' : (kind === 'warn' ? '#f1e05a' : (kind === 'ok' ? '#7ee787' : '#8b949e'));
  }

  function refreshSelected() {
    var el = document.getElementById('style-pack-selected');
    if (!el) return;
    var layer = selectedLayer();
    if (!layer) {
      el.textContent = '当前对象：未选中';
      el.style.color = '#8b949e';
      return;
    }
    if (layer.type !== 'text') {
      el.textContent = '当前对象：非文字图层（Phase 2A 只支持文字图层）';
      el.style.color = '#f1e05a';
      return;
    }
    var plain = (w.StylePackStore && StylePackStore.layerPlainText)
      ? StylePackStore.layerPlainText(layer) : String(layer.content || '');
    el.textContent = '当前对象：文字图层 · ' + plain.length + ' 字';
    el.style.color = '#7ee787';
  }

  function summary(pack) {
    var bits = [];
    if (pack.inline && pack.inline.length) bits.push('行内 ' + pack.inline.length);
    if (pack.effects && pack.effects.length) bits.push('特效 ' + pack.effects.length);
    if (pack.backdrop) bits.push('底衬');
    if (pack.background) bits.push('背景');
    return bits.length ? bits.join(' · ') : '纯文字';
  }

  function escHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function categoryIdOf(pack) {
    var id = pack && pack.categoryId;
    if (!id) return (PCK && PCK.DEFAULT_CATEGORY_ID) || 'uncategorized';
    return id;
  }
  function categoryName(id) {
    if (id === 'all') return '全部';
    var hit = CATEGORIES.filter(function (x) { return x.id === id; })[0];
    return hit ? hit.name : '未分类';
  }

  // 用真实 pack 样式生成一张轻量 DOM 缩略图，不写图片、不改当前画布。
  function previewHtml(pack) {
    var plain = '风格\n预览';
    if (!w.RichTextRuns || !pack.inline || !pack.inline.length) return escHtml(plain);
    var chars = Array.from(plain);
    var total = chars.length;
    var base = parseFloat(String((pack.style || {}).fontSize || '48')) || 48;
    var previewSize = Math.max(13, Math.min(23, base * 0.42));
    var scale = previewSize / base;
    var runs = [];
    var cursor = 0;
    (pack.inline || []).slice().sort(function (a, b) {
      return (a.startPct || 0) - (b.startPct || 0);
    }).forEach(function (seg) {
      var start = Math.max(cursor, Math.min(total, Math.round((seg.startPct || 0) * total)));
      var end = Math.max(start, Math.min(total, Math.round((seg.endPct || 0) * total)));
      if (start > cursor) {
        runs.push({ start: cursor, end: start, text: chars.slice(cursor, start).join(''), styles: {} });
      }
      if (end > start) {
        var styles = Object.assign({}, seg.styles || {});
        if (styles.fontSize) {
          var fs = parseFloat(String(styles.fontSize));
          if (isFinite(fs) && fs > 0) styles.fontSize = Math.max(8, Math.round(fs * scale)) + 'px';
        }
        runs.push({ start: start, end: end, text: chars.slice(start, end).join(''), styles: styles });
      }
      cursor = Math.max(cursor, end);
    });
    if (cursor < total) {
      runs.push({ start: cursor, end: total, text: chars.slice(cursor).join(''), styles: {} });
    }
    return w.RichTextRuns.renderRuns(runs);
  }

  function isLightHex(hex) {
    var s = String(hex || '').trim();
    var m = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (!m) return false;
    var h = m[1];
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    var r = parseInt(h.slice(0, 2), 16);
    var g = parseInt(h.slice(2, 4), 16);
    var b = parseInt(h.slice(4, 6), 16);
    return (r * 0.299 + g * 0.587 + b * 0.114) > 160;
  }

  function buildPreview(pack) {
    var preview = document.createElement('div');
    preview.className = 'style-pack-preview';
    var bgCss = '';
    try {
      if (pack.background && typeof w.backgroundToCss === 'function') {
        bgCss = w.backgroundToCss(pack.background) || '';
      }
    } catch (e) { bgCss = ''; }
    var textColor = (pack.style && pack.style.color) || '#ffffff';
    preview.style.background = bgCss || (isLightHex(textColor)
      ? 'linear-gradient(135deg,#e2e8f0,#94a3b8)'
      : 'linear-gradient(135deg,#334155,#0f172a)');
    preview.style.backgroundSize = 'cover';
    preview.style.backgroundPosition = 'center';

    var shade = document.createElement('div');
    shade.style.cssText = 'position:absolute;inset:0;background:linear-gradient(180deg,rgba(0,0,0,0.04),rgba(0,0,0,0.22));pointer-events:none;';
    preview.appendChild(shade);

    var stage = document.createElement('div');
    stage.style.cssText = 'position:absolute;inset:7px;display:flex;align-items:center;justify-content:center;overflow:hidden;';
    var wrap = document.createElement('div');
    wrap.style.cssText = 'position:relative;display:inline-block;max-width:100%;text-align:center;';

    if (pack.backdrop && pack.backdrop.type && pack.backdrop.type !== 'none' &&
        typeof w.createBackdropElement === 'function') {
      try {
        var fake = {
          id: 'stylepack-preview-' + pack.id,
          type: 'text',
          width: 92,
          height: 38,
          backdrop: JSON.parse(JSON.stringify(pack.backdrop))
        };
        var bdEl = w.createBackdropElement(fake);
        if (bdEl) {
          bdEl.style.pointerEvents = 'none';
          bdEl.style.zIndex = '0';
          wrap.appendChild(bdEl);
        }
      } catch (e) { }
    }

    var text = document.createElement('div');
    text.style.cssText = 'position:relative;z-index:1;white-space:pre-wrap;overflow:hidden;';
    var style = pack.style || {};
    var baseFs = parseFloat(String(style.fontSize || '48')) || 48;
    text.style.fontSize = Math.max(13, Math.min(23, baseFs * 0.42)) + 'px';
    var fam = style.fontFamily || 'sans-serif';
    text.style.fontFamily = (typeof w._safeFontFamily === 'function')
      ? w._safeFontFamily(fam) : fam;
    text.style.fontWeight = style.bold ? 'bold' : 'normal';
    text.style.fontStyle = style.italic ? 'italic' : 'normal';
    text.style.textAlign = style.align || 'center';
    text.style.lineHeight = style.lineHeight || 1.18;
    text.style.color = style.color || '#ffffff';
    if (style.bgColor && style.bgColor !== 'transparent') {
      text.style.background = style.bgColor;
      text.style.borderRadius = (Number(style.bgRadius) || 0) + 'px';
      text.style.padding = Math.max(1, Math.round((Number(style.bgPadding) || 0) * 0.25)) + 'px 4px';
    }
    text.innerHTML = previewHtml(pack);

    (pack.effects || []).forEach(function (fx) {
      if (!fx || !fx.id || typeof w.renderEffectCss !== 'function') return;
      try {
        var cssText = w.renderEffectCss(fx.id, fx.params || {});
        if (!cssText) return;
        if (w.Utils && w.Utils.dom && typeof w.Utils.dom.applyCssText === 'function') {
          w.Utils.dom.applyCssText(text, cssText);
        } else {
          text.style.cssText += ';' + cssText;
        }
      } catch (e) { }
    });
    wrap.appendChild(text);
    stage.appendChild(wrap);
    preview.appendChild(stage);
    return preview;
  }

  function setTryStatus(text, kind) {
    var el = document.getElementById('style-pack-tryon-status');
    if (!el) return;
    el.textContent = String(text || '');
    el.style.color = kind === 'error' ? '#f85149' : (kind === 'warn' ? '#d97706' : (kind === 'ok' ? '#059669' : '#6b7280'));
  }

  function feedbackContextKey() {
    var layer = selectedLayer();
    if (!layer || layer.type !== 'text') return '';
    var role = (w.StylePackCandidates && typeof w.StylePackCandidates.inferRole === 'function')
      ? w.StylePackCandidates.inferRole(layer) : 'any';
    var chars = 0;
    try {
      chars = (w.StylePackStore && typeof w.StylePackStore.layerPlainText === 'function')
        ? w.StylePackStore.layerPlainText(layer).length : 0;
    } catch (e) { }
    return (w.StylePackEvolve && typeof w.StylePackEvolve.contextKey === 'function')
      ? w.StylePackEvolve.contextKey({ role: role, chars: chars }) : '';
  }

  function recordFeedback(id, type, contextKeyOverride) {
    if (!PCK || !id) return Promise.resolve(null);
    if (typeof PCK.recordFeedbackBatch !== 'function' && typeof PCK.recordFeedback !== 'function') {
      return Promise.resolve(null);
    }
    pendingFeedback.push({
      id: id,
      type: type,
      when: Date.now(),
      contextKey: contextKeyOverride !== undefined ? contextKeyOverride : feedbackContextKey()
    });
    if (!feedbackTimer) feedbackTimer = setTimeout(flushFeedback, 0);
    return new Promise(function (resolve) { feedbackWaiters.push(resolve); });
  }

  function flushFeedback() {
    if (feedbackTimer) { clearTimeout(feedbackTimer); feedbackTimer = null; }
    if (!pendingFeedback.length) return feedbackQueue;
    var batch = pendingFeedback.splice(0, pendingFeedback.length);
    var waiters = feedbackWaiters.splice(0, feedbackWaiters.length);
    feedbackQueue = feedbackQueue.then(function () {
      if (PCK && typeof PCK.recordFeedbackBatch === 'function') {
        return PCK.recordFeedbackBatch(batch);
      }
      var chain = Promise.resolve();
      batch.forEach(function (ev) {
        chain = chain.then(function () {
          return PCK.recordFeedback(ev.id, ev.type, ev.when, ev.contextKey);
        });
      });
      return chain;
    }).catch(function (e) {
      if (w.Utils && Utils.log) Utils.log.warn('[StylePackUI] 反馈批量写入失败', e);
      return null;
    }).then(function (result) {
      waiters.forEach(function (resolve) { resolve(result); });
      return result;
    });
    return feedbackQueue;
  }

  function waitFeedback() {
    if (feedbackTimer || pendingFeedback.length) flushFeedback();
    return feedbackQueue.catch(function () { return null; });
  }

  function layerBatchKey(layer) {
    if (!layer) return '';
    return String(layer.id || '') + '|' + String((w.state && w.state.currentPageId) || '');
  }

  function refreshCandidates(force) {
    aiSelectToken++;
    candidateMode = 'adaptive';
    var layer = selectedLayer();
    var key = layerBatchKey(layer);
    if (force !== true && key !== lastCandidateLayerId) {
      batchExcludeIds = [];
    }
    lastCandidateLayerId = key;
    if (!layer || layer.type !== 'text') {
      CANDIDATES = [];
      renderCandidates();
      return;
    }
    if (!w.StylePackCandidates || typeof w.StylePackCandidates.rankCandidates !== 'function') {
      CANDIDATES = [];
      renderCandidates();
      setTryStatus('候选排序模块未加载', 'error');
      return;
    }
    CANDIDATES = w.StylePackCandidates.rankCandidates(layer, LAST_PACKS, {
      limit: 5,
      excludeIds: batchExcludeIds,
      now: Date.now()
    });
    renderCandidates();
    noteCandidateExposure();
  }

  // 只在候选批次真正变化时记一次曝光，避免每次刷新重复膨胀。
  function noteCandidateExposure() {
    if (!CANDIDATES.length) return;
    var key = lastCandidateLayerId + '|' +
      CANDIDATES.map(function (x) { return x.pack.id; }).join('|');
    if (key === lastExposureKey) return;
    lastExposureKey = key;
    CANDIDATES.forEach(function (item) {
      recordFeedback(item.pack.id, 'impression');
    });
  }

  function noteSkippedCandidates() {
    if (!CANDIDATES.length) return;
    var tried = Object.create(null);
    (rack || []).forEach(function (p) { if (p && p.id) tried[p.id] = true; });
    if (activeTryPack && activeTryPack.id) tried[activeTryPack.id] = true;
    CANDIDATES.forEach(function (item) {
      if (!tried[item.pack.id]) recordFeedback(item.pack.id, 'skip');
    });
  }

  function renderCandidates() {
    var box = document.getElementById('style-pack-candidates');
    var title = document.getElementById('style-pack-candidate-title');
    if (!box) return;
    box.innerHTML = '';
    if (title) {
      var mode = candidateMode === 'semantic' ? ' · 语义' : (w.StylePackEvolve ? ' · 自适应' : '');
      title.textContent = CANDIDATES.length
        ? '5 套候选' + mode + '（' + CANDIDATES.length + '）'
        : '5 套候选' + mode;
    }
    var layer = selectedLayer();
    if (!layer || layer.type !== 'text') {
      var hint = document.createElement('div');
      hint.className = 'style-pack-candidate-empty';
      hint.textContent = '选中一个文字图层，查看 5 套候选。';
      box.appendChild(hint);
      return;
    }
    if (!LAST_PACKS.length) {
      var empty = document.createElement('div');
      empty.className = 'style-pack-candidate-empty';
      empty.textContent = '还没有风格包。先选中文字图层保存一套。';
      box.appendChild(empty);
      return;
    }
    if (!CANDIDATES.length) {
      var none = document.createElement('div');
      none.className = 'style-pack-candidate-empty';
      none.textContent = '没有可用候选，点“换一批”重试。';
      box.appendChild(none);
      return;
    }
    CANDIDATES.forEach(function (item) {
      var pack = item.pack;
      var card = document.createElement('div');
      card.className = 'style-pack-candidate' +
        (activeTryPack && activeTryPack.id === pack.id ? ' active' : '');
      card.dataset.packId = pack.id;
      card.title = pack.name + ' · ' + item.bucketLabel +
        (item.warnings.length ? ' · ' + item.warnings[0] : '');
      var preview = buildPreview(pack);
      var badge = document.createElement('span');
      badge.className = 'style-pack-candidate-badge ' + item.bucket;
      badge.textContent = item.bucketLabel;
      preview.appendChild(badge);
      card.appendChild(preview);

      var body = document.createElement('div');
      body.className = 'style-pack-candidate-body';
      var name = document.createElement('div');
      name.className = 'style-pack-candidate-name';
      name.textContent = pack.name || '未命名风格包';
      body.appendChild(name);

      var meta = document.createElement('div');
      meta.className = 'style-pack-candidate-meta';
      var reason = (item.reasons || []).slice(0, 2).join(' · ');
      meta.textContent = reason || '风格可用';
      if (item.warnings && item.warnings.length) {
        meta.textContent += ' · ⚠ ' + item.warnings[0];
        meta.style.color = '#d97706';
      }
      body.appendChild(meta);
      card.appendChild(body);
      card.addEventListener('click', function () { tryCandidate(pack); });
      box.appendChild(card);
    });
  }

  function updateTryButtons() {
    var apply = document.getElementById('style-pack-tryon-apply');
    var cancel = document.getElementById('style-pack-tryon-cancel');
    if (apply) apply.disabled = !(tryOnSession && activeTryPack);
    if (cancel) cancel.disabled = !tryOnSession;
  }

  function addToRack(pack) {
    if (!pack || !pack.id) return;
    rack = rack.filter(function (p) { return p.id !== pack.id; });
    rack.push(pack);
    if (rack.length > MAX_RACK) rack = rack.slice(rack.length - MAX_RACK);
  }

  function renderRack() {
    var wrap = document.getElementById('style-pack-rack-wrap');
    var box = document.getElementById('style-pack-rack');
    var count = document.getElementById('style-pack-rack-count');
    if (!wrap || !box) return;
    wrap.style.display = rack.length ? 'block' : 'none';
    if (count) count.textContent = rack.length + '/' + MAX_RACK;
    box.innerHTML = '';
    rack.forEach(function (pack, i) {
      var item = document.createElement('button');
      item.type = 'button';
      item.className = 'style-pack-rack-item' +
        (activeTryPack && activeTryPack.id === pack.id ? ' active' : '');
      item.dataset.packId = pack.id;
      item.textContent = (i + 1) + ' ' + (pack.name || '未命名');
      item.title = pack.name + ' · 点击再次试穿';
      item.addEventListener('click', function () { tryCandidate(pack); });
      box.appendChild(item);
    });
    updateTryButtons();
  }

  function renderChannels(pack, result) {
    var box = document.getElementById('style-pack-channels');
    if (!box) return;
    box.innerHTML = '';
    if (!pack || !result) return;
    var applied = result.applied || {};
    var items = [
      { label: '字体', on: !!pack.style },
      { label: (pack.inline && pack.inline.length) ? ('行内 ' + pack.inline.length) : '行内清空', on: true },
      { label: '特效 ' + (Number(applied.effects) || 0), on: !!(applied.effects) },
      { label: '底衬', on: !!applied.backdrop },
      { label: pack.background ? (applied.background ? '背景' : '背景关闭') : '无背景', on: !!applied.background }
    ];
    items.forEach(function (item) {
      var chip = document.createElement('span');
      chip.className = 'style-pack-channel ' + (item.on ? 'on' : 'off');
      chip.textContent = (item.on ? '✓ ' : '– ') + item.label;
      box.appendChild(chip);
    });
  }

  function resolveApplyBackground() {
    var bgEl = document.getElementById('style-pack-apply-bg');
    return !(bgEl && !bgEl.checked);
  }

  function tryCandidate(pack) {
    PCK = PCK || w.StylePackStore;
    if (w.StylePackMonitor) w.StylePackMonitor.clear();
    if (!pack) return;
    var layer = selectedLayer();
    if (!layer || layer.type !== 'text') {
      setTryStatus('请先选中一个文字图层', 'error');
      return;
    }
    if (!w.StylePackTryOn) {
      setTryStatus('试穿模块未加载', 'error');
      return;
    }
    if (tryOnSession) {
      var snapshot = tryOnSession.snapshot;
      if (snapshot.layerId !== layer.id ||
          snapshot.pageId !== String((w.state && w.state.currentPageId) || snapshot.pageId)) {
        setTryStatus('请先退出当前试穿，再切换图层', 'warn');
        return;
      }
    } else {
      tryOnSession = w.StylePackTryOn.create(w.state, layer);
      if (!tryOnSession) {
        setTryStatus('无法创建试穿快照', 'error');
        return;
      }
    }
    var alreadyPreviewed = !!(tryOnSession.previewedIds &&
      tryOnSession.previewedIds.indexOf(pack.id) >= 0);
    var r = w.StylePackTryOn.preview(tryOnSession, pack, {
      applyBackground: resolveApplyBackground()
    });
    if (!r || !r.ok) {
      setTryStatus('试穿失败：' + ((r && r.reason) || '未知错误'), 'error');
      return;
    }
    if (!alreadyPreviewed) recordFeedback(pack.id, 'tryon');
    activeTryPack = pack;
    activeTryResult = r;
    addToRack(pack);
    renderCandidates();
    renderRack();
    renderChannels(pack, r);
    updateTryButtons();
    refreshSelected();
    var extra = r.warnings && r.warnings.length ? '；' + r.warnings.join('；') : '';
    setTryStatus('正在试穿：' + (pack.name || '风格包') + extra, 'ok');
  }

  function cleanupPageProofUI() {
    var btn = document.getElementById('style-pack-page-apply');
    if (btn && btn.parentNode) btn.parentNode.removeChild(btn);
    var prev = document.getElementById('preview-prev');
    var next = document.getElementById('preview-next');
    if (prev) prev.style.display = pageProofPrevDisplay;
    if (next) next.style.display = pageProofNextDisplay;
  }

  function restorePageProof() {
    if (pageProofSession) {
      try { w.StylePackPage.cancel(pageProofSession); } catch (e) { }
      pageProofSession = null;
      pageProofPack = null;
    }
    cleanupPageProofUI();
  }

  function openPageProof(pack) {
    if (!pack) return;
    if (!w.StylePackPage || typeof w.StylePackPage.preview !== 'function' || !w.PreviewMode) {
      setStatus('页面大样模块未加载', 'error');
      return;
    }
    if (w.StylePackMonitor) w.StylePackMonitor.clear();
    if (tryOnSession) cancelTryOn(true);
    if (pageProofSession) restorePageProof();
    if (w.PreviewMode && w.PreviewMode.isActive && w.PreviewMode.isActive()) {
      w.PreviewMode.setCloseHook(null);
      w.PreviewMode.close();
    }
    var r = w.StylePackPage.preview(pack, { applyBackground: resolveApplyBackground() });
    if (!r || !r.ok) {
      setStatus('整页大样失败：' + ((r && r.reason) || '未知错误'), 'error');
      return;
    }
    pageProofSession = r.session;
    pageProofPack = pack;
    var controls = document.querySelector('#preview-overlay .preview-controls');
    var closeBtn = document.getElementById('preview-close');
    var applyBtn = document.createElement('button');
    applyBtn.id = 'style-pack-page-apply';
    applyBtn.className = 'btn btn-primary';
    applyBtn.textContent = '应用整页';
    applyBtn.title = '把当前风格包应用到本页所有文字图层';
    applyBtn.addEventListener('click', commitPageProof);
    if (controls) controls.insertBefore(applyBtn, closeBtn || null);

    var prev = document.getElementById('preview-prev');
    var next = document.getElementById('preview-next');
    pageProofPrevDisplay = prev ? prev.style.display : '';
    pageProofNextDisplay = next ? next.style.display : '';
    if (prev) prev.style.display = 'none';
    if (next) next.style.display = 'none';

    w.PreviewMode.open({ onClose: restorePageProof });
    var extra = r.warnings && r.warnings.length ? '；' + r.warnings.join('；') : '';
    setStatus('整页大样：' + (pack.name || '风格包') + ' · ' + r.appliedLayers + ' 个文字图层' + extra, 'ok');
  }

  async function commitPageProof() {
    PCK = PCK || w.StylePackStore;
    if (!pageProofSession || !pageProofPack || !w.StylePackPage) return;
    var pack = pageProofPack;
    var r = w.StylePackPage.commit(pageProofSession, pack, {
      applyBackground: resolveApplyBackground()
    });
    if (!r || !r.ok) {
      setStatus('整页应用失败：' + ((r && r.reason) || '未知错误'), 'error');
      return;
    }
    var pageLayer = selectedLayer();
    if (w.StylePackMonitor && pageLayer) {
      w.StylePackMonitor.markApplied(pack.id, pageLayer, feedbackContextKey());
    }
    if (PCK && typeof PCK.markUsed === 'function') {
      try { await PCK.markUsed(pack.id); } catch (e) { }
    }
    await recordFeedback(pack.id, 'apply');
    lastAppliedPackId = pack.id;
    pageProofSession = null;
    pageProofPack = null;
    cleanupPageProofUI();
    if (w.PreviewMode) {
      w.PreviewMode.setCloseHook(null);
      if (w.PreviewMode.isActive && w.PreviewMode.isActive()) w.PreviewMode.close();
    }
    var extra = r.warnings && r.warnings.length ? '；' + r.warnings.join('；') : '';
    setStatus('已整页应用：' + (pack.name || '风格包') + ' · ' + r.appliedLayers + ' 个文字图层' + extra, 'ok');
    refreshSelected();
    await refresh();
  }

  async function applyTryOn() {
    PCK = PCK || w.StylePackStore;
    if (!tryOnSession || !activeTryPack) return;
    if (!w.StylePackTryOn) { setTryStatus('试穿模块未加载', 'error'); return; }
    var pack = activeTryPack;
    var r = w.StylePackTryOn.commit(tryOnSession, pack, {
      applyBackground: resolveApplyBackground()
    });
    if (!r || !r.ok) {
      setTryStatus('应用失败：' + ((r && r.reason) || '未知错误'), 'error');
      return;
    }
    var committedLayer = selectedLayer();
    if (w.StylePackMonitor && committedLayer) {
      w.StylePackMonitor.markApplied(pack.id, committedLayer, feedbackContextKey());
    }
    await waitFeedback();
    if (PCK && typeof PCK.markUsed === 'function') {
      try { await PCK.markUsed(pack.id); } catch (e) { }
    }
    await recordFeedback(pack.id, 'apply');
    lastAppliedPackId = pack.id;
    tryOnSession = null;
    activeTryPack = null;
    activeTryResult = null;
    rack = [];
    renderCandidates();
    renderRack();
    renderChannels(null, null);
    updateTryButtons();
    var extra = r.warnings && r.warnings.length ? '；' + r.warnings.join('；') : '';
    setTryStatus('已应用：' + (pack.name || '风格包') + extra, 'ok');
    setStatus('已应用：' + (pack.name || '风格包') + extra, 'ok');
    refreshSelected();
    await refresh();
  }

  function cancelTryOn(silent) {
    if (!tryOnSession) return;
    var r = w.StylePackTryOn ? w.StylePackTryOn.cancel(tryOnSession) : { ok: false };
    tryOnSession = null;
    activeTryPack = null;
    activeTryResult = null;
    rack = [];
    renderCandidates();
    renderRack();
    renderChannels(null, null);
    updateTryButtons();
    refreshSelected();
    refreshCandidates();
    if (!silent) {
      setTryStatus(r && r.ok ? '已退出试穿，恢复试穿前样式' : '退出试穿失败', r && r.ok ? 'ok' : 'error');
    }
  }

  function aiSelectCandidates() {
    PCK = PCK || w.StylePackStore;
    var layer = selectedLayer();
    if (!layer || layer.type !== 'text') {
      setTryStatus('请先选中一个文字图层', 'error');
      return;
    }
    if (!w.StylePackAI || typeof w.StylePackAI.rankSemantic !== 'function') {
      setTryStatus('语义选包模块未加载', 'error');
      return;
    }
    var token = ++aiSelectToken;
    batchExcludeIds = [];
    var local = w.StylePackAI.rankSemantic(LAST_PACKS, layer, { limit: 5 });
    if (!local.length) {
      setTryStatus('没有可用风格包', 'warn');
      return;
    }
    CANDIDATES = local;
    candidateMode = 'semantic';
    lastExposureKey = '';
    renderCandidates();
    noteCandidateExposure();
    var hasKey = w.AiSources && typeof w.AiSources.hasApiKey === 'function' && w.AiSources.hasApiKey();
    setTryStatus(hasKey ? '本地语义已就绪，AI 复核中…' : '已按正文语义重排（本地语义）', 'ok');

    if (!hasKey || typeof w.StylePackAI.selectWithApi !== 'function') return;
    w.StylePackAI.selectWithApi(LAST_PACKS, layer, { timeoutMs: 45000 }).then(function (res) {
      if (token !== aiSelectToken) return;
      if (tryOnSession) return;
      if (!res || !res.ok || !res.items || !res.items.length) {
        setTryStatus('AI 复核失败，保留本地语义结果' + (res && res.reason ? '：' + res.reason : ''), 'warn');
        return;
      }
      CANDIDATES = res.items.slice(0, 5);
      candidateMode = 'semantic';
      lastExposureKey = '';
      renderCandidates();
      noteCandidateExposure();
      setTryStatus('AI 语义选包完成', 'ok');
    }).catch(function (e) {
      if (token === aiSelectToken) {
        setTryStatus('AI 复核失败，保留本地语义结果：' + (e && e.message ? e.message : e), 'warn');
      }
    });
  }

  function resolveGenerationSource() {
    if (activeTryPack) return activeTryPack;
    if (CANDIDATES.length && CANDIDATES[0].pack) return CANDIDATES[0].pack;
    var saved = (LAST_PACKS || []).filter(function (p) { return p && !p.archived; })[0];
    if (saved) return saved;
    var layer = selectedLayer();
    if (!layer || layer.type !== 'text' || !PCK) return null;
    var role = (w.StylePackCandidates && w.StylePackCandidates.inferRole)
      ? w.StylePackCandidates.inferRole(layer) : 'any';
    var r = PCK.capture(layer, {
      name: '当前图层',
      role: role,
      categoryId: (currentCategory !== 'all' && currentCategory !== PCK.DEFAULT_CATEGORY_ID)
        ? currentCategory : PCK.DEFAULT_CATEGORY_ID
    });
    return r && r.ok ? r.pack : null;
  }

  async function generateNewPacks() {
    PCK = PCK || w.StylePackStore;
    if (!PCK || !w.StylePackGenerator || typeof w.StylePackGenerator.generate !== 'function') {
      setStatus('自动生成模块未加载', 'error');
      return;
    }
    if (generatorBusy) { setStatus('正在生成新包，请稍候', 'warn'); return; }
    var source = resolveGenerationSource();
    if (!source) {
      setStatus('请先选中文字图层或保存一个风格包', 'warn');
      return;
    }
    generatorBusy = true;
    try {
      setStatus('正在自动生成新风格包…', 'ok');
      var useAI = !!(w.AiSources && typeof w.AiSources.hasApiKey === 'function' && w.AiSources.hasApiKey());
      var r = await w.StylePackGenerator.generate(source, { useAI: useAI, timeoutMs: 45000 });
      if (!r || !r.ok || !r.variants || !r.variants.length) {
        setStatus('自动生成失败：' + ((r && r.reason) || '未知错误'), 'error');
        return;
      }
      var count = 0;
      for (var i = 0; i < r.variants.length; i++) {
        try { await PCK.put(r.variants[i]); count++; } catch (e) { }
      }
      var label = r.source === 'api' ? 'AI' : (r.source === 'local-fallback' ? '本地回退' : '本地');
      setStatus('已自动生成 ' + count + ' 个新风格包（' + label + '）', 'ok');
      await refresh();
    } catch (e) {
      setStatus('自动生成失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      generatorBusy = false;
    }
  }

  function refreshCandidateBatch() {
    // 换一批前先把“看见但没试穿”的候选记成 skip，供 Phase 3 学习。
    var currentIds = CANDIDATES.map(function (item) { return item.pack && item.pack.id; }).filter(Boolean);
    noteSkippedCandidates();
    if (tryOnSession) cancelTryOn(true);
    batchExcludeIds = currentIds;
    refreshCandidates(true);
    setTryStatus('已换一批候选', 'ok');
  }

  async function toggleFavorite(id) {
    PCK = PCK || w.StylePackStore;
    if (!PCK) return;
    await waitFeedback();
    try {
      var r;
      if (typeof PCK.toggleFavorite === 'function') {
        r = await PCK.toggleFavorite(id);
      } else {
        var pack = await PCK.get(id);
        if (!pack) return;
        pack.favorite = !pack.favorite;
        await PCK.put(pack);
        r = { ok: true, pack: pack };
      }
      if (!r || !r.ok) { setStatus((r && r.reason) || '收藏失败', 'error'); return; }
      setStatus(r.pack.favorite ? '已收藏风格包' : '已取消收藏', 'ok');
      await refresh();
    } catch (e) {
      setStatus('收藏失败：' + (e && e.message ? e.message : e), 'error');
    }
  }

  function renderCategoryBar(list) {
    var bar = document.getElementById('style-pack-categories');
    if (!bar) return;
    bar.innerHTML = '';
    var countSource = (list || []).filter(function (p) { return showArchived || !p.archived; });
    var all = [{ id: 'all', name: '全部', builtin: true }].concat(CATEGORIES);
    all.forEach(function (cat) {
      var count = cat.id === 'all'
        ? countSource.length
        : countSource.filter(function (p) { return categoryIdOf(p) === cat.id; }).length;
      var tab = document.createElement('button');
      tab.type = 'button';
      tab.className = 'style-pack-cat' + (currentCategory === cat.id ? ' active' : '');
      tab.dataset.categoryId = cat.id;
      tab.textContent = cat.name + (count ? ' ' + count : '');
      tab.title = cat.id === 'all' ? '显示全部风格包' : ('分类：' + cat.name + '（可拖入风格包）');
      tab.addEventListener('click', function () {
        currentCategory = cat.id;
        renderCategoryBar(list);
        renderList(list);
      });
      tab.addEventListener('dragover', function (e) {
        if (!draggedPackId || cat.id === 'all') return;
        e.preventDefault();
        try { e.dataTransfer.dropEffect = 'move'; } catch (err) { }
        tab.classList.add('drop-target');
      });
      tab.addEventListener('dragleave', function () { tab.classList.remove('drop-target'); });
      tab.addEventListener('drop', function (e) {
        e.preventDefault();
        tab.classList.remove('drop-target');
        var id = draggedPackId;
        if (!id || cat.id === 'all') return;
        movePackToCategory(id, cat.id);
      });
      if (cat.id !== 'all') {
        tab.addEventListener('dblclick', function (e) {
          e.preventDefault();
          renameCategoryById(cat.id);
        });
      }
      bar.appendChild(tab);
    });

    var renameBtn = document.getElementById('style-pack-category-rename');
    var delBtn = document.getElementById('style-pack-category-delete');
    if (renameBtn) renameBtn.disabled = currentCategory === 'all';
    if (delBtn) delBtn.disabled = currentCategory === 'all' || currentCategory === (PCK && PCK.DEFAULT_CATEGORY_ID);
  }

  function renderEvolveStats(list) {
    var el = document.getElementById('style-pack-evolve-stats');
    if (!el) return;
    if (!w.StylePackEvolve || typeof w.StylePackEvolve.stats !== 'function') {
      el.textContent = '';
      return;
    }
    var s = w.StylePackEvolve.stats(list);
    if (!s.total) {
      el.textContent = '学习统计：暂无风格包';
      return;
    }
    var rate = s.tryons ? Math.round(s.applyRate * 100) + '%' : '—';
    var policyText = '';
    try {
      if (w.StylePackPolicy && typeof w.StylePackPolicy.health === 'function') {
        var guard = w.StylePackPolicy.health(list);
        if (guard.level === 'degraded') policyText = ' · 策略保护';
        else if (guard.level === 'watch') policyText = ' · 策略观察';
        else if (guard.stats.mode === 'adaptive') {
          policyText = ' · 探索 ' + Math.round(guard.stats.ratio * 100) + '%';
        } else policyText = ' · 默认探索';
      } else if (w.StylePackPolicy && typeof w.StylePackPolicy.analyze === 'function') {
        var p = w.StylePackPolicy.analyze(list);
        policyText = p.mode === 'adaptive'
          ? ' · 探索 ' + Math.round(p.ratio * 100) + '%'
          : ' · 默认探索';
      }
    } catch (e) { }
    el.textContent = '学习统计：候选 ' + s.active + ' · 归档 ' + s.archived +
      ' · 转化 ' + rate + ' · 试穿 ' + s.tryons + policyText;
  }

  function toggleEvolveSettings() {
    var panel = document.getElementById('style-pack-evolve-settings');
    if (!panel) return;
    var opening = panel.style.display === 'none';
    if (opening) populateEvolveSettings();
    panel.style.display = opening ? 'block' : 'none';
  }

  function populateEvolveSettings() {
    if (!w.StylePackEvolve || typeof w.StylePackEvolve.getSettings !== 'function') return;
    var s = w.StylePackEvolve.getSettings();
    var setVal = function (id, value) {
      var el = document.getElementById(id);
      if (el) el.value = String(value);
    };
    var enabled = document.getElementById('evolve-auto-enabled');
    if (enabled) enabled.checked = !!s.enabled;
    setVal('evolve-min-impressions', s.minImpressions);
    setVal('evolve-min-tryons', s.minTryons);
    setVal('evolve-max-apply', Math.round(s.maxApplyRate * 100));
    setVal('evolve-min-undo', Math.round(s.minUndoRate * 100));
    setVal('evolve-min-skip', Math.round(s.minSkipRate * 100));
    setVal('evolve-min-confidence', Math.round(s.minConfidence * 100));
  }

  async function saveEvolveSettings() {
    if (!w.StylePackEvolve || typeof w.StylePackEvolve.saveSettings !== 'function') return;
    var num = function (id, fallback) {
      var el = document.getElementById(id);
      var n = el ? Number(el.value) : NaN;
      return isFinite(n) ? n : fallback;
    };
    var enabledEl = document.getElementById('evolve-auto-enabled');
    w.StylePackEvolve.saveSettings({
      enabled: !!(enabledEl && enabledEl.checked),
      minImpressions: num('evolve-min-impressions', 20),
      minTryons: num('evolve-min-tryons', 8),
      maxApplyRate: num('evolve-max-apply', 25) / 100,
      minUndoRate: num('evolve-min-undo', 40) / 100,
      minSkipRate: num('evolve-min-skip', 55) / 100,
      minConfidence: num('evolve-min-confidence', 75) / 100
    });
    var panel = document.getElementById('style-pack-evolve-settings');
    if (panel) panel.style.display = 'none';
    setStatus('学习设置已保存', 'ok');
    await refresh();
  }

  async function resetEvolveSettings() {
    if (!w.StylePackEvolve || typeof w.StylePackEvolve.resetSettings !== 'function') return;
    w.StylePackEvolve.resetSettings();
    populateEvolveSettings();
    setStatus('学习设置已恢复默认', 'ok');
    await refresh();
  }

  function renderList(list) {
    var box = document.getElementById('style-pack-list');
    if (!box) return;
    box.innerHTML = '';
    var source = list || [];
    renderEvolveStats(source);
    var archivedCount = source.filter(function (p) { return p && p.archived; }).length;
    var toggle = document.getElementById('style-pack-archived-toggle');
    if (toggle) {
      toggle.disabled = !archivedCount;
      toggle.textContent = showArchived ? ('隐藏归档 ' + archivedCount) : ('显示归档 ' + archivedCount);
      toggle.title = archivedCount ? '低效包自动归档，点击查看并恢复' : '暂无归档包';
    }
    var visible = source.filter(function (pack) {
      if (!pack) return false;
      if (!showArchived && pack.archived) return false;
      return currentCategory === 'all' || categoryIdOf(pack) === currentCategory;
    });
    if (!visible.length) {
      var empty = document.createElement('div');
      empty.style.cssText = 'grid-column:1/-1;font-size:10px;color:#6e7681;padding:5px 0;line-height:1.6;';
      if (archivedCount && !showArchived) {
        empty.textContent = '当前分类没有未归档风格包。上方可查看 ' + archivedCount + ' 个归档包。';
      } else {
        empty.textContent = source.length
          ? '当前分类暂无风格包。把卡片拖到上方分类即可归类。'
          : '暂无风格包。选中文字图层后保存。';
      }
      box.appendChild(empty);
      return;
    }
    visible.forEach(function (pack) {
      var card = document.createElement('div');
      card.className = 'style-pack-card' + (pack.archived ? ' archived' : '');
      card.draggable = !pack.archived;
      card.dataset.packId = pack.id;
      card.title = (pack.archived ? '已归档 · ' : '拖到上方分类可移动 · ') + summary(pack);
      card.appendChild(buildPreview(pack));

      var body = document.createElement('div');
      body.className = 'style-pack-card-body';

      var head = document.createElement('div');
      head.className = 'style-pack-card-head';
      var name = document.createElement('span');
      name.className = 'style-pack-card-name';
      name.textContent = (pack.archived ? '📦 ' : '') + (pack.favorite ? '★ ' : '') + (pack.name || '未命名风格包');
      var fav = document.createElement('button');
      fav.type = 'button';
      fav.className = 'style-pack-fav-btn' + (pack.favorite ? ' active' : '');
      fav.title = pack.favorite ? '取消收藏' : '收藏（候选排序会优先）';
      fav.textContent = pack.favorite ? '★' : '☆';
      fav.addEventListener('click', function (e) {
        e.stopPropagation();
        toggleFavorite(pack.id);
      });
      var del = document.createElement('button');
      del.type = 'button';
      del.className = 'style-pack-del-btn';
      del.title = '删除此风格包';
      del.innerHTML = '&times;';
      del.addEventListener('click', function (e) { e.stopPropagation(); removePack(pack.id); });
      head.appendChild(name);
      head.appendChild(fav);
      head.appendChild(del);
      body.appendChild(head);

      var meta = document.createElement('div');
      meta.className = 'style-pack-card-meta';
      var usage = Number(pack.usageCount) || 0;
      var evoSummary = '';
      try {
        if (w.StylePackEvolve && typeof w.StylePackEvolve.summary === 'function') {
          evoSummary = w.StylePackEvolve.summary(pack);
        }
      } catch (e) { }
      meta.textContent = (currentCategory === 'all' ? categoryName(categoryIdOf(pack)) + ' · ' : '') +
        summary(pack) + (usage ? ' · 用过 ' + usage : '') + (evoSummary ? ' · ' + evoSummary : '') +
        (pack.archived ? ' · 归档：' + (pack.archiveReason || '低转化') : '');
      body.appendChild(meta);

      if (pack.archived) {
        var restore = document.createElement('button');
        restore.type = 'button';
        restore.className = 'btn style-pack-apply-btn';
        restore.textContent = '恢复';
        restore.title = '恢复到未归档列表和候选';
        restore.addEventListener('click', function (e) {
          e.stopPropagation();
          restorePack(pack.id);
        });
        body.appendChild(restore);
      } else {
        var actions = document.createElement('div');
        actions.className = 'style-pack-card-actions';
        var apply = document.createElement('button');
        apply.type = 'button';
        apply.className = 'btn btn-primary style-pack-apply-btn';
        apply.textContent = '应用';
        apply.title = '应用到当前选中的文字图层';
        apply.addEventListener('click', function (e) {
          e.stopPropagation();
          applyPack(pack);
        });
        var page = document.createElement('button');
        page.type = 'button';
        page.className = 'btn style-pack-page-btn';
        page.textContent = '整页';
        page.title = '整页大样：套用到本页所有文字图层';
        page.addEventListener('click', function (e) {
          e.stopPropagation();
          openPageProof(pack);
        });
        actions.appendChild(apply);
        actions.appendChild(page);
        body.appendChild(actions);
      }

      card.appendChild(body);
      card.addEventListener('dragstart', function (e) {
        draggedPackId = pack.id;
        card.classList.add('dragging');
        try {
          e.dataTransfer.setData('text/plain', pack.id);
          e.dataTransfer.effectAllowed = 'move';
        } catch (err) { }
      });
      card.addEventListener('dragend', function () {
        draggedPackId = null;
        card.classList.remove('dragging');
        document.querySelectorAll('.style-pack-cat.drop-target').forEach(function (el) {
          el.classList.remove('drop-target');
        });
      });
      box.appendChild(card);
    });
  }

  async function refresh() {
    PCK = w.StylePackStore;
    if (!PCK) {
      setStatus('风格包模块未加载', 'error');
      return;
    }
    try {
      CATEGORIES = typeof PCK.getCategories === 'function' ? PCK.getCategories() : [];
      if (currentCategory !== 'all' && !CATEGORIES.some(function (c) { return c.id === currentCategory; })) {
        currentCategory = 'all';
      }
      var list = await PCK.getAll();
      LAST_PACKS = list;
      renderCategoryBar(list);
      renderList(list);
      refreshCandidates();
      autoArchivePass(list);
    } catch (e) {
      setStatus('读取风格包失败：' + (e && e.message ? e.message : e), 'error');
    }
  }

  function addCategory() {
    PCK = PCK || w.StylePackStore;
    if (!PCK || typeof PCK.addCategory !== 'function') return;
    var input = document.getElementById('style-pack-category-name');
    var name = input ? input.value.trim() : '';
    if (!name) { setStatus('请先输入分类名', 'warn'); if (input) input.focus(); return; }
    var r = PCK.addCategory(name);
    if (!r.ok) { setStatus(r.reason || '新建分类失败', 'error'); return; }
    if (input) input.value = '';
    currentCategory = r.item.id;
    setStatus('已新建分类：' + r.item.name, 'ok');
    refresh();
  }

  function renameCategory() {
    if (currentCategory === 'all') { setStatus('请先选中一个分类', 'warn'); return; }
    renameCategoryById(currentCategory);
  }

  function renameCategoryById(id) {
    PCK = PCK || w.StylePackStore;
    if (!PCK || typeof PCK.renameCategory !== 'function') return;
    var cat = CATEGORIES.filter(function (x) { return x.id === id; })[0];
    if (!cat) return;
    var name = w.prompt('重命名分类：', cat.name);
    if (name == null) return;
    var r = PCK.renameCategory(id, name);
    if (!r.ok) { setStatus(r.reason || '重命名失败', 'error'); return; }
    setStatus('分类已重命名为：' + r.item.name, 'ok');
    refresh();
  }

  async function deleteCategory() {
    PCK = PCK || w.StylePackStore;
    if (!PCK || typeof PCK.deleteCategory !== 'function') return;
    if (currentCategory === 'all') { setStatus('请先选中一个分类', 'warn'); return; }
    if (currentCategory === (PCK.DEFAULT_CATEGORY_ID || 'uncategorized')) {
      setStatus('未分类不能删除', 'warn');
      return;
    }
    var cat = CATEGORIES.filter(function (x) { return x.id === currentCategory; })[0];
    if (!cat) return;
    if (!w.confirm('删除分类「' + cat.name + '」？其中的风格包会移到未分类。')) return;
    try {
      var r = await PCK.deleteCategory(currentCategory);
      if (!r.ok) { setStatus(r.reason || '删除分类失败', 'error'); return; }
      currentCategory = PCK.DEFAULT_CATEGORY_ID || 'uncategorized';
      setStatus('已删除分类：' + cat.name, 'ok');
      await refresh();
    } catch (e) {
      setStatus('删除分类失败：' + (e && e.message ? e.message : e), 'error');
    }
  }

  async function movePackToCategory(packId, categoryId) {
    PCK = PCK || w.StylePackStore;
    if (!PCK || typeof PCK.setCategory !== 'function') return;
    try {
      var r = await PCK.setCategory(packId, categoryId);
      if (!r.ok) { setStatus(r.reason || '移动失败', 'error'); return; }
      setStatus('已移动到「' + categoryName(categoryId) + '」', 'ok');
      await refresh();
    } catch (e) {
      setStatus('移动失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      draggedPackId = null;
      document.querySelectorAll('.style-pack-cat.drop-target').forEach(function (el) {
        el.classList.remove('drop-target');
      });
    }
  }

  async function saveCurrent() {
    PCK = PCK || w.StylePackStore;
    if (!PCK) { setStatus('风格包模块未加载', 'error'); return; }
    var layer = selectedLayer();
    if (!layer || layer.type !== 'text') {
      setStatus('请先选中一个文字图层', 'error');
      return;
    }
    var nameEl = document.getElementById('style-pack-name');
    var name = nameEl ? nameEl.value.trim() : '';
    if (!name) name = '风格包 ' + new Date().toLocaleTimeString();
    var defaultCat = PCK.DEFAULT_CATEGORY_ID || 'uncategorized';
    var saveCategory = (currentCategory === 'all' || currentCategory === defaultCat)
      ? defaultCat : currentCategory;
    var role = (w.StylePackCandidates && typeof w.StylePackCandidates.inferRole === 'function')
      ? w.StylePackCandidates.inferRole(layer) : 'any';
    var r = PCK.capture(layer, {
      name: name,
      role: role,
      categoryId: saveCategory,
      includeBackground: true
    });
    if (!r.ok) { setStatus(r.reason || '保存失败', 'error'); return; }
    try {
      await PCK.put(r.pack);
      if (nameEl) nameEl.value = '';
      setStatus('已保存风格包：' + r.pack.name + '（' + categoryName(saveCategory) + '）', 'ok');
      await refresh();
    } catch (e) {
      setStatus('保存风格包失败：' + (e && e.message ? e.message : e), 'error');
    }
  }

  async function applyPack(pack) {
    PCK = PCK || w.StylePackStore;
    if (!PCK) return;
    if (tryOnSession) cancelTryOn(true);
    var layer = selectedLayer();
    if (!layer || layer.type !== 'text') {
      setStatus('请先选中一个文字图层', 'error');
      return;
    }
    var applyBg = resolveApplyBackground();
    try {
      // apply() 内部会在修改前记录一次历史；这里不再重复 record。
      var r = PCK.apply(pack, layer, { applyBackground: applyBg });
      if (!r.ok) {
        setStatus('应用失败：' + (r.reason || '未知错误'), 'error');
        return;
      }
      if (w.StylePackMonitor && layer) {
        w.StylePackMonitor.markApplied(pack.id, layer, feedbackContextKey());
      }
      await waitFeedback();
      if (typeof PCK.markUsed === 'function') {
        try { await PCK.markUsed(pack.id); } catch (e) { }
      }
      await recordFeedback(pack.id, 'apply');
      lastAppliedPackId = pack.id;
      var extra = r.warnings && r.warnings.length ? '；' + r.warnings.join('；') : '';
      setStatus('已应用：' + (pack.name || '风格包') + extra, 'ok');
      refreshSelected();
      await refresh();
    } catch (e) {
      setStatus('应用异常：' + (e && e.message ? e.message : e), 'error');
    }
  }

  async function removePack(id) {
    PCK = PCK || w.StylePackStore;
    if (!PCK) return;
    if (!w.confirm('删除这个风格包？')) return;
    if (tryOnSession && activeTryPack && activeTryPack.id === id) {
      cancelTryOn(true);
    } else {
      rack = rack.filter(function (p) { return p.id !== id; });
      renderRack();
    }
    try {
      await PCK.remove(id);
      setStatus('已删除风格包', 'ok');
      await refresh();
    } catch (e) {
      setStatus('删除失败：' + (e && e.message ? e.message : e), 'error');
    }
  }

  async function restorePack(id) {
    PCK = PCK || w.StylePackStore;
    if (!PCK || typeof PCK.restoreArchived !== 'function') return;
    await waitFeedback();
    try {
      var r = await PCK.restoreArchived(id);
      if (!r || !r.ok) { setStatus((r && r.reason) || '恢复失败', 'error'); return; }
      setStatus('已恢复风格包，不会再被自动归档', 'ok');
      await refresh();
    } catch (e) {
      setStatus('恢复失败：' + (e && e.message ? e.message : e), 'error');
    }
  }

  async function autoArchivePass(list) {
    if (autoArchiveBusy || !PCK || !w.StylePackEvolve ||
        typeof w.StylePackEvolve.autoArchiveDecision !== 'function' ||
        typeof PCK.archive !== 'function') return;
    await waitFeedback();
    try {
      if (w.StylePackPolicy && typeof w.StylePackPolicy.health === 'function') {
        var guard = w.StylePackPolicy.health(list || []);
        if (guard.level === 'degraded') {
          setStatus('策略保护中，暂停自动归档：' + guard.reason, 'warn');
          return;
        }
      }
    } catch (e) { }
    var archiveOptions = (typeof w.StylePackEvolve.autoArchiveOptions === 'function')
      ? w.StylePackEvolve.autoArchiveOptions() : {};
    var decisions = (list || []).map(function (pack) {
      if (activeTryPack && pack.id === activeTryPack.id) return null;
      var d = w.StylePackEvolve.autoArchiveDecision(pack, archiveOptions);
      return d && d.archive ? { pack: pack, reason: d.reason } : null;
    }).filter(Boolean);
    if (!decisions.length) return;
    autoArchiveBusy = true;
    try {
      var done = 0;
      for (var i = 0; i < decisions.length; i++) {
        try {
          var r = await PCK.archive(decisions[i].pack.id, decisions[i].reason, { auto: true });
          if (r && r.ok) done++;
        } catch (e) { }
      }
      if (done) {
        setStatus('已自动归档 ' + done + ' 个低转化包，可在“显示归档”恢复', 'warn');
        await refresh();
      }
    } finally {
      autoArchiveBusy = false;
    }
  }

  function undoApply() {
    try {
      if (w.StylePackMonitor) w.StylePackMonitor.clear();
      if (tryOnSession) cancelTryOn(true);
      if (!w.state || !w.state.history || typeof w.state.history.undo !== 'function') {
        setStatus('没有可撤销的历史', 'warn');
        return;
      }
      var ok = w.state.history.undo();
      if (typeof w.renderAll === 'function') w.renderAll();
      if (typeof w.applyBackgroundToCanvases === 'function' && w.state) {
        try { w.applyBackgroundToCanvases(w.state.background); } catch (e) { }
      }
      if (ok && lastAppliedPackId) {
        recordFeedback(lastAppliedPackId, 'undo');
        lastAppliedPackId = null;
      }
      setStatus(ok ? '已撤销上次风格应用' : '没有可撤销的历史', ok ? 'ok' : 'warn');
      refreshSelected();
      refreshCandidates();
    } catch (e) {
      setStatus('撤销失败：' + (e && e.message ? e.message : e), 'error');
    }
  }

  function init() {
    var panel = ensurePanel();
    if (!panel) return;
    if (w.StylePackMonitor && typeof w.StylePackMonitor.configure === 'function') {
      w.StylePackMonitor.configure({
        onCorrection: function (packId, contextKey) {
          recordFeedback(packId, 'correction', contextKey);
        }
      });
    }
    refreshSelected();
    refresh();
    document.addEventListener('click', function (e) {
      if (e.target && e.target.closest && e.target.closest('#style-pack-panel')) return;
      setTimeout(function () {
        refreshSelected();
        refreshCandidates();
      }, 30);
    }, true);
  }

  w.StylePackUI = Object.freeze({
    init: init,
    refresh: refresh,
    refreshSelected: refreshSelected,
    saveCurrent: saveCurrent,
    applyPack: applyPack,
    removePack: removePack,
    undoApply: undoApply,
    addCategory: addCategory,
    renameCategory: renameCategoryById,
    deleteCategory: deleteCategory,
    movePackToCategory: movePackToCategory,
    refreshCandidates: refreshCandidates,
    refreshCandidateBatch: refreshCandidateBatch,
    tryCandidate: tryCandidate,
    applyTryOn: applyTryOn,
    cancelTryOn: cancelTryOn,
    toggleFavorite: toggleFavorite,
    restorePack: restorePack,
    autoArchivePass: autoArchivePass,
    aiSelectCandidates: aiSelectCandidates,
    generateNewPacks: generateNewPacks
  });

  document.addEventListener('DOMContentLoaded', function () {
    setTimeout(function () {
      try { StylePackUI.init(); } catch (e) { console.warn('[StylePackUI] init 失败', e); }
    }, 750);
  });
})(window);
