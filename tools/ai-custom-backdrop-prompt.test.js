'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const generatorSource = fs.readFileSync(__dirname + '/../js/ai-spec-generator.js', 'utf8');
const specSource = fs.readFileSync(__dirname + '/../js/ai-spec.js', 'utf8');
const backdropSemanticSource = fs.readFileSync(__dirname + '/../js/backdrop-semantic.js', 'utf8');
const importUiSource = fs.readFileSync(__dirname + '/../js/ai-import-ui.js', 'utf8');

function makeWindow(backdrops) {
  const window = {
    BG_PRESETS: [{ id: 'brand-warm-cream', name: '暖米白', cat: 'brand', type: 'solid' }],
    AI_STYLE_PRESETS: [],
    BackdropLibrary: { async getAllBackdropsMaster() { return backdrops.slice(); } },
    BrandManager: {
      getActiveColors() { return ['#263B32']; }, getAllColors() { return ['#263B32']; },
      getActiveBgPresets() { return [{ id: 'brand-warm-cream', name: '暖米白' }]; },
      isStrictColors() { return true; }, isStrictFonts() { return false; }, data: { fonts: [] }
    },
    EffectPrefs: { getNoStroke() { return false; } },
    AppSelfTest: { register() {} }
  };
  return window;
}

async function runGenerator(backdrops, styleReference) {
  const window = makeWindow(backdrops);
  const sandbox = {
    window, console: { log() {}, warn() {} }, Date,
    BackdropLibrary: window.BackdropLibrary, BrandManager: window.BrandManager,
    EffectPrefs: window.EffectPrefs, AppSelfTest: window.AppSelfTest,
    getAllEffectsMaster() { return []; }, getEffectCategory() { return 'text'; },
    inferSemantics() { return null; }, getLastStyle() { return null; },
    exportCanvasAsSpec() { return styleReference || null; },
    JSON, Math, Number, String, Array, Object, Set, Map, Promise, RegExp, Error
  };
  vm.runInNewContext(generatorSource, sandbox, { filename: 'ai-spec-generator.js' });
  return { window, doc: await sandbox.generateAiSpecDoc(), markdown: await sandbox.generateAiSpecMarkdown() };
}

function firstJsonAfter(markdown, heading) {
  const fence = String.fromCharCode(96).repeat(3);
  const start = markdown.indexOf(heading);
  assert.notEqual(start, -1, 'missing heading: ' + heading);
  const open = markdown.indexOf(fence + 'json\n', start);
  assert.notEqual(open, -1, 'missing JSON example after: ' + heading);
  const bodyStart = open + (fence + 'json\n').length;
  const bodyEnd = markdown.indexOf('\n' + fence, bodyStart);
  return JSON.parse(markdown.slice(bodyStart, bodyEnd));
}

function extractTopLevelFunction(source, name) {
  const start = source.indexOf('async function ' + name + '(');
  assert.notEqual(start, -1, 'missing helper: ' + name);
  const match = /\r?\n\}\r?\n/.exec(source.slice(start));
  assert.ok(match, 'unterminated helper: ' + name);
  return source.slice(start, start + match.index + match[0].length);
}

