import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

async function withPage(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'style-pack-local-resolver-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>local dependency resolver</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    await page.evaluate(() => {
      window.SVG_ALLOWED_TAGS = new Set(['svg', 'g', 'path', 'image', 'circle', 'ellipse', 'rect', 'polygon', 'polyline', 'line', 'text', 'tspan', 'title', 'desc']);
      window.SVG_ALLOWED_ATTRS = new Set(['xmlns', 'viewbox', 'preserveaspectratio', 'd', 'fill', 'stroke', 'stroke-width', 'stroke-linejoin', 'stroke-linecap', 'fill-opacity', 'stroke-opacity', 'opacity', 'width', 'height', 'x', 'y', 'cx', 'cy', 'r', 'rx', 'ry', 'points', 'transform']);
    });
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/backdrop-panel.js') });
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/style-pack-image-data.js') });
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/style-pack-dependency-closure.js') });
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/style-pack-streaming-hash.js') });
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/style-pack-local-dependency-resolver.js') });
    await run(page);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function seedDb(page, name, store, records, keyPath = 'id', autoIncrement = false) {
  await page.evaluate(({ name, store, records, keyPath, autoIncrement }) => new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(store, { keyPath, autoIncrement });
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction(store, 'readwrite');
      for (const record of records) tx.objectStore(store).put(record);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
  }), { name, store, records, keyPath, autoIncrement });
}

test('resolves custom effect, backdrop and CSS records by exact primary key using read-only reads', async () => {
  await withPage(async page => {
    await seedDb(page, 'douyin_effects_db', 'effects', [
      { id: 'fx-user-1', name: '用户特效', template: 'color:red', params: {} }
    ]);
    await seedDb(page, 'douyin_backdrops_db', 'backdrops', [
      { id: 12, name: '图片底衬', dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', isMask: false, createdAt: 1 }
    ], 'id', true);
    await seedDb(page, 'douyin_custom_backdrop_styles_db', 'styles', [
      { id: 'bcs-style-12345678', format: 'douyin-custom-backdrop', version: 1, name: 'CSS底衬',
        css: 'background-color:#fff', before: '', after: '', createdAt: 1, updatedAt: 1 }
    ]);
    const result = await page.evaluate(async () => {
      const resolver = StylePackLocalDependencyResolver.create({ hashRecord: async () => 'a'.repeat(64), isBuiltinEffect: () => false });
      const [effect, backdrop, css] = await Promise.all([
        resolver.resolve({ type: 'effect', id: 'fx-user-1' }),
        resolver.resolve({ type: 'backdrop', id: 12 }),
        resolver.resolve({ type: 'cssBackdrop', id: 'bcs-style-12345678' })
      ]);
      return { effect, backdrop, css };
    });
    assert.equal(result.effect.kind, 'custom');
    assert.equal(result.effect.record.id, 'fx-user-1');
    assert.equal(result.backdrop.record.id, 12);
    assert.equal(result.css.record.format, 'douyin-custom-backdrop');
    assert.ok(result.css.contentHash);
  });
});

test('resolves a migrated numeric background ID through its explicit AssetRegistry alias', async () => {
  await withPage(async page => {
    await seedDb(page, 'douyin_assets_db', 'assets', [
      { id: 'bgImage-123-456', type: 'bgImage', name: '背景图', data: 'data:image/webp;base64,UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v89WAAAAA==', tags: [], source: 'user', colorable: false, createdAt: 1 }
    ]);
    await page.evaluate(() => localStorage.setItem('douyin_bgimage_asset_map', JSON.stringify({ '7': 'bgImage-123-456' })));
    const result = await page.evaluate(async () => {
      const resolver = StylePackLocalDependencyResolver.create({ hashRecord: async () => 'a'.repeat(64) });
      return resolver.resolve({ type: 'backgroundImage', id: 7 });
    });
    assert.equal(result.kind, 'custom');
    assert.equal(result.sourceId, 'bgImage-123-456');
    assert.equal(result.record.id, 'bgImage-123-456');
  });
});

test('classifies built-in effects without opening or creating the custom effects database', async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const before = (await indexedDB.databases()).map(db => db.name).sort();
      window.VisualRegistry = { getPreset: id => id === 'effect-gradient' ? { id, custom: false } : null };
      const resolver = StylePackLocalDependencyResolver.create({
        hashRecord: async () => 'a'.repeat(64)
      });
      const dependency = await resolver.resolve({ type: 'effect', id: 'effect-gradient' });
      const after = (await indexedDB.databases()).map(db => db.name).sort();
      return { dependency, before, after };
    });
    assert.equal(result.dependency.kind, 'builtin');
    assert.deepEqual(result.after, result.before);
  });
});

