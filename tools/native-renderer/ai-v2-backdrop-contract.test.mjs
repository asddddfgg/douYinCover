import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const read = path => readFile(resolve(here, '../../', path), 'utf8');

function makeSpec(backdrop, role = 'headline') {
  return {
    format: 'douyin-ai-design',
    version: '2.0',
    requestId: 'req-test',
    analysis: { intensity: 3, keywords: [], tone: [], contentLength: 'short' },
    brand: { brandId: 'brand-test' },
    plans: ['A', 'B', 'C'].map(id => ({
      id,
      name: id,
      strategy: 'editorial-center',
      canvas: { width: 360, height: 640, backgroundRole: 'background' },
      pages: [{
        id: id + '-1',
        title: '测试',
        backgroundRole: 'background',
        layers: [{
          id: id + '-title',
          type: 'text',
          role,
          content: '测试文案',
          geometry: { x: 28, y: 100, width: 304, height: 60, rotation: 0 },
          style: { fontSize: 24, fontFamily: 'sans-serif', bold: true, align: 'left',
            colorRole: 'text', lineHeight: 1.2, opacity: 1, letterSpacing: 0 },
          effects: [],
          backdrop: backdrop === undefined ? { type: 'none' } : structuredClone(backdrop),
          order: 10,
          visible: true
        }]
      }]
    })),
    constraints: { safeArea: { left: 28, right: 28, top: 46, bottom: 62 }, maxPages: 8, allowHtml: false }
  };
}

async function load(options = {}) {
  const candidates = options.candidates || [
    { id: 'image:12', kind: 'image', name: '图片底衬' },
    { id: 'image:13', kind: 'mask', name: '透明蒙版' },
    { id: 'css:bcs-12345678', kind: 'css', name: 'CSS 底衬' }
  ];
  const calls = { lookups: 0, applies: [], renders: 0, saves: 0 };
  const window = {
    DesignConstants: {
      CANVAS: { width: 360, height: 640 },
      SAFE: { left: 28, right: 28, top: 46, bottom: 62 },
      COLOR_ROLES: ['primary', 'secondary', 'accent', 'background', 'surface', 'text', 'textInverse', 'border'],
      LAYER_ROLES: ['headline', 'subheadline', 'body', 'keyword', 'number', 'label', 'source', 'decoration'],
      LAYER_TYPES: ['text', 'shape'],
      LAYOUT_STRATEGIES: ['editorial-center', 'impact-block', 'brand-minimal'],
      FONT_TOKENS: {},
      budgetFor: () => ({ glyph: 1, container: 1, annotation: 2, decoration: 2, colorRoles: 8, fontSizes: 8, maxEffectsPerLayer: 1 }),
      resolveColorRole: (palette, role) => palette && palette[role] || null,
      contrast: () => 7,
      escapeHtml: s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    },
    VisualRegistry: { getSnapshot: () => ({ presets: options.presets || [], version: 'test' }) },
    AIV2Layout: { layoutPlan: plan => ({ plan, report: { issues: [], adjusted: 0 } }) },
    BackdropLibrary: {
      async getAllBackdropsMaster() {
        calls.lookups++;
        return options.getCandidates ? options.getCandidates(calls.lookups) : candidates;
      },
      async applyBackdropToLayer(layer, id) {
        calls.applies.push(id);
        if (options.applyBackdrop) return options.applyBackdrop(layer, id);
        if (id === 'none') delete layer.backdrop;
        else if (id.startsWith('css:')) layer.backdrop = { type: 'custom-css', customStyleId: id.slice(4), opacity: 1, padding: 12, rotate: 0 };
        else layer.backdrop = { type: 'custom', customId: Number(id.slice(6)), isMask: id.startsWith('image:13'), sizeMode: 'cover', opacity: 1, padding: 12, rotate: 0 };
        return true;
      }
    }
  };
  const live = {
    pages: [{ id: 'existing', layers: [{ id: 'existing-layer', type: 'text', content: 'original' }] }],
    currentPageId: 'existing',
    background: { color: '#ffffff' },
    selectedLayerId: 'existing-layer',
    selectedLayerIds: ['existing-layer'],
    editingLayerId: null,
    history: { stack: [{ id: 'initial' }], pointer: 0 },
    saveState() { calls.saves++; this.history.stack.push({ id: 'saved' }); this.history.pointer++; }
  };
  window.state = live;
  window.renderAll = () => { calls.renders++; if (options.renderError) throw options.renderError; };
  const context = vm.createContext({ window, Map, Set, Promise, JSON, Object, Array, Number, String, Math, Date, RegExp, Error });
  vm.runInContext(await read('js/ai-v2-schema.js'), context);
  vm.runInContext(await read('js/ai-v2-validator.js'), context);
  vm.runInContext(await read('js/ai-v2-prompt.js'), context);
  vm.runInContext(await read('js/ai-v2-orchestrator.js'), context);
  vm.runInContext(await read('js/ai-v2-adapter.js'), context);
  const palette = { background: '#ffffff', surface: '#ffffff', text: '#111111', textInverse: '#ffffff',
    primary: '#111111', secondary: '#222222', accent: '#333333', border: '#222222' };
  return { window, context, live, calls, candidates, palette };
}

