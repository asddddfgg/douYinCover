import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const stickersSource = await readFile(new URL('../../js/stickers.js', import.meta.url), 'utf8');
const registryStart = stickersSource.indexOf('const AssetRegistry = (function () {');
const registryEndToken = 'window.AssetRegistry = AssetRegistry;';
const registryEnd = stickersSource.indexOf(registryEndToken, registryStart);
assert.ok(registryStart >= 0 && registryEnd > registryStart, 'AssetRegistry source block must be found');
const registrySource = stickersSource.slice(registryStart, registryEnd + registryEndToken.length);

const referenceCleanupStart = stickersSource.indexOf('async function removeStickerAssetReferences(assetId) {');
const referenceCleanupEndToken = '// AssetRegistry.remove 在模块上方定义；将统一引用清理器挂到 window 供其调用。';
const referenceCleanupEnd = stickersSource.indexOf(referenceCleanupEndToken, referenceCleanupStart);
assert.ok(referenceCleanupStart >= 0 && referenceCleanupEnd > referenceCleanupStart,
  'sticker reference cleanup source block must be found');
const referenceCleanupSource = stickersSource.slice(referenceCleanupStart, referenceCleanupEnd);

test('通用资产删除和孤儿清理始终保留自定义底衬资产', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.route('http://127.0.0.1:4173/**', route => route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><html><head></head><body></body></html>'
    }));
    await page.goto('http://127.0.0.1:4173/test.html');
    await page.evaluate(() => {
      window.state = null;
      // The cleanup path must be able to inspect persisted projects before pruning orphan assets.
      window.ProjectDB = { getAll: async () => [] };
      window.BrandManager = { data: { fonts: [], logos: [] } };
      window.assertBackdropRestoreUnlocked = () => {};
    });
    await page.addScriptTag({ content: registrySource });
    const result = await page.evaluate(async () => {
      await AssetRegistry.init();
      const backdropId = await AssetRegistry.register({
        type: 'backdrop', name: '历史项目底衬',
        data: 'data:image/png;base64,UNIQUE_BACKDROP_ASSET',
        tags: ['backdrop', 'uploaded'], source: 'user'
      });
      const stickerId = await AssetRegistry.register({
        type: 'upload', name: '孤儿贴纸',
        data: 'data:image/png;base64,UNIQUE_STICKER_ASSET',
        tags: ['uploaded'], source: 'user'
      });
      const preview = await AssetRegistry.cleanupUnused({ dryRun: true, minAgeDays: -1 });
      let directDeleteError = '';
      try { await AssetRegistry.remove(backdropId); }
      catch (error) { directDeleteError = error.message; }
      const afterDirectDelete = await AssetRegistry.get(backdropId);
      const cleanup = await AssetRegistry.cleanupUnused({ dryRun: false, minAgeDays: -1 });
      await AssetRegistry.refresh();
      return {
        backdropId, stickerId,
        preview: { removed: preview.removed, items: preview.items.map(item => item.id), keptBackdrop: preview.keptBackdrop },
        directDeleteError,
        afterDirectDelete: !!afterDirectDelete,
        cleanup: { removed: cleanup.removed, items: cleanup.items.map(item => item.id), keptBackdrop: cleanup.keptBackdrop },
        backdropAfterCleanup: !!await AssetRegistry.get(backdropId),
        stickerAfterCleanup: !!await AssetRegistry.get(stickerId)
      };
    });
    assert.deepEqual(result.preview.items, [result.stickerId]);
    assert.equal(result.preview.removed, 1);
    assert.equal(result.preview.keptBackdrop, 1);
    assert.match(result.directDeleteError, /受历史作品保护/);
    assert.equal(result.afterDirectDelete, true);
    assert.deepEqual(result.cleanup.items, [result.stickerId]);
    assert.equal(result.cleanup.removed, 1);
    assert.equal(result.cleanup.keptBackdrop, 1);
    assert.equal(result.backdropAfterCleanup, true);
    assert.equal(result.stickerAfterCleanup, false);
  } finally {
    await browser.close();
  }
});


