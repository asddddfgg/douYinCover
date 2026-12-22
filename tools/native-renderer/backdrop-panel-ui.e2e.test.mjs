import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Real-UI E2E: a user uploads a backdrop image, selects a text layer, clicks the
// backdrop card, sees it applied + highlighted, and deletes it from the library.
// Regression for the canonical-ID vs raw-ID mix-up (image:image:N double prefix)
// that made uploaded backdrops impossible to apply/delete through the real panel.
test('Chromium backdrop panel: upload, click-to-apply, active highlight and safe delete via real UI', { timeout: 90000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'backdrop-panel-ui-'));
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const alerts = [];
    page.on('dialog', async d => { alerts.push(d.message()); await d.accept(); });

    const editorPath = fileURLToPath(new URL('../../index.html', import.meta.url));
    await page.goto(pathToFileURL(editorPath).href, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => window.state && window.ASSET && typeof window.ASSET.setupBackdropPanel === 'function' &&
      window.BackdropLibrary && document.getElementById('backdrop-grid'), null, { timeout: 30000 });

    // Start from a clean backdrop store via real IndexedDB (test isolation only).
    await page.evaluate(() => new Promise(res => {
      const r = indexedDB.open('douyin_backdrops_db');
      r.onsuccess = () => {
        const db = r.result;
        if (db.objectStoreNames.contains('backdrops')) {
          const tx = db.transaction('backdrops', 'readwrite');
          tx.objectStore('backdrops').clear();
          tx.oncomplete = () => { db.close(); res(); };
        } else { db.close(); res(); }
      };
      r.onerror = () => res();
    }));
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => window.state && window.BackdropLibrary &&
      document.getElementById('backdrop-file-input'), null, { timeout: 30000 });

    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/S7sAAAAASUVORK5CYII=', 'base64');
    const imageFile = path.join(tmp, 'ui-backdrop.png');
    await writeFile(imageFile, png);

    // 1) Real file selection through the actual upload input.
    await page.locator('#backdrop-file-input').setInputFiles(imageFile);
    await page.waitForFunction(() => document.querySelectorAll('#backdrop-grid .backdrop-card[data-custom-id]').length >= 1, null, { timeout: 10000 });
    assert.ok(alerts.some(m => /上传成功/.test(m)), 'upload must confirm success to the user');

    // 2) Select a real text layer (as the editor does).
    const layerId = await page.evaluate(() => {
      const layer = window.state.pages.flatMap(p => p.layers || []).find(l => l && l.type === 'text');
      if (!layer) throw new Error('fixture has no text layer');
      window.state.selectedLayerId = layer.id;
      window.state.selectedLayerIds = [layer.id];
      return layer.id;
    });

    // The card must carry the raw numeric ID, not the canonical "image:N" ID.
    const cardId = await page.locator('#backdrop-grid .backdrop-card[data-custom-id]').first().getAttribute('data-custom-id');
    assert.match(cardId, /^\d+$/, 'backdrop card must expose the raw numeric source ID');

    // 2b) Register this uploaded asset in the local semantic registry and resolve it
    // from intent only. The model-facing intent contains no local asset identity.
    const semanticCheck = await page.evaluate(async rawId => {
      const profile = {
        status: 'active', profileVersion: 1,
        purposes: ['emphasize_conclusion'], semanticTags: ['education', 'key-point'],
        contentTypes: ['knowledge'], audiences: ['general'],
        visualTone: ['professional', 'warm'], decorationDensity: 'low',
        readability: { minFontSize: 16, maxTextLength: 40, allowsMultiLine: true, minContrast: 4.5, backgroundModes: [] },
        compatibility: {
          roles: ['headline', 'body'], blockedRoles: [], allowedEffectFamilies: [], blockedEffectFamilies: [],
          renderers: ['editor', 'preview', 'chromium'], brandModes: ['balanced', 'strict']
        },
        geometry: { minWidth: 1, maxWidth: 360, minHeight: 1, maxHeight: 640, maxAreaRatio: 1, allowsRotation: true },
        renderCost: 1
      };
      const manifest = await window.BackdropLibrary.getSemanticManifest();
      if (manifest.entries.some(item => Object.prototype.hasOwnProperty.call(item, 'id') ||
          Object.prototype.hasOwnProperty.call(item, 'dataUrl') ||
          Object.prototype.hasOwnProperty.call(item, 'css'))) {
        throw new Error('semantic manifest must not expose local IDs or resource payloads');
      }
      const target = manifest.entries.find(item => item.kind === 'image' && item.name === 'ui-backdrop.png');
      if (!target) throw new Error('uploaded image is missing from the full-library semantic manifest');
      target.semanticProfile = profile;
      const registration = await window.BackdropLibrary.setSemanticProfiles([target]);
      if (!registration.ok || registration.updated.length !== 1) throw new Error('bulk semantic registration failed');
      const coverage = await window.BackdropLibrary.getSemanticCoverage();
      const intent = {
        use: 'optional', purpose: 'emphasize_conclusion',
        semanticTags: ['education', 'key-point'], visualTone: ['professional', 'warm'],
        decorationDensity: 'low', priority: 'high'
      };
      const resolved = await window.BackdropSemantic.resolve(intent, {
        role: 'headline', text: '核心观点', fontSize: 32, width: 300, height: 100,
        renderer: 'editor', brandMode: 'balanced', backgroundMode: 'solid',
        canvasWidth: 360, canvasHeight: 640
      });
      const layer = window.state.pages.flatMap(p => p.layers || []).find(l => l && l.type === 'text');
      window.state.selectedLayerId = layer.id;
      window.state.selectedLayerIds = [layer.id];
      const applied = resolved && resolved.decision === 'use'
        ? await window.BackdropLibrary.applyBackdropToAttachedLayer(layer, resolved.id) : false;
      return { coverage, resolved, applied, layerBackdrop: layer.backdrop };
    }, cardId);
    assert.equal(semanticCheck.coverage.active, 1, 'the uploaded image must become an active local semantic candidate');
    assert.equal(semanticCheck.coverage.total, 1, 'coverage must include the entire current catalogue');
    assert.equal(semanticCheck.resolved.decision, 'use', 'semantic intent must resolve to the uploaded asset');
    assert.equal(semanticCheck.resolved.id, 'image:' + cardId, 'the local resolver, not the model, must choose the asset ID');
    assert.equal(semanticCheck.applied, true, 'the resolved semantic candidate must apply through the unified attached-layer API');
    assert.equal(semanticCheck.layerBackdrop.customId, Number(cardId));

    // 3) Real click on the backdrop card must apply the backdrop to the layer.
    alerts.length = 0;
    await page.locator('#backdrop-grid .backdrop-card[data-custom-id]').first().click();
    await page.waitForFunction(id => {
      const layer = window.state.pages.flatMap(p => p.layers || []).find(x => x.id === id);
      return layer && layer.backdrop && layer.backdrop.type === 'custom';
    }, layerId, { timeout: 10000 });
    assert.ok(!alerts.some(m => /找不到|失败/.test(m)), 'clicking a freshly uploaded backdrop must not report "not found"');

    const applied = await page.evaluate(id => {
      const layer = window.state.pages.flatMap(p => p.layers || []).find(x => x.id === id);
      const card = document.querySelector('#backdrop-grid .backdrop-card[data-custom-id]');
      return {
        backdrop: layer.backdrop,
        cardActive: card.classList.contains('active'),
        cacheKeyedByRawId: Number.isSafeInteger(Number(card.dataset.customId))
      };
    }, layerId);
    assert.equal(applied.backdrop.customId, Number(cardId), 'applied layer must reference the raw numeric backdrop ID');
    assert.equal(applied.backdrop.type, 'custom');
    assert.equal(applied.cardActive, true, 'the applied backdrop card must be highlighted as active');

    // 4) Save + reload: the applied backdrop must survive.
    await page.evaluate(async () => { await window.ProjectManager.save(true); });
    const projectId = await page.evaluate(() => window.ProjectManager.getCurrentId());
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => window.state && ProjectDB && window.BackdropLibrary, null, { timeout: 30000 });
    const reopened = await page.evaluate(async ({ id, layerId }) => {
      const project = await ProjectDB.get(id);
      const layer = project.data.pages.flatMap(p => p.layers || []).find(x => x.id === layerId);
      const item = await window.BackdropLibrary.getBackdropById('image:' + layer.backdrop.customId, { includeHidden: true });
      return { customId: layer.backdrop.customId, resolvable: !!item && !!item.dataUrl };
    }, { id: projectId, layerId });
    assert.equal(reopened.customId, Number(cardId), 'applied backdrop must survive save + reload');
    assert.equal(reopened.resolvable, true, 'reopened project backdrop reference must still resolve to its payload');

    // 5) Real delete button must soft-delete the correct raw-ID record, leaving
    // the historical project reference intact (no silent fallback).
    const cardCountBeforeDelete = await page.locator('#backdrop-grid .backdrop-card[data-custom-id]').count();
    alerts.length = 0;
    const delCard = page.locator('#backdrop-grid .backdrop-card[data-custom-id]').first();
    await delCard.hover();
    await delCard.locator('.bd-del').click({ force: true });
    await page.waitForFunction(count => document.querySelectorAll('#backdrop-grid .backdrop-card[data-custom-id]').length < count,
      cardCountBeforeDelete, { timeout: 10000 });
    const afterDelete = await page.evaluate(async rawId => {
      const rows = await new Promise(res => {
        const r = indexedDB.open('douyin_backdrops_db');
        r.onsuccess = () => {
          const db = r.result;
          const tx = db.transaction('backdrops', 'readonly');
          const req = tx.objectStore('backdrops').getAll();
          req.onsuccess = () => { res(req.result); db.close(); };
        };
      });
      const row = rows.find(x => String(x.id) === String(rawId));
      return {
        softDeleted: !!row && !!row.deletedAt,
        historyStillResolves: !!(await window.BackdropLibrary.getBackdropById('image:' + rawId, { includeHidden: true }))
      };
    }, cardId);
    assert.equal(afterDelete.softDeleted, true, 'delete must soft-delete the raw-ID record, not a phantom canonical-ID record');
    assert.equal(afterDelete.historyStillResolves, true, 'soft-deleted asset must remain resolvable for the historical project');
  } finally {
    await browser.close();
    await rm(tmp, { recursive: true, force: true });
  }
});
