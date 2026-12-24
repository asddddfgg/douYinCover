'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const inspectorSource = fs.readFileSync(__dirname + '/../js/layer-inspector.js', 'utf8');
const panelSource = fs.readFileSync(__dirname + '/../js/backdrop-panel.js', 'utf8');
const librarySource = fs.readFileSync(__dirname + '/../js/backdrop-library.js', 'utf8');

class FakeNode {
  constructor() {
    this.listeners = Object.create(null);
    this.nodes = Object.create(null);
    this.collections = Object.create(null);
    this.attributes = Object.create(null);
    this.classList = { add() {}, remove() {}, contains() { return false; } };
    this.isConnected = true;
    this.value = '';
    this.innerHTML = '';
    this.dataset = {};
  }
  addEventListener(type, callback) { (this.listeners[type] ||= []).push(callback); }
  async emit(type) {
    const results = (this.listeners[type] || []).map(callback => callback({ preventDefault() {} }));
    return Promise.all(results);
  }
  querySelector(selector) { return this.nodes[selector] || null; }
  querySelectorAll(selector) { return this.collections[selector] || []; }
  getAttribute(name) { return this.attributes[name] || null; }
  appendChild(node) { node.isConnected = true; }
}

function createHarness(options = {}) {
  const body = new FakeNode();
  const panel = new FakeNode();
  const overlay = new FakeNode();
  const close = new FakeNode();
  const select = new FakeNode();
  const opacity = new FakeNode();
  const padding = new FakeNode();
  const rotate = new FakeNode();
  const status = new FakeNode();
  const apply = new FakeNode();
  const clear = new FakeNode();
  panel.nodes['#li-body'] = body;
  overlay.nodes['.li-panel'] = panel;
  overlay.nodes['#li-close'] = close;
  body.nodes['#li-bd-type'] = select;
  body.nodes['#li-bd-opacity'] = opacity;
  body.nodes['#li-bd-padding'] = padding;
  body.nodes['#li-bd-rotate'] = rotate;
  body.nodes['#li-bd-status'] = status;
  body.nodes['[data-li-bd-apply]'] = apply;
  body.nodes['[data-li-bd-clear]'] = clear;
  opacity.value = '80';
  padding.value = '18';
  rotate.value = '2';
  const page1 = { id: 'page-1', layers: [] };
  const page2 = { id: 'page-2', layers: [] };
  const layer = { id: 'text-1', type: 'text', content: '原图层', backdrop: options.initialBackdrop || { color: '#123456', opacity: 0.4, padding: 9, rotate: 1 } };
  page1.layers.push(layer);
  const other = { id: 'text-2', type: 'text', content: '另一页图层' };
  page2.layers.push(other);
  const state = {
    pages: [page1, page2],
    currentPageId: 'page-1',
    saveCount: 0,
    saveState() { this.saveCount++; },
    getSelectedLayer() { return layer; }
  };
  const toasts = [];
  const document = {
    readyState: 'complete',
    head: new FakeNode(),
    body: new FakeNode(),
    getElementById() { return null; },
    createElement(tag) { return tag === 'div' ? overlay : new FakeNode(); },
    addEventListener() {}
  };
  document.body.appendChild = node => { node.isConnected = true; };
  let applyImpl = options.applyImpl || (async (draft, id) => {
    draft.backdrop = id === 'none' ? undefined : {
      type: 'custom', customId: 7, opacity: 1, padding: 12, rotate: 0,
      color: draft.backdrop && draft.backdrop.color
    };
    return true;
  });
  const window = {
    state,
    showBgToast(message) { toasts.push(message); },
    renderAll() {},
    BackdropLibrary: {
      async getAllBackdropsMaster() {
        if (options.catalogError) throw new Error('catalog unavailable');
        return [{ id: 'image:7', kind: 'image', name: '测试图片' }];
      },
      applyBackdropToAttachedLayer(targetLayer, id) {
        const page = state.pages.find(candidate =>
          candidate && Array.isArray(candidate.layers) && candidate.layers.includes(targetLayer));
        if (!page) return Promise.resolve(false);
        const before = targetLayer.backdrop && typeof targetLayer.backdrop === 'object'
          ? JSON.stringify(targetLayer.backdrop) : null;
        const draft = Object.assign({}, targetLayer);
        if (targetLayer.backdrop && typeof targetLayer.backdrop === 'object') {
          draft.backdrop = Object.assign({}, targetLayer.backdrop);
        } else {
          delete draft.backdrop;
        }
        return Promise.resolve(applyImpl(draft, id)).then(applied => {
          if (applied !== true || !state.pages.includes(page) || !page.layers.includes(targetLayer) || state.currentPageId !== page.id) return false;
          const current = targetLayer.backdrop && typeof targetLayer.backdrop === 'object'
            ? JSON.stringify(targetLayer.backdrop) : null;
          if (current !== before) return false;
          if (draft.backdrop && typeof draft.backdrop === 'object') targetLayer.backdrop = draft.backdrop;
          else delete targetLayer.backdrop;
          return true;
        });
      }
    }
  };
  vm.runInNewContext(inspectorSource, {
    window, document, console, Array, Set, String, Number, Object, Math, JSON, Promise, Error
  });
  window.LayerInspector.open('text-1');
  return { window, state, page1, page2, layer, other, body, select, opacity, padding, rotate, status, apply, clear, toasts };
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
}