test('删除贴纸前复核当前画布、撤销快照和全部持久化项目引用', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.route('http://127.0.0.1:4173/**', route => route.fulfill({
      status: 200, contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><html><head></head><body></body></html>'
    }));
    await page.goto('http://127.0.0.1:4173/test.html');
    const result = await page.evaluate(async ({ cleanupSource }) => {
      const target = 'upload-to-delete';
      const persisted = [{
        id: 'saved-a', name: 'saved-a',
        data: { pages: [{ id: 'p1', layers: [
          { id: 'keep', content: '保留文字' },
          { id: 'remove', assetId: target, content: 'asset:' + target }
        ] }] }
      }, {
        id: 'saved-b', name: 'saved-b',
        data: { pages: [{ id: 'p2', layers: [{ id: 'remove-2', assetId: target }] }] }
      }];
      window.__projects = persisted.map(x => structuredClone(x));
      window.ProjectDB = {
        async getAll() { return structuredClone(window.__projects); },
        async put(project) {
          const index = window.__projects.findIndex(x => x.id === project.id);
          if (index < 0) throw new Error('missing project');
          window.__projects[index] = structuredClone(project);
        }
      };
      window.__saveCalls = 0;
      window.ProjectManager = {
        getCurrentId: () => 'saved-a',
        async save() {
          window.__saveCalls++;
          const current = window.state;
          const record = window.__projects.find(x => x.id === 'saved-a');
          record.data.pages = structuredClone(current.pages);
        }
      };
      window.state = {
        pages: [{ id: 'live', layers: [{ id: 'live-remove', assetId: target }] }],
        history: { stack: [
          { pages: [{ id: 'undo', layers: [{ id: 'undo-remove', assetId: target }] }] },
          { pages: [{ id: 'redo', layers: [{ id: 'redo-remove', assetId: target }] }] }
        ] },
        selectedLayerId: 'live-remove',
        selectedLayerIds: ['live-remove'],
        editingLayerId: 'live-remove',
        saveState() { this.saveStateCalls = (this.saveStateCalls || 0) + 1; }
      };
      window.renderAll = () => { window.renderCalls = (window.renderCalls || 0) + 1; };
      await (new Function(cleanupSource + '; return removeStickerAssetReferences;'))()(target);
      const clean = (pages) => (pages || []).flatMap(p => p.layers || [])
        .filter(layer => layer && layer.assetId === target).length;
      return {
        persistedRemaining: window.__projects.map(p => clean(p.data.pages)),
        currentRemaining: clean(window.state.pages),
        historyRemaining: window.state.history.stack.reduce((n, s) => n + clean(s.pages), 0),
        currentLayerCount: window.state.pages[0].layers.length,
        selectedLayerId: window.state.selectedLayerId,
        selectedLayerIds: window.state.selectedLayerIds,
        editingLayerId: window.state.editingLayerId,
        saveCalls: window.__saveCalls,
        saveStateCalls: window.state.saveStateCalls,
        renderCalls: window.renderCalls
      };
    }, { cleanupSource: referenceCleanupSource });
    assert.deepEqual(result.persistedRemaining, [0, 0]);
    assert.equal(result.currentRemaining, 0);
    assert.equal(result.historyRemaining, 0);
    assert.equal(result.currentLayerCount, 0);
    assert.equal(result.selectedLayerId, null);
    assert.deepEqual(result.selectedLayerIds, []);
    assert.equal(result.editingLayerId, null);
    assert.equal(result.saveCalls, 1);
    assert.equal(result.saveStateCalls, 1);
    assert.equal(result.renderCalls, 1);
  } finally {
    await browser.close();
  }
});

test('持久化项目引用写入失败时，AssetRegistry 必须保留资产而不能误删', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.route('http://127.0.0.1:4173/**', route => route.fulfill({
      status: 200, contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><html><head></head><body></body></html>'
    }));
    await page.goto('http://127.0.0.1:4173/test.html');
    await page.evaluate(() => {
      window.state = null;
      window.ProjectDB = {
        getAll: async () => [{
          id: 'saved-failure',
          data: { pages: [{ layers: [{ id: 'referencing-layer', assetId: 'pending-delete' }] }] }
        }],
        put: async () => { throw new Error('synthetic project write failure'); }
      };
      window.assertBackdropRestoreUnlocked = () => {};
    });
    await page.addScriptTag({ content: registrySource });
    await page.addScriptTag({ content: referenceCleanupSource + '\\nwindow.__removeAssetReferences = removeStickerAssetReferences;' });
    const result = await page.evaluate(async () => {
      await AssetRegistry.init();
      const id = await AssetRegistry.register({
        type: 'upload', name: 'must survive',
        data: 'data:image/png;base64,KEEP_ME',
        tags: ['uploaded'], source: 'user'
      });
      // Point the persisted project at the actual registered ID.
      window.ProjectDB.getAll = async () => [{
        id: 'saved-failure',
        data: { pages: [{ layers: [{ id: 'referencing-layer', assetId: id }] }] }
      }];
      let error = '';
      try { await AssetRegistry.remove(id); } catch (err) { error = err.message; }
      return { id, error, assetStillExists: !!(await AssetRegistry.get(id)) };
    });
    assert.match(result.error, /synthetic project write failure/);
    assert.equal(result.assetStillExists, true);
  } finally {
    await browser.close();
  }
});
