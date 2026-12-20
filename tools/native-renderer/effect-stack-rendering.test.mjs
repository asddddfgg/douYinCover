import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = new URL('../../', import.meta.url);
const readProjectFile = (path) => readFile(new URL(path, root), 'utf8');

test('effect stack applies every effect in order, including effects beside multiple background boxes', async () => {
  const source = await readProjectFile('js/effect-stack.js');
  const calls = [];
  const window = {
    renderEffectCss: (id, params) => 'css:' + id + ':' + JSON.stringify(params),
    isEffectBgBox: (id) => id.startsWith('box-'),
    Utils: { dom: { applyCssText: (_element, css, allow) => calls.push({ css, allow: allow || null }) } }
  };
  vm.runInNewContext(source, { window, console });

  const styleValues = new Map();
  const style = {
    getPropertyValue: (name) => (styleValues.get(name) || { value: '' }).value,
    getPropertyPriority: (name) => (styleValues.get(name) || { priority: '' }).priority,
    setProperty: (name, value, priority) => styleValues.set(name, { value: String(value), priority: priority || '' }),
    removeProperty: (name) => { const old = styleValues.get(name); styleValues.delete(name); return old ? old.value : ''; }
  };
  Object.defineProperties(style, {
    textAlign: { get() { return this.getPropertyValue('text-align'); }, set(value) { this.setProperty('text-align', value); } },
    display: { get() { return this.getPropertyValue('display'); }, set(value) { this.setProperty('display', value); } }
  });
  const element = { style };
  const layer = {
    effectClasses: ['box-a', 'glow', 'box-b'],
    effectParams: { 'box-a': { pad: 2 }, glow: { blur: 8 }, 'box-b': { radius: 4 } },
    align: 'center'
  };

  const applied = window.EffectStack.applyToElement(element, layer);
  assert.deepEqual(Array.from(applied), ['box-a', 'glow', 'box-b']);
  assert.deepEqual(calls.map((call) => call.css), [
    'css:box-a:{"pad":2}',
    'css:glow:{"blur":8}',
    'css:box-b:{"radius":4}'
  ]);
  assert.ok(Array.isArray(calls[0].allow), 'first background box uses its property allowlist');
  assert.equal(calls[1].allow, null, 'ordinary effects retain their full CSS');
  assert.ok(Array.isArray(calls[2].allow), 'later background boxes are not discarded');
  assert.equal(element.style.textAlign, 'center');
  assert.equal(element.style.display, 'block');
});

