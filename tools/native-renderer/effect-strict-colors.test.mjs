import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const effectsSource = await readFile(fileURLToPath(new URL('../../js/effects.js', import.meta.url)), 'utf8');
const guardSource = await readFile(fileURLToPath(new URL('../../js/effect-brand-guard.js', import.meta.url)), 'utf8');
const stackSource = await readFile(fileURLToPath(new URL('../../js/effect-stack.js', import.meta.url)), 'utf8');
const backdropSource = await readFile(fileURLToPath(new URL('../../js/backdrop-brand.js', import.meta.url)), 'utf8');
const aiSpecSource = await readFile(fileURLToPath(new URL('../../js/ai-spec.js', import.meta.url)), 'utf8');
const brandManagerSource = await readFile(fileURLToPath(new URL('../../js/brand-manager.js', import.meta.url)), 'utf8');

function loadEffectRenderer(strictColors, activeColors = ['#00AAFF']) {
  const effect = {
    id: 'effect-fire',
    name: '烈火熔岩',
    params: {
      c1: { type: 'color', default: '#ff4500' },
      c2: { type: 'color', default: '#ff8c00' },
      c3: { type: 'color', default: '#ffff00' }
    },
    template: 'background-image: linear-gradient(to bottom, {c1} 0%, {c2} 50%, {c3} 100%); text-shadow: 0 0 10px rgba(255,69,0,0.6);'
  };
  const window = {
    BrandManager: {
      isStrictColors: () => strictColors,
      getActiveColors: () => activeColors
    },
    getAllEffectsMaster: () => [effect],
    getEffectParamsDef: () => effect.params
  };
  const context = vm.createContext({ window, console });
  vm.runInContext(guardSource, context, { filename: 'effect-brand-guard.js' });
  const start = effectsSource.indexOf('function renderTemplate(');
  const end = effectsSource.indexOf('window.renderTemplate = renderTemplate;', start);
  assert.ok(start >= 0 && end > start, 'effect renderer functions must remain present');
  vm.runInContext(
    effectsSource.slice(start, end) + '\nwindow.renderEffectCss = renderEffectCss;',
    context,
    { filename: 'effects-renderer.js' }
  );
  return window;
}

