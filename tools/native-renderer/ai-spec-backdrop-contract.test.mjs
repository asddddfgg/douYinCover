import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

async function loadBackdropHelpers(library) {
  const sourcePath = fileURLToPath(new URL('../../js/ai-spec.js', import.meta.url));
  const source = await readFile(sourcePath, 'utf8');
  const start = source.indexOf('function resolveCustomBackdropReference(');
  const end = source.indexOf('\nasync function applyCoverSpec(spec, options) {', start);
  assert.ok(start >= 0 && end > start, 'AI V1 backdrop helper block must exist');
  const window = { BackdropLibrary: library };
  const context = vm.createContext({ window, BackdropLibrary: library });
  vm.runInContext(source.slice(start, end), context, { filename: sourcePath });
  return context;
}

test('AI V1 canvas guard detects page edits during asynchronous backdrop work', async () => {
  const context = await loadBackdropHelpers({
    getBackdropById: async () => ({ id: 'exists' }),
    applyBackdropToLayer: async () => true
  });
  const originalState = {
    pages: [{ id: 'p1', layers: [{ id: 'l1', content: 'before' }] }],
    currentPageId: 'p1',
    background: { presetId: 'plain' }
  };
  context.window.state = originalState;
  const snapshot = context.captureAiApplyCanvasState();
  originalState.pages[0].layers[0].content = 'user edit';
  assert.equal(context.isAiApplyCanvasStateUnchanged(snapshot), false);
});

test('AI V1 canvas guard detects state replacement and background/page changes', async () => {
  const context = await loadBackdropHelpers({});
  context.window.state = {
    pages: [{ id: 'p1', layers: [] }],
    currentPageId: 'p1',
    background: { presetId: 'plain' }
  };
  const snapshot = context.captureAiApplyCanvasState();
  context.window.state = {
    pages: [{ id: 'p1', layers: [] }],
    currentPageId: 'p1',
    background: { presetId: 'plain' }
  };
  assert.equal(context.isAiApplyCanvasStateUnchanged(snapshot), false);

  context.window.state = {
    pages: [{ id: 'p1', layers: [] }],
    currentPageId: 'p1',
    background: { presetId: 'plain' }
  };
  const secondSnapshot = context.captureAiApplyCanvasState();
  context.window.state.background.presetId = 'user-background-change';
  assert.equal(context.isAiApplyCanvasStateUnchanged(secondSnapshot), false);
});

test('AI V1 canvas guard accepts an unchanged canvas and fails closed on missing snapshot', async () => {
  const context = await loadBackdropHelpers({});
  context.window.state = {
    pages: [{ id: 'p1', layers: [{ id: 'l1', content: 'stable' }] }],
    currentPageId: 'p1',
    background: null
  };
  const snapshot = context.captureAiApplyCanvasState();
  assert.equal(context.isAiApplyCanvasStateUnchanged(snapshot), true);
  assert.equal(context.isAiApplyCanvasStateUnchanged(null), false);
});

test('AI V1 captures before awaits and checks the guard before replacing live pages', async () => {
  const sourcePath = fileURLToPath(new URL('../../js/ai-spec.js', import.meta.url));
  const source = await readFile(sourcePath, 'utf8');
  const applyStart = source.indexOf('async function applyCoverSpec(spec, options) {');
  const applyEnd = source.indexOf('\nwindow.applyCoverSpec = applyCoverSpec;', applyStart);
  assert.ok(applyStart >= 0 && applyEnd > applyStart, 'AI V1 apply function must exist');
  const applySource = source.slice(applyStart, applyEnd);
  const capture = applySource.indexOf('captureAiApplyCanvasState()');
  const validateAwait = applySource.indexOf('await validateCustomBackdropRefs(spec)');
  const applyAwait = applySource.indexOf('await applySpecBackdropRefsThroughLibrary(newPages)');
  const guard = applySource.indexOf('isAiApplyCanvasStateUnchanged(applyCanvasSnapshot)');
  const liveReplace = applySource.indexOf('state.pages = newPages');
  assert.ok(capture >= 0 && capture < validateAwait, 'canvas snapshot must precede the first async validation');
  assert.ok(validateAwait < applyAwait, 'reference validation must precede applying references');
  assert.ok(applyAwait < guard, 'guard must run after asynchronous backdrop application');
  assert.ok(guard < liveReplace, 'guard must run before live page replacement');
  assert.match(applySource, /const beforePages = JSON\.parse\(applyCanvasSnapshot\.pagesJson\)/,
    'undo snapshot must use the pre-async canvas state');
});

