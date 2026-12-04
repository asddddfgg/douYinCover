/* ============================================================
   style-pack-ai.js — 风格包语义选包（Phase 4 基础）
   本地规则先给出可用结果；配置 DeepSeek Key 时可用 AI 复核。
   只选已有风格包，不生成新包。
   ============================================================ */
(function (w) {
  'use strict';

  var RULES = [
    { tag: '促销', words: ['促销', '限时', '优惠', '爆款', '福利', '折扣', '秒杀', '上新', '必买', '下单'] },
    { tag: '干货', words: ['干货', '教程', '方法', '步骤', '攻略', '指南', '技巧', '知识', '清单', '学习'] },
    { tag: '情绪', words: ['治愈', '温暖', '难过', '开心', '爱情', '故事', '情绪', '陪伴', '孤独', '晚安'] },
    { tag: '科技', words: ['AI', '科技', '数码', '效率', '工具', '未来', '数据', '智能', '系统', '产品'] },
    { tag: '高级', words: ['高级', '质感', '品牌', '极简', '黑金', '轻奢', '高端', '优雅', '设计'] },
    { tag: '可爱', words: ['可爱', '萌', '少女', '甜', '软萌', '治愈系', '元气', '小清新'] },
    { tag: '节日', words: ['节日', '新年', '春节', '中秋', '圣诞', '生日', '跨年', '国庆'] },
    { tag: '健康', words: ['健身', '减脂', '运动', '健康', '养生', '睡眠', '饮食', '瘦'] }
  ];
  var COLOR_TAGS = {
    '#FF0050': ['促销', '情绪'],
    '#FF2442': ['促销', '情绪'],
    '#F59E0B': ['促销', '节日'],
    '#FEF3C7': ['节日', '高级'],
    '#1D4ED8': ['科技', '高级'],
    '#0E7490': ['科技', '高级'],
    '#047857': ['健康', '高级'],
    '#7E22CE': ['情绪', '可爱'],
    '#111111': ['高级', '科技'],
    '#FFFFFF': ['高级']
  };

  function plainText(layer) {
    try {
      if (w.StylePackStore && typeof w.StylePackStore.layerPlainText === 'function') {
        return w.StylePackStore.layerPlainText(layer);
      }
    } catch (e) { }
    return String(layer && layer.content || '').replace(/<[^>]*>/g, '');
  }
  function detectTags(text) {
    var s = String(text || '');
    var counts = {};
    RULES.forEach(function (rule) {
      rule.words.forEach(function (word) {
        if (!word) return;
        var n = s.split(word).length - 1;
        if (n > 0) counts[rule.tag] = (counts[rule.tag] || 0) + n;
      });
    });
    return Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a]; });
  }
  function effectTags(pack) {
    var out = [];
    (pack && pack.effects || []).forEach(function (fx) {
      if (!fx || !fx.id) return;
      try {
        if (w.EffectSemantics && typeof w.EffectSemantics.getMeta === 'function') {
          var meta = w.EffectSemantics.getMeta(fx.id);
          if (meta && meta.semanticTags) out = out.concat(meta.semanticTags);
        }
      } catch (e) { }
      var id = String(fx.id).toLowerCase();
      if (/red|viral|fire|lightning/.test(id)) out.push('促销', '情绪');
      if (/tech|neon|glitch|cyber/.test(id)) out.push('科技');
      if (/gold|metal|luxury/.test(id)) out.push('高级');
      if (/candy|soft|dream/.test(id)) out.push('可爱');
    });
    return out;
  }
  function colorTags(pack) {
    var out = [];
    var style = pack && pack.style || {};
    [style.color, style.bgColor, pack && pack.backdrop && pack.backdrop.color,
      pack && pack.backdrop && pack.backdrop.markColor].forEach(function (c) {
      var key = String(c || '').toUpperCase();
      if (COLOR_TAGS[key]) out = out.concat(COLOR_TAGS[key]);
    });
    return out;
  }
  function packTags(pack) {
    var tags = detectTags((pack && pack.name) || '');
    tags = tags.concat(effectTags(pack), colorTags(pack));
    if (pack && pack.favorite) tags.push('收藏');
    return tags.filter(function (t, i, arr) { return arr.indexOf(t) === i; });
  }
  function overlap(a, b) {
    return a.filter(function (x) { return b.indexOf(x) >= 0; });
  }
  function baseItem(pack, layer, options) {
    var base = null;
    try {
      if (w.StylePackCandidates && typeof w.StylePackCandidates.scorePack === 'function') {
        base = w.StylePackCandidates.scorePack(pack, layer, options);
      }
    } catch (e) { }
    if (!base) {
      base = { score: 40, reasons: [], warnings: [], evolution: null, role: pack.role || 'any' };
    }
    return base;
  }
  function semanticItem(pack, layer, textTags, options) {
    var base = baseItem(pack, layer, options);
    var pt = packTags(pack);
    var hits = overlap(textTags, pt);
    var semantic = hits.length * 12;
    if (hits.length && textTags.length) semantic += 3;
    var reasons = (base.reasons || []).slice();
    if (hits.length) reasons.unshift('语义：' + hits.slice(0, 2).join('/'));
    return {
      pack: pack,
      score: Math.round((Number(base.score) || 0) + semantic),
      bucket: 'semantic',
      bucketLabel: '语义',
      reasons: reasons,
      warnings: (base.warnings || []).slice(),
      role: base.role,
      currentRole: base.currentRole,
      usageCount: base.usageCount,
      favorite: base.favorite,
      missingEffects: base.missingEffects,
      evolution: base.evolution,
      semanticTags: pt,
      semanticHits: hits
    };
  }
  function rankSemantic(packs, layer, options) {
    options = options || {};
    var limit = Math.max(1, Math.min(10, Number(options.limit) || 5));
    var textTags = detectTags(plainText(layer));
    var all = (packs || []).filter(function (p) { return p && p.id && !p.archived; });
    var scoreOptions = options;
    try {
      if (w.StylePackPolicy && typeof w.StylePackPolicy.weightProfile === 'function') {
        scoreOptions = Object.assign({}, options, {
          weightProfile: w.StylePackPolicy.weightProfile(all, {
            role: (w.StylePackCandidates && w.StylePackCandidates.inferRole)
              ? w.StylePackCandidates.inferRole(layer) : 'any',
            chars: plainText(layer).length
          })
        });
      }
    } catch (e) { scoreOptions = options; }
    var items = all.map(function (pack) { return semanticItem(pack, layer, textTags, scoreOptions); });
    items.sort(function (a, b) {
      if (b.score !== a.score) return b.score - a.score;
      return (Number(b.pack.createdAt) || 0) - (Number(a.pack.createdAt) || 0);
    });
    return items.slice(0, limit);
  }
  function buildPrompt(packs, layer) {
    var text = plainText(layer).slice(0, 800);
    var info = (packs || []).filter(function (p) { return p && p.id && !p.archived; })
      .slice(0, 30).map(function (p) {
        return {
          id: p.id,
          name: p.name,
          role: p.role || 'any',
          tags: packTags(p).slice(0, 6),
          color: p.style && p.style.color,
          font: p.style && p.style.fontFamily
        };
      });
    return {
      system: '你是封面风格包选择器。只根据正文语义和包标签，从给定包中选出最多 5 个最适合的 id。只返回 JSON：{"ids":["id1","id2"],"reasons":{"id1":"原因"}}。不要编造不存在的 id。',
      user: JSON.stringify({ text: text, packs: info })
    };
  }
  function parseSelection(content, candidates) {
    var raw = String(content || '').trim();
    raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    var start = raw.indexOf('{');
    var end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) return [];
    var obj;
    try { obj = JSON.parse(raw.slice(start, end + 1)); } catch (e) { return []; }
    var ids = Array.isArray(obj) ? obj : (obj.ids || obj.packs || obj.selected || []);
    if (!Array.isArray(ids)) return [];
    var valid = Object.create(null);
    (candidates || []).forEach(function (p) { valid[p.id] = true; });
    var out = [];
    ids.forEach(function (id) {
      id = String(id || '');
      if (valid[id] && out.indexOf(id) < 0) out.push(id);
    });
    return out;
  }
  function selectWithApi(packs, layer, options) {
    options = options || {};
    if (!w.AiSources || typeof w.AiSources.callApi !== 'function' || !w.AiSources.hasApiKey()) {
      return Promise.resolve({ ok: false, code: 'NO_KEY', reason: '未配置 AI API Key' });
    }
    var candidates = (packs || []).filter(function (p) { return p && p.id && !p.archived; });
    if (!candidates.length) return Promise.resolve({ ok: false, code: 'NO_PACK', reason: '没有可用风格包' });
    var prompt = buildPrompt(candidates, layer);
    return w.AiSources.callApi({
      messages: [
        { role: 'system', content: prompt.system },
        { role: 'user', content: prompt.user }
      ],
      temperature: 0.2,
      maxTokens: 600,
      timeoutMs: Number(options.timeoutMs) || 45000
    }).then(function (res) {
      if (!res || !res.ok) {
        return { ok: false, code: (res && res.code) || 'API_FAIL', reason: (res && res.reason) || 'AI 请求失败' };
      }
      var ids = parseSelection(res.content, candidates);
      if (!ids.length) return { ok: false, code: 'PARSE', reason: 'AI 未返回有效 id' };
      var byId = Object.create(null);
      candidates.forEach(function (p) { byId[p.id] = p; });
      var textTags = detectTags(plainText(layer));
      var scoreOptions = options;
      try {
        if (w.StylePackPolicy && typeof w.StylePackPolicy.weightProfile === 'function') {
          scoreOptions = Object.assign({}, options, {
            weightProfile: w.StylePackPolicy.weightProfile(candidates, {
              role: (w.StylePackCandidates && w.StylePackCandidates.inferRole)
                ? w.StylePackCandidates.inferRole(layer) : 'any',
              chars: plainText(layer).length
            })
          });
        }
      } catch (e) { scoreOptions = options; }
      var items = ids.map(function (id) {
        var item = semanticItem(byId[id], layer, textTags, scoreOptions);
        item.bucket = 'semantic';
        item.bucketLabel = 'AI';
        item.reasons.unshift('AI 选中');
        return item;
      });
      // AI 返回不足 5 个时用本地语义候选补齐。
      var local = rankSemantic(candidates, layer, { limit: 10 });
      local.forEach(function (item) {
        if (items.length < 5 && !items.some(function (x) { return x.pack.id === item.pack.id; })) items.push(item);
      });
      return { ok: true, source: 'api', items: items, usage: res.usage };
    });
  }

  w.StylePackAI = Object.freeze({
    RULES: RULES,
    detectTags: detectTags,
    packTags: packTags,
    rankSemantic: rankSemantic,
    buildPrompt: buildPrompt,
    parseSelection: parseSelection,
    selectWithApi: selectWithApi
  });
})(window);
