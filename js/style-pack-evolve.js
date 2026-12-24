/* ============================================================
   style-pack-evolve.js — 风格包反馈学习（Phase 3）
   不删除/改写用户的风格包，只根据真实反馈调整排序并自动归档低效包。
   事件：impression（曝光）、tryon（试穿）、apply（应用）、undo（撤销）、skip（跳过）
   ============================================================ */
(function (w) {
  'use strict';

  var EVENTS = ['tryon', 'apply', 'undo', 'skip', 'impression'];

  function num(v) {
    var n = Number(v);
    return isFinite(n) && n > 0 ? n : 0;
  }
  function normalize(pack) {
    var f = (pack && pack.feedback) || {};
    return {
      impressions: num(f.impressions),
      tryons: num(f.tryons),
      applies: num(f.applies),
      undos: num(f.undos),
      skips: num(f.skips),
      corrections: num(f.corrections),
      lastEventAt: Number(f.lastEventAt) || null
    };
  }
  function rate(a, b) {
    return b > 0 ? Math.max(0, Math.min(1, a / b)) : 0;
  }
  function lengthBucket(chars) {
    var n = Number(chars) || 0;
    if (!n) return 'none';
    if (n <= 14) return 'short';
    if (n <= 36) return 'medium';
    return 'long';
  }
  function contextKey(context) {
    if (!context) return '';
    var role = String(context.role || 'any');
    var bucket = context.bucket || lengthBucket(context.chars);
    return role + '|' + bucket;
  }
  function normalizeContexts(pack) {
    var src = pack && pack.feedbackContexts;
    var out = {};
    if (!src || typeof src !== 'object') return out;
    Object.keys(src).forEach(function (key) {
      var f = src[key];
      if (!f || typeof f !== 'object') return;
      out[key] = {
        impressions: num(f.impressions),
        tryons: num(f.tryons),
        applies: num(f.applies),
        undos: num(f.undos),
        skips: num(f.skips),
        corrections: num(f.corrections),
        lastEventAt: Number(f.lastEventAt) || null
      };
    });
    return out;
  }
  function scoreFeedback(f) {
    var tryRate = rate(f.tryons, f.impressions || f.tryons);
    var applyRate = rate(f.applies, f.tryons || f.applies);
    var undoRate = rate(f.undos, f.applies || 1);
    var skipRate = rate(f.skips, f.impressions || f.skips || 1);
    var correctionRate = rate(f.corrections, f.applies || 1);
    var confidence = Math.min(1, (f.tryons * 2 + f.applies * 3 + f.impressions) / 12);
    var raw = applyRate * 18 + tryRate * 5 - undoRate * 14 - skipRate * 5 - correctionRate * 10;
    if (f.applies >= 3 && applyRate >= 0.55) raw += 4;
    var reasons = [];
    var warnings = [];
    if (f.applies >= 2 && applyRate >= 0.6) reasons.push('高转化');
    if (f.tryons >= 3 && tryRate >= 0.35) reasons.push('常被试穿');
    if (f.undos >= 1 && undoRate >= 0.34) warnings.push('撤销偏多');
    if (f.skips >= 3 && skipRate >= 0.5) warnings.push('常被跳过');
    if (f.corrections >= 1 && correctionRate >= 0.25) warnings.push('应用后常修正');
    return {
      score: Math.round(raw * confidence * 10) / 10,
      confidence: Math.round(confidence * 100) / 100,
      applyRate: Math.round(applyRate * 100) / 100,
      tryRate: Math.round(tryRate * 100) / 100,
      undoRate: Math.round(undoRate * 100) / 100,
      correctionRate: Math.round(correctionRate * 100) / 100,
      tryons: f.tryons,
      applies: f.applies,
      undos: f.undos,
      skips: f.skips,
      corrections: f.corrections,
      reasons: reasons,
      warnings: warnings
    };
  }
  function score(pack, context) {
    var base = scoreFeedback(normalize(pack));
    var key = contextKey(context);
    if (!key) {
      base.contextKey = '';
      base.contextUsed = false;
      return base;
    }
    var contexts = normalizeContexts(pack);
    var ctx = contexts[key];
    if (!ctx) {
      base.contextKey = key;
      base.contextUsed = false;
      return base;
    }
    var ctxScore = scoreFeedback(ctx);
    var weight = Math.min(0.55, (ctx.impressions + ctx.tryons * 2 + ctx.applies * 3) / 20);
    if (weight <= 0) {
      base.contextKey = key;
      base.contextUsed = false;
      return base;
    }
    var reasons = base.reasons.slice();
    var warnings = base.warnings.slice();
    if (ctx.applies >= 2 && ctxScore.applyRate >= 0.6) reasons.push('当前场景高转化');
    if (ctx.undos >= 1 && ctxScore.undoRate >= 0.34) warnings.push('当前场景撤销偏多');
    if (ctx.corrections >= 1 && ctxScore.correctionRate >= 0.25) warnings.push('当前场景应用后常修正');
    var blended = base.score * (1 - weight) + ctxScore.score * weight;
    return Object.assign({}, base, {
      score: Math.round(blended * 10) / 10,
      contextKey: key,
      contextUsed: true,
      contextWeight: Math.round(weight * 100) / 100,
      contextScore: ctxScore.score,
      contextApplyRate: ctxScore.applyRate,
      contextTryons: ctx.tryons,
      contextApplies: ctx.applies,
      reasons: reasons,
      warnings: warnings
    });
  }
  function summary(pack) {
    var s = score(pack);
    if (!s.tryons && !s.applies) return '';
    var bits = [];
    if (s.applies) bits.push('转化 ' + Math.round(s.applyRate * 100) + '%');
    if (s.tryons) bits.push('试穿 ' + s.tryons);
    return bits.join(' · ');
  }
  function eventName(type) {
    type = String(type || '');
    return EVENTS.indexOf(type) >= 0 ? type : '';
  }

  var SETTINGS_KEY = 'douyin_style_pack_evolve_settings_v1';
  var AUTO_ARCHIVE = {
    minImpressions: 20,
    minTryons: 8,
    maxApplyRate: 0.25,
    minUndoRate: 0.4,
    minSkipRate: 0.55,
    minConfidence: 0.75
  };
  function clamp(v, min, max, fallback) {
    var n = Number(v);
    if (!isFinite(n)) n = fallback;
    return Math.max(min, Math.min(max, n));
  }
  function defaults() {
    return {
      enabled: true,
      minImpressions: AUTO_ARCHIVE.minImpressions,
      minTryons: AUTO_ARCHIVE.minTryons,
      maxApplyRate: AUTO_ARCHIVE.maxApplyRate,
      minUndoRate: AUTO_ARCHIVE.minUndoRate,
      minSkipRate: AUTO_ARCHIVE.minSkipRate,
      minConfidence: AUTO_ARCHIVE.minConfidence
    };
  }
  function getSettings() {
    var out = defaults();
    try {
      var raw = w.localStorage && w.localStorage.getItem(SETTINGS_KEY);
      var saved = raw ? JSON.parse(raw) : null;
      if (saved && typeof saved === 'object') {
        out.enabled = saved.enabled !== false;
        out.minImpressions = Math.round(clamp(saved.minImpressions, 1, 999, out.minImpressions));
        out.minTryons = Math.round(clamp(saved.minTryons, 1, 999, out.minTryons));
        out.maxApplyRate = clamp(saved.maxApplyRate, 0, 1, out.maxApplyRate);
        out.minUndoRate = clamp(saved.minUndoRate, 0, 1, out.minUndoRate);
        out.minSkipRate = clamp(saved.minSkipRate, 0, 1, out.minSkipRate);
        out.minConfidence = clamp(saved.minConfidence, 0, 1, out.minConfidence);
      }
    } catch (e) { }
    return out;
  }
  function saveSettings(patch) {
    if (typeof w.assertStylePackRestoreUnlocked === 'function') w.assertStylePackRestoreUnlocked();
    var next = Object.assign(getSettings(), patch || {});
    next.enabled = next.enabled !== false;
    next.minImpressions = Math.round(clamp(next.minImpressions, 1, 999, AUTO_ARCHIVE.minImpressions));
    next.minTryons = Math.round(clamp(next.minTryons, 1, 999, AUTO_ARCHIVE.minTryons));
    next.maxApplyRate = clamp(next.maxApplyRate, 0, 1, AUTO_ARCHIVE.maxApplyRate);
    next.minUndoRate = clamp(next.minUndoRate, 0, 1, AUTO_ARCHIVE.minUndoRate);
    next.minSkipRate = clamp(next.minSkipRate, 0, 1, AUTO_ARCHIVE.minSkipRate);
    next.minConfidence = clamp(next.minConfidence, 0, 1, AUTO_ARCHIVE.minConfidence);
    try { if (w.localStorage) w.localStorage.setItem(SETTINGS_KEY, JSON.stringify(next)); } catch (e) { }
    return next;
  }
  function resetSettings() {
    if (typeof w.assertStylePackRestoreUnlocked === 'function') w.assertStylePackRestoreUnlocked();
    try { if (w.localStorage) w.localStorage.removeItem(SETTINGS_KEY); } catch (e) { }
    return defaults();
  }
  function autoArchiveOptions() {
    var s = getSettings();
    return {
      enabled: s.enabled,
      minImpressions: s.minImpressions,
      minTryons: s.minTryons,
      maxApplyRate: s.maxApplyRate,
      minUndoRate: s.minUndoRate,
      minSkipRate: s.minSkipRate,
      minConfidence: s.minConfidence
    };
  }
  function stats(packs) {
    var all = (packs || []).filter(Boolean);
    var active = all.filter(function (p) { return !p.archived; });
    var archived = all.filter(function (p) { return p.archived; });
    var tryons = 0, applies = 0, undos = 0, skips = 0, corrections = 0, impressions = 0;
    all.forEach(function (p) {
      var f = normalize(p);
      impressions += f.impressions;
      tryons += f.tryons;
      applies += f.applies;
      undos += f.undos;
      skips += f.skips;
      corrections += f.corrections;
    });
    var top = active.map(function (p) {
      return { pack: p, score: score(p).score };
    }).sort(function (a, b) { return b.score - a.score; })[0] || null;
    return {
      total: all.length,
      active: active.length,
      archived: archived.length,
      impressions: impressions,
      tryons: tryons,
      applies: applies,
      undos: undos,
      skips: skips,
      corrections: corrections,
      applyRate: tryons ? Math.round(applies / tryons * 100) / 100 : 0,
      topName: top ? (top.pack.name || '未命名') : '',
      topScore: top ? top.score : 0
    };
  }
  function autoArchiveDecision(pack, options) {
    options = options || {};
    if (options.enabled === false) return null;
    if (!pack || pack.archived || pack.favorite || pack.autoArchiveOptOut) return null;
    var cfg = Object.assign({}, AUTO_ARCHIVE, options);
    var f = normalize(pack);
    var s = score(pack);
    if (f.impressions < cfg.minImpressions || f.tryons < cfg.minTryons) return null;
    if (s.confidence < cfg.minConfidence) return null;
    if (s.applyRate > cfg.maxApplyRate) return null;
    if (s.undoRate < cfg.minUndoRate && s.skipRate < cfg.minSkipRate) return null;
    return {
      archive: true,
      reason: '低转化（试穿 ' + f.tryons + ' · 应用率 ' + Math.round(s.applyRate * 100) + '%）',
      stats: s
    };
  }

  w.StylePackEvolve = Object.freeze({
    EVENTS: EVENTS,
    AUTO_ARCHIVE: AUTO_ARCHIVE,
    SETTINGS_KEY: SETTINGS_KEY,
    normalize: normalize,
    normalizeContexts: normalizeContexts,
    contextKey: contextKey,
    lengthBucket: lengthBucket,
    score: score,
    summary: summary,
    eventName: eventName,
    autoArchiveDecision: autoArchiveDecision,
    getSettings: getSettings,
    saveSettings: saveSettings,
    resetSettings: resetSettings,
    autoArchiveOptions: autoArchiveOptions,
    stats: stats
  });
})(window);
