/* ============================================================
   backdrop-semantic.js — AI 底衬语义意图与本地素材匹配
   AI 只输出 backdropIntent；本模块只在本地读取语义注册表并解析真实素材。
   不向模型暴露候选 ID，不接受模型直接指定资源。
   ============================================================ */
(function (w) {
  'use strict';

  var PURPOSES = [
    'emphasize_conclusion', 'highlight_concept', 'frame_quote',
    'present_data', 'call_out_warning', 'support_theme',
    'organize_steps', 'separate_section', 'other'
  ];
  var TONES = [
    'professional', 'warm', 'playful', 'retro', 'minimal', 'editorial',
    'handmade', 'technology', 'natural', 'luxurious', 'energetic', 'calm'
  ];
  var LEVELS = ['low', 'medium', 'high'];
  var USE = ['none', 'optional', 'required'];
  var PURPOSE_WEIGHT = 24;
  var TAG_WEIGHT = 8;
  var TONE_WEIGHT = 5;
  var DENSITY = { low: 1, medium: 2, high: 3 };
  // 多样性重排（MMR）软权重：相关度始终为主，已用/雷同只做有限惩罚，
  // 保证「相关度接近时自动轮换；某款断层领先时仍可复用」，绝不牺牲语义匹配或放宽门禁。
  var USED_BACKDROP_PENALTY = 10;
  var DIVERSITY_SIMILARITY_WEIGHT = 8;

  function isObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }
  function optionalRange(value, min, max) {
    if (value === undefined || value === null || value === '') return null;
    var number = Number(value);
    return Number.isFinite(number) && number >= min && number <= max ? number : NaN;
  }
  function uniqueStrings(value, max, maxLength) {
    if (!Array.isArray(value)) return [];
    var out = [];
    value.forEach(function (item) {
      if (typeof item !== 'string') return;
      var text = item.trim().toLowerCase();
      if (!text || text.length > maxLength || !/^[a-z0-9][a-z0-9_-]*$/.test(text)) return;
      if (out.indexOf(text) < 0 && out.length < max) out.push(text);
    });
    return out;
  }
  function enumList(value, allowed, max) {
    if (!Array.isArray(value)) return [];
    var out = [];
    value.forEach(function (item) {
      if (allowed.indexOf(item) >= 0 && out.indexOf(item) < 0 && out.length < max) out.push(item);
    });
    return out;
  }
  function normalizeIntent(input) {
    var errors = [];
    if (!isObject(input)) {
      return { ok: false, errors: ['backdropIntent 必须是对象'], intent: null };
    }
    var allowedKeys = ['use', 'purpose', 'semanticTags', 'visualTone', 'decorationDensity', 'priority'];
    Object.keys(input).forEach(function (key) {
      if (allowedKeys.indexOf(key) < 0) errors.push('backdropIntent 含未注册字段：' + key);
    });
    var use = input.use === undefined ? 'optional' : input.use;
    if (USE.indexOf(use) < 0) errors.push('backdropIntent.use 必须为 none/optional/required');
    var purpose = input.purpose === undefined ? 'other' : input.purpose;
    if (PURPOSES.indexOf(purpose) < 0) errors.push('backdropIntent.purpose 未注册');
    var density = input.decorationDensity === undefined ? 'low' : input.decorationDensity;
    if (LEVELS.indexOf(density) < 0) errors.push('backdropIntent.decorationDensity 必须为 low/medium/high');
    var priority = input.priority === undefined ? 'low' : input.priority;
    if (LEVELS.indexOf(priority) < 0) errors.push('backdropIntent.priority 必须为 low/medium/high');
    if (input.semanticTags !== undefined && !Array.isArray(input.semanticTags)) errors.push('backdropIntent.semanticTags 必须为数组');
    if (input.visualTone !== undefined && !Array.isArray(input.visualTone)) errors.push('backdropIntent.visualTone 必须为数组');
    var rawTags = Array.isArray(input.semanticTags) ? input.semanticTags : [];
    if (rawTags.length > 8) errors.push('backdropIntent.semanticTags 最多 8 项');
    rawTags.forEach(function (tag) {
      if (typeof tag !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(tag.trim())) {
        errors.push('backdropIntent.semanticTags 含无效标签');
      }
    });
    var rawTones = Array.isArray(input.visualTone) ? input.visualTone : [];
    if (rawTones.length > 4) errors.push('backdropIntent.visualTone 最多 4 项');
    rawTones.forEach(function (tone) {
      if (TONES.indexOf(tone) < 0) errors.push('backdropIntent.visualTone 含未注册气质：' + tone);
    });
    if (errors.length) return { ok: false, errors: errors, intent: null };
    return {
      ok: true, errors: [],
      intent: {
        use: use,
        purpose: purpose,
        semanticTags: uniqueStrings(rawTags, 8, 32),
        visualTone: enumList(rawTones, TONES, 4),
        decorationDensity: density,
        priority: priority
      }
    };
  }

  function hasRequiredProfileShape(input) {
    if (!isObject(input)) return false;
    var arrays = ['purposes', 'semanticTags', 'contentTypes', 'audiences', 'visualTone'];
    if (!arrays.every(function (key) { return Array.isArray(input[key]); })) return false;
    // 对外不再要求 status；仅兼容历史档案中仍存在的 active/draft 值。
    if (input.status !== undefined && input.status !== 'active' && input.status !== 'draft') return false;
    if (input.semanticReady !== undefined && typeof input.semanticReady !== 'boolean') return false;
    if (!Number.isSafeInteger(input.profileVersion) || input.profileVersion < 1) return false;
    if (LEVELS.indexOf(input.decorationDensity) < 0) return false;

    var readability = input.readability;
    var compatibility = input.compatibility;
    var geometry = input.geometry;
    if (!isObject(readability) || !isObject(compatibility) || !isObject(geometry)) return false;
    if (typeof readability.allowsMultiLine !== 'boolean' || !Array.isArray(readability.backgroundModes)) return false;
    if (typeof geometry.allowsRotation !== 'boolean') return false;

    var compatibilityArrays = ['roles', 'blockedRoles', 'allowedEffectFamilies', 'blockedEffectFamilies', 'renderers', 'brandModes'];
    if (!compatibilityArrays.every(function (key) { return Array.isArray(compatibility[key]); })) return false;
    if (!compatibility.roles.length || !compatibility.renderers.length || !compatibility.brandModes.length) return false;

    var numericFields = [
      [readability, 'minFontSize', 8, 120],
      [readability, 'maxTextLength', 1, 500],
      [readability, 'minContrast', 1, 21],
      [geometry, 'minWidth', 1, 360],
      [geometry, 'maxWidth', 1, 360],
      [geometry, 'minHeight', 1, 640],
      [geometry, 'maxHeight', 1, 640],
      [geometry, 'maxAreaRatio', 0.01, 1],
      [input, 'renderCost', 0, 100]
    ];
    return numericFields.every(function (field) {
      var value = field[0][field[1]];
      return typeof value === 'number' && Number.isFinite(value) && value >= field[2] && value <= field[3];
    });
  }

  function normalizeStoredProfile(input) {
    if (!hasRequiredProfileShape(input)) return null;
    var purposes = enumList(input.purposes, PURPOSES, PURPOSES.length);
    var semanticTags = uniqueStrings(input.semanticTags, 32, 32);
    var contentTypes = uniqueStrings(input.contentTypes, 24, 32);
    var audiences = uniqueStrings(input.audiences, 24, 32);
    var visualTone = enumList(input.visualTone, TONES, TONES.length);
    var density = input.decorationDensity;
    var readability = isObject(input.readability) ? input.readability : {};
    var compatibility = isObject(input.compatibility) ? input.compatibility : {};
    var geometry = isObject(input.geometry) ? input.geometry : {};
    // 上传即 active：不再需要用户声明 status；默认就绪，只有显式 semanticReady=false
    // 或历史 draft 档案才作为「语义未补齐」占位档案，暂不参与 AI 匹配。
    var semanticReady = typeof input.semanticReady === 'boolean'
      ? input.semanticReady
      : (input.status === 'draft' ? false : true);
    var status = semanticReady ? 'active' : 'draft';
    var minFontSize = optionalRange(readability.minFontSize, 8, 120);
    var maxTextLength = optionalRange(readability.maxTextLength, 1, 500);
    var minContrast = optionalRange(readability.minContrast, 1, 21);
    var minWidth = optionalRange(geometry.minWidth, 1, 360);
    var maxWidth = optionalRange(geometry.maxWidth, 1, 360);
    var minHeight = optionalRange(geometry.minHeight, 1, 640);
    var maxHeight = optionalRange(geometry.maxHeight, 1, 640);
    var maxAreaRatio = optionalRange(geometry.maxAreaRatio, 0.01, 1);
    var renderCost = optionalRange(input.renderCost, 0, 100);
    if ([minFontSize, maxTextLength, minContrast, minWidth, maxWidth, minHeight, maxHeight, maxAreaRatio, renderCost].some(Number.isNaN)) return null;
    if ((minWidth !== null && maxWidth !== null && minWidth > maxWidth) ||
        (minHeight !== null && maxHeight !== null && minHeight > maxHeight)) return null;
    if (!Number.isSafeInteger(input.profileVersion) || input.profileVersion < 1) return null;
    if (!purposes.length && !semanticTags.length && !contentTypes.length && !visualTone.length) return null;
    return {
      status: status,
      semanticReady: semanticReady,
      profileVersion: input.profileVersion,
      purposes: purposes,
      semanticTags: semanticTags,
      contentTypes: contentTypes,
      audiences: audiences,
      visualTone: visualTone,
      decorationDensity: density,
      readability: {
        minFontSize: minFontSize,
        maxTextLength: maxTextLength,
        allowsMultiLine: readability.allowsMultiLine !== false,
        minContrast: minContrast,
        backgroundModes: uniqueStrings(readability.backgroundModes, 8, 24)
      },
      compatibility: {
        roles: uniqueStrings(compatibility.roles, 16, 32),
        blockedRoles: uniqueStrings(compatibility.blockedRoles, 16, 32),
        allowedEffectFamilies: uniqueStrings(compatibility.allowedEffectFamilies, 24, 32),
        blockedEffectFamilies: uniqueStrings(compatibility.blockedEffectFamilies, 24, 32),
        renderers: uniqueStrings(compatibility.renderers, 8, 24),
        brandModes: uniqueStrings(compatibility.brandModes, 4, 24)
      },
      geometry: {
        minWidth: minWidth,
        maxWidth: maxWidth,
        minHeight: minHeight,
        maxHeight: maxHeight,
        maxAreaRatio: maxAreaRatio,
        allowsRotation: geometry.allowsRotation !== false
      },
      renderCost: renderCost === null ? 1 : renderCost
    };
  }

  function normalizeProfile(input) {
    var profile = normalizeStoredProfile(input);
    return profile && profile.status === 'active' ? profile : null;
  }

  var LEGACY_VISUAL_CACHE = new Map();

  function hexToHsl(hex) {
    var value = String(hex || '').replace('#', '');
    if (value.length === 3) value = value.split('').map(function (part) { return part + part; }).join('');
    if (value.length !== 6) return null;
    var r = parseInt(value.slice(0, 2), 16) / 255;
    var g = parseInt(value.slice(2, 4), 16) / 255;
    var b = parseInt(value.slice(4, 6), 16) / 255;
    var max = Math.max(r, g, b), min = Math.min(r, g, b), h = 0, sat = 0;
    var light = (max + min) / 2;
    if (max !== min) {
      var delta = max - min;
      sat = light > 0.5 ? delta / (2 - max - min) : delta / (max + min);
      if (max === r) h = (g - b) / delta + (g < b ? 6 : 0);
      else if (max === g) h = (b - r) / delta + 2;
      else h = (r - g) / delta + 4;
      h *= 60;
    }
    return { hue: h, saturation: sat, lightness: light };
  }

  function classifyVisualTone(stats) {
    var tones = [];
    var hue = stats.hue;
    if (stats.saturation < 0.14) tones.push('minimal', 'editorial');
    else if (hue >= 65 && hue <= 170) tones.push('natural', 'calm');
    else if (hue >= 180 && hue <= 260) tones.push('technology', 'professional');
    else if (hue > 260 && hue < 330) tones.push('retro', 'luxurious');
    else tones.push('warm', 'energetic');
    if (stats.colorCount >= 24 && stats.saturation >= 0.35) tones.push('playful');
    if (stats.saturation < 0.3 && stats.colorCount < 12) tones.push('professional');
    return uniqueStrings(tones, 6, 24);
  }

  function inferCssVisualMetadata(asset) {
    var source = [asset && asset.css, asset && asset.before, asset && asset.after].filter(Boolean).join(' ');
    if (!source) return null;
    var hexMatches = source.match(/#[0-9a-f]{3}(?:[0-9a-f]{3})?(?:[0-9a-f]{2})?/ig) || [];
    var colors = hexMatches.map(hexToHsl).filter(Boolean);
    var hue = 0, saturation = 0, lightness = 0;
    if (colors.length) {
      colors.forEach(function (color) { hue += color.hue; saturation += color.saturation; lightness += color.lightness; });
      hue /= colors.length; saturation /= colors.length; lightness /= colors.length;
    }
    var complexity = (source.match(/border|box-shadow|text-shadow|linear-gradient|radial-gradient|clip-path|mask|filter|::before|::after/gi) || []).length;
    var density = complexity >= 7 ? 'high' : (complexity >= 3 ? 'medium' : 'low');
    var colorCount = new Set(hexMatches.map(function (value) { return value.toLowerCase(); })).size;
    return {
      source: 'inferred-from-css',
      confidence: 0.35,
      visualTone: colors.length ? classifyVisualTone({ hue: hue, saturation: saturation, lightness: lightness, colorCount: colorCount }) : [],
      decorationDensity: density,
      features: {
        colorCount: colorCount, cssComplexity: complexity,
        averageHue: hue, averageSaturation: saturation, averageLightness: lightness
      }
    };
  }

  function inferImageVisualMetadata(asset) {
    if (!asset || typeof asset.dataUrl !== 'string' || !/^data:image/i.test(asset.dataUrl) ||
        typeof w.Image !== 'function' || !w.document || typeof w.document.createElement !== 'function') {
      return Promise.resolve(null);
    }
    return new Promise(function (resolve) {
      var image = new w.Image();
      image.onload = function () {
        try {
          var canvas = w.document.createElement('canvas');
          canvas.width = 32; canvas.height = 32;
          var context = canvas.getContext('2d', { willReadFrequently: true });
          if (!context) return resolve(null);
          context.drawImage(image, 0, 0, 32, 32);
          var pixels = context.getImageData(0, 0, 32, 32).data;
          var alpha = 0, hueTotal = 0, saturationTotal = 0, lightTotal = 0, colorBins = new Set();
          var edgeChanges = 0, samples = 0;
          var luminance = [];
          for (var i = 0; i < pixels.length; i += 4) {
            var a = pixels[i + 3] / 255;
            alpha += a;
            var r = pixels[i] / 255, g = pixels[i + 1] / 255, b = pixels[i + 2] / 255;
            var max = Math.max(r, g, b), min = Math.min(r, g, b), delta = max - min;
            var h = 0, sat = max === 0 ? 0 : delta / max;
            if (delta) {
              if (max === r) h = ((g - b) / delta) % 6;
              else if (max === g) h = (b - r) / delta + 2;
              else h = (r - g) / delta + 4;
              h *= 60; if (h < 0) h += 360;
            }
            hueTotal += h; saturationTotal += sat; lightTotal += (max + min) / 2;
            colorBins.add((pixels[i] >> 4) + ':' + (pixels[i + 1] >> 4) + ':' + (pixels[i + 2] >> 4));
            luminance.push((0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2]) / 255);
            samples++;
          }
          for (var y = 0; y < 32; y++) {
            for (var x = 0; x < 32; x++) {
              var index = (y * 32 + x);
              if (x < 31 && Math.abs(luminance[index] - luminance[index + 1]) > 0.18) edgeChanges++;
              if (y < 31 && Math.abs(luminance[index] - luminance[index + 32]) > 0.18) edgeChanges++;
            }
          }
          var averageSaturation = saturationTotal / samples;
          var averageHue = hueTotal / samples;
          var averageLightness = lightTotal / samples;
          var edgeRatio = edgeChanges / (32 * 31 * 2);
          var density = edgeRatio > 0.22 || colorBins.size > 80 ? 'high' :
            (edgeRatio > 0.09 || colorBins.size > 28 ? 'medium' : 'low');
          var metadata = {
            source: 'inferred-from-image-pixels',
            confidence: 0.35,
            visualTone: alpha / samples < 0.02 ? [] : classifyVisualTone({
              hue: hueTotal / samples, saturation: averageSaturation,
              lightness: lightTotal / samples, colorCount: colorBins.size
            }),
            decorationDensity: density,
            features: {
              width: Number(image.naturalWidth) || Number(image.width) || 0,
              height: Number(image.naturalHeight) || Number(image.height) || 0,
              alphaCoverage: alpha / samples,
              edgeRatio: edgeRatio,
              colorCount: colorBins.size,
              averageSaturation: averageSaturation,
              averageHue: averageHue,
              averageLightness: averageLightness
            }
          };
          resolve(metadata);
        } catch (error) { resolve(null); }
      };
      image.onerror = function () { resolve(null); };
      image.src = asset.dataUrl;
    });
  }

  async function inferVisualMetadata(asset) {
    if (!asset) return null;
    var id = String(asset.id || '');
    var version = asset.kind === 'css' ? Number(asset.revision) || 1 : Number(asset.version) || 1;
    var key = id + '@' + version;
    if (LEGACY_VISUAL_CACHE.has(key)) return LEGACY_VISUAL_CACHE.get(key);
    var result = asset.kind === 'css'
      ? inferCssVisualMetadata(asset)
      : await inferImageVisualMetadata(asset);
    if (result) LEGACY_VISUAL_CACHE.set(key, result);
    return result;
  }

  function inferNameSemanticMetadata(candidate) {
    var name = String(candidate && candidate.name || '').toLowerCase();
    var rules = [
      { pattern: /教育|教学|学校|教师|老师|儿童|育人|\beducation\b|\bschool\b|\bteacher\b/i, tags: ['education'], purposes: ['support_theme'] },
      { pattern: /重点|关键|核心|概念|关键词|\bkey[-_ ]?point\b|\bhighlight\b|\bfocus\b/i, tags: ['key-point'], purposes: ['highlight_concept'] },
      { pattern: /环境|森林|生态|\benvironment\b|\bforest\b/i, tags: ['environment'], purposes: ['support_theme'] },
      { pattern: /引用|引语|名言|摘录|\bquote\b|\bquotation\b/i, tags: ['quotation'], purposes: ['frame_quote'] },
      { pattern: /警示|警告|风险|注意|\bwarning\b|\balert\b|\brisk\b/i, tags: ['warning', 'risk'], purposes: ['call_out_warning'] },
      { pattern: /数据|统计|指标|图表|\bdata\b|\bstatistics?\b|\bchart\b/i, tags: ['data', 'statistics'], purposes: ['present_data'] },
      { pattern: /结论|总结|收尾|\bconclusion\b|\bsummary\b|\bending\b/i, tags: ['conclusion', 'summary'], purposes: ['emphasize_conclusion'] },
      { pattern: /步骤|流程|清单|\bstep\b|\bprocess\b|\bchecklist\b/i, tags: ['process', 'steps'], purposes: ['organize_steps'] },
      { pattern: /章节|分隔|过渡|\bsection\b|\bdivider\b/i, tags: ['section-divider'], purposes: ['separate_section'] },
      { pattern: /主题|氛围|\btheme\b|\batmosphere\b/i, tags: ['theme'], purposes: ['support_theme'] }
    ];
    var purposes = [], semanticTags = [];
    rules.forEach(function (rule) {
      if (!rule.pattern.test(name)) return;
      rule.purposes.forEach(function (value) { if (purposes.indexOf(value) < 0) purposes.push(value); });
      rule.tags.forEach(function (value) { if (semanticTags.indexOf(value) < 0) semanticTags.push(value); });
    });
    return {
      source: 'inferred-from-name',
      purposes: purposes,
      semanticTags: semanticTags,
      confidence: semanticTags.length ? Math.min(0.78, 0.62 + Math.max(0, semanticTags.length - 1) * 0.04) : 0.25
    };
  }

  function inferCssSemanticMetadata(asset) {
    if (!asset || typeof asset.css !== 'string') {
      return { source: 'inferred-from-css-name', purposes: [], semanticTags: [], confidence: 0.25 };
    }
    // CSS 工坊只接受声明体，不接受选择器/规则块。旧 CSS 的可验证主题语义
    // 因此只能来自作者提供的素材名称；颜色、渐变、阴影和裁切属性只用于视觉特征分析。
    var metadata = inferNameSemanticMetadata({ name: asset.name || '' });
    return {
      source: 'inferred-from-css-name',
      purposes: metadata.purposes,
      semanticTags: metadata.semanticTags,
      confidence: metadata.semanticTags.length ? metadata.confidence : 0.25
    };
  }
  function inferLegacyProfile(candidate) {
    if (!candidate || !['image', 'mask', 'css'].includes(candidate.kind)) return null;
    if (candidate.semanticProfile &&
        (candidate.semanticProfile.semanticReady === false || candidate.semanticProfile.status === 'draft')) return null;
    // 仅从素材名称及 CSS 作者显式命名的选择器提取语义；视觉属性不反推主题。
    // 没有明确语义证据的旧素材仍只能作为低可信 optional 候选，不能满足 required。
    var nameSemantics = candidate.inferredNameSemantics || inferNameSemanticMetadata(candidate);
    return {
      status: 'active', semanticReady: true, profileVersion: 1,
      purposes: nameSemantics.purposes, semanticTags: nameSemantics.semanticTags, contentTypes: [], audiences: [],
      visualTone: enumList(candidate.inferredVisual && candidate.inferredVisual.visualTone, TONES, TONES.length),
      decorationDensity: candidate.inferredVisual && LEVELS.indexOf(candidate.inferredVisual.decorationDensity) >= 0
        ? candidate.inferredVisual.decorationDensity : 'medium',
      readability: { minFontSize: null, maxTextLength: null, allowsMultiLine: true, minContrast: null, backgroundModes: [] },
      compatibility: {
        roles: ['headline', 'subheadline', 'body', 'keyword', 'quote', 'data', 'warning', 'step', 'label'],
        blockedRoles: [], allowedEffectFamilies: [], blockedEffectFamilies: [],
        renderers: ['editor', 'chromium'], brandModes: ['balanced', 'strict']
      },
      // 旧素材没有可验证的固有图层尺寸；不能把 360×640 的编辑画布尺寸
      // 伪装成素材自身的宽高限制。几何兼容仅按真实目标面积比例判断。
      geometry: { minWidth: null, maxWidth: null, minHeight: null, maxHeight: null, maxAreaRatio: 1, allowsRotation: true },
      renderCost: candidate.kind === 'css' ? 2 : 1
    };
  }

  function countMatches(wanted, available) {
    var count = 0;
    (wanted || []).forEach(function (value) {
      if ((available || []).indexOf(value) >= 0) count++;
    });
    return count;
  }
  function reject(reason, code) {
    return { eligible: false, score: -Infinity, reasons: [reason], code: code };
  }
  function brandColorSignature(candidate) {
    var visual = candidate && candidate.inferredVisual;
    var features = visual && visual.features;
    if (features && Number.isFinite(Number(features.averageSaturation)) &&
        Number.isFinite(Number(features.averageHue))) {
      return {
        hue: Number(features.averageHue),
        saturation: Number(features.averageSaturation),
        lightness: Number.isFinite(Number(features.averageLightness)) ? Number(features.averageLightness) : 0.5
      };
    }
    if (candidate && candidate.kind === 'css') {
      var cssVisual = inferCssVisualMetadata({
        css: candidate.cssText || candidate.css,
        before: candidate.before,
        after: candidate.after
      });
      if (cssVisual && cssVisual.features && cssVisual.features.colorCount) {
        return {
          hue: cssVisual.features.averageHue,
          saturation: cssVisual.features.averageSaturation,
          lightness: cssVisual.features.averageLightness
        };
      }
    }
    return null;
  }
  // 判断底衬是否为「高装饰/高饱和」：用于与高冲击特效做本地表达手段互斥。
  // 档案明确声明高装饰密度，或视觉签名饱和度达到高饱和阈值，均视为高装饰底衬。
  function isHeavyBackdrop(candidate, profile) {
    if (profile && profile.decorationDensity === 'high') return true;
    var signature = brandColorSignature(candidate);
    return !!(signature && Number.isFinite(Number(signature.saturation)) && Number(signature.saturation) >= 0.62);
  }
  function hslToHex(h, s, l) {
    h = ((Number(h) % 360) + 360) % 360;
    s = Math.max(0, Math.min(1, Number(s)));
    l = Math.max(0, Math.min(1, Number(l)));
    var c = (1 - Math.abs(2 * l - 1)) * s;
    var x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    var m = l - c / 2;
    var r = 0, g = 0, b = 0;
    if (h < 60) { r = c; g = x; }
    else if (h < 120) { r = x; g = c; }
    else if (h < 180) { g = c; b = x; }
    else if (h < 240) { g = x; b = c; }
    else if (h < 300) { r = x; b = c; }
    else { r = c; b = x; }
    function chan(v) { return Math.max(0, Math.min(255, Math.round((v + m) * 255))); }
    function hex(v) { return chan(v).toString(16).padStart(2, '0'); }
    return ('#' + hex(r) + hex(g) + hex(b)).toUpperCase();
  }
  function relativeLuminance(hex) {
    var rgb = hexToRgbLocal(hex);
    if (!rgb) return null;
    return [rgb.r, rgb.g, rgb.b].map(function (v) {
      v /= 255;
      return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    }).reduce(function (a, v, i) { return a + v * [0.2126, 0.7152, 0.0722][i]; }, 0);
  }
  function hexToRgbLocal(hex) {
    var value = String(hex || '').trim().replace('#', '');
    if (value.length === 3) value = value.split('').map(function (part) { return part + part; }).join('');
    if (value.length !== 6 || !/^[0-9a-f]{6}$/i.test(value)) return null;
    var n = parseInt(value, 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
  }
  function contrastRatio(a, b) {
    var la = relativeLuminance(a), lb = relativeLuminance(b);
    if (la === null || lb === null) return NaN;
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  }
  function brandHueConflict(signature, palette) {
    if (signature.saturation < 0.45) return false;
    var colors = (palette || []).map(function (hex) { return hexToHsl(hex); }).filter(Boolean);
    var saturated = colors.filter(function (color) { return color.saturation >= 0.14; });
    if (!saturated.length) return false;
    return saturated.every(function (color) {
      var diff = Math.abs(signature.hue - color.hue) % 360;
      if (diff > 180) diff = 360 - diff;
      return diff >= 120;
    });
  }
  function brandColorDistance(signature, palette) {
    var colors = (palette || []).map(function (hex) { return hexToHsl(hex); }).filter(Boolean);
    if (!colors.length || !signature) return null;
    var nearest = Infinity;
    colors.forEach(function (color) {
      var hueDiff = Math.abs(signature.hue - color.hue) % 360;
      if (hueDiff > 180) hueDiff = 360 - hueDiff;
      hueDiff /= 180;
      var satDiff = Math.abs(signature.saturation - color.saturation);
      var lightDiff = Math.abs(signature.lightness - color.lightness);
      var distance = signature.saturation < 0.14
        ? (0.25 * hueDiff + 0.15 * satDiff + 0.60 * lightDiff)
        : (0.55 * hueDiff + 0.25 * satDiff + 0.20 * lightDiff);
      if (distance < nearest) nearest = distance;
    });
    return nearest;
  }
  // 底衬专用的宽松品牌合规判据：不要求逐色精确落在品牌色板，
  // 只要求「与文字对比度达标 + 与品牌色无明显色相冲突」，并放宽色距容差。
  // 只决定「选或不选」，绝不改写用户 CSS 声明或图片像素。
  var BACKDROP_MIN_CONTRAST = 2.5;
  var BACKDROP_MAX_DISTANCE = 0.72;
  function evaluateBackdropBrand(candidate, context) {
    context = context || {};
    var palette = (Array.isArray(context.brandPalette) ? context.brandPalette : [])
      .map(function (hex) { return String(hex || '').toUpperCase(); })
      .filter(function (hex) { return /^#[0-9A-F]{6}$/.test(hex); });
    if (!palette.length) return { ok: true, distance: null };
    var signature = brandColorSignature(candidate);
    if (!signature) return { ok: true, distance: null };
    // 1) 与文字对比度达标（仅当能取得文字色时检查，避免误杀）
    var textColor = typeof context.textColor === 'string' ? context.textColor.trim().toUpperCase() : '';
    if (/^#[0-9A-F]{6}$/.test(textColor)) {
      var backdropHex = hslToHex(signature.hue, signature.saturation, signature.lightness);
      var ratio = contrastRatio(backdropHex, textColor);
      if (Number.isFinite(ratio) && ratio < BACKDROP_MIN_CONTRAST) {
        return {
          ok: false, code: 'BACKDROP_TEXT_CONTRAST_LOW',
          reason: '严格色彩模式下底衬与文字对比度不足（' + ratio.toFixed(2) + ' < ' + BACKDROP_MIN_CONTRAST.toFixed(2) + '）；仅拒绝选型，不改写用户素材'
        };
      }
    }
    // 2) 无色相冲突（放宽色距容差，只拦截与所有品牌色都强冲突的高饱和主色）
    var distance = brandColorDistance(signature, palette);
    if (distance !== null && Number.isFinite(distance) && distance > BACKDROP_MAX_DISTANCE) {
      return {
        ok: false, code: 'BRAND_HUE_CONFLICT',
        reason: '严格色彩模式下底衬主色与品牌色板色相冲突（色距 ' + distance.toFixed(2) + ' > ' + BACKDROP_MAX_DISTANCE.toFixed(2) + '）；仅拒绝选型，不改写用户素材'
      };
    }
    if (brandHueConflict(signature, palette)) {
      return {
        ok: false, code: 'BRAND_HUE_CONFLICT',
        reason: '严格色彩模式下底衬高饱和主色与品牌色板色相冲突；仅拒绝选型，不改写用户素材'
      };
    }
    return { ok: true, distance: distance };
  }
  function checkBrandCompliance(candidate, profile, context, inferred) {
    var strict = context.brandMode === 'strict' || context.strictColors === true;
    if (!strict) return { ok: true, distance: null };
    if (!inferred && profile.compatibility.brandModes.length &&
        profile.compatibility.brandModes.indexOf('strict') < 0) {
      return { ok: false, code: 'BRAND_MODE_UNSUPPORTED', reason: '素材语义档案未声明支持严格色彩模式' };
    }
    return evaluateBackdropBrand(candidate, context);
  }
  function evaluate(candidate, intent, context) {
    context = context || {};
    if (!candidate) return reject('底衬素材不存在', 'ASSET_UNAVAILABLE');
    var storedProfile = candidate.semanticProfile;
    if (candidate.semanticProfileInvalid ||
        (storedProfile && !normalizeStoredProfile(storedProfile))) {
      return reject('素材已有语义档案但档案无效；不会将损坏档案伪装成未登记旧素材', 'PROFILE_INVALID');
    }
    var profile = normalizeProfile(storedProfile);
    // CSS 底衬的旧工坊默认几何模板把可用高度限制为 240px、面积限制为 35%。
    // 这组默认值不是素材固有尺寸；CSS 可随目标文字层缩放。仅迁移完整匹配旧模板指纹的档案，
    // 保留用户明确调整过的其他几何限制。
    if (profile && candidate.kind === 'css' &&
        profile.geometry.minWidth === 24 && profile.geometry.maxWidth === 340 &&
        profile.geometry.minHeight === 24 && profile.geometry.maxHeight === 240 &&
        profile.geometry.maxAreaRatio === 0.35 && profile.geometry.allowsRotation === false) {
      profile.geometry.maxHeight = 640;
      profile.geometry.maxAreaRatio = 1;
    }
    var inferred = false;
    if (!storedProfile) {
      profile = inferLegacyProfile(candidate);
      inferred = !!profile;
    }
    if (!profile) {
      if (storedProfile && normalizeStoredProfile(storedProfile)) {
        return reject('语义档案尚未补齐，暂不参与 AI 匹配', 'PROFILE_DRAFT');
      }
      return reject('素材缺少有效语义档案，且无法安全推断', 'PROFILE_UNAVAILABLE');
    }
    var compatibility = profile.compatibility;
    var role = String(context.role || '');
    var roleCandidates = [role].concat(uniqueStrings(context.roleCandidates, 12, 32));
    if (!inferred && compatibility.blockedRoles.length &&
        roleCandidates.every(function (candidateRole) { return compatibility.blockedRoles.indexOf(candidateRole) >= 0; })) {
      return reject('文字角色不兼容', 'ROLE_BLOCKED');
    }
    if (!inferred && compatibility.roles.length && !compatibility.roles.some(function (allowedRole) { return roleCandidates.indexOf(allowedRole) >= 0; })) {
      return reject('素材未声明支持该文字角色', 'ROLE_UNSUPPORTED');
    }
    if (!inferred && compatibility.allowedEffectFamilies.length && (context.effectFamilies || []).length &&
        !(context.effectFamilies || []).some(function (family) { return compatibility.allowedEffectFamilies.indexOf(family) >= 0; })) {
      return reject('当前文字特效不在素材允许范围内', 'EFFECT_NOT_ALLOWED');
    }
    if (!inferred && compatibility.blockedEffectFamilies.some(function (family) {
      return (context.effectFamilies || []).indexOf(family) >= 0;
    })) return reject('与当前文字特效冲突', 'EFFECT_CONFLICT');
    // 表达手段互斥闸（本地执行，不依赖模型自觉）：高冲击特效（intensity=high）
    // 不与高装饰/高饱和底衬叠加，避免视觉过载；仅拒绝选型，绝不改写用户素材或特效；
    // required 同样受此约束，不放宽。低档特效 + 素雅底衬仍可共存。
    if (String(context.effectIntensity || '').toLowerCase() === 'high' &&
        isHeavyBackdrop(candidate, profile)) {
      return reject('高冲击特效与高装饰/高饱和底衬叠加会造成视觉过载；仅拒绝选型，不改写用户素材', 'EFFECT_BACKDROP_CLASH');
    }
    if (compatibility.renderers.length && compatibility.renderers.indexOf(context.renderer || 'editor') < 0) {
      return reject('当前渲染器不受支持', 'RENDERER_UNSUPPORTED');
    }
    // 严格色彩/品牌一致性下启用合规闸：brandModes 与色相/饱和度/明度距离
    // 只决定「选或不选」合规素材，绝不改写用户上传图片像素或 CSS 渐变声明。
    var brand = checkBrandCompliance(candidate, profile, context, inferred);
    if (!brand.ok) return reject(brand.reason, brand.code);
    var read = profile.readability;
    var geo = profile.geometry;
    var width = Number(context.width) || 0;
    var height = Number(context.height) || 0;
    // CSS 底衬是按目标文字层缩放的自适应样式，没有图片/蒙版那样的固有像素尺寸。
    // 工坊几何模板中的宽度/高度/面积上限只是历史编辑约束，不得当作固定尺寸图片门禁
    // 误拒可缩放的 CSS 素材；旋转兼容、可读性、角色、特效与语义证据门禁仍严格生效。
    if (candidate.kind !== 'css') {
      if (width && ((geo.minWidth !== null && width < geo.minWidth) || (geo.maxWidth !== null && width > geo.maxWidth))) {
        return reject('图层宽度超出素材几何适配范围', 'GEOMETRY_WIDTH_UNSUPPORTED');
      }
      if (height && ((geo.minHeight !== null && height < geo.minHeight) || (geo.maxHeight !== null && height > geo.maxHeight))) {
        return reject('图层高度超出素材几何适配范围', 'GEOMETRY_HEIGHT_UNSUPPORTED');
      }
      if (geo.maxAreaRatio !== null && Number(context.canvasWidth) > 0 && Number(context.canvasHeight) > 0 &&
          width > 0 && height > 0 && (width * height) / (Number(context.canvasWidth) * Number(context.canvasHeight)) > geo.maxAreaRatio) {
        return reject('图层面积超过素材适配上限', 'GEOMETRY_AREA_UNSUPPORTED');
      }
    }
    if (Number(context.rotation) && geo.allowsRotation === false) {
      return reject('素材不支持旋转图层', 'GEOMETRY_ROTATION_UNSUPPORTED');
    }
    if (Number.isFinite(Number(context.renderBudget)) && profile.renderCost > Number(context.renderBudget)) {
      return reject('素材渲染成本超过当前预算', 'RENDER_BUDGET_EXCEEDED');
    }
    var text = String(context.text || '');
    var length = Array.from(text.replace(/\s/g, '')).length;
    if (read.maxTextLength !== null && length > read.maxTextLength) return reject('文字长度超过素材可读性范围', 'TEXT_TOO_LONG');
    if (read.allowsMultiLine === false && /\n/.test(text)) return reject('素材不支持多行文字', 'MULTILINE_UNSUPPORTED');
    if (read.minFontSize !== null && Number(context.fontSize) > 0 && Number(context.fontSize) < read.minFontSize) {
      return reject('字号低于素材可读性下限', 'FONT_TOO_SMALL');
    }
    if (read.minContrast !== null && Number.isFinite(Number(context.contrastRatio)) && Number(context.contrastRatio) < read.minContrast) {
      return reject('文字对比度低于素材要求', 'CONTRAST_TOO_LOW');
    }
    if (read.backgroundModes.length && (context.backgroundMode || context.backgroundTone)) {
      var toneModes = read.backgroundModes.filter(function (mode) { return mode === 'light' || mode === 'dark'; });
      var renderModes = read.backgroundModes.filter(function (mode) { return mode === 'solid' || mode === 'gradient' || mode === 'image'; });
      var backgroundCompatible = false;
      if (toneModes.length && context.backgroundTone) backgroundCompatible = toneModes.indexOf(context.backgroundTone) >= 0;
      if (!backgroundCompatible && renderModes.length && context.backgroundMode) backgroundCompatible = renderModes.indexOf(context.backgroundMode) >= 0;
      if (!backgroundCompatible) return reject('页面背景类型不兼容', 'BACKGROUND_UNSUPPORTED');
    }

    if (profile.contentTypes.length && context.contentType &&
        profile.contentTypes.indexOf(String(context.contentType).toLowerCase()) < 0) {
      return reject('素材不适合当前内容类型', 'CONTENT_TYPE_UNSUPPORTED');
    }
    if (profile.audiences.length && context.audience &&
        profile.audiences.indexOf(String(context.audience).toLowerCase()) < 0) {
      return reject('素材不适合当前目标受众', 'AUDIENCE_UNSUPPORTED');
    }
    if (inferred) {
      if (!candidate.inferredVisual) {
        return reject('旧素材无法读取足够的视觉特征，不能安全参与匹配', 'LEGACY_VISUAL_METADATA_UNAVAILABLE');
      }
      var inferredToneMatches = countMatches(intent.visualTone, profile.visualTone);
      var inferredTagMatches = countMatches(intent.semanticTags, profile.semanticTags);
      var inferredPurposeMatch = profile.purposes.indexOf(intent.purpose) >= 0;
      var nameSemantics = candidate.inferredNameSemantics || inferNameSemanticMetadata(candidate);
      var hasNameSemanticEvidence = inferredPurposeMatch || inferredTagMatches > 0;
      if (intent.use === 'required' &&
          (!hasNameSemanticEvidence || nameSemantics.confidence < 0.6)) {
        return reject('旧素材名称没有提供与当前意图相符的明确语义证据；required 需要语义标签/表达目的匹配', 'REQUIRED_SEMANTIC_EVIDENCE_UNAVAILABLE');
      }
      var inferredDensityDistance = Math.abs((DENSITY[intent.decorationDensity] || 1) - (DENSITY[profile.decorationDensity] || 2));
      var inferredToneConflict = (intent.visualTone || []).length > 0 && inferredToneMatches === 0;
      // 旧素材的视觉气质只是像素/CSS 统计推断，尤其透明蒙版可能没有可判定色相。
      // 低可信度的“未匹配/未知”不能作为硬排除条件；仍以可观察的装饰密度等证据参与排序。
      // 只有视觉气质无匹配且装饰密度跨越两个等级时，才认为缺乏最低限度的适配证据。
      if (inferredToneConflict && inferredDensityDistance >= 2) {
        return reject('旧素材缺少足够的视觉特征匹配证据', 'LEGACY_VISUAL_MISMATCH');
      }
      var inferredVisualScore = inferredToneMatches * 8 -
        (inferredToneConflict ? 4 : 0) + Math.max(0, 4 - inferredDensityDistance * 2);
      if (brand.distance !== null) {
        inferredVisualScore += Math.round((1 - brand.distance) * 3);
      }
      var inferredSemanticScore = (inferredPurposeMatch ? PURPOSE_WEIGHT : 0) + inferredTagMatches * TAG_WEIGHT;
      var inferredReasons = ['旧素材无人工语义档案：依据本地名称语义与可见视觉特征推断'];
      if (brand.distance !== null) inferredReasons.push('严格色彩模式品牌色距合规');
      if (inferredPurposeMatch) inferredReasons.push('名称表达目的匹配');
      if (inferredTagMatches) inferredReasons.push('名称语义标签匹配 ' + inferredTagMatches + ' 项');
      if (inferredToneMatches) inferredReasons.push('视觉气质匹配 ' + inferredToneMatches + ' 项');
      else inferredReasons.push('装饰密度匹配');
      return {
        eligible: true, score: -100 + inferredSemanticScore + inferredVisualScore - profile.renderCost,
        reasons: inferredReasons,
        profile: profile, profileSource: 'inferred',
        confidence: hasNameSemanticEvidence ? nameSemantics.confidence : (Number(candidate.inferredVisual.confidence) || 0.2)
      };
    }
    var score = 0;
    var reasons = [];
    if (profile.purposes.indexOf(intent.purpose) >= 0) {
      score += PURPOSE_WEIGHT;
      reasons.push('表达目的匹配');
    }
    var tagMatches = countMatches(intent.semanticTags, profile.semanticTags);
    score += tagMatches * TAG_WEIGHT;
    if (tagMatches) reasons.push('语义标签匹配 ' + tagMatches + ' 项');
    var toneMatches = countMatches(intent.visualTone, profile.visualTone);
    score += toneMatches * TONE_WEIGHT;
    if (toneMatches) reasons.push('视觉气质匹配 ' + toneMatches + ' 项');
    var contentTypeMatches = context.contentType
      ? (profile.contentTypes.indexOf(String(context.contentType).toLowerCase()) >= 0 ? 1 : 0)
      : countMatches(intent.semanticTags, profile.contentTypes);
    score += contentTypeMatches * 4;
    if (contentTypeMatches) reasons.push('内容类型匹配');
    var audienceMatches = context.audience
      ? (profile.audiences.indexOf(String(context.audience).toLowerCase()) >= 0 ? 1 : 0)
      : countMatches(intent.semanticTags, profile.audiences);
    score += audienceMatches * 3;
    if (audienceMatches) reasons.push('受众匹配');
    var densityDistance = Math.abs((DENSITY[intent.decorationDensity] || 1) - (DENSITY[profile.decorationDensity] || 2));
    score += Math.max(0, 4 - densityDistance * 2);
    score += Math.max(0, 3 - profile.renderCost);
    if (intent.priority === 'high') score += 2;
    if (intent.priority === 'medium') score += 1;
    if (brand.distance !== null) {
      score += Math.round((1 - brand.distance) * 3);
      reasons.push('严格色彩模式品牌色距合规');
    }
    if (profile.purposes.indexOf(intent.purpose) < 0 && tagMatches === 0 &&
        contentTypeMatches === 0 && audienceMatches === 0) {
      return reject('没有足够的语义匹配证据', 'SEMANTIC_MISMATCH');
    }
    return { eligible: true, score: score, reasons: reasons, profile: profile };
  }

  // 从候选（或其已用摘要）提取语义画像特征，用于计算「风格雷同度」。
  // 只用可观察的语义画像字段，不读取像素、不按 ID/文件名/路径做选择。
  function profileSignature(entry) {
    var candidate = entry && (entry.candidate || entry);
    var profile = normalizeProfile(candidate && candidate.semanticProfile) || {};
    var parts = [];
    (profile.purposes || []).forEach(function (x) { parts.push('p:' + x); });
    (profile.semanticTags || []).forEach(function (x) { parts.push('t:' + x); });
    (profile.visualTone || []).forEach(function (x) { parts.push('v:' + x); });
    parts.push('d:' + (profile.decorationDensity || 'low'));
    parts.push('k:' + (candidate && candidate.kind || 'image'));
    var seen = Object.create(null);
    var out = [];
    parts.forEach(function (item) {
      if (!seen[item] && out.length < 64) { seen[item] = 1; out.push(item); }
    });
    return out;
  }
  function jaccard(a, b) {
    if (!a.length || !b.length) return 0;
    var shared = 0;
    a.forEach(function (item) { if (b.indexOf(item) >= 0) shared++; });
    var union = a.length + b.length - shared;
    return union > 0 ? shared / union : 0;
  }
  // 确定性轮转哈希：相同 seed 与 id 恒定，不同上下文（页/层/意图）得到不同排序，
  // 让同分候选自然轮换，而不是永远钉死字典序第一。
  function rotationScore(seed, id) {
    var text = String(seed || '') + '|' + String(id || '');
    var hash = 2166136261;
    for (var i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
  }
  function select(intentInput, candidates, context) {
    var normalized = normalizeIntent(intentInput);
    if (!normalized.ok) return { ok: false, decision: 'none', errors: normalized.errors, reason: '意图契约无效' };
    var intent = normalized.intent;
    if (intent.use === 'none') return { ok: true, decision: 'none', reason: 'AI 明确判断无需底衬', candidates: [] };
    context = context || {};
    var entries = (Array.isArray(candidates) ? candidates : []).map(function (candidate) {
      var result = evaluate(candidate, intent, context);
      return { candidate: candidate, result: result };
    });
    var evaluated = entries.filter(function (entry) { return entry.result.eligible; });
    // 多样性重排（MMR）：整份方案已应用的底衬摘要来自 context.usedBackdropSignatures；
    // 同分确定性轮转种子来自 context.selectionKey（页/层/意图）。
    // 任一缺省时退化为原有「相关度→字典序」，保证旧契约兼容。
    var used = Array.isArray(context.usedBackdropSignatures) ? context.usedBackdropSignatures : [];
    var selectionKey = context.selectionKey;
    var hasDiversity = used.length > 0 || typeof selectionKey === 'string' && selectionKey.length > 0;
    var signatures = hasDiversity ? evaluated.map(profileSignature) : [];
    var maxSimilarityToUsed = hasDiversity ? evaluated.map(function (entry, idx) {
      var best = 0;
      for (var u = 0; u < used.length; u++) {
        var sim = jaccard(signatures[idx], used[u]);
        if (sim > best) best = sim;
      }
      return best;
    }) : [];
    var usedIds = hasDiversity ? (Array.isArray(context.usedBackdropIds) ? context.usedBackdropIds : []) : [];
    evaluated.forEach(function (entry, idx) {
      var id = String(entry.candidate && entry.candidate.id || '');
      var penalty = 0;
      if (usedIds.indexOf(id) >= 0) penalty += USED_BACKDROP_PENALTY;
      if (maxSimilarityToUsed[idx] > 0) penalty += maxSimilarityToUsed[idx] * DIVERSITY_SIMILARITY_WEIGHT;
      entry.mmrScore = entry.result.score - penalty;
      entry.rotation = rotationScore(selectionKey, id);
      if (hasDiversity) entry.signature = signatures[idx];
    });
    evaluated.sort(function (a, b) {
      if (hasDiversity) {
        if (b.mmrScore !== a.mmrScore) return b.mmrScore - a.mmrScore;
        return a.rotation - b.rotation;
      }
      if (b.result.score !== a.result.score) return b.result.score - a.result.score;
      var an = String(a.candidate && a.candidate.name || '');
      var bn = String(b.candidate && b.candidate.name || '');
      if (an !== bn) return an < bn ? -1 : 1;
      var ai = String(a.candidate && a.candidate.id || '');
      var bi = String(b.candidate && b.candidate.id || '');
      return ai < bi ? -1 : (ai > bi ? 1 : 0);
    });
    if (!evaluated.length) {
      var reason = intent.use === 'required'
        ? '该文字层要求使用底衬，但本地没有通过语义与兼容性验证的素材'
        : '本地没有足够匹配且兼容的底衬';
      var rejectionReasons = [];
      entries.forEach(function (entry) {
        var detail = entry.result && entry.result.reasons && entry.result.reasons[0];
        if (detail && rejectionReasons.indexOf(detail) < 0 && rejectionReasons.length < 3) rejectionReasons.push(detail);
      });
      if (rejectionReasons.length) reason += '；筛选原因：' + rejectionReasons.join('；');
      return {
        ok: intent.use !== 'required',
        decision: 'none',
        code: intent.use === 'required' ? 'REQUIRED_BACKDROP_UNAVAILABLE' : 'OPTIONAL_BACKDROP_UNMATCHED',
        unmatched: true,
        reason: reason,
        rejectionReasons: rejectionReasons,
        candidates: []
      };
    }
    var best = evaluated[0];
    return {
      ok: true, decision: 'use',
      candidate: best.candidate,
      score: best.result.score,
      reasons: best.result.reasons,
      profileSource: best.result.profileSource || 'confirmed',
      confidence: best.result.confidence === undefined ? 1 : best.result.confidence,
      signature: best.signature || null,
      alternatives: evaluated.slice(1, 4).map(function (entry) {
        return { id: entry.candidate.id, score: entry.result.score };
      })
    };
  }

  function toLocalReference(candidate) {
    var id = String(candidate && candidate.id || '');
    var match = /^image:(0|[1-9][0-9]*)$/.exec(id);
    if (match) {
      var customId = Number(match[1]);
      return Number.isSafeInteger(customId) ? { type: 'custom', customId: customId } : null;
    }
    match = /^css:(bcs-[a-z0-9-]{8,80})$/i.exec(id);
    return match ? { type: 'custom-css', customStyleId: match[1] } : null;
  }

  async function resolve(intent, context, candidateSnapshot) {
    var normalizedIntent = normalizeIntent(intent);
    if (!normalizedIntent.ok) {
      return { ok: false, decision: 'none', errors: normalizedIntent.errors, reason: '意图契约无效' };
    }
    if (normalizedIntent.intent.use === 'none') {
      return { ok: true, decision: 'none', reason: 'AI 明确判断无需底衬', candidates: [] };
    }
    if (!w.BackdropLibrary || typeof w.BackdropLibrary.getAllBackdropsMaster !== 'function' ||
        typeof w.BackdropLibrary.getBackdropById !== 'function') {
      return { ok: false, decision: 'none', errors: ['统一自定义底衬目录尚未就绪'] };
    }
    var candidates;
    if (Array.isArray(candidateSnapshot)) {
      candidates = candidateSnapshot;
    } else {
      try {
        candidates = await w.BackdropLibrary.getAllBackdropsMaster();
      } catch (error) {
        return { ok: false, decision: 'none', errors: ['读取本地底衬目录失败'] };
      }
    }
    // 对缺少有效语义档案的旧素材，在本地读取真实素材内容，提取视觉特征；不向 AI 暴露素材。
    var legacyCandidates = candidates.filter(function (candidate) {
      // 只对真正未登记的旧素材做视觉推断；草稿与损坏档案必须保持独立状态，
      // 不能被自动推断覆盖或伪装成未登记素材。
      return candidate && !candidate.semanticProfile && !candidate.semanticProfileInvalid;
    });
    for (var batchStart = 0; batchStart < legacyCandidates.length; batchStart += 4) {
      var batch = legacyCandidates.slice(batchStart, batchStart + 4);
      await Promise.all(batch.map(async function (legacy) {
        try {
          var assetForInference = await w.BackdropLibrary.getBackdropById(legacy.id);
          if (assetForInference) {
            legacy.inferredVisual = await inferVisualMetadata(assetForInference);
            if (legacy.kind === 'css') legacy.inferredNameSemantics = inferCssSemanticMetadata(assetForInference);
          }
        } catch (error) {
          legacy.inferredVisual = null;
        }
      }));
    }
    // 已登记语义档案的 CSS 底衬在统一目录快照中不含 css/before/after 声明载荷，
    // 严格色彩模式下必须在本地按需回读真实声明文本，才能提取视觉签名做品牌合规判定。
    // 仅附加到候选副本供本次选择，绝不改写用户持久化的 CSS 声明。
    var strictBrand = context && (context.brandMode === 'strict' || context.strictColors === true);
    if (strictBrand) {
      var cssCandidates = candidates.filter(function (candidate) {
        return candidate && candidate.kind === 'css';
      });
      for (var cssStart = 0; cssStart < cssCandidates.length; cssStart += 4) {
        var cssBatch = cssCandidates.slice(cssStart, cssStart + 4);
        await Promise.all(cssBatch.map(async function (cssItem) {
          try {
            var fullCss = await w.BackdropLibrary.getBackdropById(cssItem.id);
            if (fullCss) {
              cssItem.cssText = [fullCss.css, fullCss.before, fullCss.after]
                .filter(Boolean).join('\n');
            }
          } catch (error) {
            cssItem.cssText = '';
          }
        }));
      }
    }
    var selected = select(normalizedIntent.intent, candidates, context);
    if (!selected.ok || selected.decision === 'none') return selected;
    var id = selected.candidate && selected.candidate.id;
    try {
      var current = await w.BackdropLibrary.getBackdropById(id);
      if (!current || current.id !== id) {
        return { ok: normalizedIntent.intent.use !== 'required', decision: 'none', unmatched: true, code: 'ASSET_UNAVAILABLE', reason: '候选底衬在应用前已不可用' };
      }
      var beforeProfile = normalizeProfile(selected.candidate.semanticProfile);
      var currentProfile = normalizeProfile(current.semanticProfile);
      var selectedAssetVersion = selected.candidate.kind === 'css'
        ? Number(selected.candidate.revision) || 1
        : Number(selected.candidate.version) || 1;
      var currentAssetVersion = current.kind === 'css'
        ? Number(current.revision) || 1
        : Number(current.version) || 1;
      var profileStable = selected.profileSource === 'inferred'
        ? (!currentProfile && JSON.stringify(selected.candidate.semanticProfile || null) === JSON.stringify(current.semanticProfile || null))
        : (!!beforeProfile && !!currentProfile && beforeProfile.profileVersion === currentProfile.profileVersion);
      if (!profileStable || selectedAssetVersion !== currentAssetVersion) {
        return {
          ok: normalizedIntent.intent.use !== 'required',
          decision: 'none', unmatched: true, code: 'BACKDROP_CHANGED_DURING_RESOLUTION',
          reason: '候选底衬版本或语义档案已变化'
        };
      }
      var reference = toLocalReference(current);
      if (!reference) return { ok: false, decision: 'none', errors: ['本地底衬身份格式无效'] };
      return {
        ok: true, decision: 'use', id: id, reference: reference,
        candidateName: current.name, reason: selected.reasons.join('；'),
        profileSource: selected.profileSource || 'confirmed',
        confidence: selected.confidence === undefined ? 1 : selected.confidence,
        signature: selected.signature || null
      };
    } catch (error) {
      return { ok: normalizedIntent.intent.use !== 'required', decision: 'none', unmatched: true, code: 'ASSET_READ_FAILED', reason: '最终读取底衬失败，已安全降级为不使用' };
    }
  }

  w.BackdropSemantic = Object.freeze({
    VERSION: '1.0.0',
    PURPOSES: PURPOSES.slice(),
    TONES: TONES.slice(),
    normalizeIntent: normalizeIntent,
    normalizeProfile: normalizeProfile,
    normalizeStoredProfile: normalizeStoredProfile,
    inferLegacyProfile: inferLegacyProfile,
    inferNameSemanticMetadata: inferNameSemanticMetadata,
    inferCssSemanticMetadata: inferCssSemanticMetadata,
    inferVisualMetadata: inferVisualMetadata,
    inferCssVisualMetadata: inferCssVisualMetadata,
    brandColorDistance: brandColorDistance,
    evaluateBackdropBrand: evaluateBackdropBrand,
    evaluate: evaluate,
    select: select,
    toLocalReference: toLocalReference,
    resolve: resolve
  });
})(window);
