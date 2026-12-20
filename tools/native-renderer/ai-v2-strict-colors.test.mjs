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
  'js/ai-v2-brand.js'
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
    vm.runInContext(sources.get(path), context, { filename: path });
  }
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
