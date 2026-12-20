/* ============================================================
   effect-stack.js — 图层特效栈（effectClasses/effectParams ↔ 数组）
   目的：
     ✅ 把 effectClass / effectClasses / effectParams 统一成可读栈
     ✅ 支持添加 / 删除 / 上移 / 下移，写回旧字段时保持兼容
     ✅ 暴露全部 renderable preset；品牌严格模式只处理颜色，不过滤特效
   ============================================================ */
(function (w) {
  'use strict';

  function idsOf(layer) {
    if (!layer) return [];
    if (Array.isArray(layer.effectClasses) && layer.effectClasses.length) {
      return layer.effectClasses.slice();
    }
    return layer.effectClass ? [layer.effectClass] : [];
  }
  function paramsOf(layer, id) {
    return (layer && layer.effectParams && layer.effectParams[id]) || {};
  }
  function presetOf(id) {
    try {
      return (w.VisualRegistry && w.VisualRegistry.getPreset) ? w.VisualRegistry.getPreset(id) : null;
    } catch (e) { return null; }
  }
  function fromLayer(layer) {
    return idsOf(layer).map(function (id) {
      var p = presetOf(id) || {};
      return {
        id: id,
        name: p.name || id,
        family: p.family || '',
        preset: p.preset || id,
        status: p.status || 'renderable',
        brandSafe: p.brandSafe !== false,
        params: paramsOf(layer, id)
      };
    });
  }
  function apply(layer, stack) {
    if (!layer) return;
    var ids = (stack || []).map(function (x) { return x.id; }).filter(Boolean);
    if (ids.length) {
      layer.effectClasses = ids;
      layer.effectClass = ids[0];
    } else {
      delete layer.effectClasses;
      layer.effectClass = null;
    }
    var params = {};
    (stack || []).forEach(function (x) {
      if (x.id) params[x.id] = x.params || {};
    });
    if (Object.keys(params).length) layer.effectParams = params;
    else delete layer.effectParams;
  }
  function add(layer, id, params) {
    var stack = fromLayer(layer);
    if (!id || stack.some(function (x) { return x.id === id; })) return stack;
    var p = presetOf(id) || {};
    stack.push({ id: id, name: p.name || id, family: p.family || '', preset: p.preset || id, status: p.status || 'renderable', brandSafe: p.brandSafe !== false, params: params || {} });
    apply(layer, stack);
    return stack;
  }
  // 原地替换一个特效（保留顺序，供检查器「不喜欢这个特效」时一键换掉）
  function replace(layer, id, newId, params) {
    var stack = fromLayer(layer);
    var i = stack.findIndex(function (x) { return x.id === id; });
    if (i < 0 || !newId || newId === id) return stack;
    if (stack.some(function (x) { return x.id === newId; })) return stack;
    var p = presetOf(newId);
    if (!p) return stack;
    stack[i] = {
      id: newId,
      name: p.name || newId,
      family: p.family || '',
      preset: p.preset || newId,
      status: p.status || 'renderable',
      brandSafe: p.brandSafe !== false,
      params: params || {}
    };
    apply(layer, stack);
    return stack;
  }
  function remove(layer, id) {
    var stack = fromLayer(layer).filter(function (x) { return x.id !== id; });
    apply(layer, stack);
    return stack;
  }
  function move(layer, id, dir) {
    var stack = fromLayer(layer);
    var i = stack.findIndex(function (x) { return x.id === id; });
    if (i < 0) return stack;
    var j = i + (dir < 0 ? -1 : 1);
    if (j < 0 || j >= stack.length) return stack;
    var tmp = stack[i]; stack[i] = stack[j]; stack[j] = tmp;
    apply(layer, stack);
    return stack;
  }
  function listPresets() {
    try {
      var snap = (w.VisualRegistry && w.VisualRegistry.getSnapshot) ? w.VisualRegistry.getSnapshot() : { presets: [] };
      return (snap.presets || []).filter(function (p) {
        return p && p.status === 'renderable';
      }).map(function (p) {
        return {
          id: p.id,
          name: p.name || p.id,
          family: p.family || '',
          preset: p.preset || p.id,
          category: p.category || 'glyph',
          params: p.params || {},
          semanticTags: p.semanticTags || []
        };
      });
    } catch (e) { return []; }
  }
  // Track only inline declarations owned by the effect stack. Before the next
  // preview, restore their previous values without overwriting unrelated edits.
  var EFFECT_STYLE_STATE = new WeakMap();
  var BOX_ALLOWED_PROPS = [
    'background', 'background-color', 'padding', 'border-radius',
    'border', 'color', 'font-weight', 'font-style'
  ];
  var SHORTHAND_LONGHANDS = {
    background: ['background-color', 'background-image', 'background-position', 'background-size', 'background-repeat', 'background-origin', 'background-clip', 'background-attachment'],
    border: ['border-top-width', 'border-top-style', 'border-top-color', 'border-right-width', 'border-right-style', 'border-right-color', 'border-bottom-width', 'border-bottom-style', 'border-bottom-color', 'border-left-width', 'border-left-style', 'border-left-color'],
    'border-radius': ['border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius'],
    padding: ['padding-top', 'padding-right', 'padding-bottom', 'padding-left'],
    margin: ['margin-top', 'margin-right', 'margin-bottom', 'margin-left'],
    font: ['font-style', 'font-variant', 'font-weight', 'font-stretch', 'font-size', 'line-height', 'font-family'],
    'text-decoration': ['text-decoration-line', 'text-decoration-style', 'text-decoration-color', 'text-decoration-thickness'],
    outline: ['outline-color', 'outline-style', 'outline-width']
  };

  function readInlineStyle(style, property) {
    return {
      value: style.getPropertyValue(property),
      priority: style.getPropertyPriority(property)
    };
  }

  function sameInlineStyle(a, b) {
    return a.value === b.value && a.priority === b.priority;
  }

  function restorePreviousEffectStyles(element) {
    var previous = EFFECT_STYLE_STATE.get(element);
    if (!previous) return;
    var style = element.style;
    var owned = [];
    var external = [];

    // Decide ownership against one untouched snapshot. Restoring a shorthand
    // can itself change its longhands, so comparisons must happen before writes.
    previous.forEach(function (entry, property) {
      var current = readInlineStyle(style, property);
      if (sameInlineStyle(current, entry.applied)) {
        owned.push({ property: property, value: entry.original });
      } else {
        external.push({ property: property, value: current });
      }
    });

    function restoreEntries(entries) {
      entries.sort(function (a, b) {
        var aShorthand = Object.prototype.hasOwnProperty.call(SHORTHAND_LONGHANDS, a.property);
        var bShorthand = Object.prototype.hasOwnProperty.call(SHORTHAND_LONGHANDS, b.property);
        return Number(bShorthand) - Number(aShorthand);
      });
      entries.forEach(function (entry) {
        if (entry.value.value) {
          style.setProperty(entry.property, entry.value.value, entry.value.priority);
        } else {
          style.removeProperty(entry.property);
        }
      });
    }

    // Restore our baseline first, then reapply properties changed by other
    // editing flows so shorthand rollback cannot erase those newer values.
    restoreEntries(owned);
    restoreEntries(external);
    EFFECT_STYLE_STATE.delete(element);
  }

  function applyToElement(element, layer) {
    if (!element || !layer || !element.style ||
        typeof element.style.getPropertyValue !== 'function' ||
        typeof element.style.setProperty !== 'function' ||
        typeof element.style.removeProperty !== 'function') return [];
    restorePreviousEffectStyles(element);

    var applied = [];
    var ids = idsOf(layer);
    var params = layer.effectParams || {};
    var style = element.style;
    var originalStyles = new Map();

    function capture(property) {
      if (!originalStyles.has(property)) {
        originalStyles.set(property, readInlineStyle(style, property));
      }
      (SHORTHAND_LONGHANDS[property] || []).forEach(function (longhand) {
        if (!originalStyles.has(longhand)) {
          originalStyles.set(longhand, readInlineStyle(style, longhand));
        }
      });
    }

    ids.forEach(function (id) {
      var cssText = (typeof w.renderEffectCss === 'function')
        ? w.renderEffectCss(id, params[id] || {}) : '';
      if (!cssText) return;
      var isBox = (typeof w.isEffectBgBox === 'function')
        ? w.isEffectBgBox(id, params[id] || {}) : false;
      var allowed = isBox ? BOX_ALLOWED_PROPS : null;

      String(cssText).split(';').forEach(function (rule) {
        var separator = rule.indexOf(':');
        if (separator < 0) return;
        var property = rule.slice(0, separator).trim().toLowerCase();
        var value = rule.slice(separator + 1).trim();
        if (!property || !value) return;
        if (allowed && allowed.indexOf(property) < 0) return;
        capture(property);
      });

      if (!w.Utils || !w.Utils.dom || typeof w.Utils.dom.applyCssText !== 'function') {
        throw new Error('特效渲染工具尚未就绪');
      }
      if (isBox) {
        capture('text-align');
        capture('display');
        element.style.textAlign = layer.align;
        element.style.display = 'block';
        w.Utils.dom.applyCssText(element, cssText, allowed);
      } else {
        w.Utils.dom.applyCssText(element, cssText);
      }
      applied.push(id);
    });

    var ownedStyles = new Map();
    originalStyles.forEach(function (original, property) {
      var appliedValue = readInlineStyle(style, property);
      if (!sameInlineStyle(original, appliedValue)) {
        ownedStyles.set(property, { original: original, applied: appliedValue });
      }
    });
    if (ownedStyles.size) EFFECT_STYLE_STATE.set(element, ownedStyles);
    return applied;
  }

  function label(item) {
    if (!item) return '';
    return (item.name || item.id) + ' · ' + (item.family || '') + (item.preset ? ' / ' + item.preset : '');
  }

  w.EffectStack = Object.freeze({
    fromLayer: fromLayer,
    apply: apply,
    add: add,
    replace: replace,
    remove: remove,
    move: move,
    listPresets: listPresets,
    label: label,
    applyToElement: applyToElement,
    idsOf: idsOf
  });
})(window);
