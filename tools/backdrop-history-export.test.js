'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(__dirname + '/../js/native-export-bundle.js', 'utf8');
assert.doesNotMatch(source, /BackdropDB\.getBackdropById\(|CustomBackdropStyleDB\.getAll\(/,
  'native export must not bypass the unified backdrop resolver');
assert.match(source, /BackdropLibrary\.getBackdropById\(/,
  'native export must resolve both image and CSS backdrops through the unified API');
const imageData = 'data:image/png;base64,TEST_IMAGE_BYTES';
const pages = [{ id: 'history-page-1', layers: [
  { id: 'text-image', type: 'text', content: '历史图片底衬', backdrop: { type: 'custom', customId: 41, isMask: false, padding: 12 } },
  { id: 'text-css', type: 'text', content: '历史 CSS 底衬', backdrop: { type: 'custom-css', customStyleId: 'bcs-history01', padding: 14 } }
]}];
const window = {
  state: { pages, background: {} },
  localStorage: { getItem() { return '[]'; } },
  ProjectManager: { getCurrentId() { return 'synthetic-history-project'; }, getName() { return '隔离历史项目'; } },
  BackdropDB: { async getBackdropById(id) {
    assert.equal(id, 41);
    return { id: 41, name: '已删除的历史图片', dataUrl: imageData, isMask: false, deletedAt: 123 };
  }},
  CustomBackdropStyleDB: { async getAll() {
    return [
      { id: 'bcs-history01', name: '历史 CSS', css: 'background:linear-gradient(red,blue)', before: '', after: '', deletedAt: 456, revision: 1 },
      { id: 'bcs-history02', name: '历史 CSS', css: 'background:linear-gradient(blue,green)', before: '', after: '', revision: 2 }
    ];
  }},
  BackdropLibrary: { async getBackdropById(id) {
    if (id.startsWith('image:')) return window.BackdropDB.getBackdropById(Number(id.slice(6)));
    if (id.startsWith('css:')) {
      const item = (await window.CustomBackdropStyleDB.getAll()).find(x => x.id === id.slice(4));
      return item ? { id, sourceId: item.id, kind: 'css', name: item.name, css: item.css, before: item.before, after: item.after } : null;
    }
    return null;
  }},
  AssetRegistry: { async get() { return null; } }
};
const context = { window, state: window.state, BackdropDB: window.BackdropDB, console, Date, Set, Map, Array, String, JSON, Math,
  BrandManager: { data: { name: 'test' } }, getAllEffectsMaster() { return []; } };
vm.runInNewContext(source, context);
(async () => {
  const bundle = await window.buildNativeExportBundle({});
  assert.equal(bundle.missing.length, 0);
  assert.equal(bundle.backdrops.length, 1);
  assert.equal(bundle.backdrops[0].customId, 41);
  assert.equal(bundle.backdrops[0].dataUrl, imageData);
  assert.equal(bundle.customBackdropStyles.length, 1);
  assert.equal(bundle.customBackdropStyles[0].id, 'bcs-history01', 'historical project must export the exact old CSS revision, not the newer same-name revision');
  assert.equal(bundle.customBackdropStyles[0].css, 'background:linear-gradient(red,blue)');
  assert.equal(bundle.pages[0].layers[0].backdrop.customId, 41);
  assert.equal(bundle.pages[0].layers[1].backdrop.customStyleId, 'bcs-history01');
  assert.equal(pages[0].layers[0].backdrop.customId, 41);
  assert.equal(pages[0].layers[1].backdrop.customStyleId, 'bcs-history01');
  window.BackdropDB.getBackdropById = async () => null;
  const missingBundle = await window.buildNativeExportBundle({});
  assert.equal(missingBundle.missing.some(x => x.kind === 'backdrop'), true);
  console.log('PASS historical backdrop export: soft-deleted image/CSS retained; missing asset reported');
})().catch(error => { console.error(error); process.exitCode = 1; });