test('AI V2 validator accepts only real image, mask and CSS candidate IDs plus none', async () => {
  const { window } = await load();
  for (const ref of [
    { type: 'none' },
    { type: 'custom', id: 'image:12', kind: 'image' },
    { type: 'custom', id: 'image:13', kind: 'mask' },
    { type: 'custom', id: 'css:bcs-12345678', kind: 'css' }
  ]) {
    const result = window.AiV2Validator.validate(makeSpec(ref), { backdropCandidates: [
      { id: 'image:12', kind: 'image' }, { id: 'image:13', kind: 'mask' },
      { id: 'css:bcs-12345678', kind: 'css' }
    ] });
    assert.equal(result.ok, true, JSON.stringify(result.errors));
  }
});

test('AI V2 validator rejects forged IDs, wrong kind, payloads and non-title targets', async () => {
  const { window } = await load();
  const invalid = [
    makeSpec({ type: 'custom', id: 'image:999', kind: 'image' }),
    makeSpec({ type: 'custom', id: 'image:12', kind: 'css' }),
    makeSpec({ type: 'custom', id: 'image:12', kind: 'image', css: 'body{}' }),
    makeSpec({ type: 'custom', id: 'javascript:alert(1)', kind: 'image' }),
    makeSpec({ type: 'custom', id: 'image:12', kind: 'image' }, 'body')
  ];
  for (const spec of invalid) {
    const result = window.AiV2Validator.validate(spec, { backdropCandidates: [
      { id: 'image:12', kind: 'image' }
    ] });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some(e => String(e.code).startsWith('E_BACKDROP')));
  }
});

test('AI V2 adapter resolves a real backdrop before committing and preserves one-step undo', async () => {
  const { window, live, calls, candidates, palette } = await load();
  const result = await window.AiV2Adapter.apply(makeSpec({ type: 'custom', id: 'image:12', kind: 'image' }),
    'A', { palette, backdropCandidates: candidates, fonts: [], mode: 'append' });
  assert.equal(result.ok, true);
  const applied = live.pages.find(p => p._planLabel === 'A');
  assert.ok(applied);
  assert.equal(applied.layers[0].backdrop.customId, 12);
  assert.deepEqual(calls.applies, ['image:12']);
  assert.equal(calls.saves, 1);
  assert.equal(live.history.pointer, 1);
});

test('AI V2 none is a valid explicit choice and removes a backdrop without fallback', async () => {
  const { window, live, calls, candidates, palette } = await load();
  const result = await window.AiV2Adapter.apply(makeSpec({ type: 'none' }), 'B',
    { palette, backdropCandidates: candidates });
  assert.equal(result.ok, true);
  const applied = live.pages.find(p => p._planLabel === 'B');
  assert.ok(applied);
  assert.equal(Object.hasOwn(applied.layers[0], 'backdrop'), false);
  assert.deepEqual(calls.applies, []);
});

test('AI V2 fails closed when a selected backdrop disappears before application', async () => {
  const { window, live, candidates, palette } = await load({ getCandidates: () => [] });
  await assert.rejects(window.AiV2Adapter.apply(makeSpec({ type: 'custom', id: 'image:12', kind: 'image' }),
    'A', { palette, backdropCandidates: candidates }), /失效|候选目录/);
  assert.equal(live.pages[0].id, 'existing');
  assert.equal(live.history.pointer, 0);
});

