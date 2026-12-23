'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const generatorSource = fs.readFileSync(__dirname + '/../js/ai-spec-generator.js', 'utf8');
const specSource = fs.readFileSync(__dirname + '/../js/ai-spec.js', 'utf8');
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
  assert.match(md, /不能把普通正文默认判为 none/);
  assert.match(md, /拿不准时用 optional/);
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
  const compactStart = specSource.indexOf('async function buildCompactSystemPrompt');
  const compactEnd = specSource.indexOf('window.buildCompactSystemPrompt', compactStart);
  const compactSection = specSource.slice(compactStart, compactEnd);
  assert.match(compactSection, /backdropIntent/);
  assert.match(compactSection, /普通解释段若承载关键因果\/论据\/背景应标 optional/);
  assert.match(compactSection, /拿不准选 optional/);
  assert.doesNotMatch(compactSection, /getAllBackdropsMaster|真实数字 sourceId|bcs-\[a-z0-9/);
  assert.match(specSource, /AI 不得直接输出底衬资源引用/);
  assert.match(specSource, /BackdropSemantic\.resolve\(intent, context, candidateSnapshot\)/);
  assert.match(specSource, /先复核并应用所有已成功解析的本地引用/);
  assert.match(specSource, /forbiddenResourceKeys\.forEach\(key => \{ delete targetLayer\[key\]; \}\)/,
    'direct AI asset references must be stripped before a restored candidate is rendered');
  assert.match(specSource, /use: 'optional', purpose: 'other', semanticTags: \[\], visualTone: \[\]/,
    'missing backdropIntent must remain optional and must not infer purpose from headline/body role');
  assert.doesNotMatch(specSource, /headline: 'emphasize_conclusion', subheadline: 'highlight_concept'/,
    'role labels must not be used to infer backdrop intent purpose');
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

  process.stdout.write('AI semantic-backdrop prompt and local resolution tests passed\n');
})().catch(error => { console.error(error); process.exitCode = 1; });
