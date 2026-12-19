import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
test('Chromium applies six independent whole-layer marks without replacing custom backdrops', { timeout: 60000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const editorPath = fileURLToPath(new URL('../../index.html', import.meta.url));
    await page.goto(pathToFileURL(editorPath).href, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => window.state && window.Features && typeof window.renderCanvas === 'function', null, { timeout: 30000 });
    const result = await page.evaluate(() => {
      const layer = window.state.pages[0].layers.find(item => item && item.type === 'text');
      if (!layer) throw new Error('fixture page has no text layer');
      window.state.selectedLayerId = layer.id; window.state.selectedLayerIds = [layer.id];
      const custom = {type:'custom',customId:987654}; layer.backdrop = JSON.parse(JSON.stringify(custom));
      const seen = {};
      for (const kind of ['circle','box','underline','highlight','block','marker']) {
        window.Features.applyMark(kind);
        if (!layer.textMark || layer.textMark.kind !== kind) throw new Error('missing textMark: '+kind);
        if (JSON.stringify(layer.backdrop) !== JSON.stringify(custom)) throw new Error('custom backdrop overwritten');
        window.renderCanvas();
        const el = document.querySelector('.canvas-layer[data-id="'+CSS.escape(layer.id)+'"] .layer-text-mark');
        if (!el) throw new Error('missing mark DOM: '+kind);
        const s = getComputedStyle(el);
        seen[kind] = {kind:el.dataset.markKind,top:s.borderTopWidth,bottom:s.borderBottomWidth,bg:s.backgroundColor,image:s.backgroundImage,radius:s.borderRadius};
      }
      window.Features.clearMark();
      return {seen, cleared:!layer.textMark && JSON.stringify(layer.backdrop)===JSON.stringify(custom) &&
        !document.querySelector('.canvas-layer[data-id="'+CSS.escape(layer.id)+'"] .layer-text-mark')};
    });
    assert.equal(result.seen.circle.kind,'circle'); assert.equal(result.seen.circle.top,'4px'); assert.equal(result.seen.circle.radius,'999px');
    assert.equal(result.seen.box.radius,'6px'); assert.equal(result.seen.underline.bottom,'4px');
    assert.equal(result.seen.highlight.bg,'rgba(255, 36, 66, 0.35)'); assert.equal(result.seen.block.bg,'rgb(255, 36, 66)');
    assert.match(result.seen.marker.image,/^linear-gradient\(100deg,/); assert.equal(result.cleared,true);
    await context.close();
  } finally { await browser.close(); }
});