test('AI V2 preserves user edits made while backdrop lookup is pending', async () => {
  let release;
  let started;
  const startedPromise = new Promise(resolve => { started = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  const { window, live, candidates, palette, calls } = await load({
    getCandidates: async () => { started(); await pending; return candidates; }
  });
  const applying = window.AiV2Adapter.apply(makeSpec({ type: 'custom', id: 'image:12', kind: 'image' }),
    'A', { palette, backdropCandidates: candidates });
  await startedPromise;
  live.pages[0].layers[0].content = 'user edit while awaiting';
  release();
  await assert.rejects(applying, /作品已变化/);
  assert.equal(live.pages[0].layers[0].content, 'user edit while awaiting');
  assert.equal(live.history.pointer, 0);
  assert.equal(calls.saves, 0);
});

test('AI V2 stale apply cannot overwrite a newer completed request', async () => {
  let releaseFirst;
  let firstStarted;
  const firstStartedPromise = new Promise(resolve => { firstStarted = resolve; });
  const firstPending = new Promise(resolve => { releaseFirst = resolve; });
  const { window, live, candidates, palette } = await load({
    getCandidates: async n => {
      if (n === 1) { firstStarted(); await firstPending; }
      return candidates;
    }
  });
  const first = window.AiV2Adapter.apply(makeSpec({ type: 'custom', id: 'image:12', kind: 'image' }), 'A',
    { palette, backdropCandidates: candidates });
  await firstStartedPromise;
  const second = await window.AiV2Adapter.apply(makeSpec({ type: 'custom', id: 'image:12', kind: 'image' }), 'B',
    { palette, backdropCandidates: candidates });
  assert.equal(second.ok, true);
  const committedPage = live.pages[live.pages.length - 1];
  releaseFirst();
  await assert.rejects(first, /作品已变化/);
  assert.equal(live.pages[live.pages.length - 1], committedPage);
  assert.equal(live.pages[live.pages.length - 1]._planLabel, 'B');
});

test('AI V2 render failure rolls back page reference, history and current selection', async () => {
  const { window, live, candidates, palette } = await load({ renderError: new Error('render failed') });
  const originalPages = live.pages;
  await assert.rejects(window.AiV2Adapter.apply(makeSpec({ type: 'none' }), 'C',
    { palette, backdropCandidates: candidates }), /render failed/);
  assert.equal(live.pages, originalPages);
  assert.equal(live.currentPageId, 'existing');
  assert.equal(live.selectedLayerId, 'existing-layer');
  assert.deepEqual(live.history.stack, [{ id: 'initial' }]);
  assert.equal(live.history.pointer, 0);
});

test('AI V2 allows none on ordinary text layers without forcing backdrop application', async () => {
  const { window, candidates } = await load();
  const result = window.AiV2Validator.validate(makeSpec({ type: 'none' }, 'body'), {
    backdropCandidates: candidates
  });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
});

test('AI V2 orchestrator passes only minimal real backdrop candidates to the model', async () => {
  const sentinel = 'PRIVATE_CSS_PAYLOAD_SHOULD_NOT_LEAK';
  const { window, candidates } = await load({
    getCandidates: () => candidates.map(item => Object.assign({}, item, {
      dataUrl: 'data:image/png;base64,PRIVATE_IMAGE_BYTES',
      css: sentinel,
      before: '<script>private</script>'
    }))
  });
  let sentPrompt = '';
  const result = await window.AiV2Orchestrator.run({
    text: '测试文案',
    brand: { brandId: 'brand-test', palette: {
      background: '#ffffff', surface: '#ffffff', text: '#111111', textInverse: '#ffffff',
      primary: '#111111', secondary: '#222222', accent: '#333333', border: '#222222'
    } },
    provider: { generate: async prompt => {
      sentPrompt = prompt;
      return JSON.stringify(makeSpec({ type: 'custom', id: 'image:12', kind: 'image' }));
    } },
    repair: false,
    cache: false,
    localFallback: false
  });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.ok(sentPrompt.includes('image:12'));
  assert.ok(sentPrompt.includes('图片底衬'));
  assert.equal(sentPrompt.includes(sentinel), false);
  assert.equal(sentPrompt.includes('PRIVATE_IMAGE_BYTES'), false);
  assert.equal(JSON.stringify(result.backdropCandidates), JSON.stringify(candidates));
});

test('AI V2 orchestrator fails before calling the model when backdrop catalogue is unavailable', async () => {
  const { window } = await load({ getCandidates: () => { throw new Error('catalogue unavailable'); } });
  let providerCalls = 0;
  const result = await window.AiV2Orchestrator.run({
    text: '测试文案',
    brand: { brandId: 'brand-test', palette: {} },
    provider: { generate: async () => { providerCalls++; return '{}'; } },
    localFallback: false
  });
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'backdrop-catalogue');
  assert.equal(providerCalls, 0);
});

test('AI V2 none application succeeds even when the backdrop library is unavailable', async () => {
  const { window, live, palette, candidates } = await load();
  window.BackdropLibrary = null;
  const result = await window.AiV2Adapter.apply(makeSpec({ type: 'none' }), 'A',
    { palette, backdropCandidates: candidates });
  assert.equal(result.ok, true);
  assert.equal(live.pages.some(page => page._planLabel === 'A'), true);
});


test('AI V2 cache invalidates when a real backdrop candidate name changes and reuses an unchanged prompt', async () => {
  const { window } = await load({
    getCandidates: lookup => [{
      id: 'image:12',
      kind: 'image',
      name: lookup === 1 ? '原始图片底衬' : '已改名图片底衬'
    }]
  });
  let providerCalls = 0;
  const provider = {
    generate: async () => {
      providerCalls++;
      return JSON.stringify(makeSpec({ type: 'custom', id: 'image:12', kind: 'image' }));
    }
  };
  const input = {
    text: '缓存名称一致性测试',
    brand: { brandId: 'brand-test', palette: {
      background: '#ffffff', surface: '#ffffff', text: '#111111', textInverse: '#ffffff',
      primary: '#111111', secondary: '#222222', accent: '#333333', border: '#222222'
    } },
    provider,
    repair: false,
    localFallback: false
  };

  const first = await window.AiV2Orchestrator.run(input);
  assert.equal(first.ok, true, JSON.stringify(first.errors));
  assert.equal(first.cached, false);
  assert.equal(first.backdropCandidates[0].name, '原始图片底衬');

  const renamed = await window.AiV2Orchestrator.run(input);
  assert.equal(renamed.ok, true, JSON.stringify(renamed.errors));
  assert.equal(renamed.cached, false);
  assert.equal(renamed.backdropCandidates[0].name, '已改名图片底衬');

  const unchanged = await window.AiV2Orchestrator.run(input);
  assert.equal(unchanged.ok, true, JSON.stringify(unchanged.errors));
  assert.equal(unchanged.cached, true);
  assert.equal(unchanged.backdropCandidates[0].name, '已改名图片底衬');
  assert.equal(providerCalls, 2);
});


test('AI V2 rejects a real effect preset that was not included in the prompt candidate list', async () => {
  const presets = [
    { id: 'effect-allowed-a', family: 'shadow', category: 'glyph', status: 'renderable', brandSafe: true, params: {} },
    { id: 'effect-not-offered-z', family: 'glow', category: 'glyph', status: 'renderable', brandSafe: true, params: {} }
  ];
  const { window } = await load({ presets });
  const spec = makeSpec({ type: 'none' });
  spec.plans[0].pages[0].layers[0].effects = [{ presetId: 'effect-not-offered-z', params: {} }];
  let sentPrompt = '';
  const result = await window.AiV2Orchestrator.run({
    text: '只允许本次候选特效',
    brand: { brandId: 'brand-test', palette: {
      background: '#ffffff', surface: '#ffffff', text: '#111111', textInverse: '#ffffff',
      primary: '#111111', secondary: '#222222', accent: '#333333', border: '#222222'
    } },
    provider: { generate: async prompt => { sentPrompt = prompt; return JSON.stringify(spec); } },
    candidateLimit: 1,
    repair: false,
    cache: false,
    localFallback: false
  });
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'validation');
  assert.ok(result.errors.some(error => error.code === 'E_FX_NOT_CANDIDATE'));
  assert.ok(sentPrompt.includes('effect-allowed-a'));
  assert.equal(sentPrompt.includes('effect-not-offered-z'), false);
});

