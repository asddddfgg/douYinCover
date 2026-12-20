import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const sourcePath = fileURLToPath(new URL('../../js/auto-design-ui.js', import.meta.url));
const source = await readFile(sourcePath, 'utf8');

function loadTransactionHelpers(library, options = {}) {
  const start = source.indexOf('    async function applySelectedBackdropToPlans(plans, backdropId, candidates) {');
  const end = source.indexOf('    async function apply() {', start);
  assert.ok(start >= 0 && end > start, 'auto-design transaction helper block must exist');
  const calls = { renders: 0, saves: 0 };
  const liveState = {
    pages: [{ id: 'original', layers: [{ id: 'text-1', type: 'text', content: 'untouched' }] }],
    currentPageId: 'original',
    background: { presetId: 'plain' },
    selectedLayerId: 'selected-before',
    selectedLayerIds: ['selected-before'],
    editingLayerId: 'editing-before',
    history: { stack: [{ id: 'before' }], pointer: 0 },
    saveState() {
      calls.saves++;
      if (options.mutateHistoryBeforeSaveError) {
        this.history.stack.push({ id: 'partial-save' });
        this.history.pointer++;
      }
      if (options.saveError) throw options.saveError;
    }
  };
  const state = { transitionSeq: 1, appliedCache: {}, currentPlanId: null };
  const w = {
    state: liveState,
    BackdropLibrary: library,
    renderAll() {
      calls.renders++;
      if (options.renderError) throw options.renderError;
    }
  };
  const context = vm.createContext({ state, w, calls });
  vm.runInContext(source.slice(start, end), context, { filename: sourcePath });
  return { context, state, w, calls, liveState };
}

test('auto-design applies a selected real backdrop only to semantic title text layers', async () => {
  const applied = [];
  const { context } = loadTransactionHelpers({
    async applyBackdropToLayer(layer, id) {
      applied.push({ layerId: layer.id, id });
      layer.backdrop = { type: 'custom', customId: 5 };
      return true;
    }
  });
  const plans = {};
  for (const id of ['A', 'B', 'C']) {
    plans[id] = { pages: [{ layers: [
      { id: id + '-title', type: 'text', _role: 'title' },
      { id: id + '-body', type: 'text', _role: 'body' },
      { id: id + '-shape', type: 'shape', _role: 'title' }
    ] }] };
  }
  const count = await context.applySelectedBackdropToPlans(
    plans, 'image:5', [{ id: 'image:5', kind: 'image', name: '用户底衬' }]
  );
  assert.equal(count, 3);
  assert.deepEqual(applied, [
    { layerId: 'A-title', id: 'image:5' },
    { layerId: 'B-title', id: 'image:5' },
    { layerId: 'C-title', id: 'image:5' }
  ]);
  assert.equal(plans.A.pages[0].layers[1].backdrop, undefined);
  assert.equal(plans.A.pages[0].layers[2].backdrop, undefined);
});

test('auto-design allows none and rejects a deleted or non-candidate selection', async () => {
  let calls = 0;
  const { context } = loadTransactionHelpers({
    async applyBackdropToLayer() { calls++; return true; }
  });
  const plans = { A: { pages: [{ layers: [{ type: 'text', _role: 'title' }] }] }, B: { pages: [] }, C: { pages: [] } };
  assert.equal(await context.applySelectedBackdropToPlans(plans, 'none', []), 0);
  await assert.rejects(
    context.applySelectedBackdropToPlans(plans, 'image:404', []),
    /已不存在或不可用/
  );
  assert.equal(calls, 0);
});