(async () => {
  const localInventory = [
    { id: 'image:7', kind: 'image', name: '本地图片素材' },
    { id: 'css:bcs-12345678', kind: 'css', name: '本地 CSS 素材' }
  ];
  const generated = await runGenerator(localInventory);
  const md = generated.markdown;
  assert.match(md, /backdropIntent/);
  assert.match(md, /正文中的核心论断、数据、案例、引用、警示、转折和关键词/);
  assert.match(md, /拿不准时用 none/);
  assert.match(md, /封面最上面大标题.*绝对不得使用底衬/);
  assert.match(md, /每页最多 1 个文字层使用底衬/);
  assert.match(md, /装饰软纪律：底衬与特效允许并存/);
  assert.match(md, /绝不指定或改写底衬颜色/);
  assert.match(md, /present_data 仅用于真实数据/);
  assert.match(md, /不设置每页或每套方案最低底衬数量/);
  assert.doesNotMatch(md, /image:7|bcs-12345678/, 'model prompt must not contain local asset IDs');
  assert.doesNotMatch(md, /"type": "custom-css"|customStyleId.*真实 sourceId/);
  assert.equal(generated.doc.backdropIntentSchema.semanticTags.maxItems, 8,
    'machine-readable AI contract must expose the semanticTags field and its limit');
  const topExample = firstJsonAfter(md, '## 1. 顶层结构');
  assert.equal(topExample.pages[0].layers[0].backdrop, undefined);
  assert.equal(topExample.pages[0].layers[0].backdropIntent.use, 'optional');
  const minimalExample = firstJsonAfter(md, '## 6f. 最小可用输出');
  assert.equal(minimalExample.pages[0].layers[0].backdrop, undefined);
  assert.ok(minimalExample.pages[0].layers[0].backdropIntent);
  const fewShot = firstJsonAfter(md, '## 8. Few-shot 参考');
  assert.equal(fewShot.pages[0].layers[0].backdrop, undefined);
  assert.equal(fewShot.pages[1].layers[0].backdropIntent.use, 'optional', 'substantive explanatory body copy must not teach the model that all body text is none');

  const styleLeak = await runGenerator(localInventory, {
    format: 'douyin-cover-spec', version: 1,
    pages: [{
      bg: { presetId: 'brand-warm-cream', customImageId: 'private-background-id', dataUrl: 'data:image/png;base64,PRIVATE_BG' },
      layers: [{
        type: 'text', content: '参考',
        backdrop: { type: 'custom-css', customStyleId: 'bcs-12345678' },
        sourceId: 'private-source-id', dataUrl: 'data:image/png;base64,PRIVATE_LAYER',
        fileName: 'private-local-file.png', resourceUrl: 'file:///private/local.png'
      }]
    }]
  });
  assert.doesNotMatch(styleLeak.markdown, /bcs-12345678|private-background-id|private-source-id|PRIVATE_BG|PRIVATE_LAYER|private-local-file|file:\/\/\/private/,
    'current-canvas style reference must not leak local asset identity, filename, URL or payload');
  assert.match(specSource, /'heightMode', 'backdropIntent'/,
    'few-shot export must preserve semantic intent rather than local resource references');

  const emptyInventory = await runGenerator([]);
  assert.doesNotMatch(emptyInventory.markdown, /image:7|bcs-12345678/);
  assert.match(emptyInventory.markdown, /模型无需也不得知道本地素材 ID 或素材清单/);

  const backdropHarness = [
    extractTopLevelFunction(specSource, 'validateCustomBackdropRefs'),
    extractTopLevelFunction(specSource, 'applySpecBackdropRefsThroughLibrary'),
    extractTopLevelFunction(specSource, 'prepareSpecBackdropRefs')
  ].join('\n');
  const known = new Set(['image:7']);
  let appliedCount = 0;
  let catalogueReads = 0;
  const fakeLibrary = {
    async getAllBackdropsMaster() { catalogueReads++; return [{ id: 'image:7' }]; },
    async getBackdropById(id) { return known.has(id) ? { id } : null; },
    async applyBackdropToLayer(layer, id) {
      appliedCount++;
      if (id === 'image:7') layer.backdrop = { type: 'custom', customId: 7 };
      else if (id === 'none') delete layer.backdrop;
      else return false;
      return true;
    }
  };
  const fakeSemantic = {
    async resolve(intent) {
      if (intent.use === 'none') return { ok: true, decision: 'none', reason: 'explicit none' };
      return { ok: true, decision: 'use', id: 'image:7', reference: { type: 'custom', customId: 7 } };
    }
  };
  const backdropContext = {
    window: { BackdropLibrary: fakeLibrary, BackdropSemantic: fakeSemantic },
    BackdropLibrary: fakeLibrary, BackdropSemantic: fakeSemantic,
    Promise, Array, Number, String, Error, Object
  };
  vm.runInNewContext(backdropHarness, backdropContext);
  const aiSpec = { pages: [{ layers: [
    { type: 'text', content: '核心论断', role: 'body', backdropIntent: { use: 'required', purpose: 'emphasize_conclusion' } }
  ] }] };
  const normalizedPages = [{ layers: [{ type: 'text', content: '核心论断' }] }];
  const errors = await backdropContext.prepareSpecBackdropRefs(aiSpec, normalizedPages);
  assert.deepEqual(JSON.parse(JSON.stringify(errors)), []);
  assert.deepEqual(JSON.parse(JSON.stringify(normalizedPages[0].layers[0].backdrop)), { type: 'custom', customId: 7 });
  assert.equal(aiSpec.pages[0].layers[0].backdrop, undefined, 'local ID must not be written back into raw AI output');
  assert.equal(appliedCount, 1);
  assert.equal(catalogueReads, 1, 'one catalogue snapshot must be reused for every text layer in a plan');

  const noneSpec = { pages: [{ layers: [
    { type: 'text', content: '普通说明', backdropIntent: { use: 'none' } }
  ] }] };
  const nonePages = [{ layers: [{ type: 'text', content: '普通说明' }] }];
  const noneErrors = await backdropContext.prepareSpecBackdropRefs(noneSpec, nonePages);
  assert.deepEqual(JSON.parse(JSON.stringify(noneErrors)), []);
  assert.equal(nonePages[0].layers[0].backdrop, undefined);

  const optionalWarningContext = {
    window: {
      BackdropLibrary: fakeLibrary,
      BackdropSemantic: {
        async resolve() {
          return {
            ok: true, decision: 'none', unmatched: true,
            code: 'OPTIONAL_BACKDROP_UNMATCHED', reason: '没有视觉气质匹配的素材'
          };
        }
      }
    },
    BackdropLibrary: fakeLibrary, BackdropSemantic: null, Promise, Array, Number, String, Error, Object
  };
  optionalWarningContext.BackdropSemantic = optionalWarningContext.window.BackdropSemantic;
  vm.runInNewContext(backdropHarness, optionalWarningContext);
  const optionalSpec = { pages: [{ layers: [
    { type: 'text', content: '可选强调', backdropIntent: { use: 'optional', purpose: 'highlight_concept' } }
  ] }] };
  const optionalPages = [{ layers: [{ type: 'text', content: '可选强调' }] }];
  const optionalErrors = await optionalWarningContext.prepareSpecBackdropRefs(optionalSpec, optionalPages);
  assert.equal(optionalErrors.length, 1, 'optional no-match reason must be returned to its own A/B/C plan');
  assert.match(optionalErrors[0], /没有视觉气质匹配的素材/);
  assert.equal(optionalWarningContext.window.__lastBackdropIntentWarnings.length, 1);
  assert.match(optionalWarningContext.window.__lastBackdropIntentWarnings[0].message, /没有视觉气质匹配的素材/);
  const referenceFailureLibrary = {
    async getAllBackdropsMaster() { return [{ id: 'image:7' }]; },
    async getBackdropById() { return null; },
    async applyBackdropToLayer() { return true; }
  };
  const referenceFailureContext = {
    window: {
      BackdropLibrary: referenceFailureLibrary,
      BackdropSemantic: {
        async resolve(intent) {
          if (intent.purpose === 'highlight_concept') {
            return { ok: true, decision: 'none', unmatched: true, code: 'OPTIONAL_BACKDROP_UNMATCHED', reason: '本方案语义未匹配' };
          }
          return { ok: true, decision: 'use', id: 'image:7', reference: { type: 'custom', customId: 7 } };
        }
      }
    },
    BackdropLibrary: referenceFailureLibrary, BackdropSemantic: null,
    Promise, Array, Number, String, Error, Object
  };
  referenceFailureContext.BackdropSemantic = referenceFailureContext.window.BackdropSemantic;
  vm.runInNewContext(backdropHarness, referenceFailureContext);
  const referenceFailureSpec = { pages: [{ layers: [
    { type: 'text', content: '可选但未匹配', backdropIntent: { use: 'optional', purpose: 'highlight_concept' } },
    { type: 'text', content: '引用已失效', backdropIntent: { use: 'required', purpose: 'emphasize_conclusion' } }
  ] }] };
  const referenceFailurePages = [{ layers: [
    { type: 'text', content: '可选但未匹配' },
    { type: 'text', content: '引用已失效' }
  ] }];
  const referenceFailureErrors = await referenceFailureContext.prepareSpecBackdropRefs(referenceFailureSpec, referenceFailurePages);
  assert.equal(referenceFailureErrors.length, 2,
    'reference revalidation failure must not hide this plan’s optional semantic warning');
  assert.match(referenceFailureErrors[0], /不存在或已删除的底衬/);
  assert.match(referenceFailureErrors[1], /本方案语义未匹配/);

  const nextPlanErrors = await optionalWarningContext.prepareSpecBackdropRefs(noneSpec, nonePages);
  assert.deepEqual(JSON.parse(JSON.stringify(nextPlanErrors)), [], 'a later A/B/C plan must not inherit the previous plan warnings');

  const requiredWarningContext = {
    window: {
      BackdropLibrary: fakeLibrary,
      BackdropSemantic: {
        async resolve() {
          return { ok: false, decision: 'none', code: 'REQUIRED_BACKDROP_UNAVAILABLE', errors: ['required no match'] };
        }
      }
    },
    BackdropLibrary: fakeLibrary, BackdropSemantic: null, Promise, Array, Number, String, Error, Object
  };
  requiredWarningContext.BackdropSemantic = requiredWarningContext.window.BackdropSemantic;
  vm.runInNewContext(backdropHarness, requiredWarningContext);
  const requiredSpec = { pages: [{ layers: [
    { type: 'text', content: '必须强调', backdropIntent: { use: 'required', purpose: 'emphasize_conclusion' } }
  ] }] };
  const requiredPages = [{ layers: [{ type: 'text', content: '必须强调' }] }];
  const requiredErrors = await requiredWarningContext.prepareSpecBackdropRefs(requiredSpec, requiredPages);
  assert.equal(requiredErrors.length, 1, 'required no-match must remain an explicit incomplete-plan error');
  assert.match(requiredErrors[0], /REQUIRED_BACKDROP_UNAVAILABLE/,
    'required failure code must survive semantic resolution for the plan preview layer');

  const mixedRequiredContext = {
    window: {
      BackdropLibrary: fakeLibrary,
      BackdropSemantic: {
        async resolve(intent) {
          if (intent.use === 'required') {
            return { ok: false, decision: 'none', code: 'REQUIRED_BACKDROP_UNAVAILABLE', reason: 'required no match' };
          }
          return { ok: true, decision: 'use', id: 'image:7', reference: { type: 'custom', customId: 7 } };
        }
      }
    },
    BackdropLibrary: fakeLibrary, BackdropSemantic: null, Promise, Array, Number, String, Error, Object
  };
  mixedRequiredContext.BackdropSemantic = mixedRequiredContext.window.BackdropSemantic;
  vm.runInNewContext(backdropHarness, mixedRequiredContext);
  const mixedSpec = { pages: [{ layers: [
    { type: 'text', content: '必需层', backdropIntent: { use: 'required', purpose: 'emphasize_conclusion' } },
    { type: 'text', content: '可选层', backdropIntent: { use: 'optional', purpose: 'highlight_concept' } }
  ] }] };
  const mixedPages = [{ layers: [{ type: 'text', content: '必需层' }, { type: 'text', content: '可选层' }] }];
  const mixedErrors = await mixedRequiredContext.prepareSpecBackdropRefs(mixedSpec, mixedPages);
  assert.equal(mixedErrors.length, 1, 'required miss must be reported without discarding other resolved layers');
  assert.match(mixedErrors[0], /REQUIRED_BACKDROP_UNAVAILABLE/);
  assert.deepEqual(JSON.parse(JSON.stringify(mixedPages[0].layers[1].backdrop)), { type: 'custom', customId: 7 },
    'successfully matched custom backdrops must still be prepared for an incomplete candidate');

  const forgedSpec = { pages: [{ layers: [
    {
      type: 'text', content: '伪造引用', backdrop: { type: 'custom', customId: 7 },
      assetVersionId: 'private-version', dataUrl: 'data:image/png;base64,PRIVATE',
      resourceId: 'private-resource', fileName: 'private.png'
    }
  ] }] };
  const forgedPages = [{ layers: [{ type: 'text', content: '伪造引用' }] }];
  const forgedErrors = await backdropContext.prepareSpecBackdropRefs(forgedSpec, forgedPages);
  assert.equal(forgedErrors.length, 1, 'direct model asset references must be rejected');
  assert.equal(forgedPages[0].layers[0].backdrop, undefined,
    'restored multi-plan rendering must strip forged local resource references before canvas use');
  assert.equal(forgedPages[0].layers[0].assetVersionId, undefined);
  assert.equal(forgedPages[0].layers[0].dataUrl, undefined);
  assert.equal(forgedPages[0].layers[0].resourceId, undefined);
  assert.equal(forgedPages[0].layers[0].fileName, undefined);

  const partialSemanticContext = {
    window: {
      BackdropLibrary: fakeLibrary,
      BackdropSemantic: {
        async resolve(intent) {
          if (intent.purpose === 'invalid-purpose') {
            return { ok: false, decision: 'none', errors: ['意图契约无效'], reason: '意图契约无效' };
          }
          return { ok: true, decision: 'use', id: 'image:7', reference: { type: 'custom', customId: 7 } };
        }
      }
    },
    BackdropLibrary: fakeLibrary, BackdropSemantic: null, Promise, Array, Number, String, Error, Object
  };
  partialSemanticContext.BackdropSemantic = partialSemanticContext.window.BackdropSemantic;
  vm.runInNewContext(backdropHarness, partialSemanticContext);
  const partialSpec = { pages: [{ layers: [
    { type: 'text', content: '无效意图层', backdropIntent: { use: 'optional', purpose: 'invalid-purpose' } },
    { type: 'text', content: '有效意图层', backdropIntent: { use: 'optional', purpose: 'highlight_concept' } }
  ] }] };
  const partialPages = [{ layers: [{ type: 'text', content: '无效意图层' }, { type: 'text', content: '有效意图层' }] }];
  const partialErrors = await partialSemanticContext.prepareSpecBackdropRefs(partialSpec, partialPages);
  assert.equal(partialErrors.length, 1, 'one invalid layer intent must remain visible as a warning');
  assert.deepEqual(JSON.parse(JSON.stringify(partialPages[0].layers[1].backdrop)), { type: 'custom', customId: 7 },
    'one invalid intent must not prevent valid custom backdrops on other layers from being applied');

  const missingSemanticContext = {
    window: { BackdropLibrary: fakeLibrary }, BackdropLibrary: fakeLibrary,
    Promise, Array, Number, String, Error, Object
  };
  vm.runInNewContext(backdropHarness, missingSemanticContext);
  const missingErrors = await missingSemanticContext.prepareSpecBackdropRefs(aiSpec, normalizedPages);
  assert.equal(missingErrors.length, 1, 'missing semantic resolver must fail closed');

  // Brand background presets are merged via getAllBgPresets(), not window.BG_PRESETS;
  // backgroundMode and backgroundTone must therefore resolve brand presetId correctly.
  let capturedBgContext = null;
  const brandBgSemantic = {
    async resolve(intent, context) {
      capturedBgContext = context;
      return { ok: true, decision: 'use', id: 'css:bcs-brand-0001', reference: { type: 'custom-css', customStyleId: 'bcs-brand-0001' } };
    }
  };
  const brandBgContext = {
    window: { BackdropLibrary: fakeLibrary, BackdropSemantic: brandBgSemantic, BG_PRESETS: [] },
    BackdropLibrary: fakeLibrary, BackdropSemantic: brandBgSemantic,
    getAllBgPresets() { return [{ id: 'brand-warm-cream', type: 'solid', color1: '#F5F1E8' }]; },
    Promise, Array, Number, String, Error, Object
  };
  vm.runInNewContext(backdropHarness, brandBgContext);
  const brandBgSpec = { pages: [{ bg: { presetId: 'brand-warm-cream' }, layers: [
    { type: 'text', content: '品牌背景上的核心论断', backdropIntent: { use: 'required', purpose: 'emphasize_conclusion' } }
  ] }] };
  const brandBgPages = [{ layers: [{ type: 'text', content: '品牌背景上的核心论断' }] }];
  await brandBgContext.prepareSpecBackdropRefs(brandBgSpec, brandBgPages);
  assert.equal(capturedBgContext && capturedBgContext.backgroundMode, 'solid',
    'brand preset type must resolve through getAllBgPresets()');
  assert.equal(capturedBgContext && capturedBgContext.backgroundTone, 'light',
    'brand preset brightness must be derived from real color via getAllBgPresets()');
  // When AI omits bg, the canvas keeps its real current background; backdrop context
  // must derive brightness from that real background instead of an empty object.
  brandBgContext.window.state = { background: { type: 'gradient', color1: '#172B4D', color2: '#0B162C' } };
  capturedBgContext = null;
  const noBgSpec = { pages: [{ layers: [
    { type: 'text', content: '深色画布上的核心论断', backdropIntent: { use: 'required', purpose: 'emphasize_conclusion' } }
  ] }] };
  const noBgPages = [{ layers: [{ type: 'text', content: '深色画布上的核心论断' }] }];
  await brandBgContext.prepareSpecBackdropRefs(noBgSpec, noBgPages);
  assert.equal(capturedBgContext && capturedBgContext.backgroundMode, 'gradient',
    'omitted AI bg must inherit the real canvas background type');
  assert.equal(capturedBgContext && capturedBgContext.backgroundTone, 'dark',
    'omitted AI bg must derive brightness from the real canvas background');

  // Necessity gate: cover topmost big headline is forbidden from using any backdrop,
  // even when AI marks it required, while other layers still resolve normally.
  const coverHeadlineContext = {
    window: {
      BackdropLibrary: fakeLibrary,
      BackdropSemantic: {
        async resolve() { return { ok: true, decision: 'use', id: 'image:7', reference: { type: 'custom', customId: 7 } }; }
      }
    },
    BackdropLibrary: fakeLibrary, BackdropSemantic: null,
    Promise, Array, Number, String, Error, Object
  };
  coverHeadlineContext.BackdropSemantic = coverHeadlineContext.window.BackdropSemantic;
  vm.runInNewContext(backdropHarness, coverHeadlineContext);
  const coverSpec = { pages: [{ layers: [
    { type: 'text', content: '封面主标题', fontSize: '56px', bold: true, y: 40, bgColor: '#C27C5A',
      backdropIntent: { use: 'required', purpose: 'emphasize_conclusion' } },
    { type: 'text', content: '封面副标题', fontSize: '20px', y: 140,
      backdropIntent: { use: 'optional', purpose: 'highlight_concept' } }
  ] }] };
  const coverPages = [{ layers: [
    { type: 'text', content: '封面主标题', bgColor: '#C27C5A' },
    { type: 'text', content: '封面副标题' }
  ] }];
  const coverErrors = await coverHeadlineContext.prepareSpecBackdropRefs(coverSpec, coverPages);
  assert.deepEqual(JSON.parse(JSON.stringify(coverErrors)), [],
    'cover top headline restriction is an intentional policy, not an unmatched backdrop error');
  assert.equal(coverPages[0].layers[0].backdrop, undefined,
    'cover topmost big headline must never receive a backdrop, even on required intent');
  assert.equal(coverPages[0].layers[0].bgColor, 'transparent',
    'cover topmost big headline must never keep a background color (block label)');
  assert.deepEqual(JSON.parse(JSON.stringify(coverPages[0].layers[1].backdrop)), { type: 'custom', customId: 7 });
  assert.ok(coverHeadlineContext.window.__lastBackdropNecessityGate.some(
    item => item.code === 'COVER_TOP_HEADLINE_BACKDROP_FORBIDDEN' && item.layerIndex === 0));
  // A non-cover big title or a lower cover title must not be affected by the cover-top rule.
  const lowerCoverSpec = { pages: [{ layers: [
    { type: 'text', content: '封面副标题', fontSize: '20px', y: 40,
      backdropIntent: { use: 'optional', purpose: 'highlight_concept' } },
    { type: 'text', content: '下方大标题', fontSize: '48px', bold: true, y: 260,
      backdropIntent: { use: 'optional', purpose: 'highlight_concept' } }
  ] }] };
  const lowerCoverPages = [{ layers: [{ type: 'text', content: '封面副标题' }, { type: 'text', content: '下方大标题' }] }];
  await coverHeadlineContext.prepareSpecBackdropRefs(lowerCoverSpec, lowerCoverPages);
  assert.deepEqual(JSON.parse(JSON.stringify(lowerCoverPages[0].layers[0].backdrop)), { type: 'custom', customId: 7 },
    'a 20px subtitle above the big title is not itself the cover big headline');
  assert.equal(lowerCoverPages[0].layers[1].backdrop, undefined,
    'only the topmost big headline on the cover is forbidden');

  // Necessity gate: optional candidates compete for a bounded per-page budget,
  // duplicate assets in the same page are suppressed, and required is never downgraded.
  const budgetContext = {
    window: {
      BackdropLibrary: fakeLibrary,
      BackdropSemantic: {
        async resolve(intent) {
          const id = intent.purpose === 'call_out_warning' ? 'image:71'
            : (intent.purpose === 'present_data' ? 'image:71' : 'image:72');
          return { ok: true, decision: 'use', id, reference: { type: 'custom', customId: Number(id.split(':')[1]) }, score: 10 };
        }
      }
    },
    BackdropLibrary: fakeLibrary, BackdropSemantic: null,
    Promise, Array, Number, String, Error, Object
  };
  budgetContext.BackdropSemantic = budgetContext.window.BackdropSemantic;
  vm.runInNewContext(backdropHarness, budgetContext);
  const budgetSpec = { pages: [{ layers: [
    { type: 'text', content: '高优先警示', backdropIntent: { use: 'optional', purpose: 'call_out_warning', priority: 'high' } },
    { type: 'text', content: '重复的同类素材', backdropIntent: { use: 'optional', purpose: 'present_data', priority: 'medium' } },
    { type: 'text', content: '低优先补充', backdropIntent: { use: 'optional', purpose: 'support_theme', priority: 'low' } }
  ] }] };
  const budgetPages = [{ layers: [{ type: 'text', content: '高优先警示' }, { type: 'text', content: '重复的同类素材' }, { type: 'text', content: '低优先补充' }] }];
  await budgetContext.prepareSpecBackdropRefs(budgetSpec, budgetPages);
  assert.deepEqual(JSON.parse(JSON.stringify(budgetPages[0].layers[0].backdrop)), { type: 'custom', customId: 71 });
  assert.equal(budgetPages[0].layers[1].backdrop, undefined, 'same asset reused on the same page must be suppressed');
  assert.equal(budgetPages[0].layers[2].backdrop, undefined,
    'halved per-page budget (1) leaves no slot for the next distinct ranked optional candidate');
  assert.ok(budgetContext.window.__lastBackdropNecessityGate.some(item => item.code === 'NECESSITY_BUDGET_DROPPED'));
  let distinctId = 80;
  const distinctBudgetContext = {
    window: {
      BackdropLibrary: fakeLibrary,
      BackdropSemantic: {
        async resolve() {
          const id = 'image:' + (distinctId++);
          return { ok: true, decision: 'use', id, reference: { type: 'custom', customId: Number(id.split(':')[1]) }, score: 10 };
        }
      }
    },
    BackdropLibrary: fakeLibrary, BackdropSemantic: null,
    Promise, Array, Number, String, Error, Object
  };
  distinctBudgetContext.BackdropSemantic = distinctBudgetContext.window.BackdropSemantic;
  vm.runInNewContext(backdropHarness, distinctBudgetContext);
  const manyOptionalSpec = { pages: [{ layers: [
    { type: 'text', content: '一', backdropIntent: { use: 'optional', purpose: 'support_theme', priority: 'low' } },
    { type: 'text', content: '二', backdropIntent: { use: 'optional', purpose: 'support_theme', priority: 'low' } },
    { type: 'text', content: '三', backdropIntent: { use: 'optional', purpose: 'support_theme', priority: 'low' } },
    { type: 'text', content: '四', backdropIntent: { use: 'optional', purpose: 'support_theme', priority: 'low' } }
  ] }] };
  const manyOptionalPages = [{ layers: ['一', '二', '三', '四'].map(content => ({ type: 'text', content })) }];
  await distinctBudgetContext.prepareSpecBackdropRefs(manyOptionalSpec, manyOptionalPages);
  assert.equal(manyOptionalPages[0].layers.filter(layer => layer.backdrop).length, 1,
    'halved per-page optional budget must cap backdrop saturation at 1');
  assert.ok(distinctBudgetContext.window.__lastBackdropNecessityGate.some(item => item.code === 'NECESSITY_BUDGET_DROPPED'));
  const requiredPlusOptionalSpec = { pages: [{ layers: [
    { type: 'text', content: '必需', backdropIntent: { use: 'required', purpose: 'call_out_warning', priority: 'high' } },
    { type: 'text', content: '可选一', backdropIntent: { use: 'optional', purpose: 'highlight_concept', priority: 'high' } },
    { type: 'text', content: '可选二', backdropIntent: { use: 'optional', purpose: 'support_theme', priority: 'low' } }
  ] }] };
  const requiredPlusOptionalPages = [{ layers: ['必需', '可选一', '可选二'].map(content => ({ type: 'text', content })) }];
  await budgetContext.prepareSpecBackdropRefs(requiredPlusOptionalSpec, requiredPlusOptionalPages);
  assert.deepEqual(JSON.parse(JSON.stringify(requiredPlusOptionalPages[0].layers[0].backdrop)), { type: 'custom', customId: 71 },
    'required must keep top priority within the per-page budget');
  assert.equal(requiredPlusOptionalPages[0].layers.filter(layer => layer.backdrop).length, 1,
    'halved per-page backdrop total (including required) must be capped at 1');

  // Required is prioritized but no longer exempt from the per-page total budget;
  // a dropped required emits an explicit diagnostic instead of being silently swallowed.
  let requiredBudgetId = 90;
  const requiredBudgetContext = {
    window: {
      BackdropLibrary: fakeLibrary,
      BackdropSemantic: {
        async resolve() {
          const id = 'image:' + (requiredBudgetId++);
          return { ok: true, decision: 'use', id, reference: { type: 'custom', customId: Number(id.split(':')[1]) }, score: 10 };
        }
      }
    },
    BackdropLibrary: fakeLibrary, BackdropSemantic: null,
    Promise, Array, Number, String, Error, Object
  };
  requiredBudgetContext.BackdropSemantic = requiredBudgetContext.window.BackdropSemantic;
  vm.runInNewContext(backdropHarness, requiredBudgetContext);
  const threeRequiredSpec = { pages: [{ layers: ['一', '二', '三'].map(content => ({
    type: 'text', content, backdropIntent: { use: 'required', purpose: 'call_out_warning', priority: 'high' }
  })) }] };
  const threeRequiredPages = [{ layers: ['一', '二', '三'].map(content => ({ type: 'text', content })) }];
  await requiredBudgetContext.prepareSpecBackdropRefs(threeRequiredSpec, threeRequiredPages);
  assert.equal(threeRequiredPages[0].layers.filter(layer => layer.backdrop).length, 1,
    'required intents must share the same halved per-page total budget of 1');
  assert.ok(requiredBudgetContext.window.__lastBackdropIntentWarnings.some(
    item => item.code === 'REQUIRED_BACKDROP_BUDGET_DROPPED'),
    'a required intent dropped by the budget must emit an explicit warning');

  // Strict brand context must reach the semantic resolver so brandModes and color
  // distance can gate custom backdrops without rewriting their pixels/CSS.
  let capturedBrandContext = null;
  const brandGateSemantic = {
    async resolve(intent, context) {
      capturedBrandContext = context;
      return { ok: true, decision: 'use', id: 'image:7', reference: { type: 'custom', customId: 7 } };
    }
  };
  const brandGateContext = {
    window: {
      BackdropLibrary: fakeLibrary, BackdropSemantic: brandGateSemantic,
      BrandManager: {
        getActiveColors() { return ['#263B32', '#F5F1E8']; },
        getAllColors() { return ['#263B32', '#F5F1E8']; },
        isStrictColors() { return true; }
      }
    },
    BackdropLibrary: fakeLibrary, BackdropSemantic: brandGateSemantic,
    getAllEffectsMaster() { return [{ id: 'effect-neon', family: 'neon-glow', intensity: 'high' }]; },
    inferSemantics(eff) { return { family: eff.family, intensity: eff.intensity }; },
    Promise, Array, Number, String, Error, Object
  };
  vm.runInNewContext(backdropHarness, brandGateContext);
  const brandGateSpec = { pages: [{ layers: [
    { type: 'text', content: '严格色彩下的论断', effectClass: 'effect-neon',
      backdropIntent: { use: 'required', purpose: 'emphasize_conclusion' } }
  ] }] };
  const brandGatePages = [{ layers: [{ type: 'text', content: '严格色彩下的论断' }] }];
  await brandGateContext.prepareSpecBackdropRefs(brandGateSpec, brandGatePages);
  assert.equal(capturedBrandContext && capturedBrandContext.brandMode, 'strict',
    'strict color mode must be passed into the semantic resolver');
  assert.deepEqual(JSON.parse(JSON.stringify(capturedBrandContext && capturedBrandContext.brandPalette)),
    ['#263B32', '#F5F1E8'], 'active brand palette must be passed into the semantic resolver');
  assert.equal(capturedBrandContext && capturedBrandContext.effectIntensity, 'high',
    'high-impact effect intensity must reach the semantic resolver for the local clash gate');
  const compactStart = specSource.indexOf('async function buildCompactSystemPrompt');
  const compactEnd = specSource.indexOf('window.buildCompactSystemPrompt', compactStart);
  const compactSection = specSource.slice(compactStart, compactEnd);
  assert.match(compactSection, /backdropIntent/);
  assert.match(compactSection, /拿不准选 none/);
  assert.match(compactSection, /封面最上面大标题.*禁止使用底衬/);
  assert.match(compactSection, /每页最多 1 个文字层使用底衬/);
  assert.match(compactSection, /装饰软纪律：底衬与特效允许并存/);
  assert.doesNotMatch(compactSection, /getAllBackdropsMaster|真实数字 sourceId|bcs-\[a-z0-9/);
  assert.match(specSource, /AI 不得直接输出底衬资源引用/);
  assert.match(specSource, /BackdropSemantic\.resolve\(intent, context, candidateSnapshot\)/);
  assert.match(specSource, /usedBackdropIds: usedBackdropIds\.slice\(\)/, 'MMR diversity must pass cross-page used IDs into the resolver');
  assert.match(specSource, /usedBackdropSignatures: usedBackdropSignatures\.slice\(\)/, 'MMR diversity must pass semantic signatures into the resolver');
  assert.match(specSource, /selectionKey: planRotationSeed/, 'MMR diversity must pass a deterministic rotation seed per layer');
  assert.match(backdropSemanticSource, /var USED_BACKDROP_PENALTY = 10/, 'MMR soft penalty must keep relevance primary');
  assert.match(backdropSemanticSource, /function rotationScore\(seed, id\)/, 'MMR must break ties by deterministic rotation, not pinned name order');
  assert.match(specSource, /先复核并应用所有已成功解析的本地引用/);
  assert.match(specSource, /forbiddenResourceKeys\.forEach\(key => \{ delete targetLayer\[key\]; \}\)/,
    'direct AI asset references must be stripped before a restored candidate is rendered');
  assert.match(md, /普通页每页围绕一个明确主题组织，可包含多个彼此相关的观点/,
    'ordinary pages must retain several related information blocks instead of collapsing to one text block');
  assert.match(md, /不得删除原文中的有效观点、数据、证据或案例/,
    'overflow handling must preserve meaningful source information');
  assert.match(md, /按语义边界把完整内容组拆到后续页面/,
    'overflow must be handled by semantic pagination, not content deletion');
  assert.doesNotMatch(md, /DELETE last 1 line|DELETE this layer entirely/,
    'the AI contract must never instruct destructive content removal to fit a page');
  assert.match(md, /同一信息组内部必须有真实主次[\s\S]*组内元素可以紧凑/,
    'ordinary-page visual groups must express internal typography hierarchy and reading order');
  assert.match(md, /封面与普通页中，同一视觉组合[\s\S]*容器\/形状必须填写相同的非空 groupId/,
    'the AI contract must assign the same group id to related text and its visual container');
  assert.match(specSource, /hasOwnProperty\.call\(src, 'groupId'\)[\s\S]*layer\.groupId = src\.groupId/,
    'AI visual group ids must survive layer normalization before A/B/C rendering');
  assert.match(specSource, /use: 'none', purpose: 'other', semanticTags: \[\], visualTone: \[\]/,
    'missing backdropIntent must fall back to none and must not infer purpose from headline/body role');
  assert.doesNotMatch(specSource, /headline: 'emphasize_conclusion', subheadline: 'highlight_concept'/,
    'role labels must not be used to infer backdrop intent purpose');
  // Two-channel decoupling: backdrop restraint must not leak into global richness.
  assert.match(md, /通道边界（重要）.*只作用于底衬这一个维度/,
    'contract must declare the channel boundary so backdrop restraint stays local');
  assert.match(md, /### 封面页丰富度专章（最大标题禁底衬，但封面整体必须丰富）/,
    'cover richness chapter must decouple cover impact from backdrop restraint');
  assert.doesNotMatch(md, /不要为了"显得丰富"给每页都加装饰/);
  assert.doesNotMatch(specSource, /不要为了"显得丰富"给每页都加装饰/,
    'the global-restraint leakage sentence must be removed from buildDeepSeekPrompt');
  assert.match(specSource, /通道边界（重要）.*仅约束底衬这一个维度/,
    'buildDeepSeekPrompt must declare that backdrop restraint does not reduce richness');
  assert.match(specSource, /优先合并为 3-4 页，仅当单页所有文字图层高度之和超过 566px 预算/,
    'page count must be driven by the 566px budget rather than subjective splitting');
  assert.match(specSource, /最大标题之外，副标题\/标签层.*高冲击特效.*副标题色块标签.*行内装饰/,
    'cover must build richness outside the top headline');
  assert.match(specSource, /输出 3 份完整、独立、可单独解析的 douyin-cover-spec JSON（方案 A\/B\/C）/,
    'the chunk-based AI task must request the same three independent JSON plans as the contract');
  assert.match(specSource, /const richnessScore = Math\.min\(10, coverRichness \+ layoutRichness\)/,
    'quality score must quantify cover/layout richness independently of backdrops');
  assert.doesNotMatch(specSource, /if \(hasBackdrop > 0\) layoutRichness/,
    'richness score must not depend on backdrops');
  const previewStart = importUiSource.indexOf('async function doPreview()');
  const previewEnd = importUiSource.indexOf('function injectPlanSwitcher', previewStart);
  const multiPreview = importUiSource.slice(previewStart, previewEnd);
  assert.doesNotMatch(multiPreview, /const validation = runValidate\(item\.spec\)[\s\S]*?continue;/,
    'multi-plan preview must not let the added validation gate discard every previously renderable alternative');
  assert.match(multiPreview, /await prepareSpecBackdropRefs\(item\.spec, normalized\)/,
    'each alternative must still attempt local semantic backdrop resolution');
  assert.match(multiPreview, /let backdropWarnings = \[\]/);
  assert.match(multiPreview, /backdropWarnings: backdropWarnings/,
    'backdrop preparation failures must remain visible on their own A/B/C candidate');
  assert.doesNotMatch(multiPreview, /blockingBackdropErrors|if \(backdropApplyErrors\.length\)[\s\S]*?continue;/,
    'backdrop matching failures must not discard the whole cover alternative');
  assert.match(multiPreview, /reason: 'NO_VALID_CANDIDATES'/,
    'genuinely empty or structurally unusable alternatives must still report failure');
  assert.match(multiPreview, /const switched = injectPlanSwitcher\(planMeta, plansByLabel\)/,
    'multi-plan preview must verify that the default plan actually entered the canvas');
  assert.match(multiPreview, /backdropComplete: candidateWarnings\.length === 0/,
    'the preview result must distinguish a rendered plan from complete backdrop matching');
  assert.match(importUiSource, /previewResult\.backdropComplete === false/,
    'the pasted-reply flow must report incomplete backdrop matching while keeping the canvas preview');
  assert.match(importUiSource, /部分底衬意图未能匹配或应用/,
    'the pasted-reply warning must distinguish backdrop incompleteness from failure to render A/B/C');
  assert.match(importUiSource, /previewResult = await doPreview\(\)/);
  assert.match(importUiSource, /previewResult\.ok !== true \|\| previewResult\.applied !== true/,
    'AI reply success must depend on actual canvas application, not only JSON parsing');

  // Exercise the actual A/B/C switcher: each prepared plan must retain only its
  // own local backdrop reference, including user edits cached while switching.
  function extractFunction(source, signature) {
    const start = source.indexOf(signature);
    assert.notEqual(start, -1, 'missing function: ' + signature);
    const open = source.indexOf('{', start);
    let depth = 0;
    for (let i = open; i < source.length; i++) {
      if (source[i] === '{') depth++;
      else if (source[i] === '}') {
        depth--;
        if (depth === 0) return source.slice(start, i + 1);
      }
    }
    throw new Error('unterminated function: ' + signature);
  }
  class FakeNode {
    constructor(tag) {
      this.tagName = tag;
      this.style = {};
      this.dataset = {};
      this.children = [];
      this.listeners = {};
      this.className = '';
      this.textContent = '';
      this.firstChild = null;
    }
    addEventListener(type, callback) { this.listeners[type] = callback; }
    appendChild(node) { this.children.push(node); this.firstChild = this.children[0] || null; return node; }
    insertBefore(node) { this.children.unshift(node); this.firstChild = node; return node; }
    querySelectorAll(selector) {
      return selector === '.ai-plan-btn' ? this.children.filter(node => node.className === 'ai-plan-btn') : [];
    }
    getBoundingClientRect() { return { left: 10, top: 20 }; }
    removeEventListener() {}
    scrollIntoView() {}
  }
  const switcherContainer = new FakeNode('container');
  let canvasAvailable = true;
  const fakeDocument = {
    body: new FakeNode('body'),
    querySelector(selector) { return selector === '.canvas-container' && canvasAvailable ? switcherContainer : null; },
    getElementById() { return null; },
    createElement(tag) { return new FakeNode(tag); }
  };
  const switcherWindow = { addEventListener() {}, removeEventListener() {}, __aiRefreshStepper() {} };
  const switcherState = {
    pages: [{ id: 'page-A', layers: [{ type: 'text', content: 'A 原文', backdrop: { type: 'custom', customId: 7 } }] }],
    currentPageId: 'page-A', selectedLayerId: null, selectedLayerIds: [], editingLayerId: null,
    history: { record() {} }
  };
  switcherWindow.state = switcherState;
  const switcherContext = {
    window: switcherWindow, document: fakeDocument, state: switcherState,
    renderAll() {}, applyBackgroundToCanvases() {}, showResult() {},
    JSON, Date, Array, Object, String, Math
  };
  const removeSwitcherFunction = extractFunction(importUiSource, 'function removePlanSwitcher()');
  const switcherFunction = extractFunction(importUiSource, 'function injectPlanSwitcher(planMeta, plansByLabel)');
  vm.runInNewContext(removeSwitcherFunction + '\n' + switcherFunction, switcherContext);
  const planPages = {
    A: [{ id: 'page-A', layers: [{ type: 'text', content: 'A 原文', backdrop: { type: 'custom', customId: 7 } }] }],
    B: [{ id: 'page-B', layers: [{ type: 'text', content: 'B 原文', backdrop: { type: 'custom-css', customStyleId: 'bcs-12345678' } }] }],
    C: [{ id: 'page-C', layers: [{ type: 'text', content: 'C 原文' }] }]
  };
  switcherWindow.__currentActivePlanLabel = 'A';
  assert.equal(switcherContext.injectPlanSwitcher([{ label: 'A', pageCount: 1 }, { label: 'B', pageCount: 1 }, { label: 'C', pageCount: 1 }], planPages), true,
    'switcher must confirm that the default plan was applied to the canvas');
  const planButtons = fakeDocument.body.children[0].querySelectorAll('.ai-plan-btn');
  assert.equal(planButtons.length, 3, 'A/B/C switcher must expose all three validated plans');
  planButtons[1].listeners.click({ stopPropagation() {} });
  assert.equal(switcherState.pages[0].layers[0].backdrop.customStyleId, 'bcs-12345678',
    'switching to B must apply B CSS backdrop, not A image backdrop');
  switcherState.pages[0].layers[0].content = 'B 用户修改';
  planButtons[2].listeners.click({ stopPropagation() {} });
  assert.equal(switcherState.pages[0].layers[0].backdrop, undefined,
    'switching to C must preserve its explicit no-backdrop decision');
  planButtons[0].listeners.click({ stopPropagation() {} });
  assert.equal(switcherState.pages[0].layers[0].backdrop.customId, 7,
    'switching back to A must restore A image backdrop');
  planButtons[1].listeners.click({ stopPropagation() {} });
  assert.equal(switcherState.pages[0].layers[0].content, 'B 用户修改',
    'switching back to B must restore B user edits');
  assert.equal(switcherState.pages[0].layers[0].backdrop.customStyleId, 'bcs-12345678',
    'B cache must retain its own CSS backdrop without cross-plan reference leakage');
  // A new A/B/C presentation must rebuild from its own backdrop refs, never inherit
  // a previous round's cached user edits/backdrops for the same plan label.
  switcherWindow.__aiPlansCache = { A: [{ id: 'stale-page', layers: [{ type: 'text', content: '旧轮缓存', backdrop: { type: 'custom-css', customStyleId: 'bcs-stale-0001' } }] }] };
  switcherWindow.__currentActivePlanLabel = 'B';
  switcherContext.injectPlanSwitcher([{ label: 'A', pageCount: 1 }], { A: planPages.A });
  assert.equal(switcherState.pages[0].layers[0].backdrop && switcherState.pages[0].layers[0].backdrop.customId, 7,
    'a fresh A/B/C presentation must use its own backdrop reference instead of a stale cached plan');
  assert.equal(switcherState.pages[0].layers[0].content, 'A 原文',
    'a fresh A/B/C presentation must not restore stale cached page content');
  const pagesBeforeMissingCanvas = JSON.stringify(switcherState.pages);
  canvasAvailable = false;
  assert.equal(switcherContext.injectPlanSwitcher([{ label: 'A', pageCount: 1 }], { A: planPages.A }), false,
    'missing canvas container must be reported as an application failure');
  assert.equal(JSON.stringify(switcherState.pages), pagesBeforeMissingCanvas,
    'missing canvas container must not mutate the project pages');

  // Safe-area rejection happens before validateSpec declares its warnings array.
  const applyStart = specSource.indexOf('async function applyCoverSpec(spec, options)');
  const validateStart = specSource.indexOf('const { ok, errors, warnings } = validateSpec(spec);', applyStart);
  assert.ok(applyStart >= 0 && validateStart > applyStart, 'applyCoverSpec validation order must remain explicit');
  const earlySafeAreaGuard = specSource.slice(applyStart, validateStart);
  assert.doesNotMatch(earlySafeAreaGuard, /warnings, applied: false/,
    'early safe-area rejection must not read the not-yet-declared warnings variable');

  // Cover contrast estimates must inspect the actual hero title, not whichever text layer happens to be first.
  const readabilityStart = specSource.indexOf('function estimateCoverReadability(spec)');
  const readabilityEnd = specSource.indexOf('window.estimateCoverReadability = estimateCoverReadability;', readabilityStart);
  assert.ok(readabilityStart >= 0 && readabilityEnd > readabilityStart, 'estimateCoverReadability must exist');
  const readabilityFn = specSource.slice(readabilityStart, readabilityEnd);
  const readabilitySandbox = {
    window: {},
    getAllBgPresets() { return []; },
    Utils: {
      hex: { isValid() { return true; } },
      color: { contrastRatio() { return 5.2; } }
    },
    Number, String, Array, Math, isFinite
  };
  vm.runInNewContext(readabilityFn + '\nwindow.estimateCoverReadability = estimateCoverReadability;', readabilitySandbox);
  const coverReadability = readabilitySandbox.window.estimateCoverReadability({
    pages: [{
      bg: { color1: '#ffffff' },
      layers: [
        { type: 'text', content: '眉题', fontSize: '16px', color: '#111111', width: 100, height: 20 },
        { type: 'text', content: '真正的封面主标题', fontSize: '52px', color: '#263B32', bold: true, width: 300, height: 120 }
      ]
    }]
  });
  assert.equal(coverReadability.textColor, '#263B32',
    'cover readability must evaluate the largest hero title rather than the first small label');

  // Candidate ranking: quality is primary; cover readability breaks equal-quality ties.
  const rankStart = importUiSource.indexOf('function rankSpecsLocal(specs)');
  const rankEnd = importUiSource.indexOf('function openPreviewOverlay', rankStart);
  assert.ok(rankStart >= 0 && rankEnd > rankStart, 'rankSpecsLocal must exist before preview rendering');
  const rankFn = importUiSource.slice(rankStart, rankEnd);
  const rankSandbox = {
    window: {},
    scoreSpecQuality(spec) { return { total: spec.quality }; },
    estimateCoverReadability(spec) { return { risk: spec.risk, contrast: spec.contrast }; },
    String, Array, Math
  };
  vm.runInNewContext(rankFn + '\nwindow.rankSpecsLocal = rankSpecsLocal;', rankSandbox);
  const ranked = rankSandbox.window.rankSpecsLocal([
    { quality: 80, risk: 'high', pages: [{ layers: [{ type: 'text', content: '低对比方案' }] }] },
    { quality: 80, risk: 'low', pages: [{ layers: [{ type: 'text', content: '高对比方案' }] }] },
    { quality: 81, risk: 'high', pages: [{ layers: [{ type: 'text', content: '质量优先方案' }] }] }
  ]);
  assert.equal(ranked[0].title, '质量优先方案', 'overall quality remains the primary ranking criterion');
  assert.equal(ranked[1].title, '高对比方案', 'readability breaks equal-quality ties in favor of the safer cover');
  assert.equal(ranked[2].title, '低对比方案', 'high contrast risk loses an equal-quality tie');

  // Visual richness scoring: decoupled from backdrops, rewards cover hierarchy.
  const scoreStart = specSource.indexOf('function scoreSpecQuality(spec)');
  assert.notEqual(scoreStart, -1, 'scoreSpecQuality must exist');
  const scoreEnd = specSource.indexOf('window.scoreSpecQuality = scoreSpecQuality;', scoreStart);
  assert.notEqual(scoreEnd, -1, 'scoreSpecQuality must be exposed');
  const scoreFn = specSource.slice(scoreStart, scoreEnd);
  const scoreSandbox = { window: {}, console: { log() {}, warn() {} }, Set, Math, Array, String, Number, JSON };
  vm.runInNewContext(scoreFn + '\nwindow.scoreSpecQuality = scoreSpecQuality;', scoreSandbox);
  const richSpec = {
    pages: [{
      layers: [
        { type: 'text', content: '主标题', fontSize: '48px', effectClass: 'effect-neon', bgColor: 'transparent' },
        { type: 'text', content: '副<span style="color:#fff">标题</span>', fontSize: '28px', bgColor: '#263B32', bgRadius: 6, bgPadding: 4 },
        { type: 'text', content: '标签', fontSize: '18px', bgColor: '#F5F1E8' }
      ]
    }]
  };
  const plainSpec = {
    pages: [{
      layers: [
        { type: 'text', content: '主标题', fontSize: '28px', bgColor: 'transparent' },
        { type: 'text', content: '说明', fontSize: '28px', bgColor: 'transparent' }
      ]
    }]
  };
  const qRich = scoreSandbox.window.scoreSpecQuality(richSpec);
  const qPlain = scoreSandbox.window.scoreSpecQuality(plainSpec);
  assert.ok(qRich.richness && qRich.richness.score > qPlain.richness.score,
    'rich cover must score higher on visual richness than a plain one');
  assert.equal(qRich.richness.cover.fontSizes, 3, 'cover richness must count distinct font sizes');
  assert.equal(qRich.richness.cover.bgTags, 2, 'cover richness must count bgColor tags, not backdrops');
  assert.equal(qRich.total + qPlain.total > 0, true);
  const richnessBlock = scoreFn.slice(scoreFn.indexOf('const coverLayers'), scoreFn.indexOf('return { total, dim, richness };'));
  assert.doesNotMatch(richnessBlock, /hasBackdrop/, 'richness scoring must not depend on backdrops');

  process.stdout.write('AI semantic-backdrop prompt and local resolution tests passed\n');
})().catch(error => { console.error(error); process.exitCode = 1; });
