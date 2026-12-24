/* ============================================================
   layout-spacing.js — 文字图层纵向间距 / 重叠修复（纯函数）
   解决问题：
     ✅ JSON 里声明的 height 往往小于真实渲染高度
     ✅ 底衬 padding、旋转后的包围盒会继续向外扩
     ✅ 结果就是相邻文字层贴住甚至叠在一起
   规则：
     ✅ 只在「水平方向有交集」的文字层之间调整纵向位置
     ✅ 从上到下按「上一层的可视底边 + gap」排布
     ✅ 先保位置推开；装不下时整体上移 → 压缩间距 → 仍不行则报告
     ✅ 不处理 text ↔ shape：装饰/色块压在文字下是有意设计
   ============================================================ */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else if (typeof window !== 'undefined') window.LayoutSpacing = api;
  else root.LayoutSpacing = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var DEFAULTS = {
    gap: 20,          // 目标可视间距
    minGap: 6,        // 压缩后的最小间距
    safeTop: 46,
    safeBottom: 578,   // 画布底部 62px 平台安全区
    safeLeft: 28,
    safeRight: 332,
    forceSingleColumn: false,
    canvasWidth: 360,
    includeBackdrop: true,
    includeRotation: true,
    // 垂直分布（safeTop ~ contentBottom 内均衡排布），默认关闭以兼容既有调用方
    distribute: false,
    outerShare: 0.5,   // 余量中分给「上下留白」的比例，其余给内部间距
    maxGap: 96,        // 内部间距上限，避免元素少时被拉到两端显得松散
    topBias: 0.5,      // 上下留白中顶部占比（0.45 = 视觉重心略高于几何中心）
    isAnchorLayer: null // 锚定层判定（页码等），不参与分布、保持原 y
  };

  function num(v, d) {
    var n = Number(v);
    return isFinite(n) ? n : d;
  }
  function round(v) { return Math.round(v * 100) / 100; }
  function optsOf(options) {
    var o = Object.assign({}, DEFAULTS, options || {});
    o.gap = Math.max(0, num(o.gap, DEFAULTS.gap));
    o.minGap = Math.max(0, num(o.minGap, DEFAULTS.minGap));
    o.safeTop = num(o.safeTop, DEFAULTS.safeTop);
    o.safeBottom = num(o.safeBottom, DEFAULTS.safeBottom);
    o.safeLeft = num(o.safeLeft, DEFAULTS.safeLeft);
    o.safeRight = num(o.safeRight, DEFAULTS.safeRight);
    o.forceSingleColumn = !!o.forceSingleColumn;
    o.canvasWidth = Math.max(1, num(o.canvasWidth, DEFAULTS.canvasWidth));
    o.outerShare = Math.min(1, Math.max(0, num(o.outerShare, DEFAULTS.outerShare)));
    o.maxGap = Math.max(o.gap, num(o.maxGap, DEFAULTS.maxGap));
    o.topBias = Math.min(1, Math.max(0, num(o.topBias, DEFAULTS.topBias)));
    o.distribute = !!o.distribute;
    return o;
  }

  function isTextLayer(layer) {
    return !!layer && layer.type === 'text' && layer.visible !== false;
  }

  function backdropPadding(layer, opts) {
    if (!opts.includeBackdrop) return 0;
    var bd = layer && layer.backdrop;
    if (!bd || !bd.type || bd.type === 'none') return 0;
    return Math.max(0, num(bd.padding, 12));
  }

  function makeBox(layer, index, opts) {
    var w = Math.max(1, num(layer.width, opts.canvasWidth));
    var declared = Math.max(0, num(layer.height, 0));
    var measured = 0;
    if (typeof opts.measure === 'function') {
      try { measured = num(opts.measure(layer), 0); } catch (e) { measured = 0; }
    }
    var textH = Math.max(declared, measured);
    if (textH <= 0) return null;

    var pad = backdropPadding(layer, opts);
    var extraY = 0, visualW = w;
    if (opts.includeRotation) {
      var rad = Math.abs(num(layer.rotation, 0)) * Math.PI / 180;
      var cos = Math.abs(Math.cos(rad)), sin = Math.abs(Math.sin(rad));
      var visualH = w * sin + textH * cos;
      extraY = Math.max(0, (visualH - textH) / 2);
      visualW = w * cos + textH * sin;
    }
    var y = num(layer.y, 0);
    var x = num(layer.x, 0);
    var centerX = x + w / 2;

    return {
      layer: layer,
      index: index,
      textH: textH,
      topExtra: pad + extraY,
      bottomExtra: pad + extraY,
      left: centerX - visualW / 2,
      right: centerX + visualW / 2,
      top: y - pad - extraY,
      bottom: y + textH + pad + extraY,
      fromY: y
    };
  }

  function refresh(box) {
    var y = num(box.layer.y, 0);
    box.top = y - box.topExtra;
    box.bottom = y + box.textH + box.bottomExtra;
  }

  function overlapsX(a, b) {
    return a.left < b.right - 0.5 && a.right > b.left + 0.5;
  }

  function moveBox(box, delta) {
    if (Math.abs(delta) < 0.5) return false;
    box.layer.y = round(num(box.layer.y, 0) + delta);
    refresh(box);
    return true;
  }

  function maxBottom(boxes) {
    var m = -Infinity;
    boxes.forEach(function (b) { if (b.bottom > m) m = b.bottom; });
    return m === -Infinity ? 0 : m;
  }
  function minTop(boxes) {
    var m = Infinity;
    boxes.forEach(function (b) { if (b.top < m) m = b.top; });
    return m === Infinity ? 0 : m;
  }

  function visualHeight(box) {
    return round(box.textH + box.topExtra + box.bottomExtra);
  }

  /** 是否构成「单一垂直列」：所有 box 的水平投影有公共交集 */
  function isSingleColumn(boxes) {
    if (boxes.length < 2) return true;
    var maxLeft = -Infinity, minRight = Infinity;
    boxes.forEach(function (b) {
      if (b.left > maxLeft) maxLeft = b.left;
      if (b.right < minRight) minRight = b.right;
    });
    return maxLeft < minRight - 0.5;
  }

  /**
   * 安全区内垂直分布：
   *   可用高 A = contentBottom - safeTop
   *   内容实高 C = Σ可视高度 + (n - 1) * gap
   *   余量 R = A - C
   *   - R <= 0：装不下，返回 applied:false，由调用方保留原堆叠/压缩结果
   *   - R > 0：R 拆成「上下留白 outerR」与「内部间距增量 innerR」，
   *             innerR 受 maxGap 约束，超出回流到上下留白；topBias 控制重心。
   * 保证：每块 top >= safeTop、bottom <= contentBottom、内部间距 >= gap，确定性。
   */
  function distributeVertically(boxes, opts, contentBottom) {
    var n = boxes.length;
    if (!n) return { applied: false, reason: 'no-boxes' };
    var A = contentBottom - opts.safeTop;
    if (A <= 0) return { applied: false, reason: 'no-room' };

    var C = 0;
    boxes.forEach(function (b) { C += visualHeight(b); });
    C += (n - 1) * opts.gap;
    var R = A - C;
    if (R <= 0.5) return { applied: false, reason: 'no-remainder', remainder: round(R) };

    var outerR = R * opts.outerShare;
    var innerR = R - outerR;
    var innerSlots = Math.max(0, n - 1);
    if (innerSlots === 0) {
      // 单个元素：全部余量给上下留白 → 垂直居中
      outerR = R;
      innerR = 0;
    } else {
      var innerCap = Math.max(0, opts.maxGap - opts.gap) * innerSlots;
      if (innerR > innerCap) {
        outerR += (innerR - innerCap);
        innerR = innerCap;
      }
    }
    var extraGap = innerSlots > 0 ? innerR / innerSlots : 0;
    var effGap = opts.gap + extraGap;
    var topPad = outerR * opts.topBias;
    var bottomPad = outerR - topPad;

    var cursor = opts.safeTop + topPad;
    boxes.forEach(function (b) {
      // 把「可视顶」放到 cursor：layer.y - topExtra = cursor
      var targetY = cursor + b.topExtra;
      moveBox(b, targetY - num(b.layer.y, 0));
      cursor = b.top + visualHeight(b) + effGap;
    });

    return {
      applied: true,
      remainder: round(R),
      topPad: round(topPad),
      bottomPad: round(bottomPad),
      effectiveGap: round(effGap),
      contentBottom: round(contentBottom),
      safeTop: round(opts.safeTop),
      maxBottom: round(maxBottom(boxes))
    };
  }

  /** 从上到下排布；mode=normal 只往下推，mode=compress 允许拉回以压缩间距 */
  function stack(boxes, gap, mode, safeTop) {
    var moved = 0;
    for (var i = 1; i < boxes.length; i++) {
      var b = boxes[i];
      var desired = null;
      for (var j = 0; j < i; j++) {
        if (!overlapsX(boxes[j], b)) continue;
        var cand = boxes[j].bottom + gap;
        if (desired === null || cand > desired) desired = cand;
      }
      if (desired === null) continue;
      if (desired < safeTop) desired = safeTop;

      if (mode === 'compress') {
        if (moveBox(b, desired - b.top)) moved++;
      } else if (desired > b.top + 0.5) {
        if (moveBox(b, desired - b.top)) moved++;
      }
    }
    return moved;
  }

  function shiftUp(boxes, amount, safeTop) {
    if (amount <= 0.5) return 0;
    var room = Math.max(0, minTop(boxes) - safeTop);
    var shift = Math.min(amount, room);
    if (shift <= 0.5) return 0;
    boxes.forEach(function (b) { moveBox(b, -shift); });
    return shift;
  }

  function resolveBoxes(layers, options) {
    var opts = optsOf(options);
    // AI 排版路径强制单列：保留每层宽度与文本对齐方式，只把文本框放到同一水平中心轴。
    // 页码锚点不参与列归一化，且宽度超出安全区时先收窄再测量真实高度。
    if (opts.forceSingleColumn) {
      var maxWidth = Math.max(1, opts.safeRight - opts.safeLeft);
      var centerX = (opts.safeLeft + opts.safeRight) / 2;
      (layers || []).forEach(function (layer) {
        if (!isTextLayer(layer) ||
            (typeof opts.isAnchorLayer === 'function' && opts.isAnchorLayer(layer))) return;
        var width = Math.min(maxWidth, Math.max(1, num(layer.width, opts.canvasWidth)));
        layer.width = round(width);
        layer.x = round(centerX - width / 2);
      });
    }
    var allBoxes = (layers || [])
      .map(function (l, i) { return isTextLayer(l) ? makeBox(l, i, opts) : null; })
      .filter(Boolean);

    var result = { ok: true, fixed: 0, details: [], boxes: allBoxes, overflow: 0, gap: opts.gap, minGap: null, distribution: null };
    var anchorBoxes = [];
    var boxes = allBoxes;
    // 分布模式：把页码等锚定层分离出来，不参与堆叠与分布，也不作为内容底界竞争者
    if ((opts.distribute || opts.forceSingleColumn) && typeof opts.isAnchorLayer === 'function') {
      anchorBoxes = allBoxes.filter(function (b) { return opts.isAnchorLayer(b.layer); });
      boxes = allBoxes.filter(function (b) { return !opts.isAnchorLayer(b.layer); });
    }
    if (boxes.length < 2) {
      // 单个内容层也需要垂直居中（分布模式），否则保持旧行为
      if (opts.distribute && boxes.length === 1) {
        var contentBottomOne = opts.safeBottom;
        if (anchorBoxes.length) contentBottomOne = Math.min(contentBottomOne, minTop(anchorBoxes) - opts.gap);
        var distOne = distributeVertically(boxes, opts, contentBottomOne);
        if (distOne && distOne.applied) {
          result.fixed = 1;
          result.distributed = true;
          result.distribution = distOne;
          result.details.push('单元素垂直居中：余量 ' + distOne.remainder + 'px');
        }
      }
      return result;
    }

    boxes.sort(function (a, b) {
      if (a.top !== b.top) return a.top - b.top;
      return a.left - b.left;
    });

    // 内容底界：有页码锚定层时留出 gap，避免内容压到页脚
    var contentBottom = opts.safeBottom;
    if (opts.distribute && anchorBoxes.length) {
      contentBottom = Math.min(contentBottom, minTop(anchorBoxes) - opts.gap);
    }

    var changed = stack(boxes, opts.gap, 'normal', opts.safeTop);
    var overflow = maxBottom(boxes) - (opts.distribute ? contentBottom : opts.safeBottom);
    if (overflow > 0.5) {
      var shift = shiftUp(boxes, overflow, opts.safeTop);
      if (shift > 0) changed++;
      overflow = maxBottom(boxes) - (opts.distribute ? contentBottom : opts.safeBottom);

      if (overflow > 0.5) {
        var compressGap = Math.max(opts.minGap, opts.gap - Math.ceil(overflow / Math.max(1, boxes.length - 1)));
        changed += stack(boxes, compressGap, 'compress', opts.safeTop);
        var shift2 = shiftUp(boxes, maxBottom(boxes) - (opts.distribute ? contentBottom : opts.safeBottom), opts.safeTop);
        if (shift2 > 0) changed++;
        overflow = maxBottom(boxes) - (opts.distribute ? contentBottom : opts.safeBottom);
      }
    }

    // 分布阶段：仅在装得下、单列布局时重新分配余量，避免贴顶/底部大片空白
    if (opts.distribute && overflow <= 0.5 && isSingleColumn(boxes)) {
      var dist = distributeVertically(boxes, opts, contentBottom);
      if (dist && dist.applied) {
        changed++;
        result.distributed = true;
        result.distribution = dist;
        result.details.push('安全区内垂直分布：余量 ' + dist.remainder + 'px，顶留 ' + dist.topPad + 'px / 底留 ' + dist.bottomPad + 'px，间距 ' + dist.effectiveGap + 'px');
      }
    }

    // 统计实际相邻间距（只统计水平相交、中间没有其它层的相邻对）
    var gaps = [];
    for (var i = 0; i < boxes.length; i++) {
      for (var j = 0; j < boxes.length; j++) {
        if (i === j) continue;
        var a = boxes[i], b = boxes[j];
        if (a.top >= b.top) continue;
        if (!overlapsX(a, b)) continue;
        var blocked = boxes.some(function (c) {
          return c !== a && c !== b && overlapsX(a, c) && overlapsX(c, b) &&
            c.top >= a.top && c.top < b.top;
        });
        if (!blocked) gaps.push(round(b.top - a.bottom));
      }
    }
    result.minGap = gaps.length ? Math.min.apply(null, gaps) : null;
    result.fixed = changed;
    result.overflow = Math.max(0, round(overflow));
    result.ok = overflow <= 0.5 && (result.minGap === null || result.minGap >= opts.minGap - 0.5);
    boxes.forEach(function (b) {
      if (Math.abs(b.layer.y - b.fromY) >= 0.5) {
        result.details.push('图层 ' + (b.index + 1) + '：y ' + b.fromY + ' → ' + b.layer.y);
      }
    });
    return result;
  }

  function resolveLayers(layers, options) {
    return resolveBoxes(layers, options);
  }

  function resolveSpec(spec, options) {
    var result = { ok: true, fixed: 0, pages: [], details: [] };
    if (!spec || !Array.isArray(spec.pages)) {
      result.ok = false;
      return result;
    }
    spec.pages.forEach(function (page, pi) {
      var r = resolveBoxes(page && page.layers, options);
      result.pages.push({ page: pi + 1, fixed: r.fixed, overflow: r.overflow, minGap: r.minGap });
      result.fixed += r.fixed;
      if (!r.ok) result.ok = false;
      r.details.forEach(function (d) {
        result.details.push('P' + (pi + 1) + ' ' + d);
      });
    });
    return result;
  }

  return {
    VERSION: '1.1.0',
    DEFAULTS: DEFAULTS,
    resolveSpec: resolveSpec,
    resolveLayers: resolveLayers
  };
});