test('live effect refresh removes stale effect styles and preserves later external edits', async () => {
  const source = await readProjectFile('js/effect-stack.js');
  const properties = new Map([
    ['color', { value: 'blue', priority: 'important' }],
    ['background-color', { value: 'transparent', priority: '' }],
    ['padding', { value: '0px', priority: '' }],
    ['border-radius', { value: '0px', priority: '' }],
    ['text-align', { value: 'left', priority: '' }],
    ['display', { value: 'inline', priority: '' }]
  ]);
  const style = {
    getPropertyValue: (name) => (properties.get(name) || { value: '' }).value,
    getPropertyPriority: (name) => (properties.get(name) || { priority: '' }).priority,
    setProperty: (name, value, priority) => properties.set(name, { value: String(value), priority: priority || '' }),
    removeProperty: (name) => {
      const previous = properties.get(name);
      properties.delete(name);
      return previous ? previous.value : '';
    }
  };
  Object.defineProperties(style, {
    textAlign: { get() { return this.getPropertyValue('text-align'); }, set(value) { this.setProperty('text-align', value); } },
    display: { get() { return this.getPropertyValue('display'); }, set(value) { this.setProperty('display', value); } }
  });
  const cssById = {
    'box-old': 'background: red; padding: 12px; border-radius: 8px; color: white;',
    glow: 'text-shadow: 0 0 6px cyan;'
  };
  const window = {
    renderEffectCss: (id) => cssById[id] || '',
    isEffectBgBox: (id) => id === 'box-old',
    Utils: { dom: { applyCssText: (element, cssText, allow) => {
      cssText.split(';').forEach(rule => {
        const i = rule.indexOf(':');
        if (i < 0) return;
        const name = rule.slice(0, i).trim().toLowerCase();
        const value = rule.slice(i + 1).trim();
        if (!name || !value || (allow && !allow.includes(name))) return;
        element.style.setProperty(name, value);
      });
    } } }
  };
  vm.runInNewContext(source, { window, console });
  const element = { style };
  window.EffectStack.applyToElement(element, { effectClasses: ['box-old'], align: 'center' });
  assert.equal(style.getPropertyValue('background'), 'red');
  assert.equal(style.getPropertyValue('padding'), '12px');
  assert.equal(style.getPropertyValue('border-radius'), '8px');
  assert.equal(style.getPropertyValue('color'), 'white');

  window.EffectStack.applyToElement(element, { effectClasses: ['glow'], align: 'right' });
  assert.equal(style.getPropertyValue('background'), '');
  assert.equal(style.getPropertyValue('background-color'), 'transparent');
  assert.equal(style.getPropertyValue('padding'), '0px');
  assert.equal(style.getPropertyValue('border-radius'), '0px');
  assert.equal(style.getPropertyValue('color'), 'blue');
  assert.equal(style.getPropertyPriority('color'), 'important');
  assert.equal(style.getPropertyValue('display'), 'inline');
  assert.equal(style.getPropertyValue('text-align'), 'left');
  assert.equal(style.getPropertyValue('text-shadow'), '0 0 6px cyan');

  // A non-effect edit made after preview is retained when the effect stack changes.
  style.setProperty('color', 'purple');
  window.EffectStack.applyToElement(element, { effectClasses: [], align: 'left' });
  assert.equal(style.getPropertyValue('color'), 'purple');
  assert.equal(style.getPropertyValue('text-shadow'), '');
});

test('canvas rendering and live parameter preview both delegate to the same effect-stack applier', async () => {
  const app = await readProjectFile('js/app.js');
  const panel = await readProjectFile('js/effect-params-panel.js');
  assert.match(app, /window\.EffectStack\.applyToElement\(textInner, layer\)/);
  assert.match(panel, /window\.EffectStack\.applyToElement\(textInner, layer\)/);
  assert.doesNotMatch(app, /if\s*\(bgBoxEffectId\)/);
  assert.doesNotMatch(panel, /if\s*\(bgBoxId\)/);
});

test('history redo restores effect data and a new edit after undo invalidates the redo branch', async () => {
  const source = await readProjectFile('js/state.js');
  const window = {};
  const document = { addEventListener() {} };
  const context = { window, document, setTimeout() {}, console };
  vm.runInNewContext(source + '\nwindow.__HistoryManagerForTest = HistoryManager;', context);
  const HistoryManager = window.__HistoryManagerForTest;

  const state = {
    background: { color: '#111111' },
    pages: [{ id: 'page-1', layers: [{
      id: 'layer-1',
      effectClasses: ['effect-a'],
      effectParams: { 'effect-a': { blur: 2 } }
    }, {
      id: 'layer-2',
      backdrop: { type: 'custom', id: 'backdrop-before', kind: 'image' }
    }] }],
    currentPageId: 'page-1',
    selectedLayerId: 'layer-1',
    selectedLayerIds: ['layer-1', 'layer-2']
  };
  const history = new HistoryManager(state);
  history.record();

  state.selectedLayerIds = ['layer-1'];
  state.pages[0].layers[1].backdrop = { type: 'custom', id: 'backdrop-after', kind: 'css' };
  state.pages[0].layers[0].effectClasses.push('effect-b');
  state.pages[0].layers[0].effectParams['effect-b'] = { color: '#ff0000' };
  history.record();

  assert.equal(history.undo(), true);
  assert.deepEqual(Array.from(state.pages[0].layers[0].effectClasses), ['effect-a']);
  assert.deepEqual(Array.from(state.selectedLayerIds), ['layer-1', 'layer-2'], 'undo restores the multi-layer selection snapshot');
  assert.equal(state.pages[0].layers[1].backdrop.id, 'backdrop-before');
  assert.equal(history.redo(), true);
  assert.deepEqual(Array.from(state.pages[0].layers[0].effectClasses), ['effect-a', 'effect-b']);
  assert.equal(state.pages[0].layers[0].effectParams['effect-b'].color, '#ff0000');
  assert.deepEqual(Array.from(state.selectedLayerIds), ['layer-1'], 'redo restores the later single-layer selection');
  assert.equal(state.pages[0].layers[1].backdrop.id, 'backdrop-after');

  assert.equal(history.undo(), true);
  state.pages[0].layers[0].effectClasses = ['effect-c'];
  state.pages[0].layers[0].effectParams = { 'effect-c': { strength: 5 } };
  history.record();
  assert.equal(history.redo(), false, 'redo must not reapply a stale branch after a new edit');
  assert.deepEqual(Array.from(state.pages[0].layers[0].effectClasses), ['effect-c']);
});