test('strict color mode rewrites effect CSS colors but preserves the effect mechanism', () => {
  const window = loadEffectRenderer(true);
  const css = window.renderEffectCss('effect-fire', {});
  assert.match(css, /linear-gradient/);
  assert.match(css, /text-shadow/);
  assert.match(css, /#00AAFF/);
  assert.match(css, /rgba\(0,170,255,0\.6\)/);
  assert.doesNotMatch(css, /#ff4500|#ff8c00|#ffff00|255,69,0/i);
});

test('disabling strict color mode preserves the effect original colors', () => {
  const window = loadEffectRenderer(false);
  const css = window.renderEffectCss('effect-fire', {});
  assert.match(css, /#ff4500/);
  assert.match(css, /#ff8c00/);
  assert.match(css, /#ffff00/);
});

test('strict color mode preserves effect mechanisms but neutralizes colors when the brand palette is empty', () => {
  const window = loadEffectRenderer(true, []);
  const css = window.renderEffectCss('effect-fire', {});
  assert.match(css, /linear-gradient/);
  assert.match(css, /text-shadow/);
  assert.doesNotMatch(css, /#ff4500|#ff8c00|#ffff00|255,69,0/i);
  assert.match(css, /#(?:000000|808080|FFFFFF)/i);
  const params = window.EffectBrandGuard.resolveEffectParams('effect-fire', {}, []);
  assert.ok(['#000000', '#808080', '#FFFFFF'].includes(params.params.c1.toUpperCase()));
});

test('effect stack keeps renderable effects even when their color metadata is not brand-safe', () => {
  const window = {
    VisualRegistry: {
      getSnapshot: () => ({
        presets: [{ id: 'effect-fire', name: '烈火熔岩', family: 'gradient', preset: 'fire-gradient',
          category: 'glyph', status: 'renderable', brandSafe: false, params: {} }]
      })
    }
  };
  const context = vm.createContext({ window });
  vm.runInContext(stackSource, context, { filename: 'effect-stack.js' });
  assert.deepEqual(window.EffectStack.listPresets().map(item => item.id), ['effect-fire']);
});


test('strict color toggle controls effect parameter rewriting', () => {
  const strict = loadEffectRenderer(true);
  const strictResult = strict.EffectBrandGuard.resolveEffectParams('effect-fire', {}, ['#00AAFF']);
  assert.equal(strictResult.params.c1, '#00AAFF');

  const relaxed = loadEffectRenderer(false);
  const relaxedResult = relaxed.EffectBrandGuard.resolveEffectParams('effect-fire', {}, ['#00AAFF']);
  assert.equal(Object.prototype.hasOwnProperty.call(relaxedResult.params, 'c1'), false);
  assert.deepEqual(JSON.parse(JSON.stringify(relaxedResult.changes)), []);
});

function loadBackdropBrand(strictColors, activeColors = ['#00AAFF']) {
  const window = {
    BrandManager: {
      isStrictColors: () => strictColors,
      getActiveColors: () => activeColors,
      getAllColors: () => activeColors
    }
  };
  const context = vm.createContext({ window, console });
  vm.runInContext(guardSource, context, { filename: 'effect-brand-guard.js' });
  vm.runInContext(backdropSource, context, { filename: 'backdrop-brand.js' });
  return window.BackdropBrand;
}

test('strict color toggle controls backdrop color normalization without removing the backdrop', () => {
  const relaxed = loadBackdropBrand(false);
  const relaxedLayer = { color: '#000000', backdrop: { type: 'custom', color: '#FF0000' } };
  const relaxedResult = relaxed.resolve(relaxedLayer, ['#00AAFF']);
  assert.equal(relaxedResult.backdrop.color, '#FF0000');
  assert.equal(relaxedResult.changes.length, 0);

  const strict = loadBackdropBrand(true);
  const strictLayer = { color: '#000000', backdrop: { type: 'custom', color: '#FF0000' } };
  const strictResult = strict.resolve(strictLayer, ['#00AAFF']);
  assert.equal(strictResult.backdrop.color, '#00AAFF');
  assert.equal(strictResult.backdrop.type, 'custom');
});

test('backdrop and effect strict-color checks share the same neutral-color classification', () => {
  const strict = loadBackdropBrand(true, []);
  // This muted green was previously accepted by BackdropBrand's HSL saturation
  // threshold but rejected by EffectBrandGuard's relative-saturation threshold.
  const layer = { color: '#112233', backdrop: { type: 'custom', color: '#4B5F4B' } };
  const result = strict.resolve(layer, []);
  assert.equal(result.backdrop.type, 'custom');
  assert.equal(result.changes.length, 1, 'a non-neutral tinted color must be normalized');
  assert.ok(['#000000', '#808080', '#FFFFFF'].includes(result.backdrop.color));

  for (const color of ['#000000', '#808080', '#FFFFFF']) {
    const neutral = strict.resolve({ color: '#112233', backdrop: { type: 'custom', color } }, []);
    assert.equal(neutral.backdrop.color, color);
    assert.equal(neutral.changes.length, 0);
  }
});

test('strict color mode keeps custom backdrops but maps their colors to neutrals when the brand palette is empty', () => {
  const strict = loadBackdropBrand(true, []);
  const layer = { color: '#000000', backdrop: { type: 'custom', color: '#FF0000' } };
  const result = strict.resolve(layer, []);
  assert.equal(result.backdrop.type, 'custom');
  assert.ok(['#000000', '#808080', '#FFFFFF'].includes(result.backdrop.color));
  assert.equal(result.changes.length, 1);
});

function loadAiSpecSanitizer(options = {}) {
  let contentAuditCalls = 0;
  let backdropCalls = 0;
  const guard = {
    parseColor: value => /^#[0-9A-F]{6}$/i.test(String(value)) ? ({ hex: String(value).toUpperCase() }) : null,
    isNeutral: hex => ['#000000', '#FFFFFF', '#808080'].includes(String(hex).toUpperCase()),
    acceptable: (hex, palette) => palette.includes(hex) || ['#000000', '#FFFFFF', '#808080'].includes(String(hex).toUpperCase()),
    nearest: (hex, palette) => palette && palette.length ? ({ hex: '#00AAFF' }) : null,
    auditEffect: () => ({ resolved: { retained: true }, changes: [], offenders: [] }),
    auditContent: () => {
      contentAuditCalls++;
      if (options.throwOnAudit) throw new Error('simulated color audit failure');
      return { offenders: [{ raw: '#FF0000', nearest: '#00AAFF' }] };
    },
    replaceContentColors: content => ({ text: content.replace(/#FF0000/g, '#00AAFF') })
  };
  const backdropBrand = {
    resolve: (layer, palette, strict) => {
      backdropCalls++;
      return {
        backdrop: Object.assign({}, layer.backdrop, { color: '#00AAFF' }),
        changes: [{ key: 'color', from: layer.backdrop.color, to: '#00AAFF' }]
      };
    }
  };
  const textMark = { migrateSpec: () => {} };
  const effectPrefs = { getNoStroke: () => false };
  const window = {
    EffectBrandGuard: guard,
    TextMarkModel: textMark,
    BackdropBrand: backdropBrand,
    EffectPrefs: effectPrefs,
    getAllBgPresets: () => [
      { id: 'general-red', type: 'gradient', color1: '#FF0000', color2: '#00FF00', angle: 45, texture: 'dots' },
      { id: 'brand-blue', type: 'solid', color1: '#00AAFF', color2: '#00AAFF', angle: 0, texture: 'none' }
    ]
  };
  const context = vm.createContext({
    window, EffectBrandGuard: guard, TextMarkModel: textMark,
    BackdropBrand: backdropBrand, EffectPrefs: effectPrefs, console
  });
  const start = aiSpecSource.indexOf('function sanitizeSpecBrand(');
  const end = aiSpecSource.indexOf('function validateSpec(', start);
  assert.ok(start >= 0 && end > start, 'AI V1 brand sanitizer must remain present');
  vm.runInContext(
    aiSpecSource.slice(start, end) + ';window.__sanitizeSpecBrand = sanitizeSpecBrand;',
    context,
    { filename: 'ai-spec-brand-sanitizer.js' }
  );
  return { window, contentAuditCalls: () => contentAuditCalls, backdropCalls: () => backdropCalls };
}

test('AI V1 strict color mode off preserves colors, backdrops, inline colors and effect selection', () => {
  const harness = loadAiSpecSanitizer();
  const spec = { pages: [{ layers: [{
    type: 'text',
    content: '<span style="color:#FF0000">测试</span>',
    color: '#FF0000',
    bgColor: '#00FF00',
    textMark: { color: '#FF0000' },
    backdrop: { type: 'custom', color: '#FF0000' },
    effectClass: 'effect-fire',
    effectParams: {}
  }] }] };
  const layer = spec.pages[0].layers[0];
  harness.window.__sanitizeSpecBrand(spec, { palette: ['#00AAFF'], strict: false });
  assert.equal(layer.color, '#FF0000');
  assert.equal(layer.bgColor, '#00FF00');
  assert.equal(layer.textMark.color, '#FF0000');
  assert.equal(layer.backdrop.color, '#FF0000');
  assert.equal(layer.content, '<span style="color:#FF0000">测试</span>');
  assert.equal(layer.effectClass, 'effect-fire');
  assert.equal(harness.contentAuditCalls(), 0);
  assert.equal(harness.backdropCalls(), 0);
});


function loadBrandManagerForStrictModeUi() {
  const ids = [
    'tb-color', 'bg-color-1', 'bg-color-2', 'backdrop-color',
    'effect-select', 'backdrop-select', 'sticker-add', 'sticker-upload', 'asset-upload'
  ];
  const controls = new Map(ids.map(id => [id, { id, disabled: false, style: {}, title: '' }]));
  const document = {
    getElementById: id => controls.get(id) || null,
    querySelectorAll: () => [],
    addEventListener: () => {}
  };
  const window = {};
  const context = vm.createContext({ window, document, console });
  vm.runInContext(brandManagerSource, context, { filename: 'brand-manager.js' });
  return { manager: window.BrandManager, controls };
}

test('strict color mode defaults on and disables only color controls, never effects, backdrops, stickers or uploads', () => {
  const { manager, controls } = loadBrandManagerForStrictModeUi();
  assert.equal(manager.data.strictColors, true, 'strict color mode must default to enabled');
  manager.applyStrictModeToUI();

  for (const id of ['tb-color', 'bg-color-1', 'bg-color-2', 'backdrop-color']) {
    assert.equal(controls.get(id).style.pointerEvents, 'none', id + ' must be constrained in strict color mode');
  }
  for (const id of ['effect-select', 'backdrop-select', 'sticker-add', 'sticker-upload', 'asset-upload']) {
    assert.equal(controls.get(id).disabled, false, id + ' must remain enabled in strict color mode');
    assert.equal(controls.get(id).style.pointerEvents || '', '', id + ' must remain interactive in strict color mode');
  }

  manager.data.strictColors = false;
  manager.applyStrictModeToUI();
  for (const id of ['tb-color', 'bg-color-1', 'bg-color-2', 'backdrop-color']) {
    assert.equal(controls.get(id).style.pointerEvents, '', id + ' must be re-enabled when strict color mode is off');
  }
});

test('AI V1 strict color mode keeps general background presets and normalizes only their colors', () => {
  const harness = loadAiSpecSanitizer();
  const spec = { pages: [{ bg: { presetId: 'general-red', overlayColor: 'transparent', overlayStops: [{ pos: 0, color: '#FF0000', opacity: 0.2 }] }, layers: [] }] };
  harness.window.__sanitizeSpecBrand(spec, { palette: ['#00AAFF'], strict: true });
  const bg = spec.pages[0].bg;
  assert.equal(bg.presetId, null, 'a preset with remapped colors must not reapply its original colors');
  assert.equal(bg.color1, '#00AAFF');
  assert.equal(bg.color2, '#00AAFF');
  assert.equal(bg.type, 'gradient');
  assert.equal(bg.angle, 45);
  assert.equal(bg.texture, 'dots');
  assert.equal(bg.overlayColor, 'transparent');
  assert.equal(bg.overlayStops[0].color, '#00AAFF');
});

test('AI V1 keeps a preset identity when its colors already comply with the brand palette', () => {
  const harness = loadAiSpecSanitizer();
  const spec = { pages: [{ bg: { presetId: 'brand-blue' }, layers: [] }] };
  harness.window.__sanitizeSpecBrand(spec, { palette: ['#00AAFF'], strict: true });
  assert.equal(spec.pages[0].bg.presetId, 'brand-blue');
  assert.equal(spec.pages[0].bg.color1, '#00AAFF');
  assert.equal(spec.pages[0].bg.color2, '#00AAFF');
});

test('AI V1 non-strict mode preserves background preset identity and original colors', () => {
  const harness = loadAiSpecSanitizer();
  const spec = { pages: [{ bg: { presetId: 'general-red' }, layers: [] }] };
  harness.window.__sanitizeSpecBrand(spec, { palette: ['#00AAFF'], strict: false });
  assert.equal(spec.pages[0].bg.presetId, 'general-red');
  assert.equal(spec.pages[0].bg.color1, undefined);
  assert.equal(spec.pages[0].bg.color2, undefined);
});

test('AI V1 strict color mode accepts neutral colors alongside brand palette colors', () => {
  const harness = loadAiSpecSanitizer();
  const spec = { pages: [{
    bg: { type: 'solid', color1: '#FFFFFF', color2: '#000000' },
    layers: [{ type: 'text', color: '#FFFFFF', bgColor: '#000000', textMark: { color: '#808080' } }]
  }] };
  const result = harness.window.__sanitizeSpecBrand(spec, { palette: ['#00AAFF'], strict: true });
  assert.deepEqual(JSON.parse(JSON.stringify(result.errors)), []);
  assert.equal(spec.pages[0].bg.color1, '#FFFFFF');
  assert.equal(spec.pages[0].bg.color2, '#000000');
  assert.equal(spec.pages[0].layers[0].color, '#FFFFFF');
  assert.equal(spec.pages[0].layers[0].bgColor, '#000000');
  assert.equal(spec.pages[0].layers[0].textMark.color, '#808080');
});


test('AI V1 strict mode does not trust AI-provided colors as a replacement for an empty brand palette', () => {
  const harness = loadAiSpecSanitizer();
  const spec = { pages: [{
    bg: { type: 'solid', color1: '#FF0000', color2: '#FFFFFF' },
    layers: [{
      type: 'text',
      content: '没有行内颜色',
      color: '#FF0000',
      bgColor: '#FF0000',
      textMark: { color: '#FF0000' },
      backdrop: { type: 'custom', color: '#FF0000' }
    }]
  }] };
  const result = harness.window.__sanitizeSpecBrand(spec, { palette: [], strict: true });
  assert.ok(result.errors.length >= 4, JSON.stringify(result.errors));
  assert.equal(spec.pages[0].bg.color1, '#FF0000');
  assert.equal(spec.pages[0].layers[0].color, '#FF0000');
  assert.equal(spec.pages[0].layers[0].bgColor, '#FF0000');
  assert.equal(spec.pages[0].layers[0].textMark.color, '#FF0000');
});

test('AI V1 strict mode rejects malformed color tokens when the brand palette is empty', () => {
  const harness = loadAiSpecSanitizer();
  const spec = { pages: [{ layers: [{
    type: 'text',
    content: '测试',
    color: 'red; background:url(javascript:alert(1))'
  }] }] };
  const result = harness.window.__sanitizeSpecBrand(spec, { palette: [], strict: true });
  assert.ok(result.errors.some(error => /color 不是有效颜色/.test(error)));
});


test('strict color mode preserves explicit neutral custom backdrop colors alongside brand colors', () => {
  const strict = loadBackdropBrand(true, ['#00AAFF']);
  for (const color of ['#000000', '#808080', '#FFFFFF']) {
    const layer = { color: '#112233', backdrop: { type: 'custom', color } };
    const result = strict.resolve(layer, ['#00AAFF']);
    assert.equal(result.backdrop.color, color);
    assert.equal(result.changes.length, 0);
  }
});


test('AI V1 strict color sanitization preserves sticker and uploaded-asset layers even with an empty brand palette', () => {
  const harness = loadAiSpecSanitizer();
  const sticker = {
    type: 'sticker',
    id: 'sticker-local-1',
    src: 'blob:local-sticker',
    color: '#FF0000',
    visible: true,
    customPayload: { preserved: true }
  };
  const upload = {
    type: 'image',
    id: 'upload-local-1',
    src: 'blob:local-upload',
    color: '#00FF00',
    visible: true,
    customPayload: { preserved: true }
  };
  const spec = { pages: [{ layers: [sticker, upload] }] };
  const result = harness.window.__sanitizeSpecBrand(spec, { palette: [], strict: true });
  assert.deepEqual(JSON.parse(JSON.stringify(result.errors)), []);
  assert.equal(spec.pages[0].layers.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(spec.pages[0].layers[0])), sticker);
  assert.deepEqual(JSON.parse(JSON.stringify(spec.pages[0].layers[1])), upload);
});


test('AI V1 strict color audit failures are fatal and cannot degrade to warnings', () => {
  const harness = loadAiSpecSanitizer({ throwOnAudit: true });
  const spec = { pages: [{ layers: [{
    type: 'text',
    content: '<span style="color:#FF0000">测试</span>',
    color: '#00AAFF'
  }] }] };
  const result = harness.window.__sanitizeSpecBrand(spec, { palette: ['#00AAFF'], strict: true });
  assert.ok(result.errors.some(error => /品牌色校验失败，已停止导入/.test(error)));
  assert.deepEqual(JSON.parse(JSON.stringify(result.warnings)), []);
});

test('AI V1 strict brand-audit errors stop the real apply path before live canvas mutation', async () => {
  const start = aiSpecSource.indexOf('async function applyCoverSpec(spec, options) {');
  const end = aiSpecSource.indexOf('\nwindow.applyCoverSpec = applyCoverSpec;', start);
  assert.ok(start >= 0 && end > start, 'the real AI V1 apply function must remain available');

  const originalPages = [{ id: 'existing-page', layers: [{ id: 'existing-layer', content: 'keep me' }] }];
  const originalBackground = { type: 'gradient', presetId: 'existing-preset', angle: 135, texture: 'noise' };
  const state = {
    pages: originalPages,
    background: originalBackground,
    currentPageId: 'existing-page',
    saveStateCalls: 0,
    saveState() { this.saveStateCalls++; }
  };
  const window = { state, __applyLogs: [] };
  const context = vm.createContext({
    window,
    state,
    console: { log() {}, warn() {}, error() {} },
    captureAiApplyCanvasState: () => ({
      pagesJson: JSON.stringify(originalPages),
      currentPageId: 'existing-page',
      backgroundJson: JSON.stringify(originalBackground)
    }),
    checkSafeAreaViolations: () => [],
    validateSpec: () => ({
      ok: false,
      errors: ['品牌色校验失败，已停止导入：模拟审计异常'],
      warnings: []
    }),
    validateCustomBackdropRefs: async () => []
  });

  vm.runInContext(
    aiSpecSource.slice(start, end) + '\nwindow.__applyCoverSpecUnderTest = applyCoverSpec;',
    context,
    { filename: 'ai-spec-apply-gate.js' }
  );

  const result = await window.__applyCoverSpecUnderTest(
    { format: 'douyin-cover-spec', version: 1, pages: [{ layers: [] }] },
    { dryRun: false, append: false }
  );

  assert.equal(result.applied, false);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(error => /品牌色校验失败/.test(error)));
  assert.equal(state.pages, originalPages, 'failed strict audit must not replace the live pages array');
  assert.equal(state.pages[0].layers[0].content, 'keep me');
  assert.equal(state.background, originalBackground, 'failed strict audit must not change the live background');
  assert.equal(state.saveStateCalls, 0, 'failed strict audit must not persist a canvas mutation');
});

test('AI V1 real sanitizer and validator carry an audit exception through to the live apply rejection', async () => {
  const sanitizerStart = aiSpecSource.indexOf('function sanitizeSpecBrand(spec, options) {');
  const validatorStart = aiSpecSource.indexOf('function validateSpec(spec) {', sanitizerStart);
  const validatorEnd = aiSpecSource.indexOf('\nwindow.validateSpec = validateSpec;', validatorStart);
  const applyStart = aiSpecSource.indexOf('async function applyCoverSpec(spec, options) {');
  const applyEnd = aiSpecSource.indexOf('\nwindow.applyCoverSpec = applyCoverSpec;', applyStart);
  assert.ok(sanitizerStart >= 0 && validatorStart > sanitizerStart && validatorEnd > validatorStart);
  assert.ok(applyStart >= 0 && applyEnd > applyStart);

  const originalPages = [{ id: 'existing-page', layers: [{ id: 'existing-layer', content: 'keep me' }] }];
  const originalBackground = { type: 'gradient', presetId: 'existing-preset', angle: 135, texture: 'noise' };
  const state = {
    pages: originalPages,
    background: originalBackground,
    currentPageId: 'existing-page',
    saveStateCalls: 0,
    saveState() { this.saveStateCalls++; }
  };
  const window = {
    state,
    __applyLogs: [],
    BrandManager: {
      getActiveColors: () => ['#00AAFF'],
      getAllColors: () => ['#00AAFF'],
      isStrictColors: () => true,
      isStrictFonts: () => false,
      data: { fonts: [] }
    },
    TextMarkModel: { migrateSpec() {} },
    EffectPrefs: { getNoStroke: () => false },
    getAllBgPresets: () => []
  };
  const context = vm.createContext({
    window,
    state,
    BrandManager: window.BrandManager,
    TextMarkModel: window.TextMarkModel,
    EffectPrefs: window.EffectPrefs,
    getAllEffectsMaster: () => [],
    getEffectParamsDef: () => null,
    console: { log() {}, warn() {}, error() {} },
    captureAiApplyCanvasState: () => ({
      pagesJson: JSON.stringify(originalPages),
      currentPageId: 'existing-page',
      backgroundJson: JSON.stringify(originalBackground)
    }),
    checkSafeAreaViolations: () => [],
    validateCustomBackdropRefs: async () => []
  });

  vm.runInContext(guardSource, context, { filename: 'effect-brand-guard.js' });
  window.EffectBrandGuard = Object.assign({}, window.EffectBrandGuard, {
    auditContent() { throw new Error('simulated real audit backend failure'); }
  });
  context.EffectBrandGuard = window.EffectBrandGuard;
  vm.runInContext(
    aiSpecSource.slice(sanitizerStart, validatorStart) +
    aiSpecSource.slice(validatorStart, validatorEnd) +
    '\nwindow.validateSpec = validateSpec;',
    context,
    { filename: 'ai-spec-validation.js' }
  );
  vm.runInContext(
    aiSpecSource.slice(applyStart, applyEnd) + '\nwindow.__applyCoverSpecUnderTest = applyCoverSpec;',
    context,
    { filename: 'ai-spec-apply.js' }
  );

  const spec = {
    format: 'douyin-cover-spec',
    version: 1,
    pages: [{
      layers: [{
        type: 'text',
        content: '<span style="color:#FF0000">测试</span>',
        color: '#00AAFF',
        x: 20,
        y: 20,
        width: 300,
        height: 100,
        fontSize: 48
      }]
    }]
  };
  const validation = window.validateSpec(spec);
  assert.equal(validation.ok, false);
  assert.ok(validation.errors.some(error => /品牌色校验失败，已停止导入/.test(error)));
  const result = await window.__applyCoverSpecUnderTest(spec, { dryRun: false, append: false });

  assert.equal(result.applied, false);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(error => /品牌色校验失败，已停止导入/.test(error)));
  assert.equal(state.pages, originalPages, 'the real audit failure must not replace live pages');
  assert.equal(state.pages[0].layers[0].content, 'keep me');
  assert.equal(state.background, originalBackground, 'the real audit failure must not replace global background');
  assert.equal(state.saveStateCalls, 0, 'the real audit failure must not persist canvas changes');
});