test('fails closed for missing database, missing mapping, malformed CSS and unsupported DB enumeration without creating stores', async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const capture = async fn => { try { await fn(); return ''; } catch (error) { return error.message; } };
      const resolver = StylePackLocalDependencyResolver.create({ hashRecord: async () => 'a'.repeat(64) });
      const missingDb = await capture(() => resolver.resolve({ type: 'backdrop', id: 55 }));
      const afterMissing = (await indexedDB.databases()).map(db => db.name);
      localStorage.setItem('douyin_bgimage_asset_map', '{broken');
      const badMap = await capture(() => resolver.resolve({ type: 'backgroundImage', id: 8 }));
      const badCss = await capture(() => StylePackLocalDependencyResolver.validateCssBackdrop({
        id: 'bcs-style-12345678', format: 'douyin-custom-backdrop', version: 1, name: '坏CSS',
        css: 'background-image:url(https://example.invalid/x.png)', before: '', after: ''
      }, CSS));
      return { missingDb, afterMissing, badMap, badCss };
    });
    assert.match(result.missingDb, /数据库不存在/);
    assert.deepEqual(result.afterMissing, []);
    assert.match(result.badMap, /映射格式损坏/);
    assert.match(result.badCss, /不允许的语法或外部资源/);
  });
});

test('resolves embedded image payload from the exact pack reference path', async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const packs = [{ background: { base: { kind: 'image', imageUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=' } } }];
      const resolver = StylePackLocalDependencyResolver.create({ hashRecord: async () => 'a'.repeat(64), packs });
      const refs = StylePackDependencyClosure.extractReferences(packs);
      const dependency = await resolver.resolve(refs[0]);
      return dependency;
    });
    assert.equal(result.kind, 'embedded');
    assert.equal(result.data, 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=');
    assert.ok(result.contentHash);
  });
});


test('CSS dependency validation respects quoted semicolons and nested function parentheses', async () => {
  await withPage(async page => {
    const result = await page.evaluate(() => {
      const valid = StylePackLocalDependencyResolver.validateCssBackdrop({
        id: 'bcs-style-87654321', format: 'douyin-custom-backdrop', version: 1, name: '合法渐变',
        css: 'background:linear-gradient(90deg, rgb(1, 2, 3) 0%, rgb(4, 5, 6) 100%)',
        before: 'content:"a;b";opacity:0.5', after: ''
      }, CSS);
      let malformed = '';
      try {
        StylePackLocalDependencyResolver.validateCssBackdrop({
          id: 'bcs-style-87654322', format: 'douyin-custom-backdrop', version: 1, name: '引号错误',
          css: 'background-color:#fff', before: 'content:"unterminated', after: ''
        }, CSS);
      } catch (error) { malformed = error.message; }
      return { valid, malformed };
    });
    assert.equal(result.valid, true);
    assert.match(result.malformed, /引号未闭合/);
  });
});