test('redo keyboard shortcuts are available outside text inputs', async () => {
  const source = await readProjectFile('js/state.js');
  assert.match(source, /key === 'y'/);
  assert.match(source, /key === 'z' && e\.shiftKey/);
  assert.match(source, /isRedo \? state\.history\.redo\(\) : state\.history\.undo\(\)/);
});

test('exporter inspects every effect id for background boxes and rasterization requirements', async () => {
  const source = await readProjectFile('js/exporter.js');
  const window = { isEffectBgBox: (id, params) => id === 'box-secondary' && params && params.boxEnabled === true };
  const state = {
    findLayerById: () => ({
      effectClass: 'plain-primary',
      effectClasses: ['plain-primary', 'box-secondary', 'risky-tertiary'],
      effectParams: { 'box-secondary': { boxEnabled: true } }
    })
  };
  const context = {
    window, state, console,
    getAllEffectsMaster: () => [
      { id: 'plain-primary', css: 'color: #fff;' },
      { id: 'box-secondary', css: 'padding: 4px;' },
      { id: 'risky-tertiary', css: 'text-shadow: 0 0 4px red;' }
    ]
  };
  vm.runInNewContext(source + '\nwindow.__exportEffectHelpers = { _getLayerEffectIdsForExport, _needsRasterize, _isBgBoxEffectClass, isBgBoxLayer };', context);

  const helpers = window.__exportEffectHelpers;
  const ids = helpers._getLayerEffectIdsForExport(state.findLayerById());
  assert.deepEqual(Array.from(ids), ['plain-primary', 'box-secondary', 'risky-tertiary']);
  assert.equal(ids.find((id) => helpers._needsRasterize(id)), 'risky-tertiary');
  assert.equal(helpers._isBgBoxEffectClass('box-secondary', { boxEnabled: true }), true);
  assert.equal(helpers._isBgBoxEffectClass('box-secondary', { boxEnabled: false }), false);
  const node = {
    closest: () => ({ dataset: { id: 'layer-1' } })
  };
  assert.equal(helpers.isBgBoxLayer(node), true, 'a secondary background-box effect must trigger safe export handling');
});

test('exporter retains legacy single-effect layer compatibility', async () => {
  const source = await readProjectFile('js/exporter.js');
  const window = { isEffectBgBox: () => false };
  const state = { findLayerById: () => ({ effectClass: 'legacy-effect' }) };
  const context = { window, state, console, getAllEffectsMaster: () => [] };
  vm.runInNewContext(source + '\nwindow.__exportEffectHelpers = { _getLayerEffectIdsForExport };', context);
  assert.deepEqual(Array.from(window.__exportEffectHelpers._getLayerEffectIdsForExport({ effectClass: 'legacy-effect' })), ['legacy-effect']);
});