(async () => {
  assert.doesNotMatch(inspectorSource, /BACKDROP_PRESETS/);
  assert.doesNotMatch(inspectorSource, /type:\s*['"](?:sticky|kraft|paper|grid)['"]/);
  assert.doesNotMatch(panelSource, /"type":\s*"kraft"/);
  assert.match(panelSource, /"type":\s*"custom-css"/);
  assert.match(librarySource, /async function applyBackdropToLayer\(layer, id\)/);
  assert.match(librarySource, /async function applyBackdropToAttachedLayer\(layer, id\)/);

  // The catalogue is read from the unified custom library, not from built-in presets.
  const normal = createHarness();
  await flush();
  assert.match(normal.select.innerHTML, /image:7/);
  normal.select.value = 'image:7';
  await normal.apply.emit('click');
  assert.equal(normal.layer.backdrop.type, 'custom');
  assert.equal(normal.layer.backdrop.customId, 7);
  assert.equal(normal.layer.backdrop.opacity, 0.8);
  assert.equal(normal.layer.backdrop.padding, 18);
  assert.equal(normal.layer.backdrop.rotate, 2);
  assert.equal(normal.layer.backdrop.color, '#123456');
  assert.equal(normal.state.saveCount, 1);

  // A page switch during async resolution cancels the pending apply without writing to either page.
  let resolveApply;
  const switched = createHarness({
    applyImpl: (draft, id) => new Promise(resolve => {
      draft.backdrop = { type: 'custom', customId: 7 };
      resolveApply = () => resolve(true);
    })
  });
  await flush();
  switched.select.value = 'image:7';
  const pending = switched.apply.emit('click');
  switched.state.currentPageId = 'page-2';
  resolveApply();
  await pending;
  assert.equal(switched.layer.backdrop.color, '#123456');
  assert.equal(switched.layer.backdrop.customId, undefined);
  assert.equal(switched.other.backdrop, undefined);
  assert.equal(switched.state.saveCount, 0);

  // If the captured layer was removed while resolving, the detached draft is discarded.
  let resolveRemoved;
  const removed = createHarness({
    applyImpl: (draft, id) => new Promise(resolve => {
      draft.backdrop = { type: 'custom', customId: 7 };
      resolveRemoved = () => resolve(true);
    })
  });
  await flush();
  removed.select.value = 'image:7';
  const pendingRemoved = removed.apply.emit('click');
  removed.page1.layers = [];
  resolveRemoved();
  await pendingRemoved;
  assert.equal(removed.layer.backdrop.customId, undefined);
  assert.equal(removed.state.saveCount, 0);

  // A soft-deleted or otherwise unavailable historical custom reference is reported, never rewritten.
  const missingHistory = createHarness({ initialBackdrop: { type: 'custom', customId: 404, color: '#ABCDEF' } });
  await flush();
  assert.match(missingHistory.status.textContent, /历史引用保持原样/);
  assert.equal(missingHistory.layer.backdrop.customId, 404);
  assert.equal(missingHistory.state.saveCount, 0);

  // Legacy built-in references remain untouched until the user explicitly selects a custom item.
  const legacy = createHarness({ initialBackdrop: { type: 'sticky', color: '#D2B48C' } });
  await flush();
  assert.match(legacy.body.innerHTML, /不会自动转换/);
  assert.equal(legacy.layer.backdrop.type, 'sticky');
  assert.equal(legacy.state.saveCount, 0);

  // Catalogue failures are visible and never mutate the original layer.
  const failed = createHarness({ catalogError: true });
  await flush();
  assert.match(failed.status.textContent, /读取底衬目录失败/);
  assert.equal(failed.layer.backdrop.color, '#123456');
  assert.equal(failed.state.saveCount, 0);

  // Clearing uses the shared library's 'none' contract and removes only the selected layer reference.
  const cleared = createHarness({
    applyImpl: async (draft, id) => { assert.equal(id, 'none'); delete draft.backdrop; return true; }
  });
  await flush();
  await cleared.clear.emit('click');
  assert.equal('backdrop' in cleared.layer, false);
  assert.equal('backdrop' in cleared.other, false);
  assert.equal(cleared.state.saveCount, 1);

  console.log('PASS layer-inspector custom backdrop behavior: catalogue, apply, page switch, removal, failure, clear');
})().catch(error => { console.error(error); process.exitCode = 1; });
