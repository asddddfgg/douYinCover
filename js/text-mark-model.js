/* Independent data contract for six whole-layer text marks. */
(function (w) {
  'use strict';
  const KINDS = new Set(['circle', 'box', 'underline', 'highlight', 'block', 'marker']);
  function bounded(value, fallback, min, max) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
  }
  function normalize(source) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
    const kind = source.kind || source.markKind;
    if (!KINDS.has(kind)) return null;
    const width = bounded(source.width !== undefined ? source.width : source.markWidth, 4, 1, 20);
    const color = source.color || source.markColor;
    return { kind, color: typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color) ? color.toUpperCase() : '#FF2442',
      width, padding: bounded(source.padding, Math.max(8, width * 3), 0, 80),
      opacity: bounded(source.opacity, 1, 0, 1), rotate: bounded(source.rotate, 0, -15, 15) };
  }
  function migrateLegacyLayer(layer) {
    if (!layer || typeof layer !== 'object' || Array.isArray(layer)) return false;
    const legacy = layer.backdrop;
    if (!legacy || typeof legacy !== 'object' || legacy.type !== 'mark') return false;
    if (!layer.textMark) {
      const mark = normalize({ kind: legacy.markKind, color: legacy.markColor, width: legacy.markWidth,
        padding: legacy.padding, opacity: legacy.opacity, rotate: legacy.rotate });
      if (mark) layer.textMark = mark;
    }
    delete layer.backdrop;
    return true;
  }
  function migrateSpec(spec) {
    let changed = false;
    if (!spec || !Array.isArray(spec.pages)) return false;
    spec.pages.forEach(page => {
      if (!page || !Array.isArray(page.layers)) return;
      page.layers.forEach(layer => { if (migrateLegacyLayer(layer)) changed = true; });
    });
    return changed;
  }
  w.TextMarkModel = Object.freeze({ KINDS, normalize, migrateLegacyLayer, migrateSpec });
})(window);
