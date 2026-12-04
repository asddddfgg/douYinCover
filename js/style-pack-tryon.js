/* ============================================================
   style-pack-tryon.js — 风格包试穿快照/恢复（Phase 2B）
   试穿只改当前图层 + 背景，不写历史；最终应用才写一次历史。
   ============================================================ */
(function (w) {
  'use strict';

  var seq = 0;

  function clone(v) {
    try { return JSON.parse(JSON.stringify(v)); } catch (e) { return null; }
  }
  function pageOfLayer(state, layerId) {
    if (!state || !Array.isArray(state.pages)) return null;
    for (var i = 0; i < state.pages.length; i++) {
      var page = state.pages[i];
      if (page && Array.isArray(page.layers) &&
          page.layers.some(function (l) { return l && l.id === layerId; })) {
        return page;
      }
    }
    return null;
  }
  function layerInPage(page, layerId) {
    if (!page || !Array.isArray(page.layers)) return null;
    return page.layers.filter(function (l) { return l && l.id === layerId; })[0] || null;
  }
  function snapshot(state, layer) {
    if (!state || !layer || layer.type !== 'text') return null;
    var page = pageOfLayer(state, layer.id) || (state.getCurrentPage ? state.getCurrentPage() : null);
    if (!page) return null;
    return {
      id: 'tryon-' + (++seq).toString(36) + '-' + Date.now().toString(36),
      pageId: page.id,
      layerId: layer.id,
      layer: clone(layer),
      background: clone(state.background),
      selectedLayerId: layer.id,
      selectedLayerIds: [layer.id]
    };
  }
  function create(state, layer) {
    var snap = snapshot(state, layer);
    if (!snap) return null;
    return {
      id: snap.id,
      snapshot: snap,
      activePack: null,
      previewedIds: []
    };
  }
  function restore(snapshotData, options) {
    options = options || {};
    var state = w.state;
    if (!state || !snapshotData) return { ok: false, reason: '没有试穿快照' };
    var page = (state.pages || []).filter(function (p) { return p && p.id === snapshotData.pageId; })[0];
    if (!page) return { ok: false, reason: '试穿页已不存在' };
    var index = (page.layers || []).findIndex(function (l) { return l && l.id === snapshotData.layerId; });
    if (index < 0) return { ok: false, reason: '试穿图层已不存在' };

    page.layers[index] = clone(snapshotData.layer);
    state.background = clone(snapshotData.background);
    state.currentPageId = page.id;
    state.selectedLayerId = snapshotData.layerId;
    state.selectedLayerIds = [snapshotData.layerId];
    state.editingLayerId = null;

    if (options.render !== false) {
      if (typeof w.applyBackgroundToCanvases === 'function') {
        try { w.applyBackgroundToCanvases(state.background); } catch (e) { }
      }
      if (typeof w.renderAll === 'function') {
        try { w.renderAll(); } catch (e) { }
      }
    }
    return { ok: true, layer: page.layers[index], page: page };
  }
  function activeLayer(session) {
    var state = w.state;
    if (!state || !session || !session.snapshot) return null;
    var page = (state.pages || []).filter(function (p) { return p && p.id === session.snapshot.pageId; })[0];
    return layerInPage(page, session.snapshot.layerId);
  }
  function preview(session, pack, options) {
    options = options || {};
    if (!session || !session.snapshot) return { ok: false, reason: '试穿会话不存在' };
    if (!pack) return { ok: false, reason: '没有候选风格包' };
    var restored = restore(session.snapshot, { render: false });
    if (!restored.ok) return restored;
    var layer = activeLayer(session);
    if (!layer) return { ok: false, reason: '试穿图层已不存在' };
    if (!w.StylePackStore || typeof w.StylePackStore.apply !== 'function') {
      return { ok: false, reason: '风格包模块未加载' };
    }
    var r = w.StylePackStore.apply(pack, layer, {
      applyBackground: options.applyBackground !== false,
      recordHistory: false
    });
    if (r && r.ok) {
      session.activePack = pack;
      if (session.previewedIds.indexOf(pack.id) < 0) session.previewedIds.push(pack.id);
    }
    return r || { ok: false, reason: '试穿应用失败' };
  }
  function commit(session, pack, options) {
    options = options || {};
    if (!session || !session.snapshot) return { ok: false, reason: '试穿会话不存在' };
    if (!pack) return { ok: false, reason: '没有候选风格包' };
    var restored = restore(session.snapshot, { render: false });
    if (!restored.ok) return restored;
    var layer = activeLayer(session);
    if (!layer) return { ok: false, reason: '试穿图层已不存在' };
    if (!w.StylePackStore || typeof w.StylePackStore.apply !== 'function') {
      return { ok: false, reason: '风格包模块未加载' };
    }
    var r = w.StylePackStore.apply(pack, layer, {
      applyBackground: options.applyBackground !== false,
      recordHistory: true
    });
    if (r && r.ok) {
      session.activePack = null;
    }
    return r || { ok: false, reason: '应用失败' };
  }
  function cancel(session, options) {
    if (!session || !session.snapshot) return { ok: false, reason: '没有试穿会话' };
    var r = restore(session.snapshot, options || {});
    if (r.ok) session.activePack = null;
    return r;
  }

  w.StylePackTryOn = Object.freeze({
    create: create,
    preview: preview,
    commit: commit,
    cancel: cancel,
    restore: restore,
    snapshot: snapshot,
    activeLayer: activeLayer
  });
})(window);
