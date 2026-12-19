import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('Chromium editor renders text emphasis marks separately from custom backdrops', { timeout: 60000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const editorPath = fileURLToPath(new URL('../../index.html', import.meta.url));
    await page.goto(pathToFileURL(editorPath).href, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() =>
      window.state && Array.isArray(window.state.pages) &&
      window.state.pages.length > 0 && typeof window.renderCanvas === 'function',
      null, { timeout: 30000 });

    const rendered = await page.evaluate(() => {
      const layer = window.state.pages[0].layers.find(item => item && item.type === 'text');
      if (!layer) throw new Error('fixture page has no text layer');
      const selector = '.canvas-layer[data-id="' + CSS.escape(layer.id) + '"] .layer-backdrop';
      const result = {};
      for (const kind of ['circle', 'box', 'underline', 'highlight', 'block', 'marker']) {
        layer.backdrop = {
          type: 'mark', markKind: kind, markColor: '#123456',
          markWidth: 5, padding: 12, opacity: 1, rotate: 0
        };
        window.renderCanvas();
        const element = document.querySelector(selector);
        if (!element) throw new Error('missing rendered mark element: ' + kind);
        const style = window.getComputedStyle(element);
        result[kind] = {
          borderTopWidth: style.borderTopWidth,
          borderTopStyle: style.borderTopStyle,
          borderBottomWidth: style.borderBottomWidth,
          backgroundColor: style.backgroundColor,
          backgroundImage: style.backgroundImage,
          borderRadius: style.borderRadius
        };
      }
      layer.backdrop = { type: 'sticky', color: '#abcdef' };
      window.renderCanvas();
      result.legacyBuiltinRendered = !!document.querySelector(selector);
      return result;
    });

    assert.equal(rendered.circle.borderTopWidth, '5px');
    assert.equal(rendered.circle.borderTopStyle, 'solid');
    assert.equal(rendered.circle.borderRadius, '999px');
    assert.equal(rendered.box.borderTopWidth, '5px');
    assert.equal(rendered.box.borderRadius, '6px');
    assert.equal(rendered.underline.borderBottomWidth, '5px');
    assert.equal(rendered.highlight.backgroundColor, 'rgba(18, 52, 86, 0.35)');
    assert.equal(rendered.block.backgroundColor, 'rgb(18, 52, 86)');
    assert.match(rendered.marker.backgroundImage, /^linear-gradient\(100deg,/);
    assert.equal(rendered.legacyBuiltinRendered, false, 'removed built-in backdrop types must remain unrendered');
    await context.close();
  } finally {
    await browser.close();
  }
});
