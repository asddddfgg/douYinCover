'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(__dirname + '/../js/backdrop-library.js', 'utf8');
const dbSource = fs.readFileSync(__dirname + '/../js/db.js', 'utf8');
const workshopSourceForVersionTest = () => fs.readFileSync(__dirname + '/../js/backdrop-workshop.js', 'utf8');
const images = [
  { id: 7, name: '测试图片', dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAmUlEQVR4nO3QQRHAIADAMEANOtCMvyEjjzUKep3fPnf82NIBWgN0gNYAHaA1QAdoDdABWgN0gNYAHaA1QAdoDdABWgN0gNYAHaA1QAdoDdABWgN0gNYAHaA1QAdoDdABWgN0gNYAHaA1QAdoDdABWgN0gNYAHaA1QAdoDdABWgN0gNYAHaA1QAdoDdABWgN0gNYAHaA1QAdoDdABWgN0gNYAHaA1QAdoDxuDAp3XUQCuAAAAAElFTkSuQmCC', isMask: false },
  { id: 8, name: '测试蒙版', dataUrl: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSI2NCIgaGVpZ2h0PSI2NCIgdmlld0JveD0iMCAwIDY0IDY0Ij48cGF0aCBkPSJNMzIgMyBMNjEgNTggSDMgWiIgZmlsbD0id2hpdGUiLz48L3N2Zz4=', isMask: true },
  { id: 9, name: '坏记录', dataUrl: 'not-a-data-url', isMask: false },
  { id: 10, name: '已删除图片', dataUrl: 'data:image/png;base64,AA==', deletedAt: 123, isMask: false }
];
images.push({ id: 11, name: '测试图片', dataUrl: 'data:image/png;base64,NEW_VERSION', version: 2, createdAt: 20, isMask: false });
images.push({ id: 12, name: '测试图片', dataUrl: 'data:image/svg+xml;base64,NEW_MASK', version: 1, createdAt: 21, isMask: true });
images.push({ id: 13, name: '无效档案图片', dataUrl: 'data:image/png;base64,INVALID_PROFILE', isMask: false, version: 1, createdAt: 22, semanticProfile: { status: 'corrupt', profileVersion: 1, sourceId: 'private-invalid-source', dataUrl: 'data:image/png;base64,PRIVATE_INVALID_PROFILE' } });
const semanticProfileFixture = {
  profileVersion: 1,
  purposes: ['emphasize_conclusion'], semanticTags: ['education', 'key-point'],
  contentTypes: ['knowledge'], audiences: ['general'],
  visualTone: ['professional', 'warm'], decorationDensity: 'low',
  readability: { minFontSize: 16, maxTextLength: 40, allowsMultiLine: true, minContrast: 4.5, backgroundModes: [] },
  compatibility: { roles: ['headline', 'body'], blockedRoles: [], allowedEffectFamilies: [], blockedEffectFamilies: [], renderers: ['editor'], brandModes: ['balanced'] },
  geometry: { minWidth: 1, maxWidth: 360, minHeight: 1, maxHeight: 640, maxAreaRatio: 1, allowsRotation: true },
  renderCost: 1
};
images.find(item => item.id === 11).semanticProfile = semanticProfileFixture;
const styles = [
  { id: 'bcs-12345678', name: 'CSS 底衬', css: 'background:red' },
  { id: 'bcs-87654321', name: 'CSS 底衬', css: 'background:blue', version: 1, revision: 2, createdAt: 20 },
  { id: 'bcs-deleted02', name: 'CSS 底衬', css: 'background:purple', version: 1, revision: 3, createdAt: 30, deletedAt: 999 },
  { id: 'css-2', name: '已归档', css: 'background:blue', backupArchived: true },
  { id: 'bcs-deleted01', name: '已删除 CSS', css: 'background:green', deletedAt: 123 }
];
styles[1].semanticProfile = Object.assign({}, semanticProfileFixture, { semanticReady: false });
const window = {
  BackdropSemantic: {
    normalizeStoredProfile(profile) {
      if (!profile) return null;
      if (profile.status !== undefined && !['active', 'draft'].includes(profile.status)) return null;
      const ready = typeof profile.semanticReady === 'boolean' ? profile.semanticReady : (profile.status !== 'draft');
      return Object.assign({}, profile, { semanticReady: ready, status: ready ? 'active' : 'draft' });
    },
    normalizeProfile(profile) { return profile && profile.semanticReady !== false ? profile : null; }
  },
  BackdropDB: {
    async getAllBackdrops() { return images.slice(); },
    async getBackdropById(id) {
      assert.equal(typeof id, 'number', 'numeric IndexedDB keys must remain numeric');
      return images.find(x => x.id === id) || null;
    }
    ,async updateSemanticProfile(id, profile) { return Object.assign({}, profile, { profileVersion: 2 }); }
  },
  CustomBackdropWorkshop: { async load() { return styles.slice(); }, getAll() { return styles.slice(); }, async updateSemanticProfile(id, profile) { return Object.assign({}, profile, { profileVersion: 2 }); } }
};
vm.runInNewContext(source, { window, WeakMap, Promise, Set, String, Array, Error });
(async () => {
  assert.doesNotMatch(dbSource, /deleteBackdrop\s*\(/, 'custom image backdrops must not expose physical deletion');
  assert.match(dbSource, /window\.BackdropDB\s*=\s*BackdropDB/, 'unified library must access the real image DB through window.BackdropDB');
  assert.doesNotMatch(dbSource, /delete:\s*deleteItem/, 'CSS backdrop DB must not expose an undefined or destructive delete API');
  assert.doesNotMatch(dbSource, /async function update\(item\)/, 'CSS backdrop records must remain immutable');
  assert.match(workshopSourceForVersionTest(), /item\.revision = sameName\.reduce/, 'CSS imports must append a new immutable version');
  const api = window.BackdropLibrary;
  const coverage = await api.getSemanticCoverage();
  assert.deepEqual(JSON.parse(JSON.stringify(coverage)), {
    total: 7, active: 1, draft: 1, unclassified: 4, invalid: 1,
    byKind: { image: 3, mask: 2, css: 2 }
  }, 'semantic coverage must account for every current image, mask, and CSS asset, including incomplete profiles');
  window.BackdropDB.getBackdropInventoryDiagnostics = async () => ({
    stored: 5, available: 3, archived: 1, deleted: 1, pendingImport: 0, invalid: 0
  });
  window.CustomBackdropStyleDB = { async getAll() {
    return [
      { id: 'bcs-12345678', name: 'CSS A', css: 'background:red' },
      { id: 'bcs-87654321', name: 'CSS pending', css: 'background:blue', portableImportId: 'pending' }
    ];
  } };
  const diagnostics = await api.getCatalogueDiagnostics();
  assert.equal(diagnostics.image.available, 3);
  assert.equal(diagnostics.image.stored, 5);
  assert.equal(diagnostics.css.available, 1);
  assert.equal(diagnostics.css.visible, 1);
  assert.equal(diagnostics.css.pendingImport, 1,
    'diagnostics must expose staged CSS records that are intentionally withheld from AI candidates');
  assert.equal(diagnostics.catalogue.total, 7,
    'diagnostics must reconcile raw storage counts with the exact unified AI catalogue');
  assert.deepEqual(JSON.parse(JSON.stringify(diagnostics.catalogue.byKind)),
    { image: 3, mask: 2, css: 2 },
    'diagnostic catalogue counts must expose per-kind omissions rather than reporting only raw storage');

  const all = await api.getAllBackdropsMaster();
  const snapshotCoverage = await api.getSemanticCoverage(all);
  assert.deepEqual(JSON.parse(JSON.stringify(snapshotCoverage)), JSON.parse(JSON.stringify(coverage)),
    'coverage computed from the exact catalogue snapshot must match a fresh inventory');
  assert.deepEqual(all.map(x => x.id), ['image:7', 'image:8', 'image:11', 'image:12', 'image:13', 'css:bcs-12345678', 'css:bcs-87654321']);
  assert.equal(all.filter(x => x.name === '测试图片').length, 3,
    'distinct same-name uploads must both remain available as semantic candidates');
  assert.equal(all.find(x => x.id === 'image:11').version, 2,
    'a newer upload must retain its own immutable version identity');
  assert.equal(all.find(x => x.id === 'image:12').kind, 'mask',
    'same-name image and mask assets must never suppress one another');
  assert.equal(all.find(x => x.id === 'image:8').kind, 'mask');
  assert.equal(all.find(x => x.id === 'css:bcs-87654321').kind, 'css');
  assert.equal(all.find(x => x.id === 'image:11').semanticProfile.semanticTags[0], 'education');
  assert.equal((await api.getBackdropById('image:11')).semanticProfile.profileVersion, 1);
  const updatedImageProfile = await api.setSemanticProfile('image:11', semanticProfileFixture);
  assert.equal(updatedImageProfile.profileVersion, 2, 'image semantic profile updates must go through the local DB API');
  const updatedCssProfile = await api.setSemanticProfile('css:bcs-87654321', semanticProfileFixture);
  assert.equal(updatedCssProfile.profileVersion, 2, 'CSS semantic profile updates must go through the workshop API');
  const manifest = await api.getSemanticManifest();
  assert.equal(manifest.format, 'douyin-backdrop-semantic-registry');
  assert.equal(manifest.entries.length, all.length, 'semantic worklist must cover every current image, mask and CSS asset');
  assert.equal(manifest.entries.some(item => Object.prototype.hasOwnProperty.call(item, 'id')), false,
    'semantic worklist must not expose local asset IDs');
  assert.equal(manifest.entries.some(item => Object.prototype.hasOwnProperty.call(item, 'dataUrl') ||
    Object.prototype.hasOwnProperty.call(item, 'css')), false,
    'semantic worklist must not expose local resource payloads');
  const csv = await api.getSemanticCsv();
  assert.ok(csv.charCodeAt(0) === 0xFEFF, 'spreadsheet CSV must include a UTF-8 BOM for desktop spreadsheet apps');
  assert.doesNotMatch(csv, /private-invalid-source|PRIVATE_INVALID_PROFILE|image:13|bcs-87654321/,
    'CSV must not contain local IDs or invalid profile payload');
  const csvImport = await api.setSemanticProfilesFromCsv(csv);
  assert.equal(csvImport.total, 2, 'blank unregistered/invalid rows must be skippable for incremental batch registration');
  await assert.rejects(api.setSemanticProfilesFromCsv(csv.replace('"active","active"', '"active","invalid-status"')),
    error => {
      assert.match(error.message, /CSV 校验失败/);
      assert.match(error.message, /状态必须填写/);
      return true;
    },
    'invalid CSV rows must fail before any batch write');
  const invalidManifestEntry = manifest.entries.find(item => item.name === '无效档案图片');
  assert.equal(invalidManifestEntry.semanticState, 'invalid');
  assert.equal(invalidManifestEntry.semanticProfile, null,
    'invalid stored profile content must not be exported as a trusted semantic profile');
  assert.doesNotMatch(JSON.stringify(manifest), /private-invalid-source|PRIVATE_INVALID_PROFILE/,
    'invalid profile payload must not leak into the portable semantic manifest');
  const bulk = await api.setSemanticProfiles([
    { kind: 'mask', name: '测试蒙版', semanticProfile: semanticProfileFixture },
    { kind: 'css', name: 'CSS 底衬', createdAt: 0, assetVersion: 1, semanticProfile: semanticProfileFixture }
  ]);
  assert.equal(bulk.ok, true);
  assert.equal(bulk.total, 2);
  assert.equal(bulk.updated.length, 2);
  assert.equal(bulk.failed.length, 0);
  await assert.rejects(api.setSemanticProfiles([
    { kind: 'mask', name: '测试蒙版', semanticProfile: semanticProfileFixture },
    { kind: 'mask', name: '测试蒙版', semanticProfile: semanticProfileFixture }
  ]), /重复项/);
  await assert.rejects(api.setSemanticProfiles([
    { kind: 'mask', name: '测试蒙版', id: 'image:8', semanticProfile: semanticProfileFixture }
  ]), /只允许 kind、name、semanticProfile/);
  assert.equal(await api.getBackdropById('css:bcs-12345678').then(x => x.kind), 'css', 'older CSS version remains resolvable by its stable ID');
  assert.equal('dataUrl' in all[0], false, 'catalogue must not expose image payloads');
  const imageDetail = await api.getBackdropById('image:7');
  assert.equal(imageDetail.kind, 'image');
  assert.equal(imageDetail.dataUrl, images.find(x => x.id === 7).dataUrl, 'ID lookup must return the full image payload');
  assert.equal(imageDetail.isMask, false);
  const cssDetail = await api.getBackdropById('css:bcs-12345678');
  assert.equal(cssDetail.kind, 'css');
  assert.equal(cssDetail.css, 'background:red', 'ID lookup must return the CSS definition');
  assert.equal(cssDetail.before, '');
  assert.equal(cssDetail.after, '');
  assert.equal('css' in all.find(x => x.kind === 'css'), false, 'catalogue must not expose CSS source');
  assert.equal(await api.getBackdropById('image:404'), null);
  assert.equal(await api.getBackdropById('image:10'), null, 'soft-deleted image cannot be newly selected');
  assert.equal((await api.getBackdropById('image:10', { includeHidden: true })).dataUrl,
    images.find(x => x.id === 10).dataUrl, 'historical projects can still resolve a soft-deleted image');
  assert.equal(await api.getBackdropById('css:bcs-deleted01'), null, 'soft-deleted CSS cannot be newly selected');
  assert.equal((await api.getBackdropById('css:bcs-deleted01', { includeHidden: true })).css,
    'background:green', 'historical projects can still resolve a soft-deleted CSS definition');
  assert.equal(await api.getBackdropById('css:bcs-87654321').then(x => x.revision), 2);
  assert.equal(await api.getBackdropById('image:07'), null);
  assert.equal(await api.getBackdropById('7'), null);
  assert.equal(await api.getBackdropById('css:bcs-11111111'), null);
  const layer = { type: 'text', content: '保留文字', x: 11, backdrop: { color: '#123456', opacity: 0.4, padding: 22, rotate: 3, customStyleId: 'stale' } };
  assert.equal(await api.applyBackdropToLayer(layer, 'image:7'), true);
  assert.deepEqual(JSON.parse(JSON.stringify(layer)), { type: 'text', content: '保留文字', x: 11, backdrop: { color: '#123456', opacity: 0.4, padding: 22, rotate: 3, type: 'custom', customId: 7, sizeMode: 'cover', isMask: false } });
  assert.equal(await api.applyBackdropToLayer(layer, 'css:bcs-12345678'), true);
  assert.equal(layer.backdrop.type, 'custom-css');
  assert.equal(layer.backdrop.customStyleId, 'bcs-12345678');
  assert.equal('customId' in layer.backdrop, false);
  assert.equal(await api.applyBackdropToLayer(layer, 'none'), true);
  assert.equal('backdrop' in layer, false);
  await assert.rejects(api.applyBackdropToLayer({ type: 'image', x: 1 }, 'image:7'));
  await assert.rejects(api.applyBackdropToLayer({ type: 'text' }, 'image:404'));
  const attachedLayer = { type: 'text', content: 'attached', backdrop: { color: '#111111' } };
  const attachedPage = { layers: [attachedLayer] };
  window.state = { pages: [attachedPage] };
  assert.equal(await api.applyBackdropToAttachedLayer(attachedLayer, 'image:7'), true);
  assert.equal(attachedLayer.backdrop.customId, 7);

  let resolveDetached;
  const detachedLayer = { type: 'text', content: 'detached', backdrop: { color: '#222222' } };
  const detachedPage = { layers: [detachedLayer] };
  window.state.pages = [detachedPage];
  window.BackdropDB.getBackdropById = () => new Promise(resolve => { resolveDetached = resolve; });
  const detachedApply = api.applyBackdropToAttachedLayer(detachedLayer, 'image:7');
  detachedPage.layers = [];
  resolveDetached(images[0]);
  assert.equal(await detachedApply, false);
  assert.equal(detachedLayer.backdrop.color, '#222222');
  assert.equal(detachedLayer.backdrop.customId, undefined);

  // Switching pages while catalogue lookup is pending must cancel the old-page write.
  let resolvePageSwitch;
  const switchedLayer = { type: 'text', content: 'page switch', backdrop: { color: '#292929' } };
  const firstPage = { id: 'page-a', layers: [switchedLayer] };
  const secondPage = { id: 'page-b', layers: [] };
  window.state = { currentPageId: 'page-a', pages: [firstPage, secondPage] };
  window.BackdropDB.getBackdropById = () => new Promise(resolve => { resolvePageSwitch = resolve; });
  const switchedApply = api.applyBackdropToAttachedLayer(switchedLayer, 'image:7');
  window.state.currentPageId = 'page-b';
  resolvePageSwitch(images[0]);
  assert.equal(await switchedApply, false, 'page switch must cancel an in-flight apply to the previous page');
  assert.equal(switchedLayer.backdrop.color, '#292929');
  assert.equal(switchedLayer.backdrop.customId, undefined);

  let resolveEdited;
  const editedLayer = { type: 'text', content: 'edited', backdrop: { color: '#333333' } };
  const editedPage = { layers: [editedLayer] };
  window.state.pages = [editedPage];
  window.BackdropDB.getBackdropById = () => new Promise(resolve => { resolveEdited = resolve; });
  const editedApply = api.applyBackdropToAttachedLayer(editedLayer, 'image:7');
  editedLayer.backdrop.color = '#ABCDEF';
  resolveEdited(images[0]);
  assert.equal(await editedApply, false);
  assert.equal(editedLayer.backdrop.color, '#ABCDEF');
  assert.equal(editedLayer.backdrop.customId, undefined);

  // Two overlapping requests for the same live layer must obey latest-request-wins.
  let resolveFirstAttached;
  const concurrentLayer = { type: 'text', content: 'attached concurrent' };
  const concurrentPage = { layers: [concurrentLayer] };
  window.state.pages = [concurrentPage];
  window.BackdropDB.getBackdropById = id => id === 7
    ? new Promise(resolve => { resolveFirstAttached = resolve; })
    : Promise.resolve(images.find(x => x.id === id) || null);
  const firstAttached = api.applyBackdropToAttachedLayer(concurrentLayer, 'image:7');
  const secondAttached = await api.applyBackdropToAttachedLayer(concurrentLayer, 'css:bcs-12345678');
  resolveFirstAttached(images[0]);
  assert.equal(secondAttached, true);
  assert.equal(await firstAttached, false, 'older attached-layer request must not overwrite the newer selection');
  assert.equal(concurrentLayer.backdrop.type, 'custom-css');
  assert.equal(concurrentLayer.backdrop.customStyleId, 'bcs-12345678');

  const safePanelSource = fs.readFileSync(__dirname + '/../js/backdrop-panel.js', 'utf8');
  const appSource = fs.readFileSync(__dirname + '/../js/app.js', 'utf8');
  const inspectorSource = fs.readFileSync(__dirname + '/../js/layer-inspector.js', 'utf8');
  assert.doesNotMatch(appSource, /BackdropDB\.getBackdropById\(/, 'editor rendering must not bypass the unified resolver');
  assert.match(appSource, /BackdropLibrary\.getBackdropById\('image:' \+ String\(cid\), \{ includeHidden: true \}\)/,
    'editor rendering must resolve historical references through the unified resolver');
  const safeWorkshopSource = fs.readFileSync(__dirname + '/../js/backdrop-workshop.js', 'utf8');
  // item.id from getBackdropById is already the canonical "image:N" id; the panel
  // must pass it as-is. Prepending 'image:' produced "image:image:N" and made every
  // uploaded backdrop impossible to apply from the real panel UI.
  assert.match(safePanelSource, /applyBackdropToAttachedLayer\(layer, item\.id\)/);
  assert.doesNotMatch(safePanelSource, /applyBackdropToAttachedLayer\(layer, 'image:' \+ item\.id\)/);
  assert.match(safeWorkshopSource, /applyBackdropToAttachedLayer\(layer, 'css:' \+ id\)/);
  assert.doesNotMatch(safePanelSource, /applyBackdropToLayer\(layer, 'image:'/);
  assert.doesNotMatch(safeWorkshopSource, /applyBackdropToLayer\(layer, 'css:'/);
  assert.match(inspectorSource, /applyBackdropToAttachedLayer\(layer, id\)/);
  assert.match(inspectorSource, /applyBackdropToAttachedLayer\(layer, 'none'\)/);
  assert.doesNotMatch(inspectorSource, /applyBackdropToLayer\(draft, id\)/);

  let resolveSlow;
  window.BackdropDB.getBackdropById = id => id === 7
    ? new Promise(resolve => { resolveSlow = resolve; })
    : Promise.resolve(images.find(x => x.id === id) || null);
  const raced = { type: 'text', content: '竞态' };
  const slow = api.applyBackdropToLayer(raced, 'image:7');
  await api.applyBackdropToLayer(raced, 'css:bcs-12345678');
  resolveSlow(images[0]);
  assert.equal(await slow, false);
  assert.equal(raced.backdrop.type, 'custom-css');
  window.__backdropWorkshopReady = Promise.resolve(true);
  window.CustomBackdropWorkshop.load = async () => { throw new Error('IndexedDB read failed'); };
  await assert.rejects(api.getAllBackdropsMaster(), /IndexedDB read failed/);

  const aiSource = fs.readFileSync(__dirname + '/../js/ai-spec-generator.js', 'utf8');
  const aiWindow = { BG_PRESETS: [] };
  vm.runInNewContext(aiSource, { window: aiWindow, console });
  const aiDoc = await aiWindow.generateAiSpecDoc();
  assert.equal(aiDoc.backdrops, undefined, 'local inventory must not be part of the model contract');
  assert.ok(aiDoc.backdropIntentSchema && aiDoc.backdropIntentSchema.use.includes('none'));
  const aiMarkdown = await aiWindow.generateAiSpecMarkdown();
  assert.equal(aiMarkdown.includes('backdropIntent'), true);
  assert.equal(aiMarkdown.includes('image:7'), false);
  assert.equal(aiMarkdown.includes('css:bcs-12345678'), false);
  assert.equal(aiMarkdown.includes('真实素材 ID'), false);
  assert.equal(aiMarkdown.includes('每套方案的封面页必须'), false);
  assert.equal(aiMarkdown.includes('backdrop: null'), false);
  assert.equal(aiMarkdown.includes('paper / grid / sticky'), false);
  assert.equal(aiSource.includes('toAiBackdropReference'), false);

  // Exercise semantic intent resolution and the unified local applicator.
  const aiSpecSource = fs.readFileSync(__dirname + '/../js/ai-spec.js', 'utf8');
  const validateStart = aiSpecSource.indexOf('async function validateCustomBackdropRefs(spec) {');
  const applyStart = aiSpecSource.indexOf('async function applySpecBackdropRefsThroughLibrary(pages) {');
  const prepareStart = aiSpecSource.indexOf('async function prepareSpecBackdropRefs(spec, pages) {');
  const coverApplyStart = aiSpecSource.indexOf('async function applyCoverSpec(spec, options) {');
  assert.ok(validateStart >= 0 && applyStart > validateStart && prepareStart > applyStart && coverApplyStart > prepareStart,
    'AI semantic resolution and application functions must remain explicit and testable');
  const aiRefs = [];
  const resolvedIntents = [];
  const aiApplyWindow = {
    BackdropLibrary: {
      async getAllBackdropsMaster() { return [{ id: 'image:7' }, { id: 'css:bcs-12345678' }]; },
      async getBackdropById(id) {
        aiRefs.push(id);
        return ['image:7', 'css:bcs-12345678'].includes(id) ? { id } : null;
      },
      async applyBackdropToLayer(layer, id) {
        aiRefs.push('apply:' + id);
        if (id === 'image:404') return false;
        if (id === 'image:7') layer.backdrop = { type: 'custom', customId: 7 };
        else if (id === 'css:bcs-12345678') layer.backdrop = { type: 'custom-css', customStyleId: 'bcs-12345678' };
        else if (id === 'none') delete layer.backdrop;
        else return false;
        return true;
      }
    },
    BackdropSemantic: {
      async resolve(intent) {
        resolvedIntents.push(intent);
        if (intent.use === 'none') return { ok: true, decision: 'none', reason: 'explicit none' };
        if (intent.semanticTags && intent.semanticTags.includes('missing')) {
          return { ok: true, decision: 'use', id: 'image:404', reference: { type: 'custom', customId: 404 } };
        }
        return { ok: true, decision: 'use', id: 'image:7', reference: { type: 'custom', customId: 7 } };
      }
    }
  };
  const helperSource = aiSpecSource.slice(validateStart, coverApplyStart) +
    '\nthis.__validateCustomBackdropRefs = validateCustomBackdropRefs;' +
    '\nthis.__prepareSpecBackdropRefs = prepareSpecBackdropRefs;';
  const helperContext = {
    window: aiApplyWindow, BackdropLibrary: aiApplyWindow.BackdropLibrary,
    BackdropSemantic: aiApplyWindow.BackdropSemantic,
    Promise, Array, Number, String, Error, Object, JSON
  };
  vm.runInNewContext(helperSource, helperContext);
  const validSpec = { pages: [{ layers: [
    { type: 'text', content: '核心论断', role: 'body', backdropIntent: { use: 'required', purpose: 'emphasize_conclusion', semanticTags: ['education'] } },
    { type: 'text', content: '普通说明', backdropIntent: { use: 'none' } }
  ] }] };
  const normalizedPages = [{ layers: [
    { type: 'text', content: '核心论断' },
    { type: 'text', content: '普通说明' }
  ] }];
  const prepareErrors = await helperContext.__prepareSpecBackdropRefs(validSpec, normalizedPages);
  assert.deepEqual(Array.from(prepareErrors), [],
    'AI semantic intent must resolve locally and apply through BackdropLibrary');
  assert.deepEqual(JSON.parse(JSON.stringify(normalizedPages[0].layers[0].backdrop)),
    { type: 'custom', customId: 7 });
  assert.equal(normalizedPages[0].layers[1].backdrop, undefined, 'explicit none must remain unbacked');
  assert.equal(validSpec.pages[0].layers[0].backdrop, undefined,
    'the local ID must not be written back into raw AI output');
  assert.equal(aiRefs.includes('apply:image:7'), true);

  const omittedIntentSpec = { pages: [{ layers: [
    { type: 'text', content: '普通正文', role: 'body' }
  ] }] };
  const omittedIntentPages = [{ layers: [{ type: 'text', content: '普通正文', role: 'body' }] }];
  const omittedIntentErrors = await helperContext.__prepareSpecBackdropRefs(omittedIntentSpec, omittedIntentPages);
  assert.deepEqual(Array.from(omittedIntentErrors), [], 'omitted backdropIntent must degrade safely to none');
  assert.equal(resolvedIntents.at(-1).use, 'none',
    'missing intent must default to none so undeclared layers never receive a backdrop');
  assert.equal(resolvedIntents.at(-1).purpose, 'other', 'omitted intent must not infer purpose from headline/body role');

  aiApplyWindow.BackdropLibrary.getAllBackdropsMaster = async () => { throw new Error('catalogue must not be read for explicit none'); };
  const noCatalogueNoneSpec = { pages: [{ layers: [
    { type: 'text', content: '无需底衬', backdropIntent: { use: 'none' } }
  ] }] };
  const noCatalogueNonePages = [{ layers: [{ type: 'text', content: '无需底衬' }] }];
  const noCatalogueNoneErrors = await helperContext.__prepareSpecBackdropRefs(noCatalogueNoneSpec, noCatalogueNonePages);
  assert.deepEqual(Array.from(noCatalogueNoneErrors), [], 'explicit none must not depend on catalogue availability');
  aiApplyWindow.BackdropLibrary.getAllBackdropsMaster = async () => [{ id: 'image:7' }, { id: 'css:bcs-12345678' }];

  const forgedSpec = { pages: [{ layers: [
    { type: 'text', content: '伪造引用', backdrop: { type: 'custom', customId: 7 } }
  ] }] };
  const forgedErrors = await helperContext.__prepareSpecBackdropRefs(forgedSpec, [{ layers: [{ type: 'text' }] }]);
  assert.equal(forgedErrors.length, 1, 'direct AI asset references must be rejected');

  const missingSpec = { pages: [{ layers: [
    { type: 'text', content: '未登记素材', backdropIntent: { use: 'required', semanticTags: ['missing'] } }
  ] }] };
  const missingErrors = await helperContext.__prepareSpecBackdropRefs(missingSpec, [{ layers: [{ type: 'text' }] }]);
  assert.equal(missingErrors.length, 1, 'resolved local references must be revalidated before application');
  assert.equal(aiRefs.includes('image:404'), true);

  const coverApplySource = aiSpecSource.slice(coverApplyStart);
  assert.match(coverApplySource, /await prepareSpecBackdropRefs\(spec, newPages\)/,
    'AI apply must resolve semantic intent before project mutation');
  assert.doesNotMatch(coverApplySource, /validateCustomBackdropUsage/);
  assert.match(aiSpecSource, /AI 不得直接输出底衬资源引用，必须使用 backdropIntent/);
  assert.match(aiSpecSource, /BackdropSemantic\.resolve\(intent, context, candidateSnapshot\)/);
  assert.match(dbSource, /updateBackdropSemanticProfile/);
  assert.match(dbSource, /async function updateSemanticProfile/);
  assert.match(source, /async function setSemanticProfile/);
  const workshopForSemantic = fs.readFileSync(__dirname + '/../js/backdrop-workshop.js', 'utf8');
  assert.match(workshopForSemantic, /semanticProfile/);
  assert.match(workshopForSemantic, /BackdropSemantic\.normalizeStoredProfile/);
  assert.match(workshopForSemantic, /semanticProfile/);
  assert.doesNotMatch(workshopForSemantic, /status: 'draft'/, 'workshop must not hardcode status draft');
  assert.match(workshopForSemantic, /semanticReady\s*=\s*true/, 'saved semantics must be ready immediately');
  assert.match(workshopForSemantic, /updateSemanticProfile/);
  const panelSource = fs.readFileSync(__dirname + '/../js/backdrop-panel.js', 'utf8');
  const workshopSource = fs.readFileSync(__dirname + '/../js/backdrop-workshop.js', 'utf8');
  assert.match(dbSource, /async function markBackdropDeleted[\s\S]*?item\.deletedAt = Date\.now\(\)/);
  assert.match(dbSource, /async function markDeleted[\s\S]*?item\.deletedAt = Date\.now\(\)/);
  // Permanent delete: physical purge interfaces exist on both DBs, still under the restore write lock.
  assert.match(dbSource, /async function purgeBackdrop[\s\S]*?store\.delete\(id\)/);
  assert.match(dbSource, /async function purge\(id\)[\s\S]*?store\.delete\(id\)/);
  const librarySource = fs.readFileSync(__dirname + '/../js/backdrop-library.js', 'utf8');
  assert.match(librarySource, /async function purgeBackdrop\(canonicalId, options\)/, 'unified catalogue must own the permanent delete orchestration');
  assert.match(librarySource, /isBackdropRestoreProtected/, 'permanent delete must refuse during restore protection');
  assert.match(librarySource, /clearBackdropRefsInPages/, 'permanent delete must strip references across pages');
  assert.match(librarySource, /w\.ProjectDB\.getAll\(\)/, 'permanent delete must scan historical projects');
  assert.match(librarySource, /w\.AssetRegistry\.purgeBackdropAsset\(assetId\)/, 'permanent delete must purge linked backdrop asset');
  // The unified panel renders all three kinds and uses the permanent delete entry with canonical IDs.
  assert.match(panelSource, /BackdropLibrary\.purgeBackdrop\(item\.id\)/);
  assert.match(panelSource, /function focusBackdropAfterDelete\(grid, deletedIndex\)/, 'delete must refocus the replacement card (scheme B)');
  assert.match(panelSource, /renderBackdropGrid\(deletedIndex\)/, 'delete must pass the deleted card index into grid rebuild');
  assert.doesNotMatch(panelSource, /BackdropDB\.markBackdropDeleted\(/);
  assert.match(panelSource, /__UNIFIED_BACKDROP_GRID__/, 'unified panel must suppress the workshop duplicate CSS grid');
  assert.match(panelSource, /backdrop-filter-chip/, 'unified panel must expose type filter chips');
  assert.match(panelSource, /applyBackdropToAttachedLayer\(layer, 'none'\)/, 'unified panel must support revoke backdrop');
  assert.match(panelSource, /autoRegisterUploadSemantic/, 'uploads must auto-register semantic profiles');
  assert.match(panelSource, /BackdropLibrary\.getAllBackdropsMaster\(\)/, 'image picker must use the unified catalogue and show all valid custom assets');
  assert.doesNotMatch(panelSource, /导出全库语义清单|批量导入语义档案|douyin-backdrop-semantic-registry/, 'the image picker must not expose a second semantic registry UI');
  assert.match(workshopSource, /getSemanticCoverage\(catalogue\)/, 'semantic coverage must be displayed inside the backdrop workshop');
  assert.match(workshopSource, /当前自定义底衬目录：.*coverage\.byKind\.image.*coverage\.byKind\.mask.*coverage\.byKind\.css/s, 'coverage must show all discovered asset kinds, not only confirmed profiles');
  assert.match(workshopSource, /未登记旧素材.*AI 可按需进行低置信度本地视觉推断/s, 'unregistered legacy assets must not be presented as excluded from AI matching');
  assert.match(workshopSource, /data-image-semantic/, 'image and mask semantic editing must live inside the workshop');
  assert.match(workshopSource, /BackdropLibrary\.setSemanticProfile\(item\.id, parsed\)/, 'image semantic profiles must use the unified local registry API');
  assert.match(workshopSource, /BackdropLibrary\.getBackdropById\(entry\.id\)/, 'image payloads must be resolved by stable catalogue ID');
  assert.match(workshopSource, /data-preview-index/, 'each valid batch item must expose its own preview action');
  assert.match(workshopSource, /savedIds\.has\(item\.id\)/, 'failed batch items must remain pending for retry');
  assert.match(workshopSource, /total \+ result\.total > 100/, 'multi-file limit must count invalid and valid input records');
  assert.match(workshopSource, /function brandComplianceHint\(item\)/, 'CSS workshop must expose a pre-import strict-color compliance hint');
  assert.match(workshopSource, /semantic\.evaluateBackdropBrand\(/, 'pre-import hint must share the relaxed backdrop brand judge with AI selection');
  assert.match(workshopSource, /严格色彩偏离：/, 'pre-import hint must report conflicts visibly');
  assert.match(workshopSource, /素材不会被改写/, 'pre-import hint must state that user assets are never rewritten');
  const renderGridStart = panelSource.indexOf('async function renderCustomBackdropGrid');
  const renderGridEnd = panelSource.indexOf("console.log('[BackdropPanel]", renderGridStart);
  assert.ok(renderGridStart >= 0 && renderGridEnd > renderGridStart, 'image picker renderer must remain identifiable for its contract test');
  assert.doesNotMatch(panelSource.slice(renderGridStart, renderGridEnd), /BackdropDB\.getAllBackdrops\(\)/, 'the picker renderer must not bypass the unified catalogue');
  assert.doesNotMatch(panelSource, /AssetRegistry\.remove\(assetId\)/);
  assert.doesNotMatch(panelSource, /BackdropDB\.deleteBackdrop\(item\.id\)/);
  assert.match(workshopSource, /BackdropLibrary\.purgeBackdrop\('css:' \+ id\)/, 'CSS workshop delete must use the permanent delete orchestration');
  assert.match(workshopSource, /function purgeLocal\(id\)/, 'workshop must sync memory records after a permanent delete');
  assert.match(workshopSource, /一键复制样例模板/, 'workshop must offer a one-click copyable sample template');
  assert.doesNotMatch(workshopSource, /activeItems\.length/, 'no status concept means no active-import confirmation');
  assert.doesNotMatch(workshopSource, /status 固定 draft/, 'AI prompt must not hardcode status draft');
  assert.doesNotMatch(workshopSource, /CustomBackdropStyleDB\.markDeleted\(id\)/);
  assert.doesNotMatch(workshopSource, /ProjectDB\.detachBackdropStyle\(id\)/);
  assert.match(workshopSource, /has: id => records\.some\(x => x\.id === id\)/);
  assert.match(workshopSource, /if \(item\.backupArchived \|\| item\.deletedAt\) return/);
  assert.match(workshopSource, /function splitJsonRoots\(raw\)/, 'workshop must split multiple independent JSON roots safely');
  assert.match(workshopSource, /CustomBackdropStyleDB\.getAll\(\)/, 'each saved CSS backdrop must be read back from IndexedDB before success is reported');
  assert.doesNotMatch(workshopSource, /安全跳过重复名称/, 'same-name imports must not be falsely reported as skipped');
  const parserStart = workshopSource.indexOf('    function splitJsonRoots(raw) {');
  const parserEnd = workshopSource.indexOf('    function ruleFor(item, selector) {', parserStart);
  assert.ok(parserStart >= 0 && parserEnd > parserStart, 'multi-root parser functions must remain directly testable');
  const parserContext = {
    FORMAT: 'douyin-custom-backdrop', VERSION: 1,
    normalizeItem(item) {
      if (!item || item.name === '坏项' || typeof item.css !== 'string') throw new Error('项目字段无效');
      return { name: item.name, css: item.css };
    }
  };
  const newline = String.fromCharCode(10);
  vm.runInNewContext(workshopSource.slice(parserStart, parserEnd) + newline +
    'this.__parsePayloadPartial = parsePayloadPartial;' + newline +
    'this.__parsePayload = parsePayload;', parserContext);
  const firstRoot = { format: 'douyin-custom-backdrop', version: 1, name: '第一款', css: 'background:red' };
  const invalidRoot = { format: 'douyin-custom-backdrop', version: 1, name: '坏项', css: 'background:blue' };
  const thirdRoot = { format: 'douyin-custom-backdrop', version: 1, name: '第三款', css: 'content:"{保留花括号}"' };
  const multiJson = ['\u0060\u0060\u0060json', JSON.stringify(firstRoot), '\u0060\u0060\u0060',
    '\u0060\u0060\u0060json', JSON.stringify(invalidRoot), '\u0060\u0060\u0060',
    JSON.stringify(thirdRoot)].join(newline);
  const multiResult = parserContext.__parsePayloadPartial(multiJson);
  assert.equal(multiResult.total, 3, 'separate fenced and unfenced JSON roots must all be counted');
  assert.equal(multiResult.valid.length, 2, 'one invalid root item must not block other valid roots');
  assert.equal(multiResult.invalid.length, 1);
  assert.equal(multiResult.invalid[0].index, 2, 'invalid items must retain their global sequence number');
  const badFormatRoot = { format: 'wrong-format', version: 1, name: '错误格式', css: 'background:blue' };
  const malformedRoot = '{"format":"douyin-custom-backdrop","version":1,"name":"语法错误","css": }';
  const mixedFailures = parserContext.__parsePayloadPartial([
    JSON.stringify(firstRoot), JSON.stringify(badFormatRoot), malformedRoot, JSON.stringify(thirdRoot)
  ].join(newline));
  assert.equal(mixedFailures.total, 4, 'malformed roots must count as individual failed items');
  assert.equal(mixedFailures.valid.length, 2, 'bad format or malformed JSON roots must not block later valid roots');
  assert.equal(mixedFailures.invalid.length, 2);
  assert.equal(mixedFailures.invalid[0].index, 2);
  assert.equal(mixedFailures.invalid[1].index, 3);
  assert.equal(parserContext.__parsePayloadPartial(JSON.stringify({
    format: 'douyin-custom-backdrop', version: 1,
    backdrops: [{ name: '批量一', css: 'background:red' }, { name: '批量二', css: 'background:blue' }]
  })).total, 2, 'the original backdrops array format must remain supported');
  assert.equal(parserContext.__parsePayload([firstRoot, thirdRoot].map(JSON.stringify).join(newline)).length, 2,
    'strict validation API must accept multiple valid JSON roots');
  console.log('PASS backdrop-library + AI + soft-delete protections: expanded multi-root import coverage');
})().catch(error => { console.error(error); process.exitCode = 1; });

// 真实行为测试：永久删除编排（purgeBackdrop）对图片、蒙版、CSS 三类均物理抹除记录/资产/索引，
// 并清理当前项目与全部历史项目的引用（恢复无底衬状态、保留文字及其他属性）。
(async () => {
  const libSource = fs.readFileSync(__dirname + '/../js/backdrop-library.js', 'utf8');
  const makeEnv = (opts) => {
    const purged = { image: [], css: [], assets: [], putProjects: [], savedState: 0 };
    const imageRecord = { id: 41, name: '图片底衬', dataUrl: 'data:image/png;base64,AAA', isMask: false, version: 1 };
    const cssRecord = { id: 'bcs-abcdef12', name: 'CSS底衬', css: 'background:red', revision: 1 };
    const currentLayer = { id: 'l1', type: 'text', content: '保留文字', color: '#123456', fontSize: 30, x: 9, y: 10, backdrop: { type: 'custom', customId: 41 } };
    const historyImgLayer = { id: 'l2', type: 'text', content: '历史图片文字', color: '#654321', backdrop: { type: 'custom', customId: 41 } };
    const historyCssLayer = { id: 'l3', type: 'text', content: '历史文字', color: '#abcdef', backdrop: { type: 'custom-css', customStyleId: 'bcs-abcdef12' } };
    const store = { 'douyin_backdrop_asset_map': JSON.stringify({ '41': 'backdrop-asset-1' }) };
    if (opts && opts.restoreProtected) store['douyin_local_backup_center_pending_restore_v1'] = JSON.stringify({ version: 1, category: 'backdrops', phase: 'applying' });
    const w = {
      localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = v; } },
      state: { pages: [{ id: 'p1', layers: [currentLayer] }], saveState() { purged.savedState++; } },
      BackdropDB: {
        async getBackdropById(id) { return id === 41 ? imageRecord : null; },
        async purgeBackdrop(id) { purged.image.push(id); return true; }
      },
      CustomBackdropStyleDB: { async purge(id) { purged.css.push('db:' + id); return true; } },
      CustomBackdropWorkshop: { getAll: () => [cssRecord], load: async () => true, purgeLocal: id => purged.css.push('local:' + id) },
      AssetRegistry: { async purgeBackdropAsset(id) { purged.assets.push(id); return true; } },
      ProjectDB: {
        async getAll() { return [{ id: 'proj-1', data: { pages: [{ id: 'hp1', layers: [historyImgLayer, historyCssLayer] }] } }]; },
        async withWriteLock(task) { return task(); },
        async putUnlocked(project) { purged.putProjects.push(project.id); }
      },
      confirm: () => (opts ? opts.confirm !== false : true)
    };
    const ctx = { window: w, console, Date, Set, Map, Array, Number, String, Object, Math, JSON, RegExp, Promise, Error };
    vm.runInNewContext(libSource, ctx);
    return { api: w.BackdropLibrary, purged, currentLayer, historyImgLayer, historyCssLayer, store };
  };

  // 1) 图片底衬：物理删除记录 + 资产 + 映射，清理当前/历史项目引用，保留文字属性。
  {
    const env = makeEnv({});
    const res = await env.api.purgeBackdrop('image:41');
    assert.equal(res.ok, true);
    assert.deepEqual(env.purged.image, [41]);
    assert.deepEqual(env.purged.assets, ['backdrop-asset-1']);
    assert.equal(env.purged.savedState, 1);
    assert.equal(env.purged.putProjects.length, 1);
    assert.equal('backdrop' in env.currentLayer, false, 'current layer backdrop reference must be removed');
    assert.equal('backdrop' in env.historyImgLayer, false, 'history image backdrop reference must be removed');
    assert.equal('backdrop' in env.historyCssLayer, true, 'unrelated CSS reference must be left intact');
    assert.equal(env.currentLayer.content, '保留文字');
    assert.equal(env.currentLayer.color, '#123456');
    assert.equal(env.currentLayer.fontSize, 30);
    assert.equal(env.currentLayer.x, 9);
    assert.equal(env.currentLayer.y, 10);
  }
  // 2) CSS 底衬：物理删除记录 + 同步工坊内存，清理历史项目引用。
  {
    const env = makeEnv({});
    const res = await env.api.purgeBackdrop('css:bcs-abcdef12');
    assert.equal(res.ok, true);
    assert.deepEqual(env.purged.css, ['db:bcs-abcdef12', 'local:bcs-abcdef12']);
    assert.equal(env.purged.putProjects.length, 1);
    assert.equal('backdrop' in env.historyCssLayer, false, 'history CSS backdrop reference must be removed');
    assert.equal('backdrop' in env.historyImgLayer, true, 'unrelated image reference must be left intact');
    assert.equal(env.historyCssLayer.content, '历史文字');
    assert.equal(env.historyCssLayer.color, '#abcdef');
  }
  // 3) 恢复保护态：只读拒绝删除，不触碰任何记录或项目。
  {
    const env = makeEnv({ restoreProtected: true });
    const res = await env.api.purgeBackdrop('image:41');
    assert.equal(res.ok, false);
    assert.equal(res.code, 'RESTORE_PROTECTED');
    assert.equal(env.purged.image.length, 0);
    assert.equal(env.purged.savedState, 0);
  }
  // 4) 用户取消确认：不删除任何数据。
  {
    const env = makeEnv({ confirm: false });
    const res = await env.api.purgeBackdrop('image:41');
    assert.equal(res.ok, false);
    assert.equal(res.code, 'CANCELLED');
    assert.equal(env.purged.image.length, 0);
  }
  console.log('PASS permanent purge orchestration: image/mask/css physical delete, ref cleanup, restore guard, cancel');
})().catch(error => { console.error(error); process.exitCode = 1; });

// 真实行为测试：删除后焦点归位（方案 B 补位优先）。
// 补位成功时焦点交给补到原位置的新卡片；删末尾原位置无卡时回退到首张底衬卡并滚回顶部。
(() => {
  const panel = fs.readFileSync(__dirname + '/../js/backdrop-panel.js', 'utf8');
  const start = panel.indexOf('function focusBackdropAfterDelete(grid, deletedIndex) {');
  const end = panel.indexOf('async function renderCustomBackdropGrid', start);
  assert.ok(start >= 0 && end > start, 'focusBackdropAfterDelete must remain directly testable');
  const nl = String.fromCharCode(10);
  const ctx = {};
  vm.runInNewContext(panel.slice(start, end) + nl + 'this.__focus = focusBackdropAfterDelete;', ctx);

  const makeCard = (name) => {
    const classes = new Set();
    return {
      name, focused: false, scrolled: false, listeners: {},
      classList: {
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
        contains(c) { return classes.has(c); }
      },
      setAttribute() {},
      focus() { this.focused = true; },
      scrollIntoView() { this.scrolled = true; },
      addEventListener(type, fn) { this.listeners[type] = fn; }
    };
  };
  const makeGrid = (cards) => ({
    cards, scrollTop: 120,
    querySelectorAll() { return this.cards; }
  });

  // 1) 删除中间卡片：补位到原位置的新卡片接管焦点，不强制滚回顶部。
  {
    const add = makeCard('add'), a = makeCard('A'), c = makeCard('C');
    const grid = makeGrid([add, a, c]); // 删除 index 2 的 B 后重建的网格
    ctx.__focus(grid, 2);
    assert.equal(c.focused, true, 'replacement card at the deleted index must take focus');
    assert.equal(c.classList.contains('bd-delete-focus'), true, 'replacement card deletion button must be visible');
    assert.equal(a.focused, false);
    assert.equal(grid.scrollTop, 120, 'replacement in place must not force scroll to top');
  }
  // 2) 删除末尾卡片：原位置无卡补位，回退到首张底衬卡并滚回顶部。
  {
    const add = makeCard('add'), a = makeCard('A'), b = makeCard('B');
    const grid = makeGrid([add, a, b]); // 删除 index 3 的 C 后重建的网格
    ctx.__focus(grid, 3);
    assert.equal(grid.scrollTop, 0, 'no replacement must scroll the grid back to the top');
    assert.equal(a.focused, true, 'fallback must focus the first backdrop card');
    assert.equal(a.classList.contains('bd-delete-focus'), true);
    assert.equal(b.focused, false);
  }
  // 3) 非删除刷新入口（不传索引）不得触发归位。
  {
    const grid = makeGrid([makeCard('add'), makeCard('A')]);
    ctx.__focus(grid, undefined);
    assert.equal(grid.scrollTop, 120);
    assert.equal(grid.cards[1].focused, false);
  }
  console.log('PASS post-delete focus restoration: replacement-first with fallback to top');
})();
