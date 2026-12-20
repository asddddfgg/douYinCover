import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

// Real-UI regression: deleting a custom effect that is currently applied to a
// layer must immediately stop rendering that effect on the live canvas. Before
// the fix, the previous inline CSS stayed on the DOM node (ghost effect) while
// the library/DB no longer had the definition, leaving the editor preview out of
// sync with the authoritative data and with formal export.
test('Chromium effect panel: deleting an applied custom effect clears the ghost from the live canvas via real UI', { timeout: 90000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const page = await context.newPage();
    const alerts = [];
    page.on('dialog', async d => { alerts.push(d.message()); await d.accept(); });

    const editorPath = fileURLToPath(new URL('../../index.html', import.meta.url));
    await page.goto(pathToFileURL(editorPath).href, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => {
      return window.state && window.EffectsDB && window.__effectsLibraryReady &&
        typeof window.renderEffectsGrid === 'function' &&
        typeof window.buildNativeExportBundle === 'function';
    }, null, { timeout: 30000 });
    await page.evaluate(() => window.__effectsLibraryReady);

    const layerId = await page.evaluate(async () => {
      await window.EffectsDB.clearAll();
      let layer = window.state.pages.flatMap(p => p.layers || []).find(l => l && l.type === 'text');
      if (!layer) throw new Error('fixture must contain a text layer');
      window.state.selectedLayerId = layer.id;
      window.state.selectedLayerIds = [layer.id];
      return layer.id;
    });

    const inlineStyleOf = () => page.evaluate((id) => {
      const el = document.querySelector('.canvas-layer[data-id="' + id + '"] .text-content-editable');
      return el ? (el.getAttribute('style') || '') : null;
    }, layerId);

    // 1) Create a custom effect through the real panel UI (paste JSON + button).
    const payload = JSON.stringify([{
      id: 'diag-delete-render-fx', name: '待删渲染特效',
      template: 'text-shadow: 0 0 12px #ff00ff;', params: {}
    }]);
    await page.locator('#ce-batch-json').fill(payload);
    await page.locator('#btn-batch-upload').click();
    await page.waitForTimeout(250);

    // 2) Apply it by clicking the real card.
    await page.locator('#effects-grid .effect-card[data-effect-id="diag-delete-render-fx"]').click();
    await page.waitForTimeout(150);

    const before = await inlineStyleOf();
    assert.ok(before && /text-shadow/.test(before),
      'applied custom effect must render text-shadow on the live canvas before deletion');

    // 3) Delete it through the real × button (hover reveals it, force click).
    const card = page.locator('#effects-grid .effect-card[data-effect-id="diag-delete-render-fx"]');
    await card.hover();
    await card.locator('.btn-del').click({ force: true });
    await page.waitForTimeout(250);

    // 4) The card is gone and the ghost effect is gone from the live canvas.
    assert.equal(await card.count(), 0, 'deleted effect card must disappear from the grid');
    const after = await inlineStyleOf();
    assert.ok(after && !/text-shadow/.test(after),
      'deleting an applied effect must immediately stop rendering it on the live canvas (no ghost)');

    // 5) The library no longer contains the definition; the layer reference is
    //    intentionally preserved for historical data safety.
    const state = await page.evaluate((id) => {
      const l = window.state.pages.flatMap(p => p.layers || []).find(x => x.id === id);
      return { effectClass: l.effectClass, effectClasses: l.effectClasses };
    }, layerId);
    assert.equal(state.effectClass, 'diag-delete-render-fx',
      'historical layer reference must be preserved (data safety), not silently cleared');
    assert.ok(!alerts.some(m => /删除失败/.test(m)), 'delete must not report failure');
  } finally {
    await browser.close();
  }
});
