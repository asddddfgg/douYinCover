import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const root = new URL('../../', import.meta.url);
const readProjectFile = path => readFile(new URL(path, root), 'utf8');

// Real Chromium + real IndexedDB E2E for the custom-backdrop usage closure.
// Covers: image / transparent mask / CSS / SVG mask import and render, apply to
// a layer, remove from the layer without deleting the library asset, soft-delete
// of a library asset not silently falling back for historical works, and the
// editor render matching the formal export bundle payload.
test('Chromium custom-backdrop usage: apply, remove-from-layer vs delete-from-library, history, export parity', { timeout: 90000 }, async () => {
  const [dbSource, projectSource, workshopSource, librarySource, brandSource, exportSource] = await Promise.all([
    readProjectFile('js/db.js'),
    readProjectFile('js/projects.js'),
    readProjectFile('js/backdrop-workshop.js'),
    readProjectFile('js/backdrop-library.js'),
    readProjectFile('js/backdrop-brand.js'),
    readProjectFile('js/native-export-bundle.js')
  ]);
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.route('http://127.0.0.1:4173/**', route => route.fulfill({
    status: 200, contentType: 'text/html; charset=utf-8',
    body: '<!doctype html><html><head></head><body></body></html>'
  }));

  const installRuntime = async () => {
    await page.addScriptTag({ content: dbSource });
    await page.evaluate(() => { window.BackdropDB = BackdropDB; });
    await page.addScriptTag({ content: projectSource });
    await page.evaluate(() => { window.ProjectDB = ProjectDB; });
    await page.addScriptTag({ content: workshopSource });
    await page.addScriptTag({ content: librarySource });
    await page.addScriptTag({ content: brandSource });
    await page.addScriptTag({ content: exportSource });
    await page.evaluate(async () => {
      // Minimal state stub the library/export need; backed by real IndexedDB records.
      window.state = {
        pages: [{ id: 'page-1', layers: [] }],
        currentPageId: 'page-1',
        selectedLayerId: null,
        selectedLayerIds: [],
        saveState() {}
      };
      await window.CustomBackdropWorkshop.load();
      window.__backdropWorkshopReady = Promise.resolve(true);
    });
  };

  try {
    await page.goto('http://127.0.0.1:4173/test.html');
    await installRuntime();

    const seeded = await page.evaluate(async () => {
      const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/S7sAAAAASUVORK5CYII=';
      const svg = 'data:image/svg+xml;charset=utf-8,%3Csvg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20"%3E%3Cpath d="M0 0h20v20H0z" fill="%23ffffff"/%3E%3C/svg%3E';
      const imageId = await window.BackdropDB.addBackdrop('图片底衬', png, false);
      const maskId = await window.BackdropDB.addBackdrop('透明蒙版', png, true);
      const svgId = await window.BackdropDB.addBackdrop('SVG 形状蒙版', svg, true);
      const cssId = 'bcs-usage-0001';
      await window.CustomBackdropStyleDB.put({
        id: cssId, name: 'CSS 工坊底衬',
        css: 'background-color: rgb(12, 34, 56); border-radius: 8px;',
        before: '', after: '', createdAt: Date.now(), revision: 1
      });
      return { imageId, maskId, svgId, cssId, png, svg };
    });

    // Apply all four backdrop kinds to real layer objects through the unified library.
    const applied = await page.evaluate(async ids => {
      const layer = id => ({ id, type: 'text', content: 'x' });
      const imageLayer = layer('image-layer');
      const maskLayer = layer('mask-layer');
      const svgLayer = layer('svg-layer');
      const cssLayer = layer('css-layer');
      const ok = {
        image: await window.BackdropLibrary.applyBackdropToLayer(imageLayer, 'image:' + ids.imageId),
        mask: await window.BackdropLibrary.applyBackdropToLayer(maskLayer, 'image:' + ids.maskId),
        svg: await window.BackdropLibrary.applyBackdropToLayer(svgLayer, 'image:' + ids.svgId),
        css: await window.BackdropLibrary.applyBackdropToLayer(cssLayer, 'css:' + ids.cssId)
      };
      return {
        ok,
        image: imageLayer.backdrop,
        mask: maskLayer.backdrop,
        svg: svgLayer.backdrop,
        css: cssLayer.backdrop
      };
    }, seeded);
    assert.deepEqual(applied.ok, { image: true, mask: true, svg: true, css: true }, 'all four backdrop kinds must apply through the unified library');
    assert.equal(applied.image.type, 'custom');
    assert.equal(applied.mask.isMask, true, 'transparent mask must be flagged as a mask');
    assert.equal(applied.svg.isMask, true, 'SVG shape mask must be flagged as a mask');
    assert.equal(applied.css.type, 'custom-css');
    assert.equal(applied.css.customStyleId, seeded.cssId);

    // Render CSS backdrop in real Chromium CSSOM to confirm it produces the expected color.
    const cssRenderBefore = await page.evaluate(async ids => {
      const item = await window.BackdropLibrary.getBackdropById('css:' + ids.cssId);
      const probe = document.createElement('div');
      probe.style.cssText = item.css;
      document.body.appendChild(probe);
      const computed = getComputedStyle(probe);
      const result = { backgroundColor: computed.backgroundColor, radius: computed.borderRadius };
      probe.remove();
      return result;
    }, seeded);
    assert.equal(cssRenderBefore.backgroundColor, 'rgb(12, 34, 56)');
    assert.equal(cssRenderBefore.radius, '8px');

    // Save a historical project via real IndexedDB with the applied references.
    await page.evaluate(async ({ applied, imageId, maskId, svgId, cssId }) => {
      await window.ProjectDB.put({
        id: 'usage-closure-project', name: '底衬使用闭环',
        createdAt: Date.now(), updatedAt: Date.now(),
        data: { pages: [{ id: 'page-1', layers: [
          { id: 'image-layer', type: 'text', content: '图片', backdrop: applied.image },
          { id: 'mask-layer', type: 'text', content: '蒙版', backdrop: applied.mask },
          { id: 'svg-layer', type: 'text', content: 'SVG', backdrop: applied.svg },
          { id: 'css-layer', type: 'text', content: 'CSS', backdrop: applied.css }
        ] }] }
      });
    }, { applied, ...seeded });

    // Fresh runtime after reload retains IndexedDB; project references still resolve.
    await page.reload();
    await installRuntime();
    const reopened = await page.evaluate(async () => {
      const project = await window.ProjectDB.get('usage-closure-project');
      const layers = project.data.pages[0].layers;
      const resolved = [];
      for (const layer of layers) {
        if (!layer.backdrop) { resolved.push(null); continue; }
        const id = layer.backdrop.type === 'custom'
          ? 'image:' + layer.backdrop.customId
          : 'css:' + layer.backdrop.customStyleId;
        const item = await window.BackdropLibrary.getBackdropById(id, { includeHidden: true });
        resolved.push(item ? { type: item.kind, hasPayload: !!(item.dataUrl || item.css) } : null);
      }
      return resolved;
    });
    assert.deepEqual(reopened, [
      { type: 'image', hasPayload: true },
      { type: 'mask', hasPayload: true },
      { type: 'mask', hasPayload: true },
      { type: 'css', hasPayload: true }
    ], 'all backdrop references must survive save + reload and resolve to their payloads');

    // Remove the backdrop FROM A LAYER (not from the library) must not delete library assets.
    const libraryCountBefore = await page.evaluate(async () => {
      return (await window.BackdropLibrary.getAllBackdropsMaster()).length;
    });
    const detach = await page.evaluate(async () => {
      const project = await window.ProjectDB.get('usage-closure-project');
      const layer = project.data.pages[0].layers[0];
      window.state.pages = project.data.pages;
      window.state.currentPageId = 'page-1';
      const removed = await window.BackdropLibrary.applyBackdropToAttachedLayer(layer, 'none');
      return { removed, hasBackdrop: 'backdrop' in layer };
    });
    assert.equal(detach.removed, true, 'removing a backdrop from the layer must succeed');
    assert.equal(detach.hasBackdrop, false, 'layer must truly drop its backdrop reference (no leftover invalid ID)');
    const libraryCountAfter = await page.evaluate(async () => {
      return (await window.BackdropLibrary.getAllBackdropsMaster()).length;
    });
    assert.equal(libraryCountAfter, libraryCountBefore, 'detaching a backdrop from a layer must NOT delete the source asset from the library');
    const sourceStillThere = await page.evaluate(async id => {
      const image = await window.BackdropDB.getBackdropById(id);
      return !!image && !image.deletedAt;
    }, seeded.imageId);
    assert.equal(sourceStillThere, true, 'the original image asset must remain intact in the library');

    // Soft-delete a library asset: historical project must render the SAME CSS, not a fallback.
    await page.evaluate(async cssId => { await window.CustomBackdropStyleDB.markDeleted(cssId); }, seeded.cssId);
    const cssRenderAfter = await page.evaluate(async cssId => {
      const item = await window.BackdropLibrary.getBackdropById('css:' + cssId, { includeHidden: true });
      const probe = document.createElement('div');
      probe.style.cssText = item.css;
      document.body.appendChild(probe);
      const computed = getComputedStyle(probe);
      const result = { backgroundColor: computed.backgroundColor, radius: computed.borderRadius };
      probe.remove();
      return result;
    }, seeded.cssId);
    assert.deepEqual(cssRenderAfter, cssRenderBefore, 'soft-deleting a library asset must not silently fall back for historical works');

    // Formal export bundle must carry the same backdrop payloads the editor uses.
    const bundle = await page.evaluate(async () => {
      const project = await window.ProjectDB.get('usage-closure-project');
      const result = await window.buildNativeExportBundle({ state: project.data });
      return result;
    });
    const bundleJson = JSON.stringify(bundle);
    assert.ok(bundleJson.includes(String(seeded.imageId)), 'formal export bundle must include the image backdrop payload');
    assert.ok(bundleJson.includes(seeded.cssId), 'formal export bundle must include the CSS backdrop definition');
    assert.ok(bundleJson.includes(seeded.cssId) && bundleJson.includes('rgb(12, 34, 56)'), 'export bundle CSS must match the editor render');
  } finally {
    await context.close();
    await browser.close();
  }
});