test('default effect classifier resolves custom effects only when VisualRegistry marks them custom', async () => {
  await withPage(async page => {
    await seedDb(page, 'douyin_effects_db', 'effects', [
      { id: 'fx-user-default', name: '自定义特效', template: 'color:blue', params: {} }
    ]);
    const result = await page.evaluate(async () => {
      window.VisualRegistry = { getPreset: id => id === 'fx-user-default' ? { id, custom: true } : null };
      const resolver = StylePackLocalDependencyResolver.create({ hashRecord: async () => 'b'.repeat(64) });
      const custom = await resolver.resolve({ type: 'effect', id: 'fx-user-default' });
      let unknown = '';
      try { await resolver.resolve({ type: 'effect', id: 'fx-unknown' }); }
      catch (error) { unknown = error.message; }
      return { custom, unknown };
    });
    assert.equal(result.custom.kind, 'custom');
    assert.equal(result.custom.record.id, 'fx-user-default');
    assert.match(result.unknown, /无法确认特效是内置还是自定义/);
  });
});


test('creates a complete dependency manifest through the real local resolver', async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const packs = [{ background: { base: { kind: 'image', imageUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=' } } }];
      const resolver = StylePackLocalDependencyResolver.create({
        hashRecord: async () => 'c'.repeat(64),
        packs
      });
      const manifest = await StylePackDependencyClosure.createManifest(packs, resolver.resolve);
      return { manifest, validation: StylePackDependencyClosure.validateManifest(manifest, packs) };
    });
    assert.equal(result.validation.valid, true);
    assert.equal(result.validation.dependencyCount, 1);
    assert.equal(result.manifest.dependencies[0].kind, 'embedded');
    assert.equal(result.manifest.dependencies[0].data.startsWith('data:image/png;base64,'), true);
  });
});


test('embedded dependency path parser rejects malformed separators and supports array-to-property traversal', async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const packs = [{ background: { layers: [{ kind: 'image', imageUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=' }] } }];
      const resolver = StylePackLocalDependencyResolver.create({ hashRecord: async () => 'd'.repeat(64), packs });
      const valid = await resolver.resolve({ type: 'embeddedImage', id: 'packs[0].background.layers[0].imageUrl' });
      let malformed = '';
      try { await resolver.resolve({ type: 'embeddedImage', id: 'packs[0]..background.layers[0].imageUrl' }); }
      catch (error) { malformed = error.message; }
      return { valid, malformed };
    });
    assert.equal(result.valid.kind, 'embedded');
    assert.match(result.malformed, /内嵌图片数据缺失或格式不受支持/);
  });
});


test('uses the bundled streaming SHA-256 by default for a real dependency manifest', async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const packs = [{ background: { base: { kind: 'image', imageUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=' } } }];
      const resolver = StylePackLocalDependencyResolver.create({ packs });
      const manifest = await StylePackDependencyClosure.createManifest(packs, resolver.resolve);
      return manifest.dependencies[0].contentHash;
    });
    assert.match(result, /^[a-f0-9]{64}$/);
  });
});


test('resolves safe SVG shape masks but rejects SVG data for ordinary backdrops', async () => {
  await withPage(async page => {
    const safeSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M0 0L100 100" fill="#fff"/></svg>';
    const svgDataUrl = 'data:image/svg+xml;utf8,' + encodeURIComponent(safeSvg);
    await seedDb(page, 'douyin_backdrops_db', 'backdrops', [
      { id: 21, name: '安全形状蒙版', dataUrl: svgDataUrl, isMask: true, createdAt: 1 },
      { id: 22, name: '不允许的普通SVG底衬', dataUrl: svgDataUrl, isMask: false, createdAt: 1 }
    ], 'id', true);
    const result = await page.evaluate(async () => {
      const resolver = StylePackLocalDependencyResolver.create({ hashRecord: async () => 'e'.repeat(64) });
      const mask = await resolver.resolve({ type: 'backdrop', id: 21 });
      let ordinaryError = '';
      try { await resolver.resolve({ type: 'backdrop', id: 22 }); }
      catch (error) { ordinaryError = error.message; }
      return { mask, ordinaryError };
    });
    assert.equal(result.mask.kind, 'custom');
    assert.equal(result.mask.record.isMask, true);
    assert.match(result.ordinaryError, /格式或MIME类型不受支持/);
  });
});