test('AI V1 rejects malformed, legacy, and unknown backdrop references before lookup', async () => {
  let lookups = 0;
  const library = {
    getBackdropById: async () => { lookups++; return { id: 'found' }; },
    applyBackdropToLayer: async () => true
  };
  const context = await loadBackdropHelpers(library);
  const invalid = [
    'image:12',
    [],
    {},
    { type: 'legacy-preset', presetId: 'old' },
    { type: 'custom', customId: '12' },
    { type: 'custom', customId: -1 },
    { type: 'custom-css', customStyleId: 'not-a-real-id' },
    { type: 'none', customId: 1 }
  ];
  for (const backdrop of invalid) {
    const errors = await context.validateCustomBackdropRefs({
      pages: [{ layers: [{ type: 'text', backdrop }] }]
    });
    assert.ok(errors.length > 0, 'invalid backdrop should be rejected: ' + JSON.stringify(backdrop));
  }
  assert.equal(lookups, 0, 'invalid IDs must not reach the local library lookup');
});

test('AI V1 accepts none and resolves only valid local image/CSS IDs', async () => {
  const lookups = [];
  const library = {
    getBackdropById: async id => { lookups.push(id); return { id }; },
    applyBackdropToLayer: async () => true
  };
  const context = await loadBackdropHelpers(library);
  const errors = await context.validateCustomBackdropRefs({
    pages: [{ layers: [
      { type: 'text', backdrop: null },
      { type: 'text', backdrop: { type: 'none' } },
      { type: 'text', backdrop: { type: 'custom', customId: 12 } },
      { type: 'text', backdrop: { type: 'custom-css', customStyleId: 'bcs-12345678' } }
    ] }]
  });
  assert.deepEqual(Array.from(errors), []);
  assert.deepEqual(lookups, ['image:12', 'css:bcs-12345678']);
});

test('AI V1 application uses the same strict ID parser and refuses malformed refs', async () => {
  const applied = [];
  const library = {
    getBackdropById: async () => ({ id: 'exists' }),
    applyBackdropToLayer: async (layer, id) => { applied.push(id); layer.backdrop = { applied: id }; return true; }
  };
  const context = await loadBackdropHelpers(library);
  const pages = [{ layers: [
    { type: 'text', backdrop: { type: 'custom', customId: 7 } },
    { type: 'text', backdrop: { type: 'none' } },
    { type: 'text', backdrop: { type: 'custom-css', customStyleId: 'bad' } }
  ] }];
  const errors = await context.applySpecBackdropRefsThroughLibrary(pages);
  assert.ok(errors.length > 0, 'malformed CSS reference must be reported');
  assert.deepEqual(applied, ['image:7', 'none']);
});

test('AI V1 fails closed when the unified backdrop library is unavailable', async () => {
  const context = await loadBackdropHelpers(null);
  const errors = await context.validateCustomBackdropRefs({
    pages: [{ layers: [{ type: 'text', backdrop: { type: 'custom', customId: 1 } }] }]
  });
  assert.ok(errors.length > 0);
  assert.match(errors[0], /统一自定义底衬目录尚未就绪/);
});


