'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(__dirname + '/../js/backdrop-semantic.js', 'utf8');

const sandbox = { window: {}, Array, Number, String, Object, Math, RegExp, Promise, Map, Set, Error, JSON };
vm.runInNewContext(source, sandbox, { filename: 'backdrop-semantic.js' });
const semantic = sandbox.window.BackdropSemantic;

function profile(overrides) {
  const base = {
    status: 'active',
    profileVersion: 1,
    purposes: ['emphasize_conclusion'],
    semanticTags: ['education', 'key-point'],
    contentTypes: ['opinion', 'knowledge'],
    audiences: ['general', 'educator'],
    visualTone: ['professional', 'warm'],
    decorationDensity: 'low',
    readability: { minFontSize: 16, maxTextLength: 40, allowsMultiLine: true, minContrast: 4.5, backgroundModes: [] },
    compatibility: { roles: ['headline', 'body', 'keyword'], blockedRoles: [], allowedEffectFamilies: [], blockedEffectFamilies: [], renderers: ['editor'], brandModes: ['balanced', 'strict'] },
    geometry: { minWidth: 1, maxWidth: 360, minHeight: 1, maxHeight: 640, maxAreaRatio: 1, allowsRotation: true },
    renderCost: 1
  };
  const merged = Object.assign({}, base, overrides || {});
  ['readability', 'compatibility', 'geometry'].forEach(key => {
    merged[key] = Object.assign({}, base[key], overrides && overrides[key] || {});
  });
  return merged;
}
function candidate(id, overrides) {
  return Object.assign({ id, name: id, kind: id.indexOf('css:') === 0 ? 'css' : 'image', version: 1, semanticProfile: profile() }, overrides || {});
}

