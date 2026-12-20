import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = new URL('../../', import.meta.url);
const files = [
  'js/design-constants.js',
  'js/ai-v2-schema.js',
  'js/ai-v2-prompt.js',
  'js/ai-v2-validator.js',
  'js/ai-v2-adapter.js',
  'js/ai-v2-brand.js',
  'js/effect-brand-guard.js',
  'js/effects.js'
];
const sources = new Map(await Promise.all(files.map(async path => [
  path,
  await readFile(fileURLToPath(new URL(path, root)), 'utf8')
])));

function loadAiV2() {
  const context = vm.createContext({});
  context.window = context;
  context.VisualRegistry = { getSnapshot: () => ({ presets: [], version: 'test' }) };
  for (const path of files) {
    if (path === 'js/effect-brand-guard.js' || path === 'js/effects.js') continue;
    vm.runInContext(sources.get(path), context, { filename: path });
  }
  vm.runInContext(sources.get('js/effect-brand-guard.js'), context, { filename: 'js/effect-brand-guard.js' });
  const effectsSource = sources.get('js/effects.js');
  const start = effectsSource.indexOf('function renderTemplate(');
  const end = effectsSource.indexOf('window.renderTemplate = renderTemplate;', start);
  assert.ok(start >= 0 && end > start, 'effect renderer functions must remain present');
  vm.runInContext(
    effectsSource.slice(start, end) + '\nwindow.renderEffectCss = renderEffectCss;',
    context,
    { filename: 'effects-renderer.js' }
  );
  return context;
}

function palette() {
  return {
    background: '#FFFFFF',
    surface: '#F4F4F4',
    text: '#112233',
    textInverse: '#FFFFFF',
    primary: '#112233',
    secondary: '#445566',
    accent: '#778899',
    border: '#445566'
  };
}

function freeColorSpec(context) {
  const spec = JSON.parse(JSON.stringify(context.AiV2Schema.EXAMPLE));
  for (const plan of spec.plans) {
    for (const page of plan.pages) {
      for (const layer of page.layers) {
        layer.effects = [];
        if (layer.type === 'text') {
          layer.style.color = '#000000';
          delete layer.style.colorRole;
          if (layer.style.container && layer.style.container.preset !== 'none') {
            layer.style.container.fillColor = '#123456';
            delete layer.style.container.fillRole;
          }
          if (Array.isArray(layer.style.emphasis)) {
            layer.style.emphasis.forEach(item => {
              item.color = '#000000';
              delete item.colorRole;
            });
          }
        } else if (layer.type === 'shape') {
          layer.style.fillColor = '#FF0000';
          delete layer.style.fillRole;
          if (layer.style.strokeRole) {
            layer.style.strokeColor = '#00AA88';
            delete layer.style.strokeRole;
          }
        }
      }
    }
  }
  return spec;
}

test('AI V2 accepts legal non-brand text, container, shape and emphasis colors only when strictColors is off', () => {
  const context = loadAiV2();
  const spec = freeColorSpec(context);
  const result = context.AiV2Validator.validate(spec, {
    palette: palette(),
    strictColors: false
  });
  assert.equal(result.ok, true, JSON.stringify(result.errors));

  const pages = context.AiV2Adapter.toAppPages(result.spec.plans[0], palette(), {
    strictColors: false,
    runId: 'strict-color-test'
  });
  const layers = pages[0].layers;
  assert.ok(layers.some(layer => layer.type === 'text' && layer.color === '#000000'));
  assert.ok(layers.some(layer => layer.type === 'text' && layer.bgColor === '#123456'));
  assert.ok(layers.some(layer => layer.type === 'text' && /color:#000000/.test(layer.content)));
  assert.ok(layers.some(layer => layer.type === 'shape' && layer.fill === '#FF0000'));
});

test('AI V2 rejects literal non-brand colors when strictColors is on', () => {
  const context = loadAiV2();
  const result = context.AiV2Validator.validate(freeColorSpec(context), {
    palette: palette(),
    strictColors: true
  });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(error => error.code === 'E_COLOR_VALUE'));
});

test('AI V2 keeps strict brand-role validation as the default for legacy callers', () => {
  const context = loadAiV2();
  const spec = JSON.parse(JSON.stringify(context.AiV2Schema.EXAMPLE));
  for (const plan of spec.plans) {
    for (const page of plan.pages) {
      for (const layer of page.layers) layer.effects = [];
    }
  }
  const result = context.AiV2Validator.validate(spec, { palette: palette() });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
});

test('AI V2 rejects malformed CSS-like color values when strictColors is off', () => {
  const context = loadAiV2();
  const spec = freeColorSpec(context);
  spec.plans[0].pages[0].layers.find(layer => layer.type === 'text').style.color = 'red; background:url(javascript:alert(1))';
  const result = context.AiV2Validator.validate(spec, { palette: palette(), strictColors: false });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(error => error.code === 'E_COLOR_VALUE'));
});

