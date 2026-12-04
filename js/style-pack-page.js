/* ============================================================
   style-pack-page.js — 页面级大样（Phase 2C）
   把同一风格包临时套到当前页所有文字图层，交给 PreviewMode 放大预览。
   预览不写历史；确认应用只记录一次页面级历史；退出恢复快照。
   ============================================================ */
(function (w) {
  'use strict';

  function clone(v) {
    try { return JSON.parse(JSON.stringify(v)); } catch (e) { return null; }
  }
  function currentPage(state) {
    if (!state || !Array.isArray(state.pages)) return null;
    return state.pages.filter(function (p) { return p && p.id === state.currentPageId; })[0] ||
      state.pages[0] || null;
  }
  function isPageNumber(layer) {
    try {
      return !!(w.PageNumbers && typeof w.PageNumbers.isPageNumberLayer === 'function' &&
        w.PageNumbers.isPageNumberLayer(layer));
    } catch (e) { return false; }
  }
  function targetLayers(page) {
    return ((page && page.layers) || []).filter(function (l) {
      return l && l.type === 'text' && !isPageNumber(l);
    });
  }
  function snapshot() {
    var state = w.state;
    var page = currentPage(state);
    if (!state || !page) return null;
    var targets = targetLayers(page);
    if (!targets.length) return null;
    return {
      id: 'page-tryon-' + Date.now().toString(36),
      pageId: page.id,
      background: clone(state.background),
      selectedLayerId: state.selectedLayerId,
      selectedLayerIds: (state.selectedLayerIds || []).slice(),
      layers: targets.map(function (l) {
        return { id: l.id, layer: clone(l) };
      })
    };
  }
  function applyPackToPage(pack, options) {
    options = options || {};
    var state = w.state;
    var page = currentPage(state);
    if (!state || !page) return { ok: false, reason: '没有可预览页面' };
    if (!w.StylePackStore || typeof w.StylePackStore.apply !== 'function') {
      return { ok: false, reason: '风格包模块未加载' };
    }
    var targets = targetLayers(page);
    if (!targets.length) return { ok: false, reason: '当前页没有文字图层' };
    var warnings = [];
    for (var i = 0; i < targets.length; i++) {
      var r = w.StylePackStore.apply(pack, targets[i], {
        applyBackground: false,
        recordHistory: false,
        render: false
      });
      if (!r || !r.ok) warnings.push(targets[i].id + ': ' + ((r && r.reason) || '应用失败'));
      else if (r.warnings && r.warnings.length) warnings = warnings.concat(r.warnings);
    }
    if (options.applyBackground !== false && pack && pack.background) {
      try {
        state.background = (typeof w.normalizeBackground === 'function')
          ? w.normalizeBackground(clone(pack.background))
          : clone(pack.background);
      } catch (e) {
        warnings.push('背景应用失败');
      }
    }
    if (typeof w.applyBackgroundToCanvases === 'function') {
      try { w.applyBackgroundToCanvases(state.background); } catch (e) { }
    }
    if (typeof w.renderAll === 'function') w.renderAll();
    return { ok: true, appliedLayers: targets.length, warnings: warnings };
  }
  function preview(pack, options) {
    if (!pack) return { ok: false, reason: '没有风格包' };
    var snap = snapshot();
    if (!snap) return { ok: false, reason: '当前页没有可预览的文字图层' };
    var r = applyPackToPage(pack, options || {});
    if (!r.ok) return r;
    return {
      ok: true,
      session: snap,
      appliedLayers: r.appliedLayers,
      warnings: r.warnings || []
    };
  }
  function restoreSession(snap, options) {
    options = options || {};
    if (!snap) return { ok: false, reason: '没有页面快照' };
    var state = w.state;
    var page = (state.pages || []).filter(function (p) { return p && p.id === snap.pageId; })[0];
    if (!page) return { ok: false, reason: '预览页已不存在' };
    (snap.layers || []).forEach(function (item) {
      var index = (page.layers || []).findIndex(function (l) { return l && l.id === item.id; });
      if (index >= 0) page.layers[index] = clone(item.layer);
    });
    state.background = clone(snap.background);
    state.currentPageId = snap.pageId;
    state.selectedLayerId = snap.selectedLayerId;
    state.selectedLayerIds = (snap.selectedLayerIds || []).slice();
    state.editingLayerId = null;
    if (options.render !== false) {
      if (typeof w.applyBackgroundToCanvases === 'function') {
        try { w.applyBackgroundToCanvases(state.background); } catch (e) { }
      }
      if (typeof w.renderAll === 'function') w.renderAll();
    }
    return { ok: true };
  }
  function commit(snap, pack, options) {
    if (!snap || !pack) return { ok: false, reason: '页面预览会话不存在' };
    var restored = restoreSession(snap, { render: false });
    if (!restored.ok) return restored;
    // 页面级只记一次历史；各图层应用时关闭历史记录。
    if (w.state && w.state.history && typeof w.state.history.record === 'function') {
      try { w.state.history.record(); } catch (e) { }
    }
    return applyPackToPage(pack, options || {});
  }
  function cancel(snap, options) {
    return restoreSession(snap, options || {});
  }

  w.StylePackPage = Object.freeze({
    snapshot: snapshot,
    preview: preview,
    commit: commit,
    cancel: cancel,
    applyPackToPage: applyPackToPage,
    targetLayers: targetLayers
  });
})(window);
