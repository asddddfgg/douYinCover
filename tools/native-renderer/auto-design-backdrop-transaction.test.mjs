import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const sourcePath = fileURLToPath(new URL('../../js/auto-design-ui.js', import.meta.url));
const source = await readFile(sourcePath, 'utf8');

function loadTransactionHelpers(library) {
  const start = source.indexOf('    function captureAutoDesignCanvasState() {');
  const end = source.indexOf('    async function apply() {', start);
  assert.ok(start >= 0 && end > start, 'auto-design transaction helper block must exist');
  const calls = { renders: 0, saves: 0 };
  const liveState = {
    pages: [{ id: 'original', layers: [{ id: 'text-1', type: 'text', content: 'untouched' }] }],
    currentPageId: 'original',
    background: { presetId: 'plain' },
    saveState() { calls.saves++; }
  };
  const state = { transitionSeq: 1, appliedCache: {}, currentPlanId: null };
  const w = {
    state: liveState,
    BackdropLibrary: library,
    renderAll() { calls.renders++; }
  };
  const context = vm.createContext({ state, w, calls });
  vm.runInContext(source.slice(start, end), context, { filename: sourcePath });
  return { context, state, w, calls, liveState };
}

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
  assert.match(tabsSource, /await prepareAndCommitAutoDesignPages\(pages, id, snapshot, sequence\)/);
  assert.match(source, /async function verifyAndFix\(expectedSnapshot\)/);
  assert.match(source, /expectedSnapshot && !isAutoDesignCanvasUnchanged\(expectedSnapshot\)/);
});
