import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const root = new URL('../../', import.meta.url);
const readProjectFile = path => readFile(new URL(path, root), 'utf8');

test('Chromium IndexedDB: saved projects still render deleted image and CSS backdrops after reload', { timeout: 60000 }, async () => {
  const [dbSource, projectSource, workshopSource, librarySource] = await Promise.all([
    readProjectFile('js/db.js'),
    readProjectFile('js/projects.js'),
    readProjectFile('js/backdrop-workshop.js'),
    readProjectFile('js/backdrop-library.js')
  ]);
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.route('http://127.0.0.1:4173/**', route => route.fulfill({
    status: 200,
    contentType: 'text/html; charset=utf-8',
    body: '<!doctype html><html><head></head><body></body></html>'
  }));

  const installRuntime = async () => {
    await page.addScriptTag({ content: dbSource });
    await page.evaluate(() => { window.BackdropDB = BackdropDB; });
    await page.addScriptTag({ content: projectSource });
    await page.evaluate(() => { window.ProjectDB = ProjectDB; });
    await page.addScriptTag({ content: workshopSource });
    await page.addScriptTag({ content: librarySource });
    await page.evaluate(async () => {
      await window.CustomBackdropWorkshop.load();
      window.__backdropWorkshopReady = Promise.resolve(true);
    });
  };

  try {
    await page.goto('http://127.0.0.1:4173/test.html');
    await installRuntime();

    const seeded = await page.evaluate(async () => {
      const imageData = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/S7sAAAAASUVORK5CYII=';
      const imageId = await window.BackdropDB.addBackdrop('E2E 历史图片底衬', imageData, false);
      const cssId = 'bcs-e2e-history-0001';
      await window.CustomBackdropStyleDB.put({
        id: cssId, name: 'E2E 历史 CSS 底衬',
        css: 'background-color: rgb(12, 34, 56); border-radius: 8px;',
        before: '', after: '', createdAt: Date.now(), revision: 1
      });
      await window.ProjectDB.put({
        id: 'e2e-backdrop-history-project',
        name: '底衬历史引用验证',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        data: { pages: [{ id: 'page-1', layers: [
          { id: 'image-layer', type: 'text', content: '图片底衬历史作品', backdrop: { type: 'custom', customId: imageId, isMask: false } },
          { id: 'css-layer', type: 'text', content: 'CSS 底衬历史作品', backdrop: { type: 'custom-css', customStyleId: cssId } }
        ] }] }
      });
      return { imageId, cssId };
    });

    // A real page reload discards all JS caches while retaining browser IndexedDB.
    await page.reload();
    await installRuntime();

    const afterReload = await page.evaluate(async projectId => {
      const project = await window.ProjectDB.get(projectId);
      return {
        project,
        image: await window.BackdropLibrary.getBackdropById('image:' + project.data.pages[0].layers[0].backdrop.customId),
        css: await window.BackdropLibrary.getBackdropById('css:' + project.data.pages[0].layers[1].backdrop.customStyleId)
      };
    }, 'e2e-backdrop-history-project');
    assert.equal(afterReload.project.data.pages[0].layers[0].content, '图片底衬历史作品');
    assert.equal(afterReload.project.data.pages[0].layers[1].content, 'CSS 底衬历史作品');
    assert.equal(afterReload.image.dataUrl.startsWith('data:image/png;base64,'), true);
    assert.match(afterReload.css.css, /rgb\(12, 34, 56\)/);

    // Soft-delete only the selectable catalogue entries. Project records and payloads remain.
    await page.evaluate(async ids => {
      await window.BackdropDB.markBackdropDeleted(ids.imageId);
      await window.CustomBackdropStyleDB.markDeleted(ids.cssId);
    }, seeded);

    // Reload again to prove the deleted markers and project references survive a fresh runtime.
    await page.reload();
    await installRuntime();

    const historicalRender = await page.evaluate(async projectId => {
      const project = await window.ProjectDB.get(projectId);
      const imageLayer = project.data.pages[0].layers[0];
      const cssLayer = project.data.pages[0].layers[1];
      const image = await window.BackdropLibrary.getBackdropById('image:' + imageLayer.backdrop.customId, { includeHidden: true });
      const css = await window.BackdropLibrary.getBackdropById('css:' + cssLayer.backdrop.customStyleId, { includeHidden: true });
      const img = document.createElement('img');
      img.src = image.dataUrl;
      await img.decode();
      const cssProbe = document.createElement('div');
      cssProbe.style.cssText = css.css;
      document.body.appendChild(cssProbe);
      const computed = getComputedStyle(cssProbe);
      const result = {
        imageDecoded: img.naturalWidth === 1 && img.naturalHeight === 1,
        cssBackground: computed.backgroundColor,
        cssRadius: computed.borderRadius,
        imageLayerContent: imageLayer.content,
        cssLayerContent: cssLayer.content,
        imageRef: imageLayer.backdrop.customId,
        cssRef: cssLayer.backdrop.customStyleId,
        selectable: await window.BackdropLibrary.getAllBackdropsMaster()
      };
      cssProbe.remove();
      return result;
    }, 'e2e-backdrop-history-project');

    assert.equal(historicalRender.imageDecoded, true, 'historical image payload must remain decodable after soft deletion and reload');
    assert.equal(historicalRender.cssBackground, 'rgb(12, 34, 56)', 'historical CSS must still produce its original rendered color');
    assert.equal(historicalRender.cssRadius, '8px');
    assert.equal(historicalRender.imageLayerContent, '图片底衬历史作品');
    assert.equal(historicalRender.cssLayerContent, 'CSS 底衬历史作品');
    assert.equal(historicalRender.imageRef, seeded.imageId);
    assert.equal(historicalRender.cssRef, seeded.cssId);
    assert.deepEqual(historicalRender.selectable, [], 'soft-deleted historical assets must not reappear in the new-selection catalogue');

    await assert.rejects(
      page.evaluate(id => window.BackdropLibrary.applyBackdropToLayer({ type: 'text' }, 'image:' + id), seeded.imageId),
      /找不到这款自定义底衬/
    );
    await assert.rejects(
      page.evaluate(id => window.BackdropLibrary.applyBackdropToLayer({ type: 'text' }, 'css:' + id), seeded.cssId),
      /找不到这款自定义底衬/
    );

    console.log('PASS real Chromium IndexedDB lifecycle: project save, reload, soft-delete, reload, historical image decode and CSS rendering');
  } finally {
    await context.close();
    await browser.close();
  }
});
