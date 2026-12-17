/* ============================================================
   style-pack-policy.js — 风格包探索/利用策略（Phase 3）
   根据全局反馈自动调整候选批次中 exploit/near/explore 的比例。
   数据不足时回退固定 3/1/1，避免小样本抖动。
   ============================================================ */
(function (w) {
  'use strict';

  var MIN_SAMPLES = 20;
  var DEFAULT_RATIO = 0.2;

  function num(v) {
    var n = Number(v);
    return isFinite(n) && n > 0 ? n : 0;
  }
  function analyze(packs) {
    var impressions = 0, tryons = 0, applies = 0, undos = 0, skips = 0;
    (packs || []).forEach(function (p) {
      var f = (p && p.feedback) || {};
      impressions += num(f.impressions);
      tryons += num(f.tryons);
      applies += num(f.applies);
      undos += num(f.undos);
      skips += num(f.skips);
    });
    var applyRate = tryons ? applies / tryons : 0;
    var undoRate = applies ? undos / applies : 0;
    var skipRate = impressions ? skips / impressions : 0;
    var samples = tryons + applies * 2;
    var confidence = Math.min(1, samples / 30);
    var ratio = DEFAULT_RATIO;
    var mode = 'default';
    if (samples >= MIN_SAMPLES && confidence >= 0.5) {
      // 效果差或撤销多时提高探索比例，避免一直押注旧候选。
      ratio = 0.2 + (1 - applyRate) * 0.15 + undoRate * 0.1 + skipRate * 0.05;
      ratio = Math.max(0.12, Math.min(0.4, ratio));
      mode = 'adaptive';
    }
    return {
      mode: mode,
      confidence: Math.round(confidence * 100) / 100,
      ratio: Math.round(ratio * 100) / 100,
      samples: samples,
      impressions: impressions,
      tryons: tryons,
      applies: applies,
      undos: undos,
      skips: skips,
      applyRate: Math.round(applyRate * 1000) / 1000,
      undoRate: Math.round(undoRate * 1000) / 1000,
      skipRate: Math.round(skipRate * 1000) / 1000
    };
  }
  function success(pack) {
    var f = (pack && pack.feedback) || {};
    var tryons = num(f.tryons);
    var applies = num(f.applies);
    var undos = num(f.undos);
    if (!tryons) return 0;
    var applyRate = applies / tryons;
    var undoRate = applies ? undos / applies : 0;
    return Math.max(0, Math.min(1, applyRate - undoRate * 0.5));
  }
  function inferRole(pack) {
    var explicit = String(pack && pack.role || 'any');
    if (explicit !== 'any') return explicit;
    var chars = Number(pack && pack.textShape && pack.textShape.chars) || 0;
    if (!chars) return 'any';
    return chars <= 14 ? 'title' : (chars <= 36 ? 'subtitle' : 'body');
  }
  function features(pack, context) {
    var chars = Number(context && context.chars) || 0;
    var packChars = Number(pack && pack.textShape && pack.textShape.chars) || 0;
    var close = !!(chars && packChars &&
      Math.abs(chars - packChars) <= Math.max(3, chars * 0.3));
    return {
      favorite: !!(pack && pack.favorite),
      length: close,
      role: !!(context && context.role && inferRole(pack) === context.role),
      usage: (Number(pack && pack.usageCount) || 0) >= 2
    };
  }
  function weightProfile(packs, context) {
    var eligible = (packs || []).filter(function (p) {
      return p && !p.archived && num(p.feedback && p.feedback.tryons) >= 2;
    });
    var defaultWeights = { favorite: 1, length: 1, role: 1, usage: 1 };
    if (eligible.length < 6) {
      return { active: false, samples: eligible.length, weights: defaultWeights };
    }
    var names = ['favorite', 'length', 'role', 'usage'];
    var groups = {};
    names.forEach(function (name) { groups[name] = { yes: [], no: [] }; });
    eligible.forEach(function (pack) {
      var fs = features(pack, context);
      var reward = success(pack);
      names.forEach(function (name) {
        (fs[name] ? groups[name].yes : groups[name].no).push(reward);
      });
    });
    function avg(list) {
      return list.length ? list.reduce(function (a, b) { return a + b; }, 0) / list.length : null;
    }
    var weights = {};
    names.forEach(function (name) {
      var y = avg(groups[name].yes);
      var n = avg(groups[name].no);
      if (y == null || n == null) { weights[name] = 1; return; }
      weights[name] = Math.max(0.75, Math.min(1.4, 1 + (y - n) * 0.6));
    });
    return {
      active: true,
      samples: eligible.length,
      weights: weights
    };
  }

  var BASELINE_KEY = 'douyin_style_pack_policy_baseline_v1';
  function readBaseline() {
    try {
      var raw = w.localStorage && w.localStorage.getItem(BASELINE_KEY);
      var b = raw ? JSON.parse(raw) : null;
      if (!b || !isFinite(Number(b.samples))) return null;
      return b;
    } catch (e) { return null; }
  }
  function writeBaseline(stats) {
    var b = {
      samples: stats.samples,
      applyRate: stats.applyRate,
      undoRate: stats.undoRate,
      skipRate: stats.skipRate,
      updatedAt: Date.now()
    };
    try {
      if (typeof w.assertStylePackRestoreUnlocked === 'function') w.assertStylePackRestoreUnlocked();
      if (w.localStorage) w.localStorage.setItem(BASELINE_KEY, JSON.stringify(b));
    } catch (e) { /* 自动基线在恢复锁期间跳过写入 */ }
    return b;
  }
  function evaluate(packs) {
    var stats = analyze(packs);
    var baseline = readBaseline();
    var result = { level: 'healthy', reason: '', stats: stats, baseline: baseline, delta: null };
    if (!baseline) {
      if (stats.samples >= 20) result.baseline = writeBaseline(stats);
      return result;
    }
    var deltaSamples = stats.samples - Number(baseline.samples || 0);
    if (deltaSamples < 10) return result;
    var applyDelta = stats.applyRate - Number(baseline.applyRate || 0);
    var undoDelta = stats.undoRate - Number(baseline.undoRate || 0);
    result.delta = {
      samples: deltaSamples,
      applyRate: Math.round(applyDelta * 1000) / 1000,
      undoRate: Math.round(undoDelta * 1000) / 1000
    };
    if (applyDelta <= -0.15 || undoDelta >= 0.15) {
      result.level = 'degraded';
      result.reason = '较基线退化（应用率 ' + Math.round(applyDelta * 100) + '%，撤销率 +' + Math.round(undoDelta * 100) + '%）';
    } else if (applyDelta <= -0.08 || undoDelta >= 0.08) {
      result.level = 'watch';
      result.reason = '较基线走弱';
    }
    if (result.level === 'healthy' && deltaSamples >= 20) {
      result.baseline = writeBaseline(stats);
    }
    return result;
  }
  function health(packs) {
    var s = analyze(packs);
    var level = 'healthy';
    var reason = '';
    if (s.samples >= 30 && s.applyRate < 0.15 && s.undoRate > 0.4) {
      level = 'degraded';
      reason = '应用率过低且撤销率偏高';
    } else if (s.samples >= 20 && (s.applyRate < 0.25 || s.undoRate > 0.3)) {
      level = 'watch';
      reason = '效果偏弱，降低探索风险';
    }
    var ev = evaluate(packs);
    if (ev.level === 'degraded') {
      level = 'degraded';
      reason = ev.reason;
    } else if (ev.level === 'watch' && level === 'healthy') {
      level = 'watch';
      reason = ev.reason;
    }
    return {
      level: level,
      reason: reason,
      stats: s,
      baseline: ev.baseline,
      delta: ev.delta
    };
  }
  function candidateMix(total, packs, options) {
    options = options || {};
    var limit = Math.max(1, Math.min(10, Number(total) || 5));
    var guard = health(packs);
    var stats = guard.stats;
    if (stats.mode !== 'adaptive' || guard.level === 'degraded') {
      return {
        exploit: Math.min(3, limit),
        near: limit >= 5 ? 1 : (limit >= 4 ? 1 : 0),
        explore: Math.max(0, limit - Math.min(3, limit) - (limit >= 4 ? 1 : 0)),
        stats: stats,
        health: guard
      };
    }
    var ratio = stats.ratio;
    if (guard.level === 'watch') ratio = Math.min(ratio, 0.25);
    var explore = Math.max(1, Math.min(limit - 2, Math.round(limit * ratio)));
    var near = limit >= 4 ? 1 : 0;
    var exploit = Math.max(0, limit - near - explore);
    return { exploit: exploit, near: near, explore: explore, stats: stats, health: guard };
  }
  function summary(packs) {
    var guard = health(packs);
    var s = guard.stats;
    if (guard.level === 'degraded') {
      return '策略：保护中，回退默认探索（' + guard.reason + '）';
    }
    if (guard.level === 'watch') {
      return '策略：观察中，探索 ≤25%（' + guard.reason + '）';
    }
    if (s.mode !== 'adaptive') {
      return '策略：默认探索（样本 ' + s.samples + '）';
    }
    return '策略：自适应探索 ' + Math.round(s.ratio * 100) + '%（样本 ' + s.samples + '）';
  }

  w.StylePackPolicy = Object.freeze({
    MIN_SAMPLES: MIN_SAMPLES,
    BASELINE_KEY: BASELINE_KEY,
    analyze: analyze,
    evaluate: evaluate,
    health: health,
    candidateMix: candidateMix,
    weightProfile: weightProfile,
    success: success,
    summary: summary
  });
})(window);