async function loadMultiCandidatePreviewHarness(candidates, libraryOptions = {}) {
  const uiPath = fileURLToPath(new URL('../../js/ai-import-ui.js', import.meta.url));
  const uiSource = await readFile(uiPath, 'utf8');
  const start = uiSource.indexOf('    async function doPreview() {');
  const end = uiSource.indexOf('\n    // ✅ 悬浮胶囊条', start);
  assert.ok(start >= 0 && end > start, 'AI V1 multi-candidate preview function must exist');
  const fnSource = uiSource.slice(start, end);

  const state = {
    pages: [{ id: 'existing-page', layers: [] }],
    currentPageId: 'existing-page',
    background: null
  };
  const window = { state, PageNumbers: null };
  const messages = [];
  const injected = [];
  const events = [];
  const library = {
    getBackdropById: async id => {
      events.push('lookup:' + id);
      return typeof libraryOptions.getBackdropById === 'function'
        ? libraryOptions.getBackdropById(id, state)
        : { id };
    },
    applyBackdropToLayer: async (layer, id) => {
      events.push('libraryApply:' + id);
      if (typeof libraryOptions.applyBackdropToLayer === 'function') {
        return libraryOptions.applyBackdropToLayer(layer, id, state);
      }
      layer.backdrop = id === 'none' ? { type: 'none' } : { appliedId: id };
      return true;
    }
  };
  const backdropContext = await loadBackdropHelpers(library);
  const document = {
    getElementById: id => id === 'ai-spec-input' ? { value: 'multi-candidate-json' } : null
  };
  const context = vm.createContext({
    window,
    document,
    state,
    splitRawSpecs: () => candidates.map(item => item.spec),
    rankSpecsLocal: () => candidates,
    runValidate: spec => {
      events.push('schema:' + spec.id);
      return spec.valid
        ? { ok: true, errors: [], warnings: [] }
        : { ok: false, errors: ['品牌色校验失败'], warnings: [] };
    },
    validateCustomBackdropRefs: async spec => {
      events.push('validate:' + spec.id);
      return backdropContext.validateCustomBackdropRefs(spec);
    },
    applySpecBackdropRefsThroughLibrary: async pages => {
      events.push('apply:' + pages[0].id);
      if (typeof libraryOptions.beforeBackdropApply === 'function') {
        libraryOptions.beforeBackdropApply(pages, state);
      }
      return backdropContext.applySpecBackdropRefsThroughLibrary(pages);
    },
    captureAiApplyCanvasState: () => {
      events.push('snapshot');
      return {
        pagesJson: JSON.stringify(state.pages),
        currentPageId: state.currentPageId,
        backgroundJson: JSON.stringify(state.background)
      };
    },
    isAiApplyCanvasStateUnchanged: snapshot => {
      events.push('guard');
      return JSON.stringify(state.pages) === snapshot.pagesJson &&
        state.currentPageId === snapshot.currentPageId &&
        JSON.stringify(state.background) === snapshot.backgroundJson;
    },
    autoFitToSafeArea: spec => { events.push('layout:' + spec.id); return { fixed: 0 }; },
    syncHeights: spec => { events.push('sync:' + spec.id); },
    normalizeSpecPage: page => ({
      id: page.id, title: page.title, layers: page.layers || []
    }),
    injectPlanSwitcher: (meta, plans) => { events.push('inject'); injected.push({ meta, plans }); },
    refreshHistorySelect: () => {},
    showResult: (message, kind) => messages.push({ message, kind }),
    showBgToast: () => {}
  });
  vm.runInContext(fnSource, context, { filename: 'ai-import-ui-do-preview.js' });
  await context.doPreview();
  return { context, state, messages, injected, events };
}

test('AI V1 multi-candidate preview rejects all invalid plans without touching the canvas', async () => {
  const harness = await loadMultiCandidatePreviewHarness([
    { quality: 90, spec: { valid: false, pages: [{ id: 'invalid-a', layers: [] }] } },
    { quality: 80, spec: { valid: false, pages: [{ id: 'invalid-b', layers: [] }] } },
    { quality: 70, spec: { valid: false, pages: [{ id: 'invalid-c', layers: [] }] } }
  ]);
  assert.equal(harness.injected.length, 0, 'invalid candidates must not create a live plan switcher');
  assert.equal(harness.state.pages[0].id, 'existing-page');
  assert.equal(harness.context.window.__aiApplied, undefined);
  assert.equal(harness.messages.at(-1).kind, 'error');
  assert.match(harness.messages.at(-1).message, /均未通过校验/);
});

test('AI V1 multi-candidate preview exposes only validated plans and preserves original labels', async () => {
  const harness = await loadMultiCandidatePreviewHarness([
    { quality: 95, spec: { valid: false, pages: [{ id: 'invalid-a', layers: [] }] } },
    { quality: 90, spec: { valid: true, pages: [{ id: 'valid-b', title: 'B', layers: [] }] } },
    { quality: 85, spec: { valid: false, pages: [{ id: 'invalid-c', layers: [] }] } }
  ]);
  assert.equal(harness.injected.length, 1);
  assert.deepEqual(Array.from(harness.injected[0].meta, item => item.label), ['B']);
  assert.deepEqual(Object.keys(harness.injected[0].plans), ['B']);
  assert.equal(harness.injected[0].plans.B[0].id, 'valid-b');
  assert.equal(harness.context.window.__aiApplied, true);
  assert.equal(harness.messages.at(-1).kind, 'warn');
  assert.match(harness.messages.at(-1).message, /排除 2 套/);
});


