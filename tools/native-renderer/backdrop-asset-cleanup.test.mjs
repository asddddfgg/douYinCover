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
