import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const root = new URL('../../', import.meta.url);
const readProjectFile = path => readFile(new URL(path, root), 'utf8');

test('portable backdrop JSON round-trips full payloads idempotently; edits and tampering fail closed', { timeout: 60000 }, async () => {
  const [dbSource, projectSource, workshopSource, librarySource, portableSource, nativeExportSource] = await Promise.all([
    readProjectFile('js/db.js'),
    readProjectFile('js/projects.js'),
    readProjectFile('js/backdrop-workshop.js'),
    readProjectFile('js/backdrop-library.js'),
    readProjectFile('js/backdrop-portable-json.js'),
    readProjectFile('js/native-export-bundle.js')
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
    await page.addScriptTag({ content: projectSource });
    await page.evaluate(() => { window.ProjectDB = ProjectDB; });
    await page.addScriptTag({ content: workshopSource });
    await page.evaluate(async () => {
      await window.CustomBackdropWorkshop.load();
      window.__backdropWorkshopReady = Promise.resolve(true);
    });
    await page.addScriptTag({ content: librarySource });
    await page.addScriptTag({ content: portableSource });

    const original = await page.evaluate(async () => {
      const imageData = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/S7sAAAAASUVORK5CYII=';
      const imageId = await window.BackdropDB.addBackdrop('可移植图片底衬', imageData, false);
      const maskId = await window.BackdropDB.addBackdrop('可移植透明蒙版', imageData, true);
      const svgData = 'data:image/svg+xml;utf8,' + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 10 10">' +
        '<defs><path id="local-shape" d="M0 0h10v10H0z"/></defs>' +
        '<use href="#local-shape" fill="#fff"/></svg>'
      );
      const svgId = await window.BackdropDB.addBackdrop('可移植 SVG 形状蒙版', svgData, true);
      const archivedImageId = await window.BackdropDB.addBackdrop('可移植历史图片底衬', imageData, false);
      const imageDb = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_backdrops_db');
        request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = imageDb.transaction('backdrops', 'readwrite');
        const store = tx.objectStore('backdrops'), request = store.get(archivedImageId);
        request.onsuccess = () => { const row = request.result; row.backupArchived = true; store.put(row); };
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
      });
      imageDb.close();
      const cssId = 'bcs-portable-source-0001';
      await window.CustomBackdropStyleDB.put({
        id: cssId, name: '可移植 CSS 底衬',
        css: 'background-color: rgb(12, 34, 56); border-radius: 9px;',
        before: 'content:""; opacity:0.5;', after: '',
        createdAt: 1700000000000, updatedAt: 1700000001000, revision: 3
      });
      await window.CustomBackdropStyleDB.put({
        id: 'bcs-portable-archived-0001', name: '可移植历史 CSS 底衬',
        css: 'background-color: rgb(70, 80, 90);', before: '', after: '',
        createdAt: 1690000000000, revision: 2, backupArchived: true
      });
      await window.CustomBackdropWorkshop.load();
      return { imageId, maskId, svgId, cssId, archivedImageId };
    });

    const downloadPromise = page.waitForEvent('download');
    // Keep a failed export from becoming a secondary unhandled page-close rejection.
    downloadPromise.catch(() => {});
    const exportResult = await page.evaluate(() => window.BackdropPortableJson.exportJson());
    assert.deepEqual(exportResult, { count: 6, images: 4, css: 2 });
    const download = await downloadPromise;
    const downloadPath = await download.path();
    assert.ok(downloadPath, 'export must produce a real JSON download');
    const { readFile: readDownloadedFile } = await import('node:fs/promises');
    const archiveText = await readDownloadedFile(downloadPath, 'utf8');
    const oversizedArchiveStopsBeforeDecode = await page.evaluate(async text => {
      const originalEncode = TextEncoder.prototype.encode;
      const originalDecode = Image.prototype.decode;
      let decodeCalls = 0;
      TextEncoder.prototype.encode = function (value) {
        if (typeof value === 'string' && value.includes('data:image/png;base64,')) {
          return { byteLength: 256 * 1024 * 1024 + 1 };
        }
        return originalEncode.call(this, value);
      };
      Image.prototype.decode = function (...args) {
        decodeCalls++;
        return originalDecode.apply(this, args);
      };
      try {
        await window.BackdropPortableJson.importJson(text);
        return { rejected: false, decodeCalls };
      } catch (error) {
        return { rejected: /总载荷大小限制/.test(error.message), decodeCalls };
      } finally {
        TextEncoder.prototype.encode = originalEncode;
        Image.prototype.decode = originalDecode;
      }
    }, archiveText);
    assert.deepEqual(oversizedArchiveStopsBeforeDecode, { rejected: true, decodeCalls: 0 },
      'aggregate payload limits must reject before any image decode or pixel-buffer allocation');

    const archive = JSON.parse(archiveText);
    assert.equal(archive.format, 'douyin-custom-backdrops-portable');
    assert.equal(archive.category, 'backdrops');
    assert.deepEqual(archive.manifest, { images: 4, css: 2 });
    assert.ok(archive.payload.css.every(item => item.format === 'douyin-custom-backdrop' && item.version === 1),
      'legacy CSS database rows must be normalized to the portable schema during export');
    assert.match(archive.sha256, /^[a-f0-9]{64}$/);
    assert.ok(archive.payload.images.every(item => /^[a-f0-9]{64}$/.test(item.integritySha256)));
    assert.ok(archive.payload.css.every(item => /^[a-f0-9]{64}$/.test(item.integritySha256)));

    const unknownImageFieldRejected = await page.evaluate(async originalText => {
      const archive = JSON.parse(originalText);
      const canonical = value => {
        if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
        if (value && typeof value === 'object') return '{' + Object.keys(value).sort()
          .map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
        return JSON.stringify(value);
      };
      const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest(
        'SHA-256', new TextEncoder().encode(canonical(value))
      )), byte => byte.toString(16).padStart(2, '0')).join('');
      archive.payload.images[0].untrustedMetadata = { injected: true };
      const item = { ...archive.payload.images[0] }; delete item.integritySha256;
      archive.payload.images[0].integritySha256 = await digest(item);
      archive.sha256 = await digest({
        format: archive.format, version: archive.version, category: archive.category,
        count: archive.count, manifest: archive.manifest,
        imageDigests: archive.payload.images.map(value => value.integritySha256),
        cssDigests: archive.payload.css.map(value => value.integritySha256)
      });
      try { await window.BackdropPortableJson.importJson(JSON.stringify(archive)); return false; }
      catch (error) { return /不支持的字段：untrustedMetadata/.test(error.message); }
    }, archiveText);
    assert.equal(unknownImageFieldRejected, true,
      'a correctly re-hashed archive must not inject arbitrary image metadata into IndexedDB');

    const unknownCssFieldRejected = await page.evaluate(async originalText => {
      const archive = JSON.parse(originalText);
      const canonical = value => {
        if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
        if (value && typeof value === 'object') return '{' + Object.keys(value).sort()
          .map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
        return JSON.stringify(value);
      };
      const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest(
        'SHA-256', new TextEncoder().encode(canonical(value))
      )), byte => byte.toString(16).padStart(2, '0')).join('');
      archive.payload.css[0].untrustedMetadata = { injected: true };
      const item = { ...archive.payload.css[0] }; delete item.integritySha256;
      archive.payload.css[0].integritySha256 = await digest(item);
      archive.sha256 = await digest({
        format: archive.format, version: archive.version, category: archive.category,
        count: archive.count, manifest: archive.manifest,
        imageDigests: archive.payload.images.map(value => value.integritySha256),
        cssDigests: archive.payload.css.map(value => value.integritySha256)
      });
      try { await window.BackdropPortableJson.importJson(JSON.stringify(archive)); return false; }
      catch (error) { return /不支持的字段：untrustedMetadata/.test(error.message); }
    }, archiveText);
    assert.equal(unknownCssFieldRejected, true,
      'a correctly re-hashed archive must not inject arbitrary CSS metadata into IndexedDB');

    const unknownEnvelopeFieldRejected = await page.evaluate(async originalText => {
      const archive = JSON.parse(originalText);
      archive.untrustedEnvelopeField = true;
      try { await window.BackdropPortableJson.importJson(JSON.stringify(archive)); return false; }
      catch (error) { return /归档格式、类别或清单无效/.test(error.message); }
    }, archiveText);
    assert.equal(unknownEnvelopeFieldRejected, true,
      'unknown envelope fields must not be silently ignored');

    const unknownPayloadFieldRejected = await page.evaluate(async originalText => {
      const archive = JSON.parse(originalText);
      archive.payload.untrustedPayloadField = true;
      try { await window.BackdropPortableJson.importJson(JSON.stringify(archive)); return false; }
      catch (error) { return /归档格式、类别或清单无效/.test(error.message); }
    }, archiveText);
    assert.equal(unknownPayloadFieldRejected, true,
      'unknown payload container fields must be rejected before import');

    const firstImport = await page.evaluate(text => window.BackdropPortableJson.importJson(text), archiveText);
    const beforeSecondImport = await page.evaluate(async () => ({
      images: (await window.BackdropDB.getAllBackdrops()).length,
      css: window.CustomBackdropWorkshop.getAll().length
    }));
    const secondImport = await page.evaluate(text => window.BackdropPortableJson.importJson(text), archiveText);
    const afterSecondImport = await page.evaluate(async () => ({
      images: (await window.BackdropDB.getAllBackdrops()).length,
      css: window.CustomBackdropWorkshop.getAll().length
    }));
    assert.deepEqual(afterSecondImport, beforeSecondImport,
      're-importing the same archive must not create duplicate image or CSS records');
    assert.equal(firstImport.images, 4);
    assert.equal(firstImport.css, 2);
    assert.equal(firstImport.count, 6);
    assert.equal(Object.keys(firstImport.idMap).length, 6, 'every portable asset must map to a local runtime ID');
    assert.equal(secondImport.images, 4);
    assert.equal(secondImport.css, 2);
    assert.equal(secondImport.count, 6);
    assert.deepEqual(firstImport.idMap, secondImport.idMap,
      're-importing the same archive must resolve to the same local runtime IDs');

    const state = await page.evaluate(async () => {
      const images = await window.BackdropDB.getAllBackdrops();
      const css = window.CustomBackdropWorkshop.getAll();
      return {
        images: images.filter(item => item.name === '可移植图片底衬' || item.name === '可移植透明蒙版' || item.name === '可移植 SVG 形状蒙版'),
        css: css.filter(item => item.name === '可移植 CSS 底衬')
      };
    });
    assert.equal(state.images.length, 6, 'three source image/shape records plus one import must coexist');
    assert.equal(state.css.length, 2, 'source CSS plus one import must coexist');
    const archivedRows = await page.evaluate(async () => {
      const imageDb = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_backdrops_db');
        request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
      });
      const images = await new Promise((resolve, reject) => {
        const request = imageDb.transaction('backdrops', 'readonly').objectStore('backdrops').getAll();
        request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
      });
      imageDb.close();
      const css = window.CustomBackdropWorkshop.getAll();
      return {
        images: images.filter(item => item.name === '可移植历史图片底衬'),
        css: css.filter(item => item.name === '可移植历史 CSS 底衬')
      };
    });
    assert.equal(archivedRows.images.length, 2, 'archived image records must be included once and reused on repeat import');
    assert.ok(archivedRows.images.every(item => item.backupArchived === true),
      'portable import must preserve archived image visibility state');
    assert.equal(archivedRows.css.length, 2, 'archived CSS records must be included once and reused on repeat import');
    assert.ok(archivedRows.css.every(item => item.backupArchived === true),
      'portable import must preserve archived CSS visibility state');
    assert.equal(new Set(state.images.map(item => item.id)).size, 6, 'source and one import must retain distinct IndexedDB keys');
    assert.equal(new Set(state.css.map(item => item.id)).size, 2, 'the imported CSS item must receive one local ID');
    for (const name of ['可移植图片底衬', '可移植透明蒙版', '可移植 SVG 形状蒙版']) {
      assert.deepEqual(state.images.filter(item => item.name === name).map(item => item.version).sort((a, b) => a - b),
        [1, 2], name + ' must preserve the original and imported versions without duplicate versions');
    }
    assert.ok(state.images.filter(item => item.isMask).length >= 4, 'transparent-mask and SVG-shape metadata must survive import and reuse');
    assert.ok(state.images.some(item => item.dataUrl.startsWith('data:image/svg+xml;utf8,')), 'SVG shape payload must remain portable');
    assert.ok(state.images.filter(item => item.name !== '可移植 SVG 形状蒙版').every(item => item.dataUrl === 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/S7sAAAAASUVORK5CYII='));

    const editedImportRejected = await page.evaluate(async ({ archiveText, idMap }) => {
      const id = Number(idMap['image-000001'].slice('image:'.length));
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_backdrops_db');
        request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
      });
      const row = await new Promise((resolve, reject) => {
        const request = db.transaction('backdrops', 'readonly').objectStore('backdrops').get(id);
        request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
      });
      const originalName = row.name;
      row.name = originalName + '（用户编辑）';
      await new Promise((resolve, reject) => {
        const tx = db.transaction('backdrops', 'readwrite');
        tx.objectStore('backdrops').put(row);
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
      });
      let rejected = false;
      try { await window.BackdropPortableJson.importJson(archiveText); }
      catch (error) { rejected = /内容发生变化/.test(error.message); }
      row.name = originalName;
      await new Promise((resolve, reject) => {
        const tx = db.transaction('backdrops', 'readwrite');
        tx.objectStore('backdrops').put(row);
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
      });
      db.close();
      return rejected;
    }, { archiveText, idMap: firstImport.idMap });
    assert.equal(editedImportRejected, true,
      'a same-archive import must fail closed rather than overwrite or reuse a user-edited imported item');
    const beforeTamper = { images: state.images.length, css: state.css.length };
    archive.payload.images[0].dataUrl = archive.payload.images[0].dataUrl.replace('AAAA', 'BBBB');
    await assert.rejects(
      page.evaluate(text => window.BackdropPortableJson.importJson(text), JSON.stringify(archive)),
      /SHA-256/
    );
    const afterTamper = await page.evaluate(async () => ({
      images: (await window.BackdropDB.getAllBackdrops()).filter(item => ['可移植图片底衬', '可移植透明蒙版', '可移植 SVG 形状蒙版'].includes(item.name)).length,
      css: window.CustomBackdropWorkshop.getAll().filter(item => item.name === '可移植 CSS 底衬').length
    }));
    assert.deepEqual(afterTamper, beforeTamper, 'tampered archive must not partially change either library');

    const invalidImageRejected = await page.evaluate(async originalText => {
      const archive = JSON.parse(originalText);
      const canonical = value => {
        if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
        if (value && typeof value === 'object') return '{' + Object.keys(value).sort()
          .map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
        return JSON.stringify(value);
      };
      const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest(
        'SHA-256', new TextEncoder().encode(canonical(value))
      )), byte => byte.toString(16).padStart(2, '0')).join('');
      archive.payload.images[0].dataUrl = 'data:image/png;base64,AAAA';
      const item = { ...archive.payload.images[0] };
      delete item.integritySha256;
      archive.payload.images[0].integritySha256 = await digest(item);
      archive.sha256 = await digest({
        format: archive.format, version: archive.version, category: archive.category,
        count: archive.count, manifest: archive.manifest,
        imageDigests: archive.payload.images.map(value => value.integritySha256),
        cssDigests: archive.payload.css.map(value => value.integritySha256)
      });
      try {
        await window.BackdropPortableJson.importJson(JSON.stringify(archive));
        return false;
      } catch (error) {
        return /无法解码/.test(error.message);
      }
    }, archiveText);
    assert.equal(invalidImageRejected, true,
      'a correctly re-hashed archive containing undecodable image bytes must be rejected before writes');
    const afterInvalidImage = await page.evaluate(async () => ({
      images: (await window.BackdropDB.getAllBackdrops()).filter(item =>
        ['可移植图片底衬', '可移植透明蒙版', '可移植 SVG 形状蒙版'].includes(item.name)).length,
      css: window.CustomBackdropWorkshop.getAll().filter(item => item.name === '可移植 CSS 底衬').length
    }));
    assert.deepEqual(afterInvalidImage, beforeTamper,
      'invalid decoded image payload must not pollute either backdrop library');

    const crossTypedIdRejected = await page.evaluate(async originalText => {
      const archive = JSON.parse(originalText);
      const canonical = value => {
        if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
        if (value && typeof value === 'object') return '{' + Object.keys(value).sort()
          .map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
        return JSON.stringify(value);
      };
      const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest(
        'SHA-256', new TextEncoder().encode(canonical(value))
      )), byte => byte.toString(16).padStart(2, '0')).join('');
      archive.payload.css[0].portableId = 'image-000001';
      const cssItem = { ...archive.payload.css[0] }; delete cssItem.integritySha256;
      archive.payload.css[0].integritySha256 = await digest(cssItem);
      archive.sha256 = await digest({
        format: archive.format, version: archive.version, category: archive.category,
        count: archive.count, manifest: archive.manifest,
        imageDigests: archive.payload.images.map(value => value.integritySha256),
        cssDigests: archive.payload.css.map(value => value.integritySha256)
      });
      try { await window.BackdropPortableJson.importJson(JSON.stringify(archive)); return false; }
      catch (error) { return /可移植标识/.test(error.message); }
    }, archiveText);
    assert.equal(crossTypedIdRejected, true,
      'a validly re-hashed CSS item must not impersonate an image portable ID');

    const malformedAssetsRejected = await page.evaluate(async originalText => {
      const canonical = value => {
        if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
        if (value && typeof value === 'object') return '{' + Object.keys(value).sort()
          .map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
        return JSON.stringify(value);
      };
      const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest(
        'SHA-256', new TextEncoder().encode(canonical(value))
      )), byte => byte.toString(16).padStart(2, '0')).join('');
      const rehash = async archive => {
        for (const list of [archive.payload.images, archive.payload.css]) {
          for (const item of list) {
            const copy = { ...item }; delete copy.integritySha256;
            item.integritySha256 = await digest(copy);
          }
        }
        archive.sha256 = await digest({
          format: archive.format, version: archive.version, category: archive.category,
          count: archive.count, manifest: archive.manifest,
          imageDigests: archive.payload.images.map(item => item.integritySha256),
          cssDigests: archive.payload.css.map(item => item.integritySha256)
        });
        return JSON.stringify(archive);
      };
      const duplicate = JSON.parse(originalText);
      duplicate.payload.images[1].portableId = duplicate.payload.images[0].portableId;
      const duplicateRejected = await window.BackdropPortableJson.importJson(await rehash(duplicate))
        .then(() => false, error => /重复的可移植素材标识/.test(error.message));
      const externalSvg = JSON.parse(originalText);
      externalSvg.payload.images[2].dataUrl = 'data:image/svg+xml;utf8,' + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(https://example.invalid/remote.png)"/></svg>'
      );
      const externalSvgRejected = await window.BackdropPortableJson.importJson(await rehash(externalSvg))
        .then(() => false, error => /外部资源或脚本引用/.test(error.message));
      const externalUseSvg = JSON.parse(originalText);
      externalUseSvg.payload.images[2].dataUrl = 'data:image/svg+xml;utf8,' + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg"><use href="https://example.invalid/remote.svg#shape"/></svg>'
      );
      const externalUseSvgRejected = await window.BackdropPortableJson.importJson(await rehash(externalUseSvg))
        .then(() => false, error => /外部资源或(?:脚本|无效内部)引用/.test(error.message));
      const rootAttributeSvg = JSON.parse(originalText);
      rootAttributeSvg.payload.images[2].dataUrl = 'data:image/svg+xml;utf8,' + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="1" height="1"/></svg>'
      );
      const rootAttributeSvgRejected = await window.BackdropPortableJson.importJson(await rehash(rootAttributeSvg))
        .then(() => false, error => /外部资源或脚本引用/.test(error.message));
      const missingLocalSvg = JSON.parse(originalText);
      missingLocalSvg.payload.images[2].dataUrl = 'data:image/svg+xml;utf8,' + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg"><use href="#missing-shape"/></svg>'
      );
      const missingLocalSvgRejected = await window.BackdropPortableJson.importJson(await rehash(missingLocalSvg))
        .then(() => false, error => /外部资源或无效内部引用/.test(error.message));
      const unsafeCss = JSON.parse(originalText);
      unsafeCss.payload.css[0].css = 'background-image: url(https://example.invalid/remote.png);';
      const unsafeCssRejected = await window.BackdropPortableJson.importJson(await rehash(unsafeCss))
        .then(() => false, error => /不允许的 CSS 语法|不允许的 CSS 属性值/.test(error.message));
      const invalidImageVersion = JSON.parse(originalText);
      invalidImageVersion.payload.images[0].version = '1';
      const invalidImageVersionRejected = await window.BackdropPortableJson.importJson(await rehash(invalidImageVersion))
        .then(() => false, error => /字段类型或取值无效/.test(error.message));
      const invalidCssPseudo = JSON.parse(originalText);
      invalidCssPseudo.payload.css[0].before = { content: '"bad"' };
      const invalidCssPseudoRejected = await window.BackdropPortableJson.importJson(await rehash(invalidCssPseudo))
        .then(() => false, error => /字段类型或取值无效/.test(error.message));
      const invalidBase64 = JSON.parse(originalText);
      invalidBase64.payload.images[0].dataUrl = 'data:image/png;base64,%%%';
      const invalidBase64Rejected = await window.BackdropPortableJson.importJson(await rehash(invalidBase64))
        .then(() => false, error => /图片\/蒙版底衬数据无效/.test(error.message));
      return { duplicateRejected, externalSvgRejected, externalUseSvgRejected, rootAttributeSvgRejected,
        missingLocalSvgRejected, unsafeCssRejected, invalidImageVersionRejected, invalidCssPseudoRejected,
        invalidBase64Rejected };
    }, archiveText);
    assert.deepEqual(malformedAssetsRejected, {
      duplicateRejected: true, externalSvgRejected: true, externalUseSvgRejected: true, rootAttributeSvgRejected: true,
      missingLocalSvgRejected: true, unsafeCssRejected: true, invalidImageVersionRejected: true,
      invalidCssPseudoRejected: true, invalidBase64Rejected: true
    }, 'duplicate IDs, SVG external resources, unsafe CSS, malformed Base64 and metadata types must fail before import writes');

    const quotaFailure = await page.evaluate(async text => {
      const originalSetItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key === 'douyin_backdrop_portable_import_v1') {
          throw new DOMException('simulated storage quota exceeded', 'QuotaExceededError');
        }
        return originalSetItem.call(this, key, value);
      };
      try {
        await window.BackdropPortableJson.importJson(text);
        return false;
      } catch (error) {
        return /保护记录/.test(error.message);
      } finally {
        Storage.prototype.setItem = originalSetItem;
      }
    }, archiveText);
    assert.equal(quotaFailure, true, 'localStorage quota failure must stop before either IndexedDB library is modified');
    const afterQuotaFailure = await page.evaluate(async () => ({
      images: (await window.BackdropDB.getAllBackdrops()).filter(item =>
        ['可移植图片底衬', '可移植透明蒙版', '可移植 SVG 形状蒙版'].includes(item.name)).length,
      css: window.CustomBackdropWorkshop.getAll().filter(item => item.name === '可移植 CSS 底衬').length
    }));
    assert.deepEqual(afterQuotaFailure, beforeTamper, 'quota failure must leave both libraries unchanged');

    const freshArchiveText = await page.evaluate(async originalText => {
      const archive = JSON.parse(originalText);
      const canonical = value => {
        if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
        if (value && typeof value === 'object') return '{' + Object.keys(value).sort()
          .map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
        return JSON.stringify(value);
      };
      const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest(
        'SHA-256', new TextEncoder().encode(canonical(value))
      )), byte => byte.toString(16).padStart(2, '0')).join('');
      archive.payload.images[0].name += '（新归档）';
      const image = { ...archive.payload.images[0] }; delete image.integritySha256;
      archive.payload.images[0].integritySha256 = await digest(image);
      archive.sha256 = await digest({
        format: archive.format, version: archive.version, category: archive.category,
        count: archive.count, manifest: archive.manifest,
        imageDigests: archive.payload.images.map(item => item.integritySha256),
        cssDigests: archive.payload.css.map(item => item.integritySha256)
      });
      return JSON.stringify(archive);
    }, archiveText);
    const indexedDbWriteRollback = await page.evaluate(async text => {
      const originalAdd = IDBObjectStore.prototype.add;
      IDBObjectStore.prototype.add = function (value, key) {
        if (this.name === 'styles') throw new DOMException('simulated CSS IndexedDB write failure', 'QuotaExceededError');
        return originalAdd.call(this, value, key);
      };
      try {
        await window.BackdropPortableJson.importJson(text);
        return { failed: false, message: '' };
      } catch (error) {
        return { failed: true, message: error.message };
      } finally {
        IDBObjectStore.prototype.add = originalAdd;
      }
    }, freshArchiveText);
    assert.equal(indexedDbWriteRollback.failed, true, 'CSS IndexedDB failure after image commit must reject the import');
    const afterIndexedDbFailure = await page.evaluate(async () => ({
      images: (await window.BackdropDB.getAllBackdrops()).filter(item =>
        ['可移植图片底衬', '可移植透明蒙版', '可移植 SVG 形状蒙版'].includes(item.name)).length,
      css: window.CustomBackdropWorkshop.getAll().filter(item => item.name === '可移植 CSS 底衬').length,
      journal: localStorage.getItem('douyin_backdrop_portable_import_v1')
    }));
    assert.deepEqual(afterIndexedDbFailure, { ...beforeTamper, journal: null },
      'failed second-store write must roll back the already committed image-store rows and clear the journal');

    const transactionAbortRollback = await page.evaluate(async text => {
      const originalTransaction = IDBDatabase.prototype.transaction;
      let cssAbortInjected = false;
      IDBDatabase.prototype.transaction = function (storeNames, mode, options) {
        const tx = originalTransaction.call(this, storeNames, mode, options);
        if (!cssAbortInjected && this.name === 'douyin_custom_backdrop_styles_db' && mode === 'readwrite') {
          cssAbortInjected = true;
          queueMicrotask(() => { try { tx.abort(); } catch (_) {} });
        }
        return tx;
      };
      try {
        await window.BackdropPortableJson.importJson(text);
        return { rejected: false, cssAbortInjected };
      } catch (error) {
        return { rejected: true, cssAbortInjected, message: error.message };
      } finally {
        IDBDatabase.prototype.transaction = originalTransaction;
      }
    }, freshArchiveText);
    assert.equal(transactionAbortRollback.rejected, true,
      'an actual CSS IndexedDB transaction abort after image-store commit must reject import');
    assert.equal(transactionAbortRollback.cssAbortInjected, true,
      'the fault injector must abort the real CSS database readwrite transaction');
    const afterTransactionAbort = await page.evaluate(async () => ({
      images: (await window.BackdropDB.getAllBackdrops()).filter(item =>
        ['可移植图片底衬', '可移植透明蒙版', '可移植 SVG 形状蒙版', '可移植图片底衬（新归档）'].includes(item.name)).length,
      css: window.CustomBackdropWorkshop.getAll().filter(item => item.name === '可移植 CSS 底衬').length,
      journal: localStorage.getItem('douyin_backdrop_portable_import_v1')
    }));
    assert.deepEqual(afterTransactionAbort, { ...beforeTamper, journal: null },
      'an aborted CSS transaction must remove already committed image rows and clear the import journal');
    assert.notEqual(original.imageId, state.images.find(item => item.id !== original.imageId)?.id);
    assert.equal(Math.max(...state.css.map(item => item.revision)), 4,
      'the first import advances the CSS revision once; an identical repeat import must not advance it again');

    const importedReferences = await page.evaluate(async ids => {
      const imageRows = await window.BackdropDB.getAllBackdrops();
      const cssRows = window.CustomBackdropWorkshop.getAll();
      const image = imageRows.find(item => item.name === '可移植图片底衬' && item.id !== ids.imageId);
      const css = cssRows.find(item => item.name === '可移植 CSS 底衬' && item.id !== ids.cssId);
      const imageResolved = await window.BackdropLibrary.getBackdropById('image:' + image.id);
      const cssResolved = await window.BackdropLibrary.getBackdropById('css:' + css.id);
      const svgRow = imageRows.find(item => item.name === '可移植 SVG 形状蒙版' && item.id !== ids.svgId);
      const svgResolved = await window.BackdropLibrary.getBackdropById('image:' + svgRow.id);
      const svgImage = document.createElement('img'); svgImage.src = svgResolved.dataUrl; await svgImage.decode();
      const img = document.createElement('img'); img.src = imageResolved.dataUrl; await img.decode();
      const cssProbe = document.createElement('div'); cssProbe.style.cssText = cssResolved.css;
      document.body.appendChild(cssProbe);
      const cssColor = getComputedStyle(cssProbe).backgroundColor; cssProbe.remove();
      const imageLayer = { type: 'text' }, cssLayer = { type: 'text' };
      await window.BackdropLibrary.applyBackdropToLayer(imageLayer, 'image:' + image.id);
      await window.BackdropLibrary.applyBackdropToLayer(cssLayer, 'css:' + css.id);
      const project = {
        id: 'portable-backdrop-roundtrip-project', name: '可移植底衬重开验证',
        createdAt: Date.now(), updatedAt: Date.now(),
        data: { pages: [{ id: 'page-1', layers: [
          { id: 'image-layer', type: 'text', content: '导入图片', backdrop: imageLayer.backdrop },
          { id: 'css-layer', type: 'text', content: '导入 CSS', backdrop: cssLayer.backdrop }
        ] }] }
      };
      await window.ProjectDB.put(project);
      const reopened = await window.ProjectDB.get(project.id);
      return {
        imageId: image.id, cssId: css.id,
        imageDecoded: img.naturalWidth === 1 && img.naturalHeight === 1,
        svgDecoded: svgImage.naturalWidth === 10 && svgImage.naturalHeight === 10,
        cssColor, imageRef: reopened.data.pages[0].layers[0].backdrop.customId,
        cssRef: reopened.data.pages[0].layers[1].backdrop.customStyleId
      };
    }, original);
    assert.equal(importedReferences.imageDecoded, true, 'imported image must be preview-decodable');
    assert.equal(importedReferences.svgDecoded, true, 'imported SVG shape/mask must remain preview-decodable');
    assert.equal(importedReferences.cssColor, 'rgb(12, 34, 56)', 'imported CSS must render its original appearance');
    assert.equal(importedReferences.imageRef, importedReferences.imageId, 'project must save the new image runtime ID');
    assert.equal(importedReferences.cssRef, importedReferences.cssId, 'project must save the new CSS runtime ID');

    await page.reload();
    await page.addScriptTag({ content: dbSource });
    await page.addScriptTag({ content: projectSource });
    await page.evaluate(() => { window.ProjectDB = ProjectDB; });
    await page.addScriptTag({ content: workshopSource });
    await page.evaluate(async () => {
      await window.CustomBackdropWorkshop.load();
      window.__backdropWorkshopReady = Promise.resolve(true);
    });
    await page.addScriptTag({ content: librarySource });
    await page.addScriptTag({ content: portableSource });
    const reopenedProject = await page.evaluate(async projectId => {
      const project = await window.ProjectDB.get(projectId);
      const imageLayer = project.data.pages[0].layers[0];
      const cssLayer = project.data.pages[0].layers[1];
      const image = await window.BackdropLibrary.getBackdropById('image:' + imageLayer.backdrop.customId);
      const css = await window.BackdropLibrary.getBackdropById('css:' + cssLayer.backdrop.customStyleId);
      const img = document.createElement('img'); img.src = image.dataUrl; await img.decode();
      const probe = document.createElement('div'); probe.style.cssText = css.css; document.body.appendChild(probe);
      const result = {
        imageDecoded: img.naturalWidth === 1 && img.naturalHeight === 1,
        cssColor: getComputedStyle(probe).backgroundColor,
        imageRef: imageLayer.backdrop.customId,
        cssRef: cssLayer.backdrop.customStyleId
      };
      probe.remove(); return result;
    }, 'portable-backdrop-roundtrip-project');
    assert.equal(reopenedProject.imageDecoded, true, 'saved project must resolve imported image after a full page reload');
    assert.equal(reopenedProject.cssColor, 'rgb(12, 34, 56)', 'saved project must resolve imported CSS after a full page reload');
    assert.equal(reopenedProject.imageRef, importedReferences.imageId);
    assert.equal(reopenedProject.cssRef, importedReferences.cssId);

    await page.addScriptTag({ content: nativeExportSource });
    const exportBundle = await page.evaluate(async projectId => {
      const project = await window.ProjectDB.get(projectId);
      window.state = { pages: project.data.pages, background: {} };
      return window.buildNativeExportBundle();
    }, 'portable-backdrop-roundtrip-project');
    assert.equal(exportBundle.missing.length, 0, 'formal export bundle must resolve every imported backdrop reference');
    assert.equal(exportBundle.backdrops.length, 1, 'formal export bundle must include the imported image backdrop payload');
    assert.equal(exportBundle.backdrops[0].customId, importedReferences.imageId);
    assert.equal(exportBundle.backdrops[0].dataUrl, 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/S7sAAAAASUVORK5CYII=');
    assert.equal(exportBundle.customBackdropStyles.length, 1, 'formal export bundle must include the imported CSS backdrop');
    assert.equal(exportBundle.customBackdropStyles[0].id, importedReferences.cssId);
    assert.ok(exportBundle.customBackdropStyles[0].before.includes('content'),
      'formal export bundle must retain CSS pseudo-element declarations');

    // Simulate a page interruption after one or both IndexedDB writes, before commit confirmation.
    const interrupted = await page.evaluate(async () => {
      const imageData = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/S7sAAAAASUVORK5CYII=';
      const imageId = await window.BackdropDB.addBackdrop('待恢复的半成品图片', imageData, false);
      const cssId = 'bcs-portable-interrupted-0001';
      await window.CustomBackdropStyleDB.put({
        id: cssId, name: '待恢复的半成品 CSS',
        css: 'background-color: rgb(1, 2, 3);', before: '', after: '',
        createdAt: Date.now(), revision: 1
      });
      const imageDb = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_backdrops_db');
        request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
      });
      const cssDb = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_custom_backdrop_styles_db');
        request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
      });
      const importId = '123e4567-e89b-42d3-a456-426614174000';
      const canonical = value => {
        if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
        if (value && typeof value === 'object') return '{' + Object.keys(value).sort()
          .map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
        return JSON.stringify(value);
      };
      const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest(
        'SHA-256', new TextEncoder().encode(canonical(value))
      )), byte => byte.toString(16).padStart(2, '0')).join('');
      const ownedValue = row => {
        const copy = { ...row };
        delete copy.id; delete copy.portableArchiveSha256; delete copy.portableItemSha256;
        delete copy.portableImportId; delete copy.integritySha256;
        return copy;
      };
      const imageRow = await new Promise((resolve, reject) => {
        const tx = imageDb.transaction('backdrops', 'readonly'), req = tx.objectStore('backdrops').get(imageId);
        req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
      });
      imageRow.portableId = 'image-000001';
      imageRow.portableArchiveSha256 = 'a'.repeat(64);
      imageRow.portableImportId = importId;
      imageRow.portableItemSha256 = await digest(ownedValue(imageRow));
      await new Promise((resolve, reject) => {
        const tx = imageDb.transaction('backdrops', 'readwrite');
        tx.objectStore('backdrops').put(imageRow);
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
      });
      const cssRow = await new Promise((resolve, reject) => {
        const tx = cssDb.transaction('styles', 'readonly'), req = tx.objectStore('styles').get(cssId);
        req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
      });
      cssRow.portableId = 'css-000001';
      cssRow.portableArchiveSha256 = 'a'.repeat(64);
      cssRow.portableImportId = importId;
      cssRow.portableItemSha256 = await digest(ownedValue(cssRow));
      await new Promise((resolve, reject) => {
        const tx = cssDb.transaction('styles', 'readwrite');
        tx.objectStore('styles').put(cssRow);
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
      });
      imageDb.close(); cssDb.close();
      localStorage.setItem('douyin_backdrop_portable_import_v1', JSON.stringify({
        version: 1, id: importId, phase: 'applying'
      }));
      return { imageId, cssId, imageItemSha256: imageRow.portableItemSha256 };
    });
    const writesBlockedDuringRecovery = await page.evaluate(async () => {
      const image = await window.BackdropDB.addBackdrop('恢复期间不应写入的图片', 'data:image/png;base64,AAAA', false)
        .then(() => false, error => /导入或恢复尚未完成/.test(error.message));
      const css = await window.CustomBackdropStyleDB.put({
        id: 'bcs-recovery-blocked-0001', name: '恢复期间不应写入的 CSS',
        css: 'background-color: rgb(9, 9, 9);', before: '', after: '', createdAt: Date.now()
      }).then(() => false, error => /导入或恢复尚未完成/.test(error.message));
      return { image, css };
    });
    assert.deepEqual(writesBlockedDuringRecovery, { image: true, css: true },
      'ordinary image and CSS writes must be blocked while the cross-database import journal is unresolved');
    const tamperedRecoveryRejected = await page.evaluate(async ids => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_backdrops_db');
        request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('backdrops', 'readwrite');
        const store = tx.objectStore('backdrops'), req = store.get(ids.imageId);
        req.onsuccess = () => { const row = req.result; row.portableItemSha256 = '0'.repeat(64); store.put(row); };
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
      });
      db.close();
      const rejected = await window.BackdropPortableJson.exportJson()
        .then(() => false, error => /完整性校验失败/.test(error.message));
      const stillPresent = await window.BackdropDB.getBackdropById(ids.imageId);
      const journalRetained = localStorage.getItem('douyin_backdrop_portable_import_v1') !== null;
      const restoreDb = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_backdrops_db');
        request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = restoreDb.transaction('backdrops', 'readwrite');
        const store = tx.objectStore('backdrops'), req = store.get(ids.imageId);
        req.onsuccess = () => { const row = req.result; row.portableItemSha256 = ids.imageItemSha256; store.put(row); };
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
      });
      restoreDb.close();
      return { rejected, stillPresent: !!stillPresent, journalRetained };
    }, interrupted);
    assert.deepEqual(tamperedRecoveryRejected, { rejected: true, stillPresent: true, journalRetained: true },
      'a tampered ownership digest must never authorize cleanup of an imported row');
    const recoveryDownload = page.waitForEvent('download');
    await page.evaluate(() => window.BackdropPortableJson.exportJson());
    await recoveryDownload;
    const recovered = await page.evaluate(async ids => ({
      image: await window.BackdropDB.getBackdropById(ids.imageId),
      css: (await window.CustomBackdropStyleDB.getAll()).find(item => item.id === ids.cssId) || null,
      journal: localStorage.getItem('douyin_backdrop_portable_import_v1')
    }), interrupted);
    assert.equal(recovered.image, null, 'an interrupted import must remove its marked image row');
    assert.equal(recovered.css, null, 'an interrupted import must remove its marked CSS row');
    assert.equal(recovered.journal, null, 'the recovery journal must be cleared only after cleanup');
  } finally {
    await context.close();
    await browser.close();
  }
});