test('AutoDesignCore returns only validated lightweight custom backdrop candidates', async () => {
  const corePath = fileURLToPath(new URL('../../js/auto-design-core.js', import.meta.url));
  const coreSource = await readFile(corePath, 'utf8');
  const module = { exports: {} };
  vm.runInNewContext(coreSource, { module, exports: module.exports, globalThis: {} }, { filename: corePath });
  const result = module.exports.buildAll('一段用于验证自动排版底衬候选的示例文案。', {
    backdropCandidates: [
      { id: 'image:12', kind: 'image', name: '图片底衬', dataUrl: 'data:image/png;base64,secret' },
      { id: 'image:13', kind: 'mask', name: '透明蒙版' },
      { id: 'css:bcs-12345678', kind: 'css', name: 'CSS 底衬', css: 'body{color:red}' },
      { id: 'image:bad', kind: 'image', name: '伪造图片 ID' },
      { id: 'css:bcs-short', kind: 'css', name: '无效 CSS ID' },
      { id: 'image:12', kind: 'image', name: '重复 ID' },
      { id: 'css:bcs-87654321', kind: 'image', name: '类型与 ID 不匹配' }
    ]
  });
  assert.deepEqual(JSON.parse(JSON.stringify(result.backdropCandidates)), [
    { id: 'image:12', kind: 'image', name: '图片底衬' },
    { id: 'image:13', kind: 'mask', name: '透明蒙版' },
    { id: 'css:bcs-12345678', kind: 'css', name: 'CSS 底衬' }
  ]);
  assert.equal(JSON.stringify(result.backdropCandidates).includes('dataUrl'), false);
  assert.equal(JSON.stringify(result.backdropCandidates).includes('secret'), false);
  assert.equal(JSON.stringify(result.backdropCandidates).includes('body{color:red}'), false);
});

test('auto-design derives only real image and CSS library IDs', () => {
  const { context } = loadTransactionHelpers({});
  assert.equal(context.getAutoDesignBackdropId({ type: 'text', backdrop: { type: 'custom', customId: 42 } }), 'image:42');
  assert.equal(context.getAutoDesignBackdropId({ type: 'text', backdrop: { type: 'custom-css', customStyleId: 'bcs-12345678' } }), 'css:bcs-12345678');
  assert.throws(() => context.getAutoDesignBackdropId({ type: 'text', backdrop: { type: 'builtin', presetId: 'old' } }), /无法识别/);
});

test('auto-design prepares every custom backdrop before committing the plan', async () => {
  const appliedIds = [];
  const { context, state, w, calls } = loadTransactionHelpers({
    async applyBackdropToLayer(layer, id) {
      appliedIds.push(id);
      layer.backdrop.appliedByLibrary = true;
      return true;
    }
  });
  const snapshot = context.captureAutoDesignCanvasState();
  const pages = [{
    id: 'new-page',
    layers: [
      { id: 'image-layer', type: 'text', backdrop: { type: 'custom', customId: 7 } },
      { id: 'css-layer', type: 'text', backdrop: { type: 'custom-css', customStyleId: 'bcs-12345678' } },
      { id: 'shape-layer', type: 'shape' }
    ]
  }];
  const committed = await context.prepareAndCommitAutoDesignPages(pages, 'B', snapshot, 1);
  assert.equal(committed, true);
  assert.deepEqual(appliedIds, ['image:7', 'css:bcs-12345678']);
  assert.equal(w.state.pages, pages);
  assert.equal(w.state.currentPageId, 'new-page');
  assert.equal(state.currentPlanId, 'B');
  assert.equal(state.appliedCache.B[0].layers[0].backdrop.appliedByLibrary, true);
  assert.equal(calls.renders, 1);
  assert.equal(calls.saves, 1);
});

test('auto-design cancels commit when a user edits the live canvas during async backdrop lookup', async () => {
  let release;
  let started;
  const startedPromise = new Promise(resolve => { started = resolve; });
  const waitForBackdrop = new Promise(resolve => { release = resolve; });
  const { context, w, liveState, calls } = loadTransactionHelpers({
    async applyBackdropToLayer() {
      started();
      return waitForBackdrop;
    }
  });
  const snapshot = context.captureAutoDesignCanvasState();
  const pages = [{
    id: 'prepared-page',
    layers: [{ id: 'target', type: 'text', backdrop: { type: 'custom', customId: 9 } }]
  }];
  const pending = context.prepareAndCommitAutoDesignPages(pages, 'C', snapshot, 1);
  await startedPromise;
  liveState.pages[0].layers[0].content = 'user edit during lookup';
  release(true);
  assert.equal(await pending, false);
  assert.equal(w.state.pages[0].id, 'original');
  assert.equal(w.state.pages[0].layers[0].content, 'user edit during lookup');
  assert.equal(calls.renders, 0);
  assert.equal(calls.saves, 0);
});