test('AI V2 prompt changes its color contract with the strictColors setting', () => {
  const context = loadAiV2();
  const common = {
    text: '测试文案',
    brand: { brandId: 'test', palette: palette() },
    analysis: { intensity: 3, tone: [] },
    candidates: [],
    backdropCandidates: [],
    budgets: { glyph: 1, container: 1, annotation: 2, decoration: 2, colorRoles: 4, fontSizes: 3, maxEffectsPerLayer: 1 }
  };
  const strictPrompt = context.AiV2Prompt.buildPlanPrompt({ ...common, strictColors: true });
  const freePrompt = context.AiV2Prompt.buildPlanPrompt({ ...common, strictColors: false });
  assert.match(strictPrompt, /严格色彩模式已开启/);
  assert.match(freePrompt, /严格色彩模式已关闭/);
});

test('AI V2 brand adapter defaults strictColors to enabled when BrandManager is unavailable', () => {
  const context = loadAiV2();
  const snapshot = context.AIV2Brand.getSnapshot();
  assert.equal(snapshot.strictColors, true);
});

test('AI V2 keeps free effect parameter colors and resolves brand roles in strict mode', () => {
  const context = loadAiV2();
  const preset = {
    id: 'effect-gradient',
    family: 'gradient-fill',
    category: 'glyph',
    status: 'renderable',
    template: 'background-image: linear-gradient(to right, {color1}, {color2});',
    params: {
      color1: { type: 'color', default: '#ff7e5f' },
      color2: { type: 'color', default: '#feb47b' },
      angle: { type: 'number', default: 135, min: 0, max: 360 }
    }
  };
  context.VisualRegistry = { getSnapshot: () => ({ presets: [preset], version: 'test-effects' }) };
  context.getEffectParamsDef = () => preset.params;

  const freeSpec = freeColorSpec(context);
  const freeTitle = freeSpec.plans[0].pages[0].layers.find(layer => layer.role === 'headline');
  freeTitle.effects = [{
    presetId: 'effect-gradient',
    family: 'gradient-fill',
    category: 'glyph',
    params: { color1: '#123456', color2: '#654321', angle: 135 }
  }];
  const candidate = [{ id: 'effect-gradient', family: 'gradient-fill', category: 'glyph', params: preset.params }];
  const freeResult = context.AiV2Validator.validate(freeSpec, {
    palette: palette(), strictColors: false, effectCandidates: candidate
  });
  assert.equal(freeResult.ok, true, JSON.stringify(freeResult.errors));
  const freePages = context.AiV2Adapter.toAppPages(freeResult.spec.plans[0], palette(), { strictColors: false });
  const freeLayer = freePages[0].layers.find(layer => layer.type === 'text' && layer.effectClasses.includes('effect-gradient'));
  assert.equal(freeLayer.effectParams['effect-gradient'].color1, '#123456');
  assert.equal(freeLayer.effectParams['effect-gradient'].color2, '#654321');

  const strictSpec = JSON.parse(JSON.stringify(context.AiV2Schema.EXAMPLE));
  for (const plan of strictSpec.plans) for (const page of plan.pages) for (const layer of page.layers) layer.effects = [];
  const strictTitle = strictSpec.plans[0].pages[0].layers.find(layer => layer.role === 'headline');
  strictTitle.effects = [{
    presetId: 'effect-gradient',
    family: 'gradient-fill',
    category: 'glyph',
    params: { color1: 'primary', color2: 'accent', angle: 135 }
  }];
  const strictResult = context.AiV2Validator.validate(strictSpec, {
    palette: palette(), strictColors: true, effectCandidates: candidate
  });
  assert.equal(strictResult.ok, true, JSON.stringify(strictResult.errors));
  context.BrandManager = { isStrictColors: () => true, getActiveColors: () => Object.values(palette()) };
  const strictPages = context.AiV2Adapter.toAppPages(strictResult.spec.plans[0], palette(), { strictColors: true });
  const strictLayer = strictPages[0].layers.find(layer => layer.type === 'text' && layer.effectClasses.includes('effect-gradient'));
  assert.equal(strictLayer.effectParams['effect-gradient'].color1, '#112233');
  assert.equal(strictLayer.effectParams['effect-gradient'].color2, '#778899');

  // Exercise the final CSS consumer with the exact parameters emitted by the adapter.
  context.getAllEffectsMaster = () => [preset];
  context.getEffectParamsDef = () => preset.params;
  context.BrandManager = { isStrictColors: () => false, getActiveColors: () => palette().accent ? Object.values(palette()) : [] };
  const freeCss = context.renderEffectCss('effect-gradient', freeLayer.effectParams['effect-gradient']);
  assert.match(freeCss, /#123456/i);
  assert.match(freeCss, /#654321/i);

  context.BrandManager = { isStrictColors: () => true, getActiveColors: () => Object.values(palette()) };
  const strictCss = context.renderEffectCss('effect-gradient', strictLayer.effectParams['effect-gradient']);
  assert.match(strictCss, /#112233/i);
  assert.match(strictCss, /#778899/i);
  assert.doesNotMatch(strictCss, /#ff7e5f|#feb47b/i);
});


test('AI V2 applies a generated plan using the live brand and strict-color setting at click time', async () => {
  const uiSource = await readFile(fileURLToPath(new URL('../../js/ai-import-ui.js', import.meta.url)), 'utf8');
  const start = uiSource.indexOf('function openAiV2PlanPicker(');
  const end = uiSource.indexOf('\n    async function generateViaV2()', start);
  assert.ok(start >= 0 && end > start, 'AI V2 plan picker must exist');
  const picker = uiSource.slice(start, end);

  class FakeElement {
    constructor(tag) { this.tag = tag; this.children = []; this.listeners = {}; this.style = {}; this.disabled = false; }
    appendChild(child) { this.children.push(child); return child; }
    addEventListener(name, callback) { this.listeners[name] = callback; }
    remove() { this.removed = true; }
  }
  const created = [];
  const document = {
    body: { appendChild: element => created.push(element) },
    createElement: tag => { const element = new FakeElement(tag); created.push(element); return element; },
    getElementById: id => id === 'ai-append-mode' ? { checked: false } : null
  };
  const generatedBrand = { brandId: 'brand-at-generation', strictColors: true, fonts: ['Old Font'], palette: { primary: '#112233' } };
  const liveBrand = { brandId: 'brand-at-click', strictColors: false, fonts: ['New Font'], palette: { primary: '#ABCDEF' } };
  const applied = [];
  const window = { AIV2Brand: { getSnapshot: () => liveBrand } };
  const context = vm.createContext({
    window, document,
    AiV2Adapter: { apply: async (...args) => { applied.push(args); return { addedPageIds: ['new-page'] }; } },
    showResult: () => {}, showBgToast: () => {}
  });
  vm.runInContext(picker, context, { filename: 'ai-v2-plan-picker.js' });
  context.result = { spec: { plans: [{ id: 'A', name: '测试方案', pages: [{ layers: [{ id: 'layer-1' }] }] }] }, candidates: [], backdropCandidates: [] };
  context.generatedBrand = generatedBrand;
  vm.runInContext("openAiV2PlanPicker(result, generatedBrand, '原文');", context);

  // The user changes brand and turns strict colors off after generation but before clicking Apply.
  liveBrand.brandId = 'brand-at-click';
  liveBrand.strictColors = false;
  const modal = created.find(element => element.tag === 'div' && element.children.some(child => child.tag === 'div'));
  assert.ok(modal, 'plan picker modal must be rendered');
  const panel = modal.children[0];
  const applyButton = panel.children.find(element => element.tag === 'button' && element.textContent.startsWith('A ·'));
  assert.ok(applyButton, 'A plan apply button must exist');
  await applyButton.listeners.click();

  assert.equal(applied.length, 1);
  assert.equal(applied[0][0], context.result.spec);
  assert.equal(applied[0][1], 'A');
  assert.equal(applied[0][2].palette, liveBrand);
  assert.equal(applied[0][2].strictColors, false);
  assert.deepEqual(applied[0][2].fonts, ['New Font']);
  assert.equal(window.__aiV2LastApplied.planId, 'A');
});


test('AI V2 rejects raw page background payloads in both strict and free color modes', () => {
  const context = loadAiV2();
  for (const strictColors of [true, false]) {
    const spec = JSON.parse(JSON.stringify(context.AiV2Schema.EXAMPLE));
    spec.plans[0].pages[0].background = {
      type: 'gradient',
      color1: '#FF0000',
      color2: 'url(javascript:alert(1))'
    };
    const result = context.AiV2Validator.validate(spec, {
      palette: palette(),
      strictColors
    });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some(error =>
      error.code === 'E_BACKGROUND_PAYLOAD' &&
      error.path === 'plans[0].pages[0].background'
    ));
  }
});

test('AI V2 rejects raw canvas background payloads instead of passing unchecked colors to the adapter', () => {
  const context = loadAiV2();
  const spec = JSON.parse(JSON.stringify(context.AiV2Schema.EXAMPLE));
  spec.plans[1].canvas.background = {
    type: 'solid',
    color: 'red; background-image:url(javascript:alert(1))'
  };
  const result = context.AiV2Validator.validate(spec, {
    palette: palette(),
    strictColors: false
  });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(error =>
    error.code === 'E_BACKGROUND_PAYLOAD' &&
    error.path === 'plans[1].canvas.background'
  ));
});


test('AI V2 applies page background roles and permits free HEX backgrounds only when strictColors is off', () => {
  const context = loadAiV2();
  const strictSpec = JSON.parse(JSON.stringify(context.AiV2Schema.EXAMPLE));
  for (const plan of strictSpec.plans) {
    for (const page of plan.pages) {
      delete page.backgroundRole;
      for (const layer of page.layers) layer.effects = [];
    }
  }
  const strictResult = context.AiV2Validator.validate(strictSpec, {
    palette: palette(),
    strictColors: true
  });
  assert.equal(strictResult.ok, true, JSON.stringify(strictResult.errors));
  const strictPages = context.AiV2Adapter.toAppPages(strictResult.spec.plans[0], palette(), {
    strictColors: true
  });
  assert.equal(strictPages[0].bg.color1, '#FFFFFF');
  assert.equal(strictPages[0].bg.color2, '#FFFFFF');

  const freeSpec = JSON.parse(JSON.stringify(context.AiV2Schema.EXAMPLE));
  for (const plan of freeSpec.plans) for (const page of plan.pages) for (const layer of page.layers) layer.effects = [];
  freeSpec.plans[0].pages[0].backgroundRole = '#F0E0D0';
  const freeResult = context.AiV2Validator.validate(freeSpec, {
    palette: palette(),
    strictColors: false
  });
  assert.equal(freeResult.ok, true, JSON.stringify(freeResult.errors));
  const freePages = context.AiV2Adapter.toAppPages(freeResult.spec.plans[0], palette(), {
    strictColors: false
  });
  assert.equal(freePages[0].bg.color1, '#F0E0D0');

  const rejected = context.AiV2Validator.validate(freeSpec, {
    palette: palette(),
    strictColors: true
  });
  assert.equal(rejected.ok, false);
  assert.ok(rejected.errors.some(error => error.code === 'E_COLOR_ROLE'));
});