test('AI V1 multi-candidate preview rejects candidates whose local backdrop IDs do not resolve', async () => {
  const harness = await loadMultiCandidatePreviewHarness([
    { quality: 95, spec: { id: 'missing-a', valid: true, pages: [{ id: 'missing-a-page', layers: [{ type: 'text', backdrop: { type: 'custom', customId: 11 } }] }] } },
    { quality: 90, spec: { id: 'missing-b', valid: true, pages: [{ id: 'missing-b-page', layers: [{ type: 'text', backdrop: { type: 'custom', customId: 12 } }] }] } }
  ], {
    getBackdropById: () => null
  });
  assert.equal(harness.injected.length, 0);
  assert.equal(harness.state.pages[0].id, 'existing-page');
  assert.equal(harness.context.window.__aiApplied, undefined);
  assert.equal(harness.messages.at(-1).kind, 'error');
  assert.match(harness.messages.at(-1).message, /底衬完整校验/);
  assert.deepEqual(harness.events, [
    'snapshot',
    'layout:missing-a', 'sync:missing-a', 'schema:missing-a',
    'layout:missing-b', 'sync:missing-b', 'schema:missing-b',
    'validate:missing-a', 'lookup:image:11',
    'validate:missing-b', 'lookup:image:12'
  ]);
});

test('AI V1 multi-candidate preview rejects failed unified backdrop applications before plan switching', async () => {
  const harness = await loadMultiCandidatePreviewHarness([
    { quality: 95, spec: { id: 'apply-fails-a', valid: true, pages: [{ id: 'apply-fails-a-page', layers: [{ type: 'text', backdrop: { type: 'custom', customId: 7 } }] }] } },
    { quality: 90, spec: { id: 'works-b', valid: true, pages: [{ id: 'works-b-page', layers: [{ type: 'text', backdrop: { type: 'custom', customId: 8 } }] }] } }
  ], {
    applyBackdropToLayer: (layer, id) => {
      if (id === 'image:7') return false;
      layer.backdrop = { appliedId: id };
      return true;
    }
  });
  assert.equal(harness.injected.length, 1);
  assert.deepEqual(Array.from(harness.injected[0].meta, item => item.label), ['B']);
  assert.deepEqual(Object.keys(harness.injected[0].plans), ['B']);
  assert.deepEqual(harness.events, [
    'snapshot',
    'layout:apply-fails-a', 'sync:apply-fails-a', 'schema:apply-fails-a',
    'layout:works-b', 'sync:works-b', 'schema:works-b',
    'validate:apply-fails-a', 'lookup:image:7',
    'apply:apply-fails-a-page', 'libraryApply:image:7',
    'validate:works-b', 'lookup:image:8',
    'apply:works-b-page', 'libraryApply:image:8',
    'guard', 'inject'
  ]);
  assert.equal(harness.messages.at(-1).kind, 'warn');
  assert.match(harness.messages.at(-1).message, /排除 1 套/);
});


test('AI V1 multi-candidate preview cancels when the canvas changes during asynchronous backdrop preparation', async () => {
  const harness = await loadMultiCandidatePreviewHarness([
    { quality: 95, spec: { id: 'race-a', valid: true, pages: [{ id: 'race-a-page', layers: [{ type: 'text', backdrop: { type: 'custom', customId: 21 } }] }] } },
    { quality: 90, spec: { id: 'race-b', valid: true, pages: [{ id: 'race-b-page', layers: [{ type: 'text', backdrop: { type: 'custom', customId: 22 } }] }] } }
  ], {
    beforeBackdropApply: (pages, state) => {
      if (pages[0].id === 'race-a-page') state.pages[0].id = 'user-edited-during-backdrop';
    }
  });
  assert.equal(harness.injected.length, 0, 'a stale preview must not overwrite the edited canvas');
  assert.equal(harness.state.pages[0].id, 'user-edited-during-backdrop');
  assert.equal(harness.context.window.__aiApplied, undefined);
  assert.equal(harness.messages.at(-1).kind, 'warn');
  assert.match(harness.messages.at(-1).message, /画布内容已变化/);
  assert.ok(harness.events.indexOf('snapshot') < harness.events.indexOf('validate:race-a'));
  assert.ok(harness.events.indexOf('guard') > harness.events.indexOf('apply:race-b-page'));
});