test('auto-design rejects stale plan requests and unknown backdrop references without touching live pages', async () => {
  const { context, state, w, calls } = loadTransactionHelpers({
    async applyBackdropToLayer() { return true; }
  });
  const snapshot = context.captureAutoDesignCanvasState();
  state.transitionSeq = 2;
  const stale = await context.prepareAndCommitAutoDesignPages([{ id: 'stale', layers: [] }], 'A', snapshot, 1);
  assert.equal(stale, false);
  assert.equal(w.state.pages[0].id, 'original');

  state.transitionSeq = 2;
  await assert.rejects(
    context.prepareAndCommitAutoDesignPages([{
      id: 'invalid',
      layers: [{ id: 'bad', type: 'text', backdrop: { type: 'builtin', presetId: 'not-allowed' } }]
    }], 'A', snapshot, 2),
    /无法识别/
  );
  assert.equal(w.state.pages[0].id, 'original');
  assert.equal(calls.renders, 0);
});

test('auto-design apply and A/B/C switching both use the shared async transaction', () => {
  const applyStart = source.indexOf('    async function apply() {');
  const applyEnd = source.indexOf('    async function exportPNG()', applyStart);
  const applySource = source.slice(applyStart, applyEnd);
  const tabsStart = source.indexOf('    function renderTabs() {');
  const tabsEnd = source.indexOf('    function renderThumbs()', tabsStart);
  const tabsSource = source.slice(tabsStart, tabsEnd);
  assert.match(applySource, /await prepareAndCommitAutoDesignPages\(pages, planId, snapshot, sequence\)/);
  assert.match(applySource, /if \(verified === true\)[\s\S]*state\.appliedCache\[planId\] = JSON\.parse\(JSON\.stringify\(st\.pages\)\)/,
    'post-verification font/height adjustments must update the cached applied plan');
  assert.match(tabsSource, /await prepareAndCommitAutoDesignPages\(pages, id, snapshot, sequence\)/);
  assert.doesNotMatch(tabsSource, /saveState\(\)/, 'A/B/C switching must not record a duplicate undo step');
  const verifyStart = source.indexOf('    async function verifyAndFix(expectedSnapshot) {');
  const verifyEnd = source.indexOf('    async function applySelectedBackdropToPlans', verifyStart);
  const verifySource = source.slice(verifyStart, verifyEnd);
  assert.doesNotMatch(verifySource, /saveState\(\)/, 'post-commit auto-fix belongs to the same undo step');
  const transactionStart = source.indexOf('    async function prepareAndCommitAutoDesignPages');
  const transactionEnd = source.indexOf('    async function apply()', transactionStart);
  const transactionSource = source.slice(transactionStart, transactionEnd);
  assert.equal((transactionSource.match(/saveState\(\)/g) || []).length, 1,
    'the shared transaction must record exactly one undo snapshot');
  assert.match(source, /async function verifyAndFix\(expectedSnapshot\)/);
  assert.match(source, /expectedSnapshot && !isAutoDesignCanvasUnchanged\(expectedSnapshot\)/);
});

