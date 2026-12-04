/* ============================================================
   style-pack-monitor.js — 应用后修正归因
   检测风格包应用后，用户是否又手动改了该图层的样式。
   只记录 correction，不阻止用户操作。
   ============================================================ */
(function (w) {
  'use strict';

  var active = null;
  var patched = false;
  var onCorrection = null;
  var KEYS = [
    'fontSize', 'fontFamily', 'color', 'bold', 'italic', 'underline', 'strike',
    'align', 'vertical', 'letterSpacing', 'lineHeight', 'opacity',
    'bgColor', 'bgRadius', 'bgPadding', 'heightMode',
    'effectClass', 'effectClasses', 'effectParams', 'backdrop'
  ];
  function signature(layer) {
    var out = {};
    KEYS.forEach(function (k) {
      if (layer && layer[k] !== undefined) out[k] = layer[k];
    });
    try { return JSON.stringify(out); } catch (e) { return ''; }
  }
  function findLayer(id) {
    var state = w.state;
    if (!state || !Array.isArray(state.pages)) return null;
    for (var i = 0; i < state.pages.length; i++) {
      var layers = state.pages[i] && state.pages[i].layers || [];
      for (var j = 0; j < layers.length; j++) {
        if (layers[j] && layers[j].id === id) return layers[j];
      }
    }
    return null;
  }
  function check() {
    if (!active) return;
    if (Date.now() - active.at > 10 * 60 * 1000) { active = null; return; }
    var layer = findLayer(active.layerId);
    if (!layer) { active = null; return; }
    var next = signature(layer);
    if (next === active.signature) return;
    var rec = active;
    active = null;
    if (typeof onCorrection === 'function') {
      try { onCorrection(rec.packId, rec.contextKey); } catch (e) { }
    }
  }
  function install() {
    if (patched || !w.state || typeof w.state.saveState !== 'function') return;
    var original = w.state.saveState;
    w.state.saveState = function () {
      var result = original.apply(w.state, arguments);
      try { check(); } catch (e) { }
      return result;
    };
    patched = true;
  }
  function configure(options) {
    options = options || {};
    if (typeof options.onCorrection === 'function') onCorrection = options.onCorrection;
    install();
  }
  function markApplied(packId, layer, contextKey) {
    if (!packId || !layer || !layer.id) return;
    install();
    active = {
      packId: packId,
      layerId: layer.id,
      contextKey: String(contextKey || ''),
      signature: signature(layer),
      at: Date.now()
    };
  }
  function clear() { active = null; }
  function isTracking() { return !!active; }

  w.StylePackMonitor = Object.freeze({
    install: install,
    configure: configure,
    markApplied: markApplied,
    clear: clear,
    signature: signature,
    isTracking: isTracking
  });
})(window);
