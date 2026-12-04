/* ============================================================
   style-pack-candidates.js — 风格包 5 候选排序（Phase 2B）
   纯逻辑：不碰 DOM、不改画布。UI 只调 rankCandidates()。
   评分输入：角色、字数形状、收藏、使用次数、最近使用、
             特效可用性、品牌色兼容性。
   ============================================================ */
(function (w) {
  'use strict';

  var DEFAULT_LIMIT = 5;
  var ROLE_LABELS = { title: '标题', subtitle: '副标题', body: '正文', caption: '注释', any: '通用' };

  function clone(v) {
    try { return JSON.parse(JSON.stringify(v)); } catch (e) { return null; }
  }
  function plainText(layer) {
    if (!layer) return '';
    try {
      if (w.StylePackStore && typeof w.StylePackStore.layerPlainText === 'function') {
        return w.StylePackStore.layerPlainText(layer);
      }
    } catch (e) { }
    return String(layer.content || '').replace(/<[^>]*>/g, '');
  }
  function inferRoleFromChars(chars) {
    var n = Number(chars) || 0;
    if (n > 0 && n <= 14) return 'title';
    if (n > 14 && n <= 36) return 'subtitle';
    if (n > 36) return 'body';
    return 'any';
  }
  function inferRole(layer) {
    var text = plainText(layer);
    var lines = text ? text.split(/\n/).length : 0;
    if (!text) return 'any';
    if (lines <= 1 && text.length <= 14) return 'title';
    if (text.length <= 36) return 'subtitle';
    return 'body';
  }
  function packRole(pack) {
    var explicit = pack && pack.role ? String(pack.role) : 'any';
    if (explicit && explicit !== 'any') return explicit;
    var chars = pack && pack.textShape && Number(pack.textShape.chars);
    return chars ? inferRoleFromChars(chars) : 'any';
  }
  function roleMatch(packRoleName, currentRoleName) {
    if (packRoleName === currentRoleName) return { score: 12, label: '角色匹配' };
    if (packRoleName === 'any' || currentRoleName === 'any') return { score: 2, label: '' };
    var pair = packRoleName + '|' + currentRoleName;
    var pairReverse = currentRoleName + '|' + packRoleName;
    var compatible = [
      'title|subtitle', 'subtitle|title',
      'subtitle|body', 'body|subtitle',
      'body|caption', 'caption|body'
    ];
    if (compatible.indexOf(pair) >= 0 || compatible.indexOf(pairReverse) >= 0) {
      return { score: 4, label: '角色相近' };
    }
    return { score: -8, label: '角色不匹配' };
  }
  function normalizeHex(v) {
    var s = String(v || '').trim().toUpperCase();
    if (/^#[0-9A-F]{3}$/.test(s)) return '#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3];
    return /^#[0-9A-F]{6}$/.test(s) ? s : '';
  }
  function packColors(pack) {
    var out = [];
    var s = pack && pack.style || {};
    var b = pack && pack.backdrop || {};
    [s.color, s.bgColor, b.color, b.markColor].forEach(function (v) {
      var h = normalizeHex(v);
      if (h && out.indexOf(h) < 0) out.push(h);
    });
    return out;
  }
  function brandInfo(options) {
    options = options || {};
    var colors = Array.isArray(options.brandColors) ? options.brandColors : null;
    var strict = !!options.strictColors;
    if (!colors) {
      try {
        if (w.BackdropBrand && typeof w.BackdropBrand.info === 'function') {
          var info = w.BackdropBrand.info();
          colors = (info && info.colors) || [];
        }
      } catch (e) { }
    }
    if (!colors || !colors.length) {
      try {
        if (w.BrandManager && typeof w.BrandManager.getActiveColors === 'function') {
          colors = w.BrandManager.getActiveColors() || [];
        }
      } catch (e) { }
    }
    if (typeof options.strictColors !== 'boolean') {
      try {
        strict = !!(w.BrandManager && w.BrandManager.isStrictColors && w.BrandManager.isStrictColors());
      } catch (e) { strict = false; }
    }
    return {
      colors: (colors || []).map(normalizeHex).filter(Boolean),
      strict: strict
    };
  }
  function effectStatus(pack) {
    var effects = (pack && pack.effects) || [];
    var missing = 0;
    effects.forEach(function (fx) {
      if (!fx || !fx.id) { missing++; return; }
      try {
        if (w.VisualRegistry && typeof w.VisualRegistry.getPreset === 'function') {
          if (!w.VisualRegistry.getPreset(fx.id)) missing++;
        }
      } catch (e) { missing++; }
    });
    return { total: effects.length, missing: missing };
  }
  function lengthSimilarity(pack, layer) {
    var current = plainText(layer).length;
    var packChars = Number(pack && pack.textShape && pack.textShape.chars) || 0;
    if (!current || !packChars) return 0;
    return Math.max(0, 1 - Math.abs(current - packChars) / Math.max(current, packChars, 1));
  }
  function recencyScore(pack, now) {
    var t = Number(pack && pack.lastUsedAt) || 0;
    if (!t) return 0;
    var days = Math.max(0, (now - t) / 86400000);
    if (days <= 7) return 6;
    if (days <= 30) return 3;
    return 0;
  }

  function scorePack(pack, layer, options) {
    options = options || {};
    var now = Number(options.now) || Date.now();
    var reasons = [];
    var warnings = [];
    var total = 40;
    var currentRole = inferRole(layer);
    var pr = packRole(pack);
    var role = roleMatch(pr, currentRole);
    var profile = options.weightProfile;
    var weights = (profile && profile.active && profile.weights) ? profile.weights : {};
    total += role.score * (weights.role || 1);
    if (role.label) reasons.push(role.label);

    var len = lengthSimilarity(pack, layer);
    total += len * 18 * (weights.length || 1);
    if (len >= 0.72) reasons.push('长度接近');

    if (pack && pack.favorite) {
      total += 14 * (weights.favorite || 1);
      reasons.push('收藏');
    }
    var usage = Math.max(0, Number(pack && pack.usageCount) || 0);
    if (usage) {
      total += Math.min(5, usage) * 2 * (weights.usage || 1);
      reasons.push('用过 ' + usage + ' 次');
    }
    if (profile && profile.active) reasons.push('权重学习');
    var recent = recencyScore(pack, now);
    total += recent;
    if (recent >= 6) reasons.push('最近用过');

    var fx = effectStatus(pack);
    if (fx.missing) {
      total -= Math.min(24, fx.missing * 8);
      warnings.push('缺 ' + fx.missing + ' 个特效');
    } else if (fx.total) {
      total += 3;
      reasons.push('特效可用');
    }

    var brand = brandInfo(options);
    var colors = packColors(pack);
    if (brand.colors.length) {
      var exact = colors.filter(function (c) { return brand.colors.indexOf(c) >= 0; });
      if (exact.length) {
        total += Math.min(3, exact.length) * 3;
        reasons.push('品牌色');
      }
      if (brand.strict && colors.some(function (c) { return brand.colors.indexOf(c) < 0; })) {
        total -= 12;
        warnings.push('含非品牌色');
      }
    }
    var evolution = null;
    try {
      if (w.StylePackEvolve && typeof w.StylePackEvolve.score === 'function') {
        evolution = w.StylePackEvolve.score(pack, {
          role: currentRole,
          chars: plainText(layer).length
        });
        total += Number(evolution.score) || 0;
        (evolution.reasons || []).forEach(function (r) {
          if (reasons.indexOf(r) < 0) reasons.push(r);
        });
        (evolution.warnings || []).forEach(function (r) {
          if (warnings.indexOf(r) < 0) warnings.push(r);
        });
      }
    } catch (e) { evolution = null; }
    if (!pack || !pack.style) {
      total -= 20;
      warnings.push('样式数据不完整');
    }
    return {
      pack: pack,
      score: Math.max(0, Math.round(total * 10) / 10),
      role: pr,
      currentRole: currentRole,
      lengthSimilarity: Math.round(len * 100) / 100,
      usageCount: usage,
      favorite: !!(pack && pack.favorite),
      missingEffects: fx.missing,
      evolution: evolution,
      weightProfile: profile || null,
      reasons: reasons,
      warnings: warnings
    };
  }

  function similarity(a, b) {
    if (!a || !b) return 0;
    var sa = a.style || {};
    var sb = b.style || {};
    var score = 0;
    var lenA = Number(a.textShape && a.textShape.chars) || 0;
    var lenB = Number(b.textShape && b.textShape.chars) || 0;
    if (lenA && lenB) score += 1 - Math.abs(lenA - lenB) / Math.max(lenA, lenB, 1);
    if (String(sa.fontFamily || '') === String(sb.fontFamily || '')) score += 1;
    if (normalizeHex(sa.color) && normalizeHex(sa.color) === normalizeHex(sb.color)) score += 1;
    var ea = ((a.effects || []).map(function (x) { return x && x.id; }).filter(Boolean)).sort().join('|');
    var eb = ((b.effects || []).map(function (x) { return x && x.id; }).filter(Boolean)).sort().join('|');
    if (ea && ea === eb) score += 2;
    if (a.categoryId && a.categoryId === b.categoryId) score += 0.5;
    return score;
  }

  function rankCandidates(layer, packs, options) {
    options = options || {};
    if (!layer || layer.type !== 'text') return [];
    var limit = Math.max(1, Math.min(10, Number(options.limit) || DEFAULT_LIMIT));
    var all = (packs || []).filter(function (p) { return p && p.id && !p.archived; });
    if (!all.length) return [];

    var excluded = Object.create(null);
    (options.excludeIds || []).forEach(function (id) { excluded[id] = true; });
    var fresh = all.filter(function (p) { return !excluded[p.id]; });
    // 有足够的新包时优先给新包；不够 5 个时允许回填旧包，避免候选区空掉。
    var pool = fresh.length >= limit ? fresh : all;

    var scoreOptions = options;
    try {
      if (w.StylePackPolicy && typeof w.StylePackPolicy.weightProfile === 'function') {
        var role = inferRole(layer);
        var chars = plainText(layer).length;
        scoreOptions = Object.assign({}, options, {
          weightProfile: w.StylePackPolicy.weightProfile(pool, { role: role, chars: chars })
        });
      }
    } catch (e) { scoreOptions = options; }
    var scored = pool.map(function (pack) { return scorePack(pack, layer, scoreOptions); });
    scored.sort(function (a, b) {
      if (b.score !== a.score) return b.score - a.score;
      return (Number(b.pack.createdAt) || 0) - (Number(a.pack.createdAt) || 0);
    });

    var chosen = [];
    var used = Object.create(null);
    function add(item, bucket) {
      if (!item || !item.pack || used[item.pack.id]) return false;
      used[item.pack.id] = true;
      chosen.push({
        pack: item.pack,
        score: item.score,
        bucket: bucket,
        bucketLabel: bucket === 'exploit' ? '匹配' : (bucket === 'near' ? '相近' : '探索'),
        reasons: item.reasons || [],
        warnings: item.warnings || [],
        role: item.role,
        currentRole: item.currentRole,
        usageCount: item.usageCount,
        favorite: item.favorite,
        missingEffects: item.missingEffects,
        evolution: item.evolution || null
      });
      return true;
    }
    function remaining() {
      return scored.filter(function (x) { return !used[x.pack.id]; });
    }

    var mix = { exploit: 3, near: 1, explore: 1 };
    try {
      if (w.StylePackPolicy && typeof w.StylePackPolicy.candidateMix === 'function') {
        mix = w.StylePackPolicy.candidateMix(limit, pool, options);
      }
    } catch (e) { }

    // exploit：当前最匹配的若干包，数量由策略决定。
    for (var i = 0; i < Math.min(mix.exploit, scored.length) && chosen.length < limit; i++) {
      add(scored[i], 'exploit');
    }

    // near：与第一名最相近、但尚未入选的包。
    var anchor = chosen[0] && chosen[0].pack;
    var left = remaining();
    if (mix.near > 0 && left.length && chosen.length < limit) {
      left.sort(function (a, b) {
        var sa = similarity(a.pack, anchor);
        var sb = similarity(b.pack, anchor);
        if (sb !== sa) return sb - sa;
        return b.score - a.score;
      });
      add(left[0], 'near');
    }

    // explore：优先没用过/用得少的包，带随机；数量由策略决定。
    for (var e = 0; e < mix.explore && chosen.length < limit; e++) {
      left = remaining();
      if (!left.length) break;
      left.sort(function (a, b) {
        var ua = Number(a.usageCount) || 0;
        var ub = Number(b.usageCount) || 0;
        if (ua !== ub) return ua - ub;
        return a.score - b.score;
      });
      var span = Math.min(left.length, 3);
      var rnd = typeof options.random === 'function' ? Number(options.random()) : Math.random();
      var idx = Math.max(0, Math.min(span - 1, Math.floor((isFinite(rnd) ? rnd : 0) * span)));
      add(left[idx], 'explore');
    }

    // 候选不足时按分数补齐，不重复。
    left = remaining();
    for (var j = 0; j < left.length && chosen.length < limit; j++) {
      add(left[j], 'explore');
    }
    return chosen;
  }

  w.StylePackCandidates = Object.freeze({
    DEFAULT_LIMIT: DEFAULT_LIMIT,
    inferRole: inferRole,
    inferRoleFromChars: inferRoleFromChars,
    packRole: packRole,
    scorePack: scorePack,
    rankCandidates: rankCandidates,
    similarity: similarity,
    ROLE_LABELS: ROLE_LABELS
  });
})(window);