test('auto-design rolls back the live canvas and undo history when render or save fails', async () => {
  for (const options of [
    { renderError: new Error('render failed') },
    { saveError: new Error('save failed'), mutateHistoryBeforeSaveError: true }
  ]) {
    const originalPages = [{ id: 'original', layers: [{ id: 'text-1', type: 'text', content: 'untouched' }] }];
    const { context, state, w, liveState } = loadTransactionHelpers({
      async applyBackdropToLayer(layer) {
        layer.backdrop.appliedByLibrary = true;
        return true;
      }
    }, options);
    liveState.pages = originalPages;
    const snapshot = context.captureAutoDesignCanvasState();
    const pages = [{
      id: 'prepared',
      layers: [{ id: 'target', type: 'text', backdrop: { type: 'custom', customId: 17 } }]
    }];

    await assert.rejects(
      context.prepareAndCommitAutoDesignPages(pages, 'A', snapshot, 1),
      /render failed|save failed/
    );
    assert.equal(w.state.pages, originalPages, 'rollback restores the original page array reference');
    assert.equal(w.state.currentPageId, 'original');
    assert.equal(w.state.selectedLayerId, 'selected-before');
    assert.deepEqual(w.state.selectedLayerIds, ['selected-before']);
    assert.equal(w.state.editingLayerId, 'editing-before');
    assert.deepEqual(w.state.history.stack, [{ id: 'before' }]);
    assert.equal(w.state.history.pointer, 0);
    assert.equal(state.currentPlanId, null);
    assert.equal(Object.hasOwn(state.appliedCache, 'A'), false);
  }
});