(async () => {
  const valid = semantic.normalizeIntent({
    use: 'optional', purpose: 'emphasize_conclusion',
    semanticTags: ['education', 'key-point'],
    visualTone: ['professional', 'warm'],
    decorationDensity: 'low', priority: 'high'
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.intent.semanticTags.length, 2);
  assert.equal(semantic.inferNameSemanticMetadata({ name: '自然撕边牛皮纸' }).semanticTags.length, 0,
    'a visual adjective such as natural must not be misclassified as environmental subject semantics');
  const englishNameHints = semantic.inferNameSemanticMetadata({ name: 'Education Key Point Card' });
  assert.ok(englishNameHints.semanticTags.includes('education'));
  assert.ok(englishNameHints.semanticTags.includes('key-point'),
    'English semantic tokens must be recognized without treating partial words as tags');
  assert.equal(semantic.normalizeIntent({ use: 'optional', customId: 42 }).ok, false, 'direct asset identity must not enter intent');
  assert.equal(semantic.normalizeIntent({ use: 'optional', purpose: 'made-up-purpose' }).ok, false);
  assert.equal(semantic.normalizeIntent({ use: 'optional', semanticTags: Array(9).fill('tag') }).ok, false);
  const cssVisual = semantic.inferCssVisualMetadata({
    kind: 'css', css: 'background:linear-gradient(90deg,#f2b36d,#9b5b2a); border:2px solid #7b4a2b; box-shadow:0 2px 8px #222'
  });
  assert.equal(cssVisual.source, 'inferred-from-css');
  assert.ok(cssVisual.visualTone.includes('warm'));
  assert.equal(cssVisual.decorationDensity, 'medium');
  assert.equal(cssVisual.confidence, 0.35);
  const cssSemanticHints = semantic.inferCssSemanticMetadata({
    name: '教育重点卡片',
    css: 'background:linear-gradient(90deg,#f2b36d,#9b5b2a);border:2px solid #7b4a2b'
  });
  assert.ok(cssSemanticHints.semanticTags.includes('education'),
    'legacy CSS names must provide semantic evidence through the real declaration-only workshop format');
  assert.ok(cssSemanticHints.semanticTags.includes('key-point'));
  assert.equal(cssSemanticHints.source, 'inferred-from-css-name');
  sandbox.window.Image = class FakeImage {
    constructor() { this.naturalWidth = 640; this.naturalHeight = 480; }
    set src(value) { this.onload(); }
  };
  sandbox.window.document = {
    createElement() {
      return {
        width: 0, height: 0,
        getContext() {
          return {
            drawImage() {},
            getImageData() {
              const data = new Uint8ClampedArray(32 * 32 * 4);
              for (let i = 0; i < data.length; i += 4) {
                data[i] = 242; data[i + 1] = 179; data[i + 2] = 109; data[i + 3] = 255;
              }
              return { data };
            }
          };
        }
      };
    }
  };
  const imageVisual = await semantic.inferVisualMetadata({
    id: 'image:visual-test', kind: 'image', version: 1,
    dataUrl: 'data:image/png;base64,synthetic'
  });
  assert.equal(imageVisual.source, 'inferred-from-image-pixels');
  assert.equal(imageVisual.features.width, 640);
  assert.ok(imageVisual.visualTone.includes('warm'));
  assert.equal(imageVisual.decorationDensity, 'low');
  assert.equal(semantic.normalizeStoredProfile(profile({ geometry: { maxWidth: 999 } })), null, 'out-of-range geometry must be rejected');
  const incompleteProfile = profile();
  delete incompleteProfile.compatibility.roles;
  assert.equal(semantic.normalizeStoredProfile(incompleteProfile), null, 'missing role compatibility must not become an unrestricted wildcard');
  const incompleteGeometry = profile();
  delete incompleteGeometry.geometry.maxAreaRatio;
  assert.equal(semantic.normalizeStoredProfile(incompleteGeometry), null, 'missing geometry limits must not silently become unrestricted');
  const wildcardRoles = profile();
  wildcardRoles.compatibility.roles = [];
  assert.equal(semantic.normalizeStoredProfile(wildcardRoles), null, 'empty role allowlists must not silently match every text role');
  const noRenderer = profile();
  noRenderer.compatibility.renderers = [];
  assert.equal(semantic.normalizeStoredProfile(noRenderer), null, 'semantic profiles must declare supported renderers');
  assert.equal(semantic.normalizeStoredProfile(profile({ readability: { minFontSize: 16, maxTextLength: 40, allowsMultiLine: true, minContrast: 30 } })), null, 'out-of-range contrast must be rejected');

  const image = candidate('image:7');
  const css = candidate('css:bcs-12345678', {
    name: 'CSS quote frame',
    semanticProfile: profile({ purposes: ['frame_quote'], semanticTags: ['quote'], visualTone: ['editorial'] })
  });
  const selected = semantic.select(valid.intent, [css, image], { role: 'headline', text: '关键结论', fontSize: 42, renderer: 'editor', brandMode: 'balanced' });
  assert.equal(selected.ok, true);
  assert.equal(selected.decision, 'use');
  assert.equal(selected.candidate.id, 'image:7', 'purpose and semantic tags should win over inventory order');
  
  const balancedOnlyCandidate = candidate('image:71', {
    brandSafe: false,
    semanticProfile: profile({ compatibility: { brandModes: ['balanced'] } })
  });
  const strictBrandModeResult = semantic.evaluate(balancedOnlyCandidate, valid.intent, {
    role: 'body', text: '重要内容', fontSize: 24, brandMode: 'strict'
  });
  assert.equal(strictBrandModeResult.eligible, false,
    'strict color mode must reject assets whose semantic profile does not declare strict support');
  assert.equal(strictBrandModeResult.code, 'BRAND_MODE_UNSUPPORTED');
  assert.equal(semantic.evaluate(balancedOnlyCandidate, valid.intent, {
    role: 'body', text: '重要内容', fontSize: 24, brandMode: 'balanced'
  }).eligible, true, 'balanced mode must still allow balanced-only assets');

  // Relaxed backdrop-only brand gate: strict color mode requires text contrast and
  // no strong hue conflict (raised distance tolerance), never rewriting user CSS.
  const brandPalette = ['#263B32', '#F5F1E8'];
  assert.ok(
    semantic.brandColorDistance({ hue: 210, saturation: 0.9, lightness: 0.5 }, brandPalette) >
    semantic.brandColorDistance({ hue: 152, saturation: 0.21, lightness: 0.19 }, brandPalette),
    'brand distance must rank off-brand vivid colors farther than brand-matched colors'
  );
  const colorfulCssText = 'background:linear-gradient(90deg,#1E90FF,#7B2CBF);border:2px solid #1E90FF';
  const colorfulLegacyCss = {
    id: 'css:bcs-colorful-0001', name: '教育重点卡片', kind: 'css', revision: 1,
    css: colorfulCssText
  };
  colorfulLegacyCss.inferredVisual = semantic.inferCssVisualMetadata(colorfulLegacyCss);
  const strictColorful = semantic.evaluate(colorfulLegacyCss, valid.intent, {
    role: 'body', text: '重要内容', fontSize: 24, brandMode: 'strict', brandPalette
  });
  assert.equal(strictColorful.eligible, true,
    'relaxed backdrop gate must allow colorful CSS that has no strong hue/contrast conflict under strict mode');
  assert.equal(semantic.evaluate(colorfulLegacyCss, valid.intent, {
    role: 'body', text: '重要内容', fontSize: 24, brandMode: 'balanced', brandPalette
  }).eligible, true, 'balanced mode must still allow colorful backdrops');
  const brandAlignedCssText = 'background:#263B32;border:2px solid #F5F1E8';
  const brandAlignedCss = candidate('css:bcs-brand-0001', {
    name: '品牌重点卡片', kind: 'css', revision: 1, css: brandAlignedCssText,
    semanticProfile: profile({ purposes: ['emphasize_conclusion'], semanticTags: ['education', 'key-point'] }),
    inferredVisual: semantic.inferCssVisualMetadata({ css: brandAlignedCssText })
  });
  const strictBrandAligned = semantic.evaluate(brandAlignedCss, valid.intent, {
    role: 'body', text: '重要内容', fontSize: 24, brandMode: 'strict', brandPalette
  });
  assert.equal(strictBrandAligned.eligible, true,
    'brand-harmonious backdrop must remain eligible under strict color mode');
  assert.equal(brandAlignedCss.css, brandAlignedCssText,
    'brand compliance must select or reject assets, never rewrite user CSS');
  // Contrast with text must still be enforced, and required must not be relaxed.
  const lowContrast = semantic.evaluateBackdropBrand(
    { kind: 'css', cssText: 'background:linear-gradient(90deg,#172B4D,#244C70,#286A83)' },
    { brandMode: 'strict', brandPalette, textColor: '#263B32' }
  );
  assert.equal(lowContrast.ok, false, 'backdrop with insufficient text contrast must be rejected');
  assert.equal(lowContrast.code, 'BACKDROP_TEXT_CONTRAST_LOW');
  const readableDeepBlue = semantic.evaluateBackdropBrand(
    { kind: 'css', cssText: 'background:linear-gradient(90deg,#172B4D,#244C70,#286A83)' },
    { brandMode: 'strict', brandPalette, textColor: '#F5F1E8' }
  );
  assert.equal(readableDeepBlue.ok, true, 'deep blue backdrop with readable light text must pass');
  const warmGold = semantic.evaluateBackdropBrand(
    { kind: 'css', cssText: 'background:linear-gradient(90deg,#F6D58A,#F6D58A);box-shadow:0 3px 8px rgba(130,85,25,0.16)' },
    { brandMode: 'strict', brandPalette, textColor: '#263B32' }
  );
  assert.equal(warmGold.ok, true, 'warm gold backdrop with readable dark text must pass');

  const none = semantic.select({
    use: 'none', purpose: 'emphasize_conclusion', semanticTags: ['education'],
    visualTone: ['professional'], decorationDensity: 'low', priority: 'high'
  }, [image], {});
  assert.equal(none.decision, 'none', 'explicit none must be final');
  const noneWithoutCatalogue = await semantic.resolve({
    use: 'none', purpose: 'other', semanticTags: [], visualTone: [],
    decorationDensity: 'low', priority: 'low'
  }, {});
  assert.equal(noneWithoutCatalogue.ok, true, 'explicit none must not require a local catalogue');
  assert.equal(noneWithoutCatalogue.decision, 'none');
  sandbox.window.BackdropLibrary = {
    async getAllBackdropsMaster() { return [image]; },
    async getBackdropById(id) { return id === image.id ? Object.assign({}, image) : null; }
  };
  const requiredNoMatch = await semantic.resolve({
    use: 'required', purpose: 'call_out_warning', semanticTags: ['no-match'],
    visualTone: ['technology'], decorationDensity: 'high', priority: 'high'
  }, { role: 'body', text: '必须匹配' }, [image]);
  assert.equal(requiredNoMatch.ok, false, 'required no-match must propagate as a failure from resolve');
  assert.equal(requiredNoMatch.code, 'REQUIRED_BACKDROP_UNAVAILABLE');
  assert.match(requiredNoMatch.reason, /筛选原因：/,
    'required failure must expose actual candidate rejection reasons');
  const optionalNoMatch = await semantic.resolve({
    use: 'optional', purpose: 'call_out_warning', semanticTags: ['no-match'],
    visualTone: ['technology'], decorationDensity: 'high', priority: 'high'
  }, { role: 'body', text: '可选匹配' }, [image]);
  assert.equal(optionalNoMatch.ok, true);
  assert.equal(optionalNoMatch.unmatched, true);
  assert.equal(optionalNoMatch.code, 'OPTIONAL_BACKDROP_UNMATCHED');

  const noMatch = semantic.select({
    use: 'required', purpose: 'call_out_warning', semanticTags: ['medical-alert'],
    visualTone: ['technology'], decorationDensity: 'high', priority: 'high'
  }, [image], { role: 'body', text: '需要强调', fontSize: 28 });
  assert.equal(noMatch.ok, false, 'required without a match must fail');
  assert.equal(noMatch.decision, 'none');
  assert.equal(noMatch.code, 'REQUIRED_BACKDROP_UNAVAILABLE');

  const gradientOnly = candidate('image:15', {
    semanticProfile: profile({ readability: { minFontSize: 16, maxTextLength: 40, allowsMultiLine: true, minContrast: 4.5, backgroundModes: ['gradient'] } })
  });
  const wrongBackground = semantic.evaluate(gradientOnly, valid.intent, { role: 'body', text: '结论', fontSize: 18, backgroundMode: 'solid' });
  assert.equal(wrongBackground.eligible, false);
  assert.equal(wrongBackground.code, 'BACKGROUND_UNSUPPORTED');

  const wrongContentType = semantic.evaluate(image, valid.intent, { role: 'body', text: '结论', fontSize: 18, contentType: 'tutorial' });
  assert.equal(wrongContentType.eligible, false);
  assert.equal(wrongContentType.code, 'CONTENT_TYPE_UNSUPPORTED');
  const wrongAudience = semantic.evaluate(image, valid.intent, { role: 'body', text: '结论', fontSize: 18, audience: 'business_owner' });
  assert.equal(wrongAudience.eligible, false);
  assert.equal(wrongAudience.code, 'AUDIENCE_UNSUPPORTED');

  const contentTypeOnly = candidate('image:16', {
    semanticProfile: profile({ purposes: [], semanticTags: [], contentTypes: ['tutorial'], audiences: [] })
  });
  const contentTypeEvidence = semantic.evaluate(contentTypeOnly, {
    use: 'optional', purpose: 'other', semanticTags: [], visualTone: [],
    decorationDensity: 'low', priority: 'low'
  }, { role: 'body', text: '教程正文', fontSize: 18, contentType: 'tutorial' });
  assert.equal(contentTypeEvidence.eligible, true, 'content-type compatibility is valid semantic evidence for body text');
  const noEvidence = semantic.evaluate(contentTypeOnly, {
    use: 'optional', purpose: 'other', semanticTags: [], visualTone: [],
    decorationDensity: 'low', priority: 'low'
  }, { role: 'body', text: '普通正文', fontSize: 18 });
  assert.equal(noEvidence.eligible, false, 'generic score bonuses must not replace semantic evidence');
  assert.equal(noEvidence.code, 'SEMANTIC_MISMATCH');

  const quoteOnly = candidate('image:14', {
    semanticProfile: profile({ purposes: ['frame_quote'], semanticTags: ['quote'], compatibility: { roles: ['quote'] } })
  });
  const quoteRole = semantic.evaluate(quoteOnly, {
    use: 'optional', purpose: 'frame_quote', semanticTags: ['quote'],
    visualTone: ['editorial'], decorationDensity: 'low', priority: 'medium'
  }, { role: 'body', roleCandidates: ['quote'], text: '引用内容', fontSize: 18 });
  assert.equal(quoteRole.eligible, true, 'purpose-derived semantic roles may satisfy local role compatibility');

  const blockedRole = semantic.evaluate(image, valid.intent, { role: 'source', text: '来源', fontSize: 18 });
  assert.equal(blockedRole.eligible, false);
  assert.equal(blockedRole.code, 'ROLE_UNSUPPORTED');

  const blockedEffect = candidate('image:8', {
    semanticProfile: profile({ compatibility: { blockedEffectFamilies: ['neon-glow'] } })
  });
  const effectResult = semantic.evaluate(blockedEffect, valid.intent, { role: 'headline', text: '结论', fontSize: 32, effectFamilies: ['neon-glow'] });
  assert.equal(effectResult.eligible, false);
  assert.equal(effectResult.code, 'EFFECT_CONFLICT');

  // Local expression-means clash gate: a high-impact effect must not stack with a
  // high-decoration or high-saturation backdrop; low-intensity effect + plain
  // backdrop may still coexist; only selection is refused, never user assets.
  const heavyByProfile = candidate('image:81', { semanticProfile: profile({ decorationDensity: 'high' }) });
  const heavyBySaturation = candidate('css:82', {
    semanticProfile: profile({ decorationDensity: 'low' }),
    cssText: 'background:linear-gradient(90deg,#F6D58A,#F6D58A)'
  });
  const plain = candidate('image:83', { semanticProfile: profile({ decorationDensity: 'low' }) });
  const clashCtx = { role: 'headline', text: '结论', fontSize: 32, effectIntensity: 'high' };
  assert.equal(semantic.evaluate(heavyByProfile, valid.intent, clashCtx).code, 'EFFECT_BACKDROP_CLASH');
  assert.equal(semantic.evaluate(heavyBySaturation, valid.intent, clashCtx).code, 'EFFECT_BACKDROP_CLASH');
  assert.equal(semantic.evaluate(plain, valid.intent, clashCtx).eligible, true,
    'plain backdrop must remain eligible under a high-impact effect');
  assert.equal(semantic.evaluate(heavyByProfile, valid.intent,
    Object.assign({}, clashCtx, { effectIntensity: 'low' })).eligible, true,
    'low-intensity effect may coexist with a decorated backdrop');
  assert.equal(clashCtx.effectIntensity, 'high', 'evaluation must not mutate the layer context or effect');

  const shortLimit = candidate('image:10', { semanticProfile: profile({ readability: { minFontSize: 16, maxTextLength: 8, allowsMultiLine: true, minContrast: 4.5 } }) });
  const tooLong = semantic.evaluate(shortLimit, valid.intent, { role: 'body', text: '这是一段明显超过当前底衬可读性文字长度限制的长文本内容', fontSize: 18 });
  const narrow = candidate('image:13', {
    semanticProfile: profile({ geometry: { minWidth: 20, maxWidth: 100, minHeight: 20, maxHeight: 120, maxAreaRatio: 0.2, allowsRotation: false } })
  });
  const geometryResult = semantic.evaluate(narrow, valid.intent, { role: 'body', text: '短句', fontSize: 18, width: 180, height: 80, canvasWidth: 360, canvasHeight: 640 });
  assert.equal(geometryResult.eligible, false);
  assert.equal(geometryResult.code, 'GEOMETRY_WIDTH_UNSUPPORTED');
  const rotationResult = semantic.evaluate(narrow, valid.intent, { role: 'body', text: '短句', fontSize: 18, width: 80, height: 80, rotation: 12 });
  assert.equal(rotationResult.code, 'GEOMETRY_ROTATION_UNSUPPORTED');

  assert.equal(tooLong.eligible, false);
  assert.equal(tooLong.code, 'TEXT_TOO_LONG');

  const statusFreeProfile = profile();
  delete statusFreeProfile.status;
  assert.equal(semantic.normalizeStoredProfile(statusFreeProfile).semanticReady, true,
    'a complete profile without status must be ready by default (upload-is-active)');
  const matchCtx = { role: 'body', text: '核心论断与论据', fontSize: 28 };
  assert.equal(semantic.select(valid.intent, [candidate('image:11', { semanticProfile: statusFreeProfile })], matchCtx).decision, 'use',
    'status-free complete profiles must participate in AI matching');

  const draftCandidate = candidate('image:12', {
    semanticProfile: profile({ status: 'draft' })
  });
  assert.equal(semantic.select(valid.intent, [draftCandidate], matchCtx).decision, 'none',
    'draft semantic profiles must never enter the AI candidate set');
  const placeholderCandidate = candidate('image:13', {
    semanticProfile: profile({ semanticReady: false })
  });
  assert.equal(semantic.select(valid.intent, [placeholderCandidate], matchCtx).decision, 'none',
    'auto-registered placeholder profiles (semanticReady=false) must not enter the AI candidate set');

  const noVisualEvidence = semantic.select(valid.intent, [{ id: 'image:9', name: 'no profile', kind: 'image' }], { role: 'body', text: '普通正文' });
  assert.equal(noVisualEvidence.decision, 'none', 'unclassified assets without inspectable visual evidence must not be selected');
  const invalidStoredProfile = semantic.evaluate({
    id: 'image:invalid-profile', name: 'invalid profile', kind: 'image',
    semanticProfile: { status: 'active', profileVersion: 999 },
    inferredVisual: { source: 'inferred-from-image-pixels', confidence: 0.35, visualTone: ['warm'], decorationDensity: 'low' }
  }, valid.intent, { role: 'body', text: '不可静默回退' });
  assert.equal(invalidStoredProfile.eligible, false,
    'invalid stored semantic profiles must not be silently reclassified as unregistered legacy assets');
  assert.equal(invalidStoredProfile.code, 'PROFILE_INVALID');
  const missingProfile = semantic.select(valid.intent, [{
    id: 'image:9', name: 'no profile', kind: 'image',
    inferredVisual: { source: 'inferred-from-image-pixels', confidence: 0.35, visualTone: ['warm'], decorationDensity: 'low' }
  }], { role: 'body', text: '普通正文' });
  assert.equal(missingProfile.decision, 'use', 'legacy assets with matching local visual evidence remain eligible as low-confidence optional fallbacks');
  assert.equal(missingProfile.profileSource, 'inferred');
  assert.equal(missingProfile.confidence, 0.35);
  const neutralMask = semantic.evaluate({
    id: 'image:91', name: 'transparent mask', kind: 'mask',
    inferredVisual: { source: 'inferred-from-image-pixels', confidence: 0.35, visualTone: [], decorationDensity: 'low',
      features: { alphaCoverage: 0.01, edgeRatio: 0.12, colorCount: 1 } }
  }, {
    use: 'optional', purpose: 'other', semanticTags: [], visualTone: ['professional'],
    decorationDensity: 'low', priority: 'medium'
  }, { role: 'body', text: '重要解释内容', fontSize: 24 });
  assert.equal(neutralMask.eligible, true,
    'a low-confidence transparent mask with unknown hue must not be excluded solely because inferred visualTone is empty');
  assert.equal(neutralMask.profileSource, 'inferred');
  const requiredLegacy = semantic.select({
    use: 'required', purpose: 'other', semanticTags: [], visualTone: [],
    decorationDensity: 'low', priority: 'high'
  }, [{ id: 'image:9', name: 'no profile', kind: 'image', inferredVisual: { visualTone: ['warm'], decorationDensity: 'low' } }], { role: 'body', text: '必须强调' });
  assert.equal(requiredLegacy.ok, false, 'legacy assets without explicit name semantics cannot satisfy required intent');
  const namedLegacyCss = {
    id: 'css:bcs-education-card-0001', name: '教育重点卡片', kind: 'css', revision: 1,
    css: 'background:linear-gradient(90deg,#f2b36d,#9b5b2a);border:2px solid #7b4a2b;box-shadow:0 2px 8px #222'
  };
  namedLegacyCss.inferredVisual = semantic.inferCssVisualMetadata(namedLegacyCss);
  const requiredNamedLegacy = semantic.evaluate(namedLegacyCss, {
    use: 'required', purpose: 'highlight_concept', semanticTags: ['education', 'key-point'],
    visualTone: ['warm'], decorationDensity: 'medium', priority: 'high'
  }, { role: 'body', text: '教育理念中的关键观点', fontSize: 24 });
  assert.equal(requiredNamedLegacy.eligible, true,
    'legacy CSS with explicit name-derived semantic evidence may participate in required matching');
  assert.equal(requiredNamedLegacy.profileSource, 'inferred');
  assert.ok(requiredNamedLegacy.reasons.some(reason => reason.includes('名称语义标签匹配')));
  const oldDefaultCss = candidate('css:bcs-old-default-0001', {
    name: 'Education Key Point Card',
    semanticProfile: profile({
      purposes: ['highlight_concept'], semanticTags: ['education', 'key-point'],
      geometry: { minWidth: 24, maxWidth: 340, minHeight: 24, maxHeight: 240, maxAreaRatio: 0.35, allowsRotation: false }
    })
  });
  const migratedCssGeometry = semantic.evaluate(oldDefaultCss, {
    use: 'required', purpose: 'highlight_concept', semanticTags: ['education', 'key-point'],
    visualTone: ['warm'], decorationDensity: 'medium', priority: 'high'
  }, { role: 'body', text: '兼容旧默认几何档案的较高文字层', fontSize: 24,
    width: 320, height: 500, canvasWidth: 360, canvasHeight: 640 });
  assert.equal(migratedCssGeometry.eligible, true,
    'legacy CSS profiles carrying the exact old workshop defaults must be migrated for scalable text-layer geometry');

  const tallLegacyCss = {
    id: 'css:bcs-tall-card-0001', name: 'Education Key Point Card', kind: 'css',
    inferredVisual: { source: 'inferred-from-css', confidence: 0.35, visualTone: ['warm'], decorationDensity: 'low' }
  };
  const tallLegacyResult = semantic.evaluate(tallLegacyCss, {
    use: 'required', purpose: 'highlight_concept', semanticTags: ['education', 'key-point'],
    visualTone: ['warm'], decorationDensity: 'medium', priority: 'high'
  }, { role: 'body', text: '较高的文字层仍可使用可缩放旧底衬', fontSize: 24,
    width: 320, height: 720, canvasWidth: 360, canvasHeight: 800 });
  assert.equal(tallLegacyResult.eligible, true,
    'inferred legacy assets must not be rejected by fabricated 360x640 bounds when the real target area is compatible');
  assert.equal(semantic.inferLegacyProfile(tallLegacyCss).geometry.maxHeight, null,
    'unknown legacy asset dimensions must remain unconstrained rather than inventing a 640px maximum');
  sandbox.window.BackdropLibrary = {
    async getAllBackdropsMaster() { return [namedLegacyCss]; },
    async getBackdropById(id) { return id === namedLegacyCss.id ? Object.assign({}, namedLegacyCss) : null; }
  };
  const requiredLegacyCssResolved = await semantic.resolve({
    use: 'required', purpose: 'highlight_concept', semanticTags: ['education', 'key-point'],
    visualTone: ['warm'], decorationDensity: 'medium', priority: 'high'
  }, { role: 'body', text: '教育理念中的关键观点', fontSize: 24 }, [Object.assign({}, namedLegacyCss)]);
  assert.equal(requiredLegacyCssResolved.decision, 'use',
    'name-derived semantics must survive real asset re-read before a required CSS reference is returned');
  assert.deepEqual(JSON.parse(JSON.stringify(requiredLegacyCssResolved.reference)),
    { type: 'custom-css', customStyleId: 'bcs-education-card-0001' });
  const unrelatedRequiredLegacy = semantic.evaluate({
    id: 'css:bcs-plain-card-0001', name: '圆角卡片', kind: 'css',
    inferredVisual: { source: 'inferred-from-css', confidence: 0.35, visualTone: ['warm'], decorationDensity: 'low' }
  }, {
    use: 'required', purpose: 'highlight_concept', semanticTags: ['education', 'key-point'],
    visualTone: ['warm'], decorationDensity: 'low', priority: 'high'
  }, { role: 'body', text: '教育理念中的关键观点' });
  assert.equal(unrelatedRequiredLegacy.eligible, false,
    'visual similarity alone must never satisfy required semantic intent');
  assert.equal(unrelatedRequiredLegacy.code, 'REQUIRED_SEMANTIC_EVIDENCE_UNAVAILABLE');
  ['image', 'mask', 'css'].forEach(kind => {
    const legacy = {
      id: kind === 'css' ? 'css:bcs-legacy-0001' : 'image:90', name: 'old asset', kind,
      inferredVisual: { source: 'synthetic', confidence: 0.35, visualTone: ['warm'], decorationDensity: 'low' }
    };
    const result = semantic.evaluate(legacy, valid.intent, { role: 'custom-paragraph', text: '旧素材参与可选匹配' });
    assert.equal(result.eligible, true, kind + ' legacy asset must remain eligible when visual features match');
    assert.equal(result.profileSource, 'inferred');
  });

  assert.deepEqual(JSON.parse(JSON.stringify(semantic.toLocalReference(image))), { type: 'custom', customId: 7 });
  assert.deepEqual(JSON.parse(JSON.stringify(semantic.toLocalReference(css))), { type: 'custom-css', customStyleId: 'bcs-12345678' });
  assert.equal(semantic.toLocalReference({ id: 'image:01' }), null);
  assert.equal(semantic.toLocalReference({ id: 'file:///tmp/a.css' }), null);

  let reread = 0;
  sandbox.window.BackdropLibrary = {
    async getAllBackdropsMaster() { return [image]; },
    async getBackdropById(id) { reread++; return id === image.id ? Object.assign({}, image) : null; }
  };
  const resolved = await semantic.resolve(valid.intent, { role: 'headline', text: '关键结论', fontSize: 42 });
  assert.equal(resolved.decision, 'use');
  assert.equal(resolved.id, 'image:7');
  assert.equal(reread, 1, 'selected asset must be re-read before local reference is returned');
  assert.deepEqual(JSON.parse(JSON.stringify(resolved.reference)), { type: 'custom', customId: 7 });

  sandbox.window.BackdropLibrary.getBackdropById = async () => Object.assign({}, image, {
    semanticProfile: profile({ profileVersion: 2 })
  });
  const changedProfile = await semantic.resolve(valid.intent, { role: 'headline', text: '关键结论', fontSize: 42 }, [image]);
  assert.equal(changedProfile.decision, 'none', 'a profile version change during resolution must fail closed');

  sandbox.window.BackdropLibrary.getBackdropById = async () => Object.assign({}, image, { version: 2 });
  const changedAsset = await semantic.resolve(valid.intent, { role: 'headline', text: '关键结论', fontSize: 42 }, [image]);
  assert.equal(changedAsset.decision, 'none', 'an asset version change during resolution must fail closed');

  const cssCandidate = candidate('css:bcs-87654321', { kind: 'css', version: 1, revision: 3 });
  sandbox.window.BackdropLibrary.getBackdropById = async () => Object.assign({}, cssCandidate, { revision: 4 });
  const changedCssRevision = await semantic.resolve(valid.intent, { role: 'headline', text: '关键结论', fontSize: 42 }, [cssCandidate]);
  assert.equal(changedCssRevision.decision, 'none', 'CSS revision changes must be detected independently of format version');

  sandbox.window.BackdropLibrary.getBackdropById = async () => null;
  const disappeared = await semantic.resolve(valid.intent, { role: 'headline', text: '关键结论', fontSize: 42 });
  assert.equal(disappeared.decision, 'none', 'disappearing asset must fail closed');

  // CSS adaptive backdrops must not be excluded by fixed pixel geometry carried over
  // from old image-like workshop templates, while real incompatibilities stay rejected.
  const adaptiveCss = candidate('css:bcs-adaptive-0001', {
    name: '暖金结论强调', kind: 'css', revision: 1,
    semanticProfile: profile({
      purposes: ['emphasize_conclusion'], semanticTags: ['conclusion'],
      geometry: { minWidth: 80, maxWidth: 360, minHeight: 36, maxHeight: 240, maxAreaRatio: 0.5, allowsRotation: true }
    })
  });
  const tallCssResult = semantic.evaluate(adaptiveCss, valid.intent, {
    role: 'body', roleCandidates: ['headline'], text: '核心结论与重要判据', fontSize: 28,
    width: 300, height: 400, canvasWidth: 360, canvasHeight: 640, renderer: 'editor'
  });
  assert.equal(tallCssResult.eligible, true,
    'CSS adaptive backdrop must not be rejected by image-like maxHeight/maxAreaRatio geometry');
  const noRotateCss = candidate('css:bcs-no-rotate-0001', {
    name: '深色科技数据面板', kind: 'css', revision: 1,
    semanticProfile: profile({
      purposes: ['emphasize_conclusion'], semanticTags: ['conclusion'],
      geometry: { minWidth: 80, maxWidth: 360, minHeight: 36, maxHeight: 260, maxAreaRatio: 0.55, allowsRotation: false }
    })
  });
  const cssRotationBlocked = semantic.evaluate(noRotateCss, valid.intent, {
    role: 'body', roleCandidates: ['headline'], text: '核心结论', fontSize: 28,
    width: 300, height: 400, rotation: 15, canvasWidth: 360, canvasHeight: 640, renderer: 'editor'
  });
  assert.equal(cssRotationBlocked.eligible, false, 'CSS rotation compat must still be enforced');
  assert.equal(cssRotationBlocked.code, 'GEOMETRY_ROTATION_UNSUPPORTED');
  const cssTooLong = semantic.evaluate(adaptiveCss, valid.intent, {
    role: 'body', roleCandidates: ['headline'], text: '这'.repeat(60), fontSize: 28,
    width: 300, height: 400, renderer: 'editor'
  });
  assert.equal(cssTooLong.eligible, false, 'CSS readability length limit must still be enforced');
  assert.equal(cssTooLong.code, 'TEXT_TOO_LONG');
  const cssWrongRenderer = semantic.evaluate(adaptiveCss, valid.intent, {
    role: 'body', roleCandidates: ['headline'], text: '核心结论', fontSize: 28,
    width: 300, height: 400, renderer: 'chromium',
  });
  assert.equal(cssWrongRenderer.eligible, false, 'CSS renderer compat must still be enforced');
  assert.equal(cssWrongRenderer.code, 'RENDERER_UNSUPPORTED');
  const narrowImage = candidate('image:16-narrow', {
    semanticProfile: profile({ geometry: { minWidth: 20, maxWidth: 100, minHeight: 20, maxHeight: 120, maxAreaRatio: 0.2, allowsRotation: true } })
  });
  const tallImageResult = semantic.evaluate(narrowImage, valid.intent, {
    role: 'body', roleCandidates: ['headline'], text: '核心结论', fontSize: 28,
    width: 80, height: 400, canvasWidth: 360, canvasHeight: 640, renderer: 'editor'
  });
  assert.equal(tallImageResult.eligible, false, 'image/mask fixed geometry must still be enforced');
  assert.equal(tallImageResult.code, 'GEOMETRY_HEIGHT_UNSUPPORTED');
  const draftProfile = semantic.evaluate(candidate('css:bcs-draft-0001', {
    semanticProfile: profile({ status: 'draft' })
  }), valid.intent, { role: 'body', roleCandidates: ['headline'], text: '草稿档案不应参与', fontSize: 28 });
  assert.equal(draftProfile.eligible, false, 'draft profile must not be treated as effective');
  assert.equal(draftProfile.code, 'PROFILE_DRAFT', 'unready profile rejection must be distinguished from an unregistered legacy asset');
  assert.match(draftProfile.reasons[0], /补齐/);
  const blockedBodyOnly = candidate('image:17-blocked-body', {
    semanticProfile: profile({ compatibility: { roles: ['quote'], blockedRoles: ['body'] } })
  });
  const purposeQuoteResult = semantic.evaluate(blockedBodyOnly, valid.intent, {
    role: 'body', roleCandidates: ['quote'], text: '引用内容', fontSize: 24
  });
  assert.equal(purposeQuoteResult.eligible, true,
    'purpose-derived quote role must not be discarded just because the default layer role is body');
  const blockedAllRoles = candidate('image:18-blocked-all', {
    semanticProfile: profile({ compatibility: { roles: ['quote'], blockedRoles: ['body', 'quote'] } })
  });
  const blockedRoleCandidates = semantic.evaluate(blockedAllRoles, valid.intent, {
    role: 'body', roleCandidates: ['quote'], text: '引用内容', fontSize: 24
  });
  assert.equal(blockedRoleCandidates.eligible, false, 'blockedRoles covering all effective roles must still reject');
  assert.equal(blockedRoleCandidates.code, 'ROLE_BLOCKED');
  // backgroundModes may be expressed as page brightness (light/dark) or render type
  // (solid/gradient/image); both must be honored without weakening real incompatibility.
  const toneCandidate = candidate('css:bcs-tone-0001', {
    semanticProfile: profile({ readability: { minFontSize: 12, maxTextLength: 100, allowsMultiLine: true, minContrast: 4.5, backgroundModes: ['light', 'dark'] } })
  });
  const toneMatched = semantic.evaluate(toneCandidate, valid.intent, {
    role: 'body', roleCandidates: ['headline'], text: '核心结论', fontSize: 28,
    backgroundMode: 'gradient', backgroundTone: 'light', renderer: 'editor'
  });
  assert.equal(toneMatched.eligible, true,
    'light/dark backgroundModes must match derived page brightness rather than render type');
  const lightOnly = candidate('css:bcs-light-0001', {
    semanticProfile: profile({ readability: { minFontSize: 12, maxTextLength: 100, allowsMultiLine: true, minContrast: 4.5, backgroundModes: ['light'] } })
  });
  const darkPage = semantic.evaluate(lightOnly, valid.intent, {
    role: 'body', roleCandidates: ['headline'], text: '核心结论', fontSize: 28,
    backgroundMode: 'gradient', backgroundTone: 'dark', renderer: 'editor'
  });
  assert.equal(darkPage.eligible, false, 'a light-only backdrop must still be rejected on a dark page');
  assert.equal(darkPage.code, 'BACKGROUND_UNSUPPORTED');
  process.stdout.write('Backdrop semantic registry tests passed\\n');
})().catch(error => { console.error(error); process.exitCode = 1; });


// Regression: mixed image/mask/CSS semantic imports prevalidate the whole batch
// and roll back all earlier writes when a later storage backend fails.
(async () => {
  const librarySource = fs.readFileSync(__dirname + '/../js/backdrop-library.js', 'utf8');
  const imageRows = [
    { id: 1, name: 'image-only.png', dataUrl: 'data:image/png;base64,AA==', isMask: false, version: 1, createdAt: 1, semanticProfile: { status: 'corrupt', profileVersion: 1 } },
    { id: 2, name: 'mask-only.png', dataUrl: 'data:image/png;base64,AA==', isMask: true, version: 2, createdAt: 2 }
  ];
  const cssRows = [{
    id: 'bcs-batch-rollback-0001', name: 'css-frame', css: 'background:#123456',
    version: 1, revision: 1, createdAt: 1
  }];
  const mockProfile = profile({ status: 'active' });
  const semanticStore = {
    normalizeStoredProfile(value) { return value && ['active', 'draft'].includes(value.status) ? value : null; }
  };
  const sandboxLibrary = {
    window: {
      BackdropSemantic: semanticStore,
      BackdropDB: {
        async getAllBackdrops() { return imageRows.map(row => ({ ...row })); },
        async getBackdropById(id) { return imageRows.find(row => row.id === id) || null; },
        async updateSemanticProfile(id, value) {
          const row = imageRows.find(item => item.id === id);
          if (!row) throw new Error('image missing');
          row.semanticProfile = value;
          return value;
        },
        async clearSemanticProfile(id) {
          const row = imageRows.find(item => item.id === id);
          if (!row) throw new Error('image missing');
          delete row.semanticProfile;
          return true;
        },
        async restoreSemanticProfile(id, value) {
          const row = imageRows.find(item => item.id === id);
          if (!row) throw new Error('image missing');
          row.semanticProfile = value;
          return true;
        }
      },
      CustomBackdropWorkshop: {
        async load() { return true; },
        getAll() { return cssRows.map(row => ({ ...row })); },
        async updateSemanticProfile() { throw new Error('injected CSS persistence failure'); },
        async clearSemanticProfile(id) {
          const row = cssRows.find(item => item.id === id);
          if (!row) throw new Error('CSS missing');
          delete row.semanticProfile;
          return true;
        },
        async restoreSemanticProfile(id, value) {
          const row = cssRows.find(item => item.id === id);
          if (!row) throw new Error('CSS missing');
          row.semanticProfile = value;
          return true;
        }
      }
    }
  };
  vm.runInNewContext(librarySource, sandboxLibrary, { filename: 'backdrop-library.js' });
  const library = sandboxLibrary.window.BackdropLibrary;
  const catalogue = await library.getAllBackdropsMaster();
  assert.deepEqual(Array.from(catalogue, item => item.kind).sort(), ['css', 'image', 'mask'],
    'distinct image, mask and CSS assets must all remain in the complete catalogue');
  const manifest = await library.getSemanticManifest();
  assert.equal(manifest.entries.length, 3);
  assert.ok(manifest.entries.every(item => !('id' in item) && !('sourceId' in item) && !('css' in item) && !('dataUrl' in item)),
    'semantic manifest must not expose local identity or payload');

  const entries = [
    { kind: 'image', name: 'image-only.png', semanticProfile: mockProfile },
    { kind: 'mask', name: 'mask-only.png', semanticProfile: mockProfile },
    { kind: 'css', name: 'css-frame', semanticProfile: mockProfile }
  ];
  await assert.rejects(
    library.setSemanticProfiles(entries),
    /批量语义登记未完成.*已回滚本批次此前完成的写入/,
    'a failure in the CSS storage backend must reject the whole batch after rollback'
  );
  assert.equal(imageRows[0].semanticProfile.status, 'corrupt', 'previous invalid image profile must be restored exactly');
  assert.equal(imageRows[1].semanticProfile, undefined, 'mask profile must roll back');
  assert.equal(cssRows[0].semanticProfile, undefined, 'failed CSS write must remain unchanged');
  process.stdout.write('Backdrop semantic batch rollback tests passed\\n');
})().catch(error => { console.error(error); process.exitCode = 1; });


// Relaxed backdrop brand gate must read real declarations of registered CSS
// candidates, allow warm/deep backdrops with readable text, still enforce text
// contrast and required fail-closed, and never rewrite user CSS or pixels.
(async () => {
  const guardSource = fs.readFileSync(__dirname + '/../js/effect-brand-guard.js', 'utf8');
  const guardSandbox = { window: {}, Array, Number, String, Object, Math, RegExp, Error, JSON };
  vm.runInNewContext(guardSource, guardSandbox, { filename: 'effect-brand-guard.js' });
  const guard = guardSandbox.window.EffectBrandGuard;
  const palette = ['#263B32', '#F5F1E8'];
  assert.match(guard.parseColor('hsl(152, 21%, 19%)').hex, /^#[0-9A-F]{6}$/,
    'hsl() must be parsed to hex for brand compliance');
  assert.equal(guard.auditCss('background:hsl(152, 21%, 19%)', palette).ok, true,
    'brand-matched hsl() must be accepted');
  assert.equal(guard.parseColor('hsla(152, 21%, 19%, 0.5)').alpha, 0.5, 'hsla() alpha must be preserved');
  assert.equal(guard.parseColor('hsla(152, 21%, 19%, 0)'), null, 'fully transparent hsla() must be ignored');
  assert.equal(guard.auditCss('background:hsl(210, 100%, 56%);border:1px solid #7B2CBF', palette).ok, false,
    'off-brand HSL/RGB colors in CSS declarations must be detected');
  assert.equal(guard.auditCss('background:#263B32;border:1px solid #F5F1E8', palette).ok, true,
    'brand-aligned CSS declarations must pass');

  const fullSandbox = { window: {}, Array, Number, String, Object, Math, RegExp, Promise, Map, Set, Error, JSON };
  vm.runInNewContext(guardSource, fullSandbox, { filename: 'effect-brand-guard.js' });
  vm.runInNewContext(source, fullSandbox, { filename: 'backdrop-semantic.js' });
  const fullSemantic = fullSandbox.window.BackdropSemantic;
  const activeProfile = {
    status: 'active', profileVersion: 1,
    purposes: ['highlight_concept'], semanticTags: ['education'], contentTypes: [], audiences: [],
    visualTone: ['professional'], decorationDensity: 'low',
    readability: { minFontSize: 16, maxTextLength: 40, allowsMultiLine: true, minContrast: 4.5, backgroundModes: [] },
    compatibility: { roles: ['body'], blockedRoles: [], allowedEffectFamilies: [], blockedEffectFamilies: [], renderers: ['editor'], brandModes: ['balanced', 'strict'] },
    geometry: { minWidth: 1, maxWidth: 360, minHeight: 1, maxHeight: 640, maxAreaRatio: 1, allowsRotation: true },
    renderCost: 1
  };
  const warmGoldCss = 'background:linear-gradient(90deg,#F6D58A,#F6D58A);box-shadow:0 3px 8px rgba(130,85,25,0.16)';
  const deepBlueCss = 'background:linear-gradient(90deg,#172B4D,#244C70,#286A83)';
  const catalogue = [
    { id: 'css:bcs-warm-0001', name: 'warm gold', kind: 'css', revision: 1, semanticProfile: activeProfile },
    { id: 'css:bcs-blue-0001', name: 'deep blue', kind: 'css', revision: 1, semanticProfile: activeProfile }
  ];
  const declarations = { 'css:bcs-warm-0001': warmGoldCss, 'css:bcs-blue-0001': deepBlueCss };
  fullSandbox.window.BackdropLibrary = {
    async getAllBackdropsMaster() { return catalogue.map(item => Object.assign({}, item)); },
    async getBackdropById(id) {
      return catalogue.some(item => item.id === id)
        ? { id, name: 'x', kind: 'css', revision: 1, semanticProfile: activeProfile, css: declarations[id] }
        : null;
    }
  };
  const intent = { use: 'required', purpose: 'highlight_concept', semanticTags: ['education'], visualTone: [], decorationDensity: 'low', priority: 'high' };
  const context = { role: 'body', text: '关键观点', fontSize: 24, renderer: 'editor', brandMode: 'strict', brandPalette: palette, textColor: '#263B32' };
  const warmGold = fullSemantic.evaluate(Object.assign({}, catalogue[0], { cssText: warmGoldCss }), intent, context);
  assert.equal(warmGold.eligible, true, 'registered warm gold CSS with readable dark text must pass the relaxed gate');
  const resolved = await fullSemantic.resolve(intent, context);
  assert.equal(resolved.decision, 'use', 'resolve must re-read real CSS declarations for registered candidates');
  assert.equal(resolved.id, 'css:bcs-warm-0001', 'resolve must select a readable warm CSS through the blind-spot fix');
  // Required must still fail closed when no backdrop meets text contrast.
  const savedBlue = declarations['css:bcs-blue-0001'];
  declarations['css:bcs-blue-0001'] = warmGoldCss;
  const blocked = await fullSemantic.resolve(intent, Object.assign({}, context, { textColor: '#F5F1E8' }));
  declarations['css:bcs-blue-0001'] = savedBlue;
  assert.equal(blocked.decision, 'none', 'required must still fail closed when no backdrop meets text contrast');
  assert.equal(blocked.code, 'REQUIRED_BACKDROP_UNAVAILABLE');
  assert.equal(declarations['css:bcs-warm-0001'], warmGoldCss, 'user CSS text must never be rewritten');
  assert.equal(declarations['css:bcs-blue-0001'], deepBlueCss, 'user CSS text must never be rewritten');
  process.stdout.write('Registered CSS relaxed brand compliance tests passed\\n');
})().catch(error => { console.error(error); process.exitCode = 1; });

// MMR 多样性重排：相关度接近时轮换、断层领先仍复用、平局不钉死字典序、旧契约兼容。
(() => {
  const validIntent = semantic.normalizeIntent({
    use: 'optional', purpose: 'emphasize_conclusion',
    semanticTags: ['education', 'key-point'],
    visualTone: ['professional', 'warm'],
    decorationDensity: 'low', priority: 'medium'
  }).intent;
  const ctx = { role: 'body', text: '核心论断', fontSize: 26, renderer: 'editor' };

  // 1) 相关度接近（画像雷同、同分）时，已用款降权，轮换到未用款。
  const a = candidate('image:1');
  const b = candidate('image:2');
  const c = candidate('image:3');
  const first = semantic.select(validIntent, [a, b, c], Object.assign({}, ctx, { selectionKey: 'p0:l0' }));
  assert.ok(Array.isArray(first.signature) && first.signature.length, 'selection must expose a semantic signature for cross-page use');
  const sigA = first.signature;
  const rotated = semantic.select(validIntent, [a, b, c], Object.assign({}, ctx, {
    usedBackdropIds: [first.candidate.id],
    usedBackdropSignatures: [sigA],
    selectionKey: 'p1:l0'
  }));
  assert.equal(rotated.decision, 'use');
  assert.notEqual(rotated.candidate.id, first.candidate.id,
    'near-equal relevance must rotate away from an already-used backdrop');

  // 2) 断层领先时，即使已用仍可复用，不牺牲语义匹配。
  const strong = candidate('image:10');
  const weak = candidate('image:11', {
    semanticProfile: profile({
      purposes: ['support_theme'], semanticTags: ['education'],
      visualTone: ['minimal'], decorationDensity: 'high'
    })
  });
  const strongFirst = semantic.select(validIntent, [strong, weak], Object.assign({}, ctx, { selectionKey: 'k0' }));
  assert.equal(strongFirst.candidate.id, 'image:10', 'strong candidate must win on relevance alone');
  const stillStrong = semantic.select(validIntent, [strong, weak], Object.assign({}, ctx, {
    usedBackdropIds: ['image:10'],
    usedBackdropSignatures: [strongFirst.signature],
    selectionKey: 'k1'
  }));
  assert.equal(stillStrong.candidate.id, 'image:10',
    'a clearly superior candidate must still be reused despite a soft diversity penalty');

  // 3) 同分平局时，不同 selectionKey 得到不同选择，不钉死字典序第一。
  const winners = new Set();
  for (let i = 0; i < 16; i++) {
    const pick = semantic.select(validIntent, [a, b, c], Object.assign({}, ctx, { selectionKey: 'plan:' + i }));
    winners.add(pick.candidate.id);
  }
  assert.ok(winners.size >= 2, 'tied candidates must rotate across contexts instead of always choosing the first');

  // 4) 无多样性上下文时保持原有「相关度→字典序」契约。
  const legacy = semantic.select(validIntent, [c, b, a], ctx);
  assert.equal(legacy.candidate.id, 'image:1', 'legacy deterministic tie-break must stay intact');
  console.log('PASS MMR diversity re-ranking: rotate on tie, reuse on clear lead, no pinned first');
})();
