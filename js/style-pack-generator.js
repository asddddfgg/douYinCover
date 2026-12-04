/* ============================================================
   style-pack-generator.js — 自动生成新风格包
   来源：当前候选 / 当前图层；生成结果直接进入风格包库。
   无 Key 本地生成；有 Key 优先 AI，失败回退本地。
   永远不保存正文。
   ============================================================ */
(function (w) {
  'use strict';

  var FALLBACK_COLORS = ['#FF0050', '#1D4ED8', '#047857', '#7E22CE', '#C2410C', '#111111'];
  var seq = 0;
  function clone(v) {
    try { return JSON.parse(JSON.stringify(v)); } catch (e) { return null; }
  }
  function uid() {
    seq = (seq + 1) % 1000;
    return 'stylepack-gen-' + Date.now().toString(36) + '-' + seq.toString(36);
  }
  function hex(v) {
    var s = String(v || '').trim().toUpperCase();
    if (/^#[0-9A-F]{3}$/.test(s)) return '#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3];
    return /^#[0-9A-F]{6}$/.test(s) ? s : '';
  }
  function palette() {
    var out = [];
    try {
      if (w.BrandManager && typeof w.BrandManager.getActiveColors === 'function') {
        out = w.BrandManager.getActiveColors() || [];
      }
    } catch (e) { }
    if (!out.length) out = FALLBACK_COLORS.slice();
    return out.map(hex).filter(Boolean);
  }
  function effectPool() {
    try {
      if (w.EffectStack && typeof w.EffectStack.listPresets === 'function') {
        return w.EffectStack.listPresets().map(function (x) { return x.id; }).filter(Boolean);
      }
    } catch (e) { }
    return [];
  }
  function basePack(source, label, generatedBy) {
    var p = clone(source);
    if (!p || !p.style) return null;
    delete p.content;
    p.id = uid();
    p.name = String((source.name || '自动生成') + ' · ' + label).slice(0, 60);
    p.createdAt = Date.now();
    p.updatedAt = Date.now();
    p.favorite = false;
    p.usageCount = 0;
    p.lastUsedAt = null;
    p.feedback = { impressions: 0, tryons: 0, applies: 0, undos: 0, skips: 0, corrections: 0, lastEventAt: null };
    p.feedbackContexts = {};
    p.archived = false;
    p.archiveReason = null;
    p.archivedAt = null;
    p.autoArchived = false;
    p.autoArchiveOptOut = false;
    p.sourcePackId = source.id || null;
    p.generatedBy = generatedBy || 'local';
    p.variantLabel = label;
    return p;
  }
  function fontSizeOf(pack) {
    var m = String(pack && pack.style && pack.style.fontSize || '').match(/^([\d.]+)/);
    return m ? parseFloat(m[1]) : 28;
  }
  function withFontScale(pack, scale) {
    var p = clone(pack);
    p.style.fontSize = Math.max(10, Math.min(160, Math.round(fontSizeOf(p) * scale))) + 'px';
    return p;
  }
  function withColor(pack, color) {
    var p = clone(pack);
    p.style.color = hex(color) || p.style.color;
    if (p.backdrop && p.backdrop.type === 'mark') p.backdrop.markColor = p.style.color;
    return p;
  }
  function withEffect(pack, effectId) {
    var p = clone(pack);
    if (!effectId) return p;
    var list = (p.effects || []).slice();
    if (!list.some(function (x) { return x && x.id === effectId; })) {
      list.push({ id: effectId, params: {} });
    }
    p.effects = list.slice(0, 3);
    return p;
  }
  function localVariants(source) {
    var colors = palette();
    var srcColor = hex(source && source.style && source.style.color);
    var picked = colors.filter(function (c) { return c !== srcColor; })[0] || colors[0] || '#111111';
    var pool = effectPool();
    var used = (source.effects || []).map(function (x) { return x && x.id; }).filter(Boolean);
    var effectId = pool.filter(function (id) { return used.indexOf(id) < 0; })[0] || '';
    var out = [];
    var a = basePack(source, '自动大字', 'local');
    if (a) out.push(withFontScale(a, 1.14));
    var b = basePack(source, '自动换色', 'local');
    if (b) out.push(withColor(b, picked));
    var c = basePack(source, effectId ? '自动加特效' : '自动轻量', 'local');
    if (c) out.push(effectId ? withEffect(c, effectId) : withFontScale(c, 0.88));
    return out.filter(Boolean);
  }
  function parseAI(content) {
    var raw = String(content || '').trim();
    raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    var start = raw.indexOf('{');
    var end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) return [];
    var obj;
    try { obj = JSON.parse(raw.slice(start, end + 1)); } catch (e) { return []; }
    return obj && Array.isArray(obj.variants) ? obj.variants : [];
  }
  function buildPrompt(source) {
    return {
      system: '你是封面风格包生成器。基于给定风格包生成最多 3 个变体参数。只返回 JSON：{"variants":[{"name":"名称","fontScale":1.1,"color":"#RRGGBB","addEffectId":"特效id"}]}。不要返回正文，不要编造不可用特效。',
      user: JSON.stringify({
        source: {
          name: source && source.name,
          style: source && source.style,
          effects: (source && source.effects || []).map(function (x) { return x && x.id; }),
          backdrop: source && source.backdrop,
          role: source && source.role
        },
        brandColors: palette(),
        effectPool: effectPool().slice(0, 20)
      })
    };
  }
  function applyOverride(source, ov, index) {
    var label = String((ov && ov.name) || ('AI生成' + (index + 1))).slice(0, 40);
    var p = basePack(source, label, 'ai');
    if (!p) return null;
    var scale = Number(ov && ov.fontScale);
    if (isFinite(scale) && scale >= 0.7 && scale <= 1.5) p = withFontScale(p, scale);
    var color = hex(ov && ov.color);
    if (color) p = withColor(p, color);
    var fx = String(ov && ov.addEffectId || '');
    if (fx && effectPool().indexOf(fx) >= 0) p = withEffect(p, fx);
    return p;
  }
  function generateWithAI(source, options) {
    if (!w.AiSources || typeof w.AiSources.callApi !== 'function' || !w.AiSources.hasApiKey()) {
      return Promise.resolve({ ok: false, code: 'NO_KEY', reason: '未配置 AI API Key' });
    }
    var prompt = buildPrompt(source);
    return w.AiSources.callApi({
      messages: [
        { role: 'system', content: prompt.system },
        { role: 'user', content: prompt.user }
      ],
      temperature: 0.5,
      maxTokens: 700,
      timeoutMs: Number(options && options.timeoutMs) || 45000
    }).then(function (res) {
      if (!res || !res.ok) return { ok: false, code: (res && res.code) || 'API_FAIL', reason: (res && res.reason) || 'AI 生成失败' };
      var list = parseAI(res.content);
      var variants = list.slice(0, 3).map(function (ov, i) { return applyOverride(source, ov, i); }).filter(Boolean);
      if (!variants.length) return { ok: false, code: 'PARSE', reason: 'AI 未返回有效变体' };
      return { ok: true, source: 'api', variants: variants, usage: res.usage };
    });
  }
  function generate(source, options) {
    if (!source || !source.style) return Promise.resolve({ ok: false, reason: '风格包无效' });
    options = options || {};
    if (options.useAI && w.AiSources && w.AiSources.hasApiKey && w.AiSources.hasApiKey()) {
      return generateWithAI(source, options).then(function (r) {
        if (r.ok) return r;
        return { ok: true, source: 'local-fallback', variants: localVariants(source), fallbackReason: r.reason };
      });
    }
    return Promise.resolve({ ok: true, source: 'local', variants: localVariants(source) });
  }

  w.StylePackGenerator = Object.freeze({
    generate: generate,
    generateWithAI: generateWithAI,
    localVariants: localVariants,
    buildPrompt: buildPrompt,
    parseAI: parseAI
  });
})(window);