test('AI V2 adapter fails closed when effect candidates are omitted by the caller', async () => {
  const presets = [
    { id: 'effect-known', family: 'shadow', category: 'glyph', status: 'renderable', brandSafe: true, params: {} }
  ];
  const { window, palette, candidates, live } = await load({ presets });
  const spec = makeSpec({ type: 'none' });
  spec.plans[0].pages[0].layers[0].effects = [{ presetId: 'effect-known', params: {} }];
  await assert.rejects(window.AiV2Adapter.apply(spec, 'A', {
    palette,
    backdropCandidates: candidates,
    effectCandidates: []
  }), /AI JSON 校验失败/);
  assert.equal(live.history.pointer, 0);
  assert.equal(live.pages.length, 1);
});


test('AI V2 keeps renderable hardcoded-color effects available as candidates', async () => {
  const presets = [
    { id: 'effect-fire', family: 'gradient', category: 'glyph', status: 'renderable', brandSafe: false, params: {} }
  ];
  const { window } = await load({ presets });
  const spec = makeSpec({ type: 'none' });
  spec.plans[0].pages[0].layers[0].effects = [{ presetId: 'effect-fire', params: {} }];
  const result = await window.AiV2Orchestrator.run({
    text: '严格色彩模式不应禁用特效',
    brand: { brandId: 'brand-test', palette: {
      background: '#ffffff', surface: '#ffffff', text: '#111111', textInverse: '#ffffff',
      primary: '#111111', secondary: '#222222', accent: '#333333', border: '#222222'
    } },
    provider: { generate: async () => JSON.stringify(spec) },
    repair: false,
    cache: false,
    localFallback: false
  });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.spec.plans[0].pages[0].layers[0].effects[0].presetId, 'effect-fire');
});
