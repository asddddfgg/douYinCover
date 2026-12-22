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
  return { window, markdown: await sandbox.generateAiSpecMarkdown() };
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
  const end = source.indexOf('\n}\n', start);
  assert.notEqual(end, -1, 'unterminated helper: ' + name);
  return source.slice(start, end + 3);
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
  assert.match(md, /不设置每页或每套方案最低底衬数量/);
  assert.doesNotMatch(md, /image:7|bcs-12345678/, 'model prompt must not contain local asset IDs');
  assert.doesNotMatch(md, /"type": "custom-css"|customStyleId.*真实 sourceId/);
  const topExample = firstJsonAfter(md, '## 1. 顶层结构');
  assert.equal(topExample.pages[0].layers[0].backdrop, undefined);
  assert.equal(topExample.pages[0].layers[0].backdropIntent.use, 'optional');
  const minimalExample = firstJsonAfter(md, '## 6f. 最小可用输出');
  assert.equal(minimalExample.pages[0].layers[0].backdrop, undefined);
  assert.ok(minimalExample.pages[0].layers[0].backdropIntent);
  const fewShot = firstJsonAfter(md, '## 8. Few-shot 参考');
  assert.equal(fewShot.pages[0].layers[0].backdrop, undefined);
  assert.equal(fewShot.pages[1].layers[0].backdropIntent.use, 'none');

  const styleLeak = await runGenerator(localInventory, {
    format: 'douyin-cover-spec', version: 1,
    pages: [{ layers: [{ type: 'text', content: '参考', backdrop: { type: 'custom-css', customStyleId: 'bcs-12345678' } }] }]
  });
  assert.doesNotMatch(styleLeak.markdown, /bcs-12345678|customStyleId.*bcs-/,
    'current-canvas style reference must not leak local backdrop identity');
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

  const forgedSpec = { pages: [{ layers: [
    { type: 'text', content: '伪造引用', backdrop: { type: 'custom', customId: 7 } }
  ] }] };
  const forgedPages = [{ layers: [{ type: 'text', content: '伪造引用' }] }];
  const forgedErrors = await backdropContext.prepareSpecBackdropRefs(forgedSpec, forgedPages);
  assert.equal(forgedErrors.length, 1, 'direct model asset references must be rejected');

  const missingSemanticContext = {
    window: { BackdropLibrary: fakeLibrary }, BackdropLibrary: fakeLibrary,
    Promise, Array, Number, String, Error, Object
  };
  vm.runInNewContext(backdropHarness, missingSemanticContext);
  const missingErrors = await missingSemanticContext.prepareSpecBackdropRefs(aiSpec, normalizedPages);
  assert.equal(missingErrors.length, 1, 'missing semantic resolver must fail closed');

  const compactStart = specSource.indexOf('async function buildCompactSystemPrompt');
  const compactEnd = specSource.indexOf('window.buildCompactSystemPrompt', compactStart);
  const compactSection = specSource.slice(compactStart, compactEnd);
  assert.match(compactSection, /backdropIntent/);
  assert.doesNotMatch(compactSection, /getAllBackdropsMaster|真实数字 sourceId|bcs-\[a-z0-9/);
  assert.match(specSource, /AI 不得直接输出底衬资源引用/);
  assert.match(specSource, /BackdropSemantic\.resolve\(intent, context, candidateSnapshot\)/);
  const previewStart = importUiSource.indexOf('async function doPreview()');
  const previewEnd = importUiSource.indexOf('function injectPlanSwitcher', previewStart);
  const multiPreview = importUiSource.slice(previewStart, previewEnd);
  assert.match(multiPreview, /runValidate\(item\.spec\)/);
  assert.match(multiPreview, /await prepareSpecBackdropRefs\(item\.spec, normalized\)/);
  process.stdout.write('AI semantic-backdrop prompt and local resolution tests passed\n');
})().catch(error => { console.error(error); process.exitCode = 1; });
