import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('shape-mask backdrop geometry follows live resize and text auto-height changes', { timeout: 60000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const editorPath = fileURLToPath(new URL('../../index.html', import.meta.url));
    await page.goto(pathToFileURL(editorPath).href, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => window.state && typeof BackdropDB !== 'undefined' && typeof window.renderCanvas === 'function', null, { timeout: 30000 });

    const layerId = await page.evaluate(async () => {
      const layer = window.state.pages.flatMap(p => p.layers || []).find(item => item && item.type === 'text');
      if (!layer) throw new Error('fixture project has no text layer');
      const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jKioAAAAASUVORK5CYII=';
      const id = await BackdropDB.addBackdrop('synthetic-mask-geometry-test', dataUrl, true);
      layer.width = 120;
      layer.height = 60;
      layer.heightMode = 'fixed';
      layer.backdrop = { type: 'custom', customId: id, isMask: true, sizeScale: 2, padding: 10, opacity: 1, rotate: 0 };
      window.state.selectedLayerId = layer.id;
      window.state.selectedLayerIds = [layer.id];
      window.state.saveState();
      window.renderCanvas();
      return layer.id;
    });

    const initial = await page.evaluate(id => {
      const layer = window.state.pages.flatMap(p => p.layers || []).find(item => item.id === id);
      const node = document.querySelector('.canvas-layer[data-id="' + CSS.escape(id) + '"] .layer-backdrop');
      return { width: layer.width, height: layer.height, maskWidth: parseFloat(node.style.width), maskHeight: parseFloat(node.style.height) };
    }, layerId);
    assert.equal(initial.maskWidth, initial.width * 2 + 20);
    assert.equal(initial.maskHeight, initial.height * 2 + 20);

    const handle = page.locator('.canvas-layer[data-id="' + layerId + '"] .resize-handle.se');
    const rect = await handle.boundingBox();
    assert.ok(rect, 'selected text layer must expose the southeast resize handle');
    const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 60, y + 30, { steps: 4 });
    await page.waitForFunction(id => {
      const layer = window.state.pages.flatMap(p => p.layers || []).find(item => item.id === id);
      const node = document.querySelector('.canvas-layer[data-id="' + CSS.escape(id) + '"] .layer-backdrop');
      return layer && node &&
        Math.abs(parseFloat(node.style.width) - (layer.width * 2 + 20)) < 0.5 &&
        Math.abs(parseFloat(node.style.height) - (layer.height * 2 + 20)) < 0.5;
    }, layerId, { timeout: 5000 });
    await page.mouse.up();

    const resized = await page.evaluate(id => {
      const layer = window.state.pages.flatMap(p => p.layers || []).find(item => item.id === id);
      const node = document.querySelector('.canvas-layer[data-id="' + CSS.escape(id) + '"] .layer-backdrop');
      return { width: layer.width, height: layer.height, maskWidth: parseFloat(node.style.width), maskHeight: parseFloat(node.style.height) };
    }, layerId);
    assert.ok(resized.width > initial.width);
    assert.ok(resized.height > initial.height);
    assert.equal(resized.maskWidth, resized.width * 2 + 20);
    assert.equal(resized.maskHeight, resized.height * 2 + 20);

    const previousHeight = await page.evaluate(id => {
      const layer = window.state.pages.flatMap(p => p.layers || []).find(item => item.id === id);
      layer.heightMode = 'auto';
      window.renderCanvas();
      const inner = document.querySelector('.canvas-layer[data-id="' + CSS.escape(id) + '"] .text-content-editable');
      inner.textContent = '这是一段用于验证文字内容变长后形状蒙版自动跟随高度变化的合成测试文案。'.repeat(5);
      inner.dispatchEvent(new Event('input', { bubbles: true }));
      return layer.height;
    }, layerId);
    await page.waitForFunction(({ id, previousHeight }) => {
      const layer = window.state.pages.flatMap(p => p.layers || []).find(item => item.id === id);
      const node = document.querySelector('.canvas-layer[data-id="' + CSS.escape(id) + '"] .layer-backdrop');
      return layer && node && layer.height > previousHeight &&
        Math.abs(parseFloat(node.style.height) - (layer.height * 2 + 20)) < 0.5;
    }, { id: layerId, previousHeight }, { timeout: 8000 });
    await context.close();
  } finally {
    await browser.close();
  }
});
