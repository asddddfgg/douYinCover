import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const root = new URL('../../', import.meta.url);
const readProjectFile = path => readFile(new URL(path, root), 'utf8');

test('soft-deleted image and CSS backdrops remain resolvable through undo/redo history but cannot be newly applied', async () => {
  const librarySource = await readProjectFile('js/backdrop-library.js');
  const stateSource = await readProjectFile('js/state.js');

  const images = new Map([
    [7, { id: 7, name: '历史图片底衬', dataUrl: 'data:image/png;base64,aW1hZ2U=', version: 1 }]
  ]);
  const styles = [{
    id: 'bcs-12345678',
    name: '历史 CSS 底衬',
    css: 'background-color: rgb(12, 34, 56)',
    before: '',
    after: '',
    revision: 1
  }];
  const window = {
    BackdropDB: {
      async getAllBackdrops() { return Array.from(images.values()); },
      async getBackdropById(id) { return images.get(id) || null; }
    },
    CustomBackdropWorkshop: {
      async load() { return true; },
      getAll() { return styles.slice(); }
    },
    __backdropWorkshopReady: Promise.resolve(true)
  };
  const libraryContext = vm.createContext({
    window, WeakMap, Promise, Set, String, Array, Error, Number, Math, Object, RegExp
  });
  vm.runInContext(librarySource, libraryContext, { filename: 'js/backdrop-library.js' });
  const library = window.BackdropLibrary;

  const stateContext = vm.createContext({
    window: {}, document: { addEventListener() {} }, setTimeout() {}, console
  });
  vm.runInContext(stateSource + '\nwindow.__HistoryManagerForTest = HistoryManager;', stateContext, {
    filename: 'js/state.js'
  });
  const HistoryManager = stateContext.window.__HistoryManagerForTest;

  const state = {
    background: { color: '#101010' },
    pages: [{
      id: 'page-1',
      layers: [{
        id: 'image-layer',
        type: 'text',
        content: '图片底衬历史引用',
        backdrop: { type: 'custom', customId: 7, isMask: false }
      }, {
        id: 'css-layer',
        type: 'text',
        content: 'CSS 底衬历史引用',
        backdrop: { type: 'custom-css', customStyleId: 'bcs-12345678' }
      }]
    }],
    currentPageId: 'page-1',
    selectedLayerId: 'image-layer',
    selectedLayerIds: ['image-layer', 'css-layer']
  };
  const history = new HistoryManager(state);
  history.record();

  // A later edit replaces both references; the earlier snapshot must remain intact.
  state.pages[0].layers[0].backdrop = { type: 'custom', customId: 99 };
  state.pages[0].layers[1].backdrop = { type: 'custom-css', customStyleId: 'bcs-87654321' };
  history.record();

  // Soft deletion removes catalogue visibility but deliberately retains the payload.
  images.get(7).deletedAt = 123;
  styles[0].deletedAt = 456;

  const availableCatalogue = await library.getAllBackdropsMaster();
  assert.deepEqual(Array.from(availableCatalogue, item => item.id), [],
    'soft-deleted image and CSS records must both be absent from the selectable catalogue');
  assert.equal(await library.getBackdropById('image:7'), null,
    'deleted image must not be offered for a new selection');
  assert.equal(await library.getBackdropById('css:bcs-12345678'), null,
    'deleted CSS must not be offered for a new selection');
  await assert.rejects(library.applyBackdropToLayer({ type: 'text' }, 'image:7'),
    /找不到这款自定义底衬/);
  await assert.rejects(library.applyBackdropToLayer({ type: 'text' }, 'css:bcs-12345678'),
    /找不到这款自定义底衬/);

  assert.equal(history.undo(), true);
  const restored = state.pages[0].layers;
  assert.equal(restored[0].backdrop.customId, 7);
  assert.equal(restored[1].backdrop.customStyleId, 'bcs-12345678');
  assert.equal((await library.getBackdropById('image:7', { includeHidden: true })).dataUrl,
    'data:image/png;base64,aW1hZ2U=', 'undo-restored image reference remains renderable after soft deletion');
  assert.equal((await library.getBackdropById('css:bcs-12345678', { includeHidden: true })).css,
    'background-color: rgb(12, 34, 56)', 'undo-restored CSS reference remains resolvable after soft deletion');

  assert.equal(history.redo(), true);
  assert.equal(state.pages[0].layers[0].backdrop.customId, 99);
  assert.equal(state.pages[0].layers[1].backdrop.customStyleId, 'bcs-87654321');
  assert.equal(history.undo(), true);
  assert.equal(state.pages[0].layers[0].backdrop.customId, 7);
  assert.equal(state.pages[0].layers[1].backdrop.customStyleId, 'bcs-12345678');
  assert.equal((await library.getBackdropById('image:7', { includeHidden: true })).dataUrl,
    'data:image/png;base64,aW1hZ2U=');
  assert.equal((await library.getBackdropById('css:bcs-12345678', { includeHidden: true })).css,
    'background-color: rgb(12, 34, 56)');

  console.log('PASS backdrop reference lifecycle: soft deletion, history undo/redo, hidden historical resolution, fail-closed new selection');
});
