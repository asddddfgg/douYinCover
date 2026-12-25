/* ============================================================
   layout-spacing.js — AI JSON 文字组合纵向排布 / 安全区修复（纯函数）
   规则：
     ✅ 竖版单列：不同内容组按纵向顺序排布，不形成并排双列
     ✅ 相同 groupId 的文字、标签和容器作为一个视觉组合，整体移动并保留相对位置
     ✅ 未分组图层保持独立；无关装饰形状不随文字移动
     ✅ 按真实渲染高度、底衬 padding 和旋转包围盒检查间距
     ✅ 封面保留原构图，只校正重叠和安全区越界；普通页使用紧凑组间距
     ✅ 空间不足时压缩组间距；仍无法容纳则明确报告，不擅自拆散组合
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
    safeTop: 30,
    safeBottom: 546,   // 平台 62 + 一行正文 32 → 640-62-32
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
      var cos = Math.cos(rad), sin = Math.sin(rad);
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

  function companionBounds(layer) {
    var y = num(layer.y, 0);
    var h = Math.max(0, num(layer.height, 0));
    var w = Math.max(0, num(layer.width, 0));
    var rad = Math.abs(num(layer.rotation, 0)) * Math.PI / 180;
    var visualH = w * Math.sin(rad) + h * Math.cos(rad);
    var centerY = y + h / 2;
    return { top: centerY - visualH / 2, bottom: centerY + visualH / 2 };
  }

  function refresh(box) {
    if (Array.isArray(box.members)) {
      var top = Infinity, bottom = -Infinity;
      box.members.forEach(function (member) {
        refresh(member);
        top = Math.min(top, member.top);
        bottom = Math.max(bottom, member.bottom);
      });
      (box.companions || []).forEach(function (layer) {
        var bounds = companionBounds(layer);
        top = Math.min(top, bounds.top);
        bottom = Math.max(bottom, bounds.bottom);
      });
      box.top = top === Infinity ? 0 : top;
      box.bottom = bottom === -Infinity ? 0 : bottom;
      box.textH = Math.max(0, box.bottom - box.top);
      return;
    }
    var y = num(box.layer.y, 0);
    box.top = y - box.topExtra;
    box.bottom = y + box.textH + box.bottomExtra;
  }

  function overlapsX(a, b) {
    return a.left < b.right - 0.5 && a.right > b.left + 0.5;
  }

  function moveBox(box, delta) {
    if (Math.abs(delta) < 0.5) return false;
    if (Array.isArray(box.members)) {
      box.members.forEach(function (member) {
        member.layer.y = round(num(member.layer.y, 0) + delta);
        refresh(member);
      });
      (box.companions || []).forEach(function (layer) {
        layer.y = round(num(layer.y, 0) + delta);
      });
      refresh(box);
      return true;
    }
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
    if (Array.isArray(box.members)) return round(box.bottom - box.top);
    return round(box.textH + box.topExtra + box.bottomExtra);
  }

  // 明确 groupId 的图层作为一个视觉组参与纵向排布；组内相对坐标不变。
  // 未分组图层仍各自独立，兼容既有 JSON。
  function groupBoxes(boxes) {
    var groups = new Map();
    var ordered = [];
    boxes.forEach(function (box) {
      var rawId = box.layer && box.layer.groupId;
      if (rawId === null || rawId === undefined || String(rawId).trim() === '') {
        ordered.push(box);
        return;
      }
      var key = typeof rawId + ':' + String(rawId);
      var group = groups.get(key);
      if (!group) {
        group = {
          members: [],
          layer: box.layer,
          index: box.index,
          top: box.top,
          bottom: box.bottom,
          textH: 0,
          topExtra: 0,
          bottomExtra: 0,
          left: box.left,
          right: box.right,
          fromY: box.top
        };
        groups.set(key, group);
        ordered.push(group);
      }
      group.members.push(box);
      group.index = Math.min(group.index, box.index);
      group.left = Math.min(group.left, box.left);
      group.right = Math.max(group.right, box.right);
      group.top = Math.min(group.top, box.top);
      group.bottom = Math.max(group.bottom, box.bottom);
    });
    ordered.forEach(function (box) {
      if (Array.isArray(box.members)) refresh(box);
    });
    return ordered;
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
      // 留出部分间距容量给相邻组高度差，避免空白较多时所有间距同时顶到 maxGap，
      // 否则权重算法退化成机械等距；未用于节奏变化的余量回流到上下留白。
      var rhythmBudget = innerCap * 0.65;
      if (innerR > rhythmBudget) {
        outerR += (innerR - rhythmBudget);
        innerR = rhythmBudget;
      }
      if (innerR > innerCap) {
        outerR += (innerR - innerCap);
        innerR = innerCap;
      }
    }
    // 组间距不再机械等距：相邻视觉组越高，交界处获得略多呼吸空间；
    // 总间距仍受 minGap / maxGap 约束，剩余空间不足时按权重分配。
    var gapExtras = [];
    var gapWeights = [];
    for (var gi = 0; gi < innerSlots; gi++) {
      gapExtras.push(0);
      gapWeights.push(Math.sqrt(Math.max(1,
        (visualHeight(boxes[gi]) + visualHeight(boxes[gi + 1])) / 2
      )));
    }
    var gapRemaining = innerR;
    var activeGaps = gapWeights.map(function (_weight, index) { return index; });
    while (gapRemaining > 0.01 && activeGaps.length) {
      var weightTotal = activeGaps.reduce(function (sum, index) {
        return sum + gapWeights[index];
      }, 0);
      if (weightTotal <= 0) break;
      var allocated = 0;
      activeGaps.forEach(function (index) {
        var share = gapRemaining * gapWeights[index] / weightTotal;
        var capacity = Math.max(0, opts.maxGap - opts.gap - gapExtras[index]);
        var add = Math.min(share, capacity);
        gapExtras[index] += add;
        allocated += add;
      });
      if (allocated <= 0.01) break;
      gapRemaining -= allocated;
      activeGaps = activeGaps.filter(function (index) {
        return gapExtras[index] < opts.maxGap - opts.gap - 0.01;
      });
    }
    var gapTotal = gapExtras.reduce(function (sum, extra) { return sum + extra; }, 0);
    var effectiveGap = innerSlots ? opts.gap + gapTotal / innerSlots : opts.gap;
    var minEffectiveGap = innerSlots
      ? opts.gap + Math.min.apply(null, gapExtras) : opts.gap;
    var maxEffectiveGap = innerSlots
      ? opts.gap + Math.max.apply(null, gapExtras) : opts.gap;
    var topPad = outerR * opts.topBias;
    var bottomPad = outerR - topPad;

    var cursor = opts.safeTop + topPad;
    boxes.forEach(function (b, index) {
      // 把「可视顶」放到 cursor：layer.y - topExtra = cursor
      var targetY = cursor;
      moveBox(b, targetY - b.top);
      cursor = b.top + visualHeight(b);
      if (index < innerSlots) cursor += opts.gap + gapExtras[index];
    });

    return {
      applied: true,
      remainder: round(R),
      topPad: round(topPad),
      bottomPad: round(bottomPad),
      effectiveGap: round(effectiveGap),
      minEffectiveGap: round(minEffectiveGap),
      maxEffectiveGap: round(maxEffectiveGap),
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
      // 竖版画布始终保持单列阅读流：即使两个文字框横向错开，
      // 也必须纵向排在前一个内容组之后，不能形成并排双列。
      for (var j = 0; j < i; j++) {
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
    var allBoxes = (layers || [])
      .map(function (l, i) { return isTextLayer(l) ? makeBox(l, i, opts) : null; })
      .filter(Boolean);

    var result = { ok: true, fixed: 0, details: [], boxes: allBoxes, overflow: 0, gap: opts.gap, minGap: null, distribution: null };
    var anchorBoxes = [];
    var boxes = allBoxes;
    // 分布模式：把页码等锚定层分离出来，不参与堆叠与分布，也不作为内容底界竞争者
    if (opts.distribute && typeof opts.isAnchorLayer === 'function') {
      anchorBoxes = allBoxes.filter(function (b) { return opts.isAnchorLayer(b.layer); });
      boxes = allBoxes.filter(function (b) { return !opts.isAnchorLayer(b.layer); });
    }
    boxes.sort(function (a, b) {
      if (a.top !== b.top) return a.top - b.top;
      return a.left - b.left;
    });

    // 显式同组图层作为整体移动，避免标签、标题、说明被自动间距拆散。
    boxes = groupBoxes(boxes);
    // 同一 groupId 下的非文字容器/形状也随文字组移动，维持组合关系。
    boxes.forEach(function (box) {
      if (!Array.isArray(box.members) || !box.members.length) return;
      var groupId = box.members[0].layer.groupId;
      box.companions = (layers || []).filter(function (layer) {
        return layer && layer.type !== 'text' && layer.groupId === groupId
          && isFinite(Number(layer.y));
      });
      refresh(box);
    });

    // 分组前按文字排序不够：容器/形状可能延伸到组内文字上方。
    // 绑定完整视觉边界后重新排序，确保组的纵向阅读顺序依据真实可视顶部。
    boxes.sort(function (a, b) {
      if (a.top !== b.top) return a.top - b.top;
      return a.index - b.index;
    });

    // 内容底界：有页码锚定层时留出 gap，避免内容压到页脚
    var contentBottom = opts.safeBottom;
    if (opts.distribute && anchorBoxes.length) {
      contentBottom = Math.min(contentBottom, minTop(anchorBoxes) - opts.gap);
    }

    // 单个视觉组也必须服从安全区；封面构图只在越界时校正，不做居中拉伸。
    if (boxes.length < 2) {
      if (boxes.length === 1) {
        var single = boxes[0];
        if (single.top < opts.safeTop) {
          moveBox(single, opts.safeTop - single.top);
          result.fixed++;
        }
        var singleOverflow = single.bottom - contentBottom;
        if (singleOverflow > 0.5) {
          var singleRoom = Math.max(0, single.top - opts.safeTop);
          var singleShift = Math.min(singleOverflow, singleRoom);
          if (singleShift > 0.5) {
            moveBox(single, -singleShift);
            result.fixed++;
          }
          singleOverflow = single.bottom - contentBottom;
        }
        if (opts.distribute && singleOverflow <= 0.5) {
          var distOne = distributeVertically(boxes, opts, contentBottom);
          if (distOne && distOne.applied) {
            result.fixed++;
            result.distributed = true;
            result.distribution = distOne;
            result.details.push('单元素垂直居中：余量 ' + distOne.remainder + 'px');
          }
        }
        result.overflow = Math.max(0, round(singleOverflow));
        result.ok = result.overflow <= 0.5;
        if (!result.ok) result.details.push('单个视觉组无法在安全区内完整容纳');
      }
      return result;
    }

    var changed = 0;
    if (boxes[0].top < opts.safeTop) {
      if (moveBox(boxes[0], opts.safeTop - boxes[0].top)) changed++;
    }
    changed += stack(boxes, opts.gap, 'normal', opts.safeTop);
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
    if (opts.distribute && overflow <= 0.5) {
      var dist = distributeVertically(boxes, opts, contentBottom);
      if (dist && dist.applied) {
        changed++;
        result.distributed = true;
        result.distribution = dist;
        result.details.push('安全区内垂直分布：余量 ' + dist.remainder + 'px，顶留 ' + dist.topPad + 'px / 底留 ' + dist.bottomPad + 'px，间距 ' + dist.effectiveGap + 'px');
      }
    }

    // 单列阅读流按纵向顺序统计相邻内容组间距，不因横向错位而漏检。
    var gaps = [];
    for (var i = 1; i < boxes.length; i++) {
      gaps.push(round(boxes[i].top - boxes[i - 1].bottom));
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
      var pageOpts = options || {};
      if (typeof pageOpts.pageOptions === 'function') {
        var pageOverrides = pageOpts.pageOptions(page, pi) || {};
        pageOpts = Object.assign({}, pageOpts, pageOverrides);
        delete pageOpts.pageOptions;
      }
      var r = resolveBoxes(page && page.layers, pageOpts);
      result.pages.push({ page: pi + 1, fixed: r.fixed, overflow: r.overflow, minGap: r.minGap, distributed: !!r.distributed, distribution: r.distribution || null });
      result.fixed += r.fixed;
      if (!r.ok) result.ok = false;
      r.details.forEach(function (d) {
        result.details.push('P' + (pi + 1) + ' ' + d);
      });
    });
    return result;
  }

  return {
    VERSION: '1.0.0',
    DEFAULTS: DEFAULTS,
    resolveSpec: resolveSpec,
    resolveLayers: resolveLayers
  };
});


