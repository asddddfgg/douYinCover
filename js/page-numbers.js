/* ============================================================
   page-numbers.js — 页码规则（纯函数）
   规则：
     ✅ 按方案（_planLabel）独立编号，不跨方案串号
     ✅ 只有 1 页：不加页码；已有的“托管页码层”会被移除
     ✅ 多页：每页右下角加 "01 / 07"
     ✅ 幂等；保留已有页码样式；方案级 _autoPageNumbers 开关
   坐标：360×640，页码 y=562、height=16，底部 578 < 安全线 596
   ============================================================ */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else if (typeof window !== 'undefined') window.PageNumbers = api;
  else root.PageNumbers = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var DEFAULTS = {
    y: 562, height: 16, x: 28, width: 304,
    fontSize: 12, opacity: 0.5, color: '#000000', fontFamily: 'Xiaolai-Regular',
    align: 'right', letterSpacing: 1, lineHeight: 1.1
  };

  var STYLE_KEYS = [
    'x', 'y', 'width', 'height', 'fontSize', 'fontFamily', 'color', 'opacity',
    'letterSpacing', 'lineHeight', 'align', 'bold', 'italic', 'underline',
    'strike', 'vertical', 'heightMode', 'rotation', 'flipH', 'flipV',
    'effectClass', 'effectParams', 'backdrop', 'textMark'
  ];

  var _idSeq = 0;

  function pad2(n) { return String(n).padStart(2, '0'); }
  function isHex(v) { return /^#[0-9A-F]{6}$/i.test(String(v || '')); }
  function num(v, fallback) {
    var n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }
  function clone(v) {
    if (v == null) return v;
    try { return JSON.parse(JSON.stringify(v)); } catch (e) { return v; }
  }
  function newLayerId() {
    _idSeq = (_idSeq + 1) % 0xFFFFFF;
    return 'page-no-' + Date.now().toString(36) + '-' + _idSeq.toString(36);
  }
  function plain(layer) {
    return String((layer && layer.content) || '')
      .replace(/<[^>]*>/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function isManagedPageNumberLayer(layer) {
    return !!(layer && layer.type === 'text' &&
      (layer._isPageNumber === true || layer._role === 'footer'));
  }

  function isPageNumberLayer(layer) {
    if (!layer || layer.type !== 'text') return false;
    if (isManagedPageNumberLayer(layer)) return true;
    if (Number(layer.y) < 500) return false;
    var text = plain(layer);
    return /^\d{1,2}\s*\/\s*\d{1,2}$/.test(text) ||
      /^第\s*\d{1,2}\s*页(\s*\/\s*(共\s*)?\d{1,2}\s*页)?$/.test(text) ||
      /^(p|page)\s*\d{1,2}(\s*\/\s*\d{1,2})?$/i.test(text);
  }

  function pickStyle(pages, options) {
    options = options || {};
    var firstText = null;
    (pages || []).forEach(function (page) {
      if (firstText) return;
      (page && page.layers || []).forEach(function (l) {
        if (!firstText && l && l.type === 'text' && !isPageNumberLayer(l) && plain(l)) firstText = l;
      });
    });
    return {
      color: isHex(options.color) ? String(options.color).toUpperCase()
        : (firstText && isHex(firstText.color) ? String(firstText.color).toUpperCase() : DEFAULTS.color),
      fontFamily: options.fontFamily || (firstText && firstText.fontFamily) || DEFAULTS.fontFamily
    };
  }

  function styleFromExisting(pages) {
    var found = null;
    (pages || []).forEach(function (page) {
      if (found) return;
      (page && page.layers || []).forEach(function (layer) {
        if (!found && isPageNumberLayer(layer)) found = layer;
      });
    });
    if (!found) return {};
    var out = {};
    STYLE_KEYS.forEach(function (key) {
      if (found[key] !== undefined) out[key] = clone(found[key]);
    });
    return out;
  }

  function _styleValue(style, key, fallback) {
    return style && style[key] !== undefined ? style[key] : fallback;
  }

  function _fontSize(value) {
    if (value === undefined || value === null || value === '') return DEFAULTS.fontSize + 'px';
    return typeof value === 'number' ? value + 'px' : String(value);
  }

  function makePageNumberLayer(index, total, style) {
    style = style || {};
    return {
      id: newLayerId(),
      type: 'text',
      content: pad2(index + 1) + ' / ' + pad2(total),
      fontSize: _fontSize(_styleValue(style, 'fontSize', DEFAULTS.fontSize + 'px')),
      fontFamily: _styleValue(style, 'fontFamily', DEFAULTS.fontFamily),
      color: _styleValue(style, 'color', DEFAULTS.color),
      bgColor: 'transparent',
      bold: !!_styleValue(style, 'bold', false),
      italic: !!_styleValue(style, 'italic', false),
      underline: !!_styleValue(style, 'underline', false),
      strike: !!_styleValue(style, 'strike', false),
      align: _styleValue(style, 'align', DEFAULTS.align),
      vertical: !!_styleValue(style, 'vertical', false),
      letterSpacing: num(_styleValue(style, 'letterSpacing', DEFAULTS.letterSpacing), DEFAULTS.letterSpacing),
      lineHeight: num(_styleValue(style, 'lineHeight', DEFAULTS.lineHeight), DEFAULTS.lineHeight),
      opacity: num(_styleValue(style, 'opacity', DEFAULTS.opacity), DEFAULTS.opacity),
      effectClass: _styleValue(style, 'effectClass', null),
      effectParams: clone(_styleValue(style, 'effectParams', {})),
      x: num(_styleValue(style, 'x', DEFAULTS.x), DEFAULTS.x),
      y: num(_styleValue(style, 'y', DEFAULTS.y), DEFAULTS.y),
      width: num(_styleValue(style, 'width', DEFAULTS.width), DEFAULTS.width),
      height: num(_styleValue(style, 'height', DEFAULTS.height), DEFAULTS.height),
      heightMode: _styleValue(style, 'heightMode', 'fixed'),
      rotation: num(_styleValue(style, 'rotation', 0), 0),
      flipH: !!_styleValue(style, 'flipH', false),
      flipV: !!_styleValue(style, 'flipV', false),
      locked: false,
      groupId: null,
      backdrop: clone(_styleValue(style, 'backdrop', null)),
      textMark: clone(_styleValue(style, 'textMark', null)),
      _role: 'footer',
      _isPageNumber: true
    };
  }

  function isAutoEnabled(pages) {
    var first = (pages || []).find(function (p) { return !!p; });
    return !first || first._autoPageNumbers !== false;
  }

  function _planKey(page) {
    return page && page._planLabel ? String(page._planLabel) : '';
  }

  /**
   * 刷新一组页面（同一个方案）的页码。
   * options.enabled：显式开关；不传则读第一页的 _autoPageNumbers。
   */
  function refresh(pages, options) {
    if (!Array.isArray(pages)) return { ok: false, total: 0, added: 0, updated: 0, removed: 0 };

    options = options || {};
    var total = pages.length;
    var enabled = options.enabled !== undefined ? !!options.enabled : isAutoEnabled(pages);
    var style = Object.assign({}, pickStyle(pages, options), styleFromExisting(pages));
    var added = 0, updated = 0, removed = 0;

    pages.forEach(function (page, index) {
      if (!page) return;
      if (!Array.isArray(page.layers)) page.layers = [];

      // 统一写入方案级标记，保证复制/缓存后仍然保留用户选择
      page._autoPageNumbers = enabled;
      page._planPageNo = index + 1;
      page._planPageCount = total;

      var existing = [];
      for (var i = page.layers.length - 1; i >= 0; i--) {
        var layer = page.layers[i];
        if (!isPageNumberLayer(layer)) continue;
        existing.unshift(layer);
      }

      // 关闭自动页码：只移除系统托管层，保留用户手写文本
      if (!enabled) {
        for (var j = page.layers.length - 1; j >= 0; j--) {
          if (isManagedPageNumberLayer(page.layers[j])) {
            page.layers.splice(j, 1);
            removed++;
          }
        }
        return;
      }

      // 单页：页码无意义，移除全部识别到的页码层
      if (total <= 1) {
        for (var m = page.layers.length - 1; m >= 0; m--) {
          if (isPageNumberLayer(page.layers[m])) {
            page.layers.splice(m, 1);
            removed++;
          }
        }
        return;
      }

      if (existing.length > 0) {
        var keep = existing[0];
        keep.content = pad2(index + 1) + ' / ' + pad2(total);
        keep._role = 'footer';
        keep._isPageNumber = true;
        // 移除同页多余的页码层
        for (var k = page.layers.length - 1; k >= 0; k--) {
          if (page.layers[k] === keep) continue;
          if (isPageNumberLayer(page.layers[k])) {
            page.layers.splice(k, 1);
            removed++;
          }
        }
        updated++;
      } else {
        page.layers.push(makePageNumberLayer(index, total, style));
        added++;
      }
    });

    return {
      ok: true,
      total: total,
      enabled: enabled,
      added: added,
      updated: updated,
      removed: removed,
      style: style
    };
  }

  /**
   * 多方案混合时按 _planLabel 分组刷新，避免 A/B/C 串号。
   */
  function refreshAll(pages, options) {
    if (!Array.isArray(pages)) return [];
    var groups = Object.create(null);
    pages.forEach(function (page) {
      if (!page) return;
      var key = _planKey(page) || '__default__';
      if (!groups[key]) groups[key] = [];
      groups[key].push(page);
    });
    return Object.keys(groups).map(function (key) {
      return refresh(groups[key], options || {});
    });
  }

  function setAuto(pages, enabled) {
    if (!Array.isArray(pages)) return { ok: false, total: 0, enabled: !!enabled };
    pages.forEach(function (page) {
      if (page) page._autoPageNumbers = !!enabled;
    });
    var results = refreshAll(pages, { enabled: !!enabled });
    var total = pages.length;
    return {
      ok: true,
      total: total,
      enabled: !!enabled,
      results: results,
      added: results.reduce(function (n, r) { return n + (r.added || 0); }, 0),
      updated: results.reduce(function (n, r) { return n + (r.updated || 0); }, 0),
      removed: results.reduce(function (n, r) { return n + (r.removed || 0); }, 0)
    };
  }

  // 兼容旧调用：AI 导入仍使用 ensurePageNumbers(pages)
  function ensurePageNumbers(pages, options) {
    return refresh(pages, options);
  }

  return {
    VERSION: '2.0.0',
    DEFAULTS: DEFAULTS,
    isPageNumberLayer: isPageNumberLayer,
    isManagedPageNumberLayer: isManagedPageNumberLayer,
    isAutoEnabled: isAutoEnabled,
    pickStyle: pickStyle,
    styleFromExisting: styleFromExisting,
    makePageNumberLayer: makePageNumberLayer,
    refresh: refresh,
    refreshAll: refreshAll,
    setAuto: setAuto,
    ensurePageNumbers: ensurePageNumbers
  };


});
