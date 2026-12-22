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

async function runGenerator(backdrops) {
  const window = makeWindow(backdrops);
  const sandbox = {
    window, console: { log() {}, warn() {} }, Date,
    BackdropLibrary: window.BackdropLibrary, BrandManager: window.BrandManager,
    EffectPrefs: window.EffectPrefs, AppSelfTest: window.AppSelfTest,
    getAllEffectsMaster() { return []; }, getEffectCategory() { return 'text'; },
    inferSemantics() { return null; }, getLastStyle() { return null; },
    exportCanvasAsSpec() { return null; },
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

(async () => {
  const candidates = [
    { id: 'image:7', kind: 'image', name: '真实图片底衬' },
    { id: 'css:bcs-12345678', kind: 'css', name: '真实 CSS 底衬' }
  ];
  const generated = await runGenerator(candidates);
  const md = generated.markdown;
  assert.match(md, /每套方案的封面页（pages\[0\]）必须/);
  assert.match(md, /其他文字层可以 backdrop: null/);
  assert.match(md, /image:7/);
  assert.match(md, /css:bcs-12345678/);
  assert.deepEqual(
    JSON.parse(JSON.stringify(generated.window.AiSpecGeneratorPrompt.toBackdropReference(candidates[1]))),
    { type: 'custom-css', customStyleId: 'bcs-12345678' }
  );
  const topExample = firstJsonAfter(md, '## 1. 顶层结构');
  assert.deepEqual(JSON.parse(JSON.stringify(topExample.pages[0].layers[0].backdrop)), { type: 'custom', customId: 7 });
  const minimalExample = firstJsonAfter(md, '## 6f. 最小可用输出');
  assert.deepEqual(JSON.parse(JSON.stringify(minimalExample.pages[0].layers[0].backdrop)), { type: 'custom', customId: 7 });
  const fewShot = firstJsonAfter(md, '## 8. Few-shot 参考');
  assert.deepEqual(JSON.parse(JSON.stringify(fewShot.pages[0].layers[0].backdrop)), { type: 'custom', customId: 7 });
  assert.equal(fewShot.pages[1].layers[0].backdrop, null);
  const noCandidates = await runGenerator([]);
  assert.match(noCandidates.markdown, /当前本地没有可用自定义底衬/);
  const noCandidateExample = firstJsonAfter(noCandidates.markdown, '## 1. 顶层结构');
  assert.equal(noCandidateExample.pages[0].layers[0].backdrop, null);
  function extractTopLevelFunction(source, name) {
    const start = source.indexOf('async function ' + name + '(');
    assert.notEqual(start, -1, 'missing helper: ' + name);
    const end = source.indexOf('\n}\n', start);
    assert.notEqual(end, -1, 'unterminated helper: ' + name);
    return source.slice(start, end + 3);
  }
  const backdropHarness = [
    extractTopLevelFunction(specSource, 'validateCustomBackdropRefs'),
    extractTopLevelFunction(specSource, 'validateCustomBackdropUsage'),
    extractTopLevelFunction(specSource, 'applySpecBackdropRefsThroughLibrary'),
    extractTopLevelFunction(specSource, 'prepareSpecBackdropRefs')
  ].join('\n');
  const known = new Set(['image:7', 'css:bcs-12345678']);
  let appliedCount = 0;
  const fakeLibrary = {
    async getAllBackdropsMaster() { return Array.from(known).map(id => ({ id })); },
    async getBackdropById(id) { return known.has(id) ? { id } : null; },
    async applyBackdropToLayer(layer, id) {
      appliedCount++;
      if (id === 'none') { delete layer.backdrop; return true; }
      if (id.startsWith('image:')) layer.backdrop = { type: 'custom', customId: Number(id.slice(6)) };
      else if (id.startsWith('css:')) layer.backdrop = { type: 'custom-css', customStyleId: id.slice(4) };
      else return false;
      return true;
    }
  };
  const backdropContext = { window: { BackdropLibrary: fakeLibrary }, BackdropLibrary: fakeLibrary, Promise, Array, Number, String, Error };
  vm.runInNewContext(backdropHarness, backdropContext);
  const multiSpec = { pages: [{ layers: [
    { type: 'text', backdrop: { type: 'custom', customId: 7 } },
    { type: 'text', backdrop: { type: 'custom-css', customStyleId: 'bcs-12345678' } }
  ] }] };
  const normalizedPages = JSON.parse(JSON.stringify(multiSpec.pages));
  const applyErrors = await backdropContext.prepareSpecBackdropRefs(multiSpec, normalizedPages);
  assert.deepEqual(JSON.parse(JSON.stringify(applyErrors)), []);
  assert.deepEqual(JSON.parse(JSON.stringify(normalizedPages[0].layers[0].backdrop)), { type: 'custom', customId: 7 });
  assert.deepEqual(JSON.parse(JSON.stringify(normalizedPages[0].layers[1].backdrop)), { type: 'custom-css', customStyleId: 'bcs-12345678' });
  assert.equal(appliedCount, 2, 'both image and CSS refs must be applied through BackdropLibrary');
  const invalidSpec = { pages: [{ layers: [{ type: 'text', backdrop: { type: 'custom', customId: 404 } }] }] };
  const invalidErrors = await backdropContext.prepareSpecBackdropRefs(invalidSpec, JSON.parse(JSON.stringify(invalidSpec.pages)));
  assert.equal(invalidErrors.length, 1, 'missing local IDs must be rejected');
  const noUsageSpec = { pages: [{ notes: '', layers: [{ type: 'text', backdrop: null }] }] };
  const noUsageErrors = await backdropContext.prepareSpecBackdropRefs(noUsageSpec, JSON.parse(JSON.stringify(noUsageSpec.pages)));
  assert.equal(noUsageErrors.length, 1, 'available local candidates must not be silently ignored');
  const explainedNoneSpec = { pages: [{ notes: '不使用底衬原因：现有底衬都会遮挡标题中的细字，降低识别度。', layers: [{ type: 'text', backdrop: null }] }] };
  const explainedNoneErrors = await backdropContext.prepareSpecBackdropRefs(explainedNoneSpec, JSON.parse(JSON.stringify(explainedNoneSpec.pages)));
  assert.deepEqual(JSON.parse(JSON.stringify(explainedNoneErrors)), [], 'none remains legal with a concrete explanation');
  const emptyLibrary = { async getAllBackdropsMaster() { return []; } };
  const emptyContext = { window: { BackdropLibrary: emptyLibrary }, BackdropLibrary: emptyLibrary };
  vm.runInNewContext(backdropHarness, emptyContext);
  const noBackdropSpec = { pages: [{ layers: [{ type: 'text', backdrop: null }] }] };
  assert.deepEqual(JSON.parse(JSON.stringify(await emptyContext.prepareSpecBackdropRefs(noBackdropSpec, JSON.parse(JSON.stringify(noBackdropSpec.pages))))), []);
  const previewStart = importUiSource.indexOf('async function doPreview()');
  const previewEnd = importUiSource.indexOf('function injectPlanSwitcher', previewStart);
  const multiPreview = importUiSource.slice(previewStart, previewEnd);
  assert.match(multiPreview, /runValidate\(item\.spec\)/);
  assert.match(multiPreview, /await prepareSpecBackdropRefs\(item\.spec, normalized\)/);

  const compactStart = specSource.indexOf('async function buildCompactSystemPrompt');
  const compactEnd = specSource.indexOf('window.buildCompactSystemPrompt', compactStart);
  const compactSection = specSource.slice(compactStart, compactEnd);
  assert.match(compactSection, /每套方案封面页至少一个主标题\/副标题必须实际引用候选/);
  assert.match(specSource, /页面背景与文字图层自定义底衬是两种不同字段/);
  assert.match(specSource, /本地存在自定义底衬候选，但封面页没有引用任何候选/);
  assert.match(specSource, /不使用底衬原因：/);
  process.stdout.write('AI custom-backdrop prompt tests passed\n');
})().catch(error => { console.error(error); process.exitCode = 1; });
