import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const root = new URL('../../', import.meta.url);
const readProjectFile = path => readFile(new URL(path, root), 'utf8');

test('portable backdrop JSON round-trips full image/mask and CSS payloads with new IDs; tampering fails before writes', { timeout: 60000 }, async () => {
  const [dbSource, workshopSource, portableSource] = await Promise.all([
    readProjectFile('js/db.js'),
    readProjectFile('js/backdrop-workshop.js'),
    readProjectFile('js/backdrop-portable-json.js')
  ]);
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  await page.route('http://127.0.0.1:4173/**', route => route.fulfill({
    status: 200, contentType: 'text/html; charset=utf-8',
    body: '<!doctype html><html><head></head><body><section id="backdrop-panel-section"></section></body></html>'
  }));
  try {
    await page.goto('http://127.0.0.1:4173/test.html');
    await page.addScriptTag({ content: dbSource });
    await page.addScriptTag({ content: workshopSource });
    await page.evaluate(async () => {
      await window.CustomBackdropWorkshop.load();
      window.__backdropWorkshopReady = Promise.resolve(true);
    });
    await page.addScriptTag({ content: portableSource });

    const original = await page.evaluate(async () => {
      const imageData = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/S7sAAAAASUVORK5CYII=';
      const imageId = await window.BackdropDB.addBackdrop('可移植图片底衬', imageData, false);
      const maskId = await window.BackdropDB.addBackdrop('可移植透明蒙版', imageData, true);
      const cssId = 'bcs-portable-source-0001';
      await window.CustomBackdropStyleDB.put({
        id: cssId, name: '可移植 CSS 底衬',
        css: 'background-color: rgb(12, 34, 56); border-radius: 9px;',
        before: 'content:""; opacity:0.5;', after: '',
        createdAt: 1700000000000, updatedAt: 1700000001000, revision: 3
      });
      return { imageId, maskId, cssId };
    });

    const downloadPromise = page.waitForEvent('download');
    await page.evaluate(() => window.BackdropPortableJson.exportJson());
    const download = await downloadPromise;
    const downloadPath = await download.path();
    assert.ok(downloadPath, 'export must produce a real JSON download');
    const { readFile: readDownloadedFile } = await import('node:fs/promises');
    const archiveText = await readDownloadedFile(downloadPath, 'utf8');
    const archive = JSON.parse(archiveText);
    assert.equal(archive.format, 'douyin-custom-backdrops-portable');
    assert.equal(archive.category, 'backdrops');
    assert.deepEqual(archive.manifest, { images: 2, css: 1 });
    assert.match(archive.sha256, /^[a-f0-9]{64}$/);
    assert.ok(archive.payload.images.every(item => /^[a-f0-9]{64}$/.test(item.integritySha256)));
    assert.ok(archive.payload.css.every(item => /^[a-f0-9]{64}$/.test(item.integritySha256)));

    const firstImport = await page.evaluate(text => window.BackdropPortableJson.importJson(text), archiveText);
    const secondImport = await page.evaluate(text => window.BackdropPortableJson.importJson(text), archiveText);
    assert.deepEqual(firstImport, { images: 2, css: 1, count: 3 });
    assert.deepEqual(secondImport, { images: 2, css: 1, count: 3 });

    const state = await page.evaluate(async () => {
      const images = await window.BackdropDB.getAllBackdrops();
      const css = window.CustomBackdropWorkshop.getAll();
      return {
        images: images.filter(item => item.name === '可移植图片底衬' || item.name === '可移植透明蒙版'),
        css: css.filter(item => item.name === '可移植 CSS 底衬')
      };
    });
    assert.equal(state.images.length, 6, 'two source images plus two independent imports must coexist');
    assert.equal(state.css.length, 3, 'source CSS plus two independent imports must coexist');
    assert.equal(new Set(state.images.map(item => item.id)).size, 6, 'every imported image must receive a fresh IndexedDB key');
    assert.equal(new Set(state.css.map(item => item.id)).size, 3, 'every imported CSS item must receive a fresh local ID');
    assert.ok(state.images.filter(item => item.isMask).length >= 1, 'transparent-mask metadata must survive import');
    assert.ok(state.images.every(item => item.dataUrl === 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/S7sAAAAASUVORK5CYII='));

    const beforeTamper = { images: state.images.length, css: state.css.length };
    archive.payload.images[0].dataUrl = archive.payload.images[0].dataUrl.replace('AAAA', 'BBBB');
    await assert.rejects(
      page.evaluate(text => window.BackdropPortableJson.importJson(text), JSON.stringify(archive)),
      /SHA-256/
    );
    const afterTamper = await page.evaluate(async () => ({
      images: (await window.BackdropDB.getAllBackdrops()).filter(item => item.name === '可移植图片底衬' || item.name === '可移植透明蒙版').length,
      css: window.CustomBackdropWorkshop.getAll().filter(item => item.name === '可移植 CSS 底衬').length
    }));
    assert.deepEqual(afterTamper, beforeTamper, 'tampered archive must not partially change either library');
    assert.notEqual(original.imageId, state.images.find(item => item.id !== original.imageId)?.id);
  } finally {
    await context.close();
    await browser.close();
  }
});
