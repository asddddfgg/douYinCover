import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

async function withPage(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'style-pack-dependency-closure-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>dependency closure</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    await page.evaluate(() => {
      window.SVG_ALLOWED_TAGS = new Set(['svg', 'g', 'path', 'image', 'circle', 'ellipse', 'rect', 'polygon', 'polyline', 'line', 'text', 'tspan', 'title', 'desc']);
      window.SVG_ALLOWED_ATTRS = new Set(['xmlns', 'viewbox', 'preserveaspectratio', 'd', 'fill', 'stroke', 'stroke-width', 'stroke-linejoin', 'stroke-linecap', 'fill-opacity', 'stroke-opacity', 'opacity', 'width', 'height', 'x', 'y', 'cx', 'cy', 'r', 'rx', 'ry', 'points', 'transform']);
    });
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/backdrop-panel.js') });
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/style-pack-image-data.js') });
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/style-pack-dependency-closure.js') });
    await run(page);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}

const hash = 'a'.repeat(64);

test('extracts and deduplicates effect, backdrop, CSS, legacy/V2 background and embedded image references', async () => {
  await withPage(async page => {
    const refs = await page.evaluate(() => StylePackDependencyClosure.extractReferences([{
      effects: [{ id: 'builtin-glow' }, { id: 'custom-effect-1' }],
      backdrop: { type: 'custom', customId: 12, customStyleId: 'bcs-style-1' },
      background: {
        customImageId: 7,
        base: { kind: 'image', customImageId: 7 },
        layers: [{ kind: 'image', imageUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=' }]
      }
    }]));
    assert.deepEqual(refs, [
      { type: 'backdrop', id: 12, paths: ['packs[0].backdrop.customId'] },
      { type: 'backgroundImage', id: 7, paths: ['packs[0].background.base.customImageId', 'packs[0].background.customImageId'] },
      { type: 'cssBackdrop', id: 'bcs-style-1', paths: ['packs[0].backdrop.customStyleId'] },
      { type: 'effect', id: 'builtin-glow', paths: ['packs[0].effects[0].id'] },
      { type: 'effect', id: 'custom-effect-1', paths: ['packs[0].effects[1].id'] },
      { type: 'embeddedImage', id: 'packs[0].background.layers[0].imageUrl', paths: ['packs[0].background.layers[0].imageUrl'] }
    ]);
  });
});

test('creates and validates a closed manifest with builtin, custom and embedded dependencies', async () => {
  await withPage(async page => {
    const result = await page.evaluate(async expectedHash => {
      const packs = [{
        effects: [{ id: 'effect-custom' }],
        backdrop: { customId: 4, customStyleId: 'bcs-1' },
        background: { base: { kind: 'image', customImageId: 9 } }
      }];
      const manifest = await StylePackDependencyClosure.createManifest(packs, async ref => ({
        kind: ref.type === 'effect' ? 'builtin' : 'custom',
        formatVersion: 1,
        contentHash: expectedHash,
        ...(ref.type === 'effect' ? {} : { record: ref.type === 'backdrop' ? { id: ref.id, name: 'synthetic', dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', isMask: false } : ref.type === 'backgroundImage' ? { id: ref.id, type: 'bgImage', data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=' } : { id: ref.id, name: 'synthetic', css: 'background:red' } })
      }));
      return {
        manifest,
        validation: StylePackDependencyClosure.validateManifest(manifest, packs)
      };
    }, hash);
    assert.equal(result.manifest.version, 1);
    assert.equal(result.manifest.dependencies.length, 4);
    assert.deepEqual(result.validation, { valid: true, dependencyCount: 4 });
  });
});

test('rejects missing, duplicate, unreferenced, malformed and identity-mismatched dependencies', async () => {
  await withPage(async page => {
    const errors = await page.evaluate(expectedHash => {
      const packs = [{ effects: [{ id: 'fx-1' }], backdrop: { customStyleId: 'css-1' } }];
      const good = {
        version: 1,
        dependencies: [
          { type: 'effect', id: 'fx-1', kind: 'builtin', formatVersion: 1, contentHash: expectedHash, paths: ['packs[0].effects[0].id'] },
          { type: 'cssBackdrop', id: 'css-1', kind: 'custom', formatVersion: 1, contentHash: expectedHash, paths: ['packs[0].backdrop.customStyleId'], record: { id: 'css-1', css: 'background:red' } }
        ]
      };
      const capture = fn => { try { fn(); return ''; } catch (error) { return error.message; } };
      return {
        missing: capture(() => StylePackDependencyClosure.validateManifest({ version: 1, dependencies: [good.dependencies[0]] }, packs)),
        duplicate: capture(() => StylePackDependencyClosure.validateManifest({ version: 1, dependencies: [...good.dependencies, good.dependencies[1]] }, packs)),
        extra: capture(() => StylePackDependencyClosure.validateManifest({ version: 1, dependencies: [...good.dependencies, { ...good.dependencies[0], id: 'orphan' }] }, packs)),
        badHash: capture(() => StylePackDependencyClosure.validateManifest({ version: 1, dependencies: good.dependencies.map(x => ({ ...x, contentHash: 'bad' })) }, packs)),
        badIdentity: capture(() => StylePackDependencyClosure.validateManifest({ version: 1, dependencies: [good.dependencies[0], { ...good.dependencies[1], record: { id: 'other' } }] }, packs))
      };
    }, hash);
    assert.match(errors.missing, /依赖闭包不完整/);
    assert.match(errors.duplicate, /重复身份/);
    assert.match(errors.extra, /未被引用/);
    assert.match(errors.badHash, /manifest条目无效/);
    assert.match(errors.badIdentity, /记录身份无效/);
  });
});

test('rejects unsupported remote images and malformed references before any persistence is involved', async () => {
  await withPage(async page => {
    const errors = await page.evaluate(() => {
      const capture = fn => { try { fn(); return ''; } catch (error) { return error.message; } };
      return {
        remote: capture(() => StylePackDependencyClosure.extractReferences([{ background: { base: { kind: 'image', imageUrl: 'https://example.invalid/image.png' } } }])),
        missingImage: capture(() => StylePackDependencyClosure.extractReferences([{ background: { base: { kind: 'image', imageUrl: '' } } }])),
        legacyEmbedded: StylePackDependencyClosure.extractReferences([{ background: { type: 'image', imageUrl: 'data:image/jpeg;base64,/9j/' } }]),
        missingEffectId: capture(() => StylePackDependencyClosure.extractReferences([{ effects: [{}] }])),
        badBackdrop: capture(() => StylePackDependencyClosure.extractReferences([{ backdrop: { customId: {} } }]))
      };
    });
    assert.match(errors.remote, /不受支持的图片地址|DataURL格式或MIME类型不受支持/);
    assert.match(errors.missingImage, /缺少本地图片ID或内嵌图片数据/);
    assert.deepEqual(errors.legacyEmbedded, [{
      type: 'embeddedImage',
      id: 'packs[0].background.imageUrl',
      paths: ['packs[0].background.imageUrl']
    }]);
    assert.match(errors.missingEffectId, /依赖ID无效/);
    assert.match(errors.badBackdrop, /依赖ID无效/);
  });
});


test('manifest validates a safe SVG dependency only when the custom backdrop is a mask', async () => {
  await withPage(async page => {
    const result = await page.evaluate(async expectedHash => {
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M0 0L100 100" fill="#fff"/></svg>';
      const dataUrl = 'data:image/svg+xml;utf8,' + encodeURIComponent(svg);
      const packs = [{ backdrop: { customId: 21 } }];
      const manifest = await StylePackDependencyClosure.createManifest(packs, async ref => ({
        kind: 'custom',
        formatVersion: 1,
        contentHash: expectedHash,
        record: { id: 21, name: '安全形状蒙版', dataUrl, isMask: true }
      }));
      const valid = StylePackDependencyClosure.validateManifest(manifest, packs);
      const bad = JSON.parse(JSON.stringify(manifest));
      bad.dependencies[0].record.isMask = false;
      let badError = '';
      try { StylePackDependencyClosure.validateManifest(bad, packs); }
      catch (error) { badError = error.message; }
      return { valid, badError };
    }, hash);
    assert.deepEqual(result.valid, { valid: true, dependencyCount: 1 });
    assert.match(result.badError, /格式或MIME类型不受支持/);
  });
});


test('extracts one pack with a stable global index for bounded-memory export scans', async () => {
  await withPage(async page => {
    const result = await page.evaluate(() => StylePackDependencyClosure.extractPackReferences({
      effects: [{ id: 'fx-one' }],
      background: { type: 'image', imageUrl: 'data:image/jpeg;base64,/9j/' }
    }, 17));
    assert.deepEqual(result, [
      { type: 'effect', id: 'fx-one', paths: ['packs[17].effects[0].id'] },
      { type: 'embeddedImage', id: 'packs[17].background.imageUrl', paths: ['packs[17].background.imageUrl'] }
    ]);
  });
});

test('validates a metadata-only manifest when dependency payloads are stored separately', async () => {
  await withPage(async page => {
    const result = await page.evaluate(() => {
      const references = [
        { type: 'backdrop', id: 4, paths: ['packs[0].backdrop.customId'] },
        { type: 'embeddedImage', id: 'packs[0].background.base.imageUrl', paths: ['packs[0].background.base.imageUrl'] }
      ];
      const manifest = {
        version: 1,
        dependencies: [
          { type: 'backdrop', id: 4, kind: 'custom', formatVersion: 1, contentHash: 'a'.repeat(64), paths: references[0].paths },
          { type: 'embeddedImage', id: 'packs[0].background.base.imageUrl', kind: 'embedded', formatVersion: 1, contentHash: 'b'.repeat(64), paths: references[1].paths }
        ]
      };
      const external = StylePackDependencyClosure.validateManifestAgainstReferences(manifest, references, { externalPayloads: true });
      let strictError = '';
      try { StylePackDependencyClosure.validateManifestAgainstReferences(manifest, references); }
      catch (error) { strictError = error.message; }
      return { external, strictError };
    });
    assert.deepEqual(result.external, { valid: true, dependencyCount: 2 });
    assert.match(result.strictError, /缺少记录载荷|缺少数据载荷/);
  });
});