test('backdrop selection changes invalidate an in-flight auto-design generation', () => {
  assert.match(source, /dom\.backdrop\.addEventListener\('change', function \(\) \{/);
  assert.match(source, /state\.generationSeq\+\+;\s+if \(!state\.busy\) generate\(\);/);
  assert.match(source, /if \(request !== state\.backdropRefreshSeq\) return \[\];/);
});

test('auto-design cancels async commit when selection or undo history changes without page JSON changes', async () => {
  for (const mutate of [
    live => { live.selectedLayerId = 'user-selected'; },
    live => { live.history.stack.push({ id: 'user-undo-step' }); live.history.pointer++; }
  ]) {
    let release;
    let started;
    const startedPromise = new Promise(resolve => { started = resolve; });
    const waitForBackdrop = new Promise(resolve => { release = resolve; });
    const { context, w, liveState, calls } = loadTransactionHelpers({
      async applyBackdropToLayer() {
        started();
        return waitForBackdrop;
      }
    });
    const snapshot = context.captureAutoDesignCanvasState();
    const pending = context.prepareAndCommitAutoDesignPages([{
      id: 'new-page',
      layers: [{ id: 'target', type: 'text', backdrop: { type: 'custom', customId: 23 } }]
    }], 'B', snapshot, 1);
    await startedPromise;
    mutate(liveState);
    release(true);
    assert.equal(await pending, false);
    assert.equal(w.state.pages[0].id, 'original');
    assert.equal(calls.renders, 0);
    assert.equal(calls.saves, 0);
  }
});

test('auto-design concurrency snapshot includes selection and undo history', () => {
  assert.match(source, /selectedLayerIdsJson: JSON\.stringify\(target\.selectedLayerIds \|\| \[\]\)/);
  assert.match(source, /historyStackJson: target\.history && Array\.isArray\(target\.history\.stack\)/);
  assert.match(source, /target\.selectedLayerId == null \? null : target\.selectedLayerId\) === snapshot\.selectedLayerId/);
});


function loadAutoDesignEffectPool(presets, backgroundBoxIds = []) {
  const start = source.indexOf('    function getEffectPool() {');
  const end = source.indexOf('    /* ============================================================', start);
  assert.ok(start >= 0 && end > start, 'auto-design effect-pool helper must remain present');
  const w = {
    VisualRegistry: { getSnapshot: () => ({ presets, version: 'test' }) },
    isEffectBgBox: id => backgroundBoxIds.includes(id)
  };
  const context = vm.createContext({ w, console });
  vm.runInContext(source.slice(start, end), context, { filename: sourcePath });
  return context.getEffectPool();
}

test('auto-design offers all renderable glyph effects, including fixed-color variants', () => {
  const pool = loadAutoDesignEffectPool([
    { id: 'safe-glyph', family: 'shadow', category: 'glyph', status: 'renderable', renderable: true, brandSafe: true },
    { id: 'unsafe-glyph', family: 'glow', category: 'glyph', status: 'renderable', renderable: true, brandSafe: false },
    { id: 'safe-container', family: 'panel', category: 'container', status: 'renderable', renderable: true, brandSafe: true },
    { id: 'defined-only', family: 'stroke', category: 'glyph', status: 'defined-only', renderable: false, brandSafe: true },
    { id: 'background-box', family: 'panel', category: 'glyph', status: 'renderable', renderable: true, brandSafe: true }
  ], ['background-box']);
  assert.deepEqual(JSON.parse(JSON.stringify(pool.map(item => item.id))), ['safe-glyph', 'unsafe-glyph']);
});

test('auto-design resolves image, mask and CSS references through the real BackdropLibrary adapter', async () => {
  const libraryPath = fileURLToPath(new URL('../../js/backdrop-library.js', import.meta.url));
  const librarySource = await readFile(libraryPath, 'utf8');
  const liveState = {
    pages: [{ id: 'original', layers: [{ id: 'original-layer', type: 'text', content: 'keep' }] }],
    currentPageId: 'original',
    selectedLayerId: null,
    selectedLayerIds: [],
    editingLayerId: null,
    history: { stack: [{ id: 'initial' }], pointer: 0 },
    saveState() { this.history.stack.push({ id: 'saved' }); this.history.pointer++; }
  };
  const imageRecords = new Map([
    [7, { id: 7, name: '用户图片底衬', dataUrl: 'data:image/png;base64,aW1hZ2U=', version: 1 }],
    [8, { id: 8, name: '用户透明蒙版', dataUrl: 'data:image/png;base64,bWFzaw==', isMask: true, version: 1 }]
  ]);
  const cssRecords = [{
    id: 'bcs-12345678', name: '用户 CSS 底衬', css: '.backdrop{color:red}', before: '', after: '', revision: 1
  }];
  const window = {
    state: liveState,
    BackdropDB: {
      async getBackdropById(id) { return imageRecords.get(id) || null; },
      async getAllBackdrops() { return Array.from(imageRecords.values()); }
    },
    CustomBackdropWorkshop: {
      async load() { return true; },
      getAll() { return cssRecords.slice(); }
    },
    renderAll() {},
    __backdropWorkshopReady: Promise.resolve(true)
  };
  const state = { transitionSeq: 1, appliedCache: {}, currentPlanId: null };
  const context = vm.createContext({ window, w: window, state, Map, Set, WeakMap, Promise, JSON, Object, Array, Number, String, Math, Date, RegExp, Error });
  vm.runInContext(librarySource, context, { filename: libraryPath });
  const helperStart = source.indexOf('    function captureAutoDesignCanvasState() {');
  const helperEnd = source.indexOf('    async function apply()', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart, 'auto-design preparation helpers must remain available');
  vm.runInContext(source.slice(helperStart, helperEnd), context, { filename: sourcePath });

  const snapshot = context.captureAutoDesignCanvasState();
  const pages = [{
    id: 'generated-page',
    layers: [
      { id: 'image-layer', type: 'text', backdrop: { type: 'custom', customId: 7 } },
      { id: 'mask-layer', type: 'text', backdrop: { type: 'custom', customId: 8, isMask: true } },
      { id: 'css-layer', type: 'text', backdrop: { type: 'custom-css', customStyleId: 'bcs-12345678' } }
    ]
  }];
  const committed = await context.prepareAndCommitAutoDesignPages(pages, 'A', snapshot, 1);
  assert.equal(committed, true);
  assert.deepEqual(JSON.parse(JSON.stringify(pages[0].layers.map(layer => layer.backdrop))), [
    { type: 'custom', customId: 7, opacity: 1, padding: 12, rotate: 0, sizeMode: 'cover', isMask: false },
    { type: 'custom', customId: 8, opacity: 1, padding: 12, rotate: 0, sizeMode: 'cover', isMask: true, color: '#FFFFFF' },
    { type: 'custom-css', customStyleId: 'bcs-12345678', opacity: 1, padding: 12, rotate: 0 }
  ]);
  assert.equal(liveState.pages, pages);
  assert.equal(liveState.history.pointer, 1);
});

