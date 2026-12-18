import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

async function withPage(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-style-packs-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>local backup style packs</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    for (const file of [
      'backdrop-phase0-record-codec.js',
      'backdrop-phase0-chunk-builder.js',
      'backdrop-phase0-archive-frames.js',
      'backdrop-phase0-cursor-reader.js',
      'backdrop-phase0-archive-restore.js',
      'style-pack-image-data.js',
      'style-pack-streaming-hash.js',
      'style-pack-dependency-closure.js',
      'style-pack-local-dependency-resolver.js',
      'local-backup-center.js'
    ]) {
      await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/' + file) });
    }
    await run(page);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('style pack category backup streams large embedded backgrounds and excludes unrelated categories', { timeout: 120000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_style_packs_db', 1);
        request.onupgradeneeded = () => {
          const store = request.result.createObjectStore('packs', { keyPath: 'id' });
          store.createIndex('createdAt', 'createdAt', { unique: false });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const largeBackground = 'data:image/png;base64,iVBORw0KGgoA' + 'AAAA'.repeat(10 * 1024 * 1024);
      const pack = {
        id: 'stylepack-synthetic-1',
        version: 1,
        scope: 'object',
        name: '合成大背景风格包',
        role: 'any',
        categoryId: 'cat-synthetic',
        style: { fontSize: '32px', fontFamily: 'sans-serif', color: '#123456' },
        effects: [{ id: 'synthetic-effect-id', params: { intensity: 0.5 } }],
        backdrop: { type: 'custom', customId: 17, opacity: 0.9 },
        inline: [{ startPct: 0, endPct: 1, styles: { color: '#123456' } }],
        background: { type: 'image', imageUrl: largeBackground },
        createdAt: 123456,
        updatedAt: 123456,
        tags: ['synthetic']
      };
      await new Promise((resolve, reject) => {
        const tx = db.transaction('packs', 'readwrite');
        tx.objectStore('packs').put(pack);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      localStorage.setItem('douyin_style_pack_categories_v1', JSON.stringify([
        { id: 'uncategorized', name: '未分类', builtin: true },
        { id: 'cat-synthetic', name: '合成分类', builtin: false }
      ]));
      localStorage.setItem('douyin_style_pack_evolve_settings_v1', JSON.stringify({
        enabled: true, minImpressions: 22, minTryons: 9, maxApplyRate: 0.3,
        minUndoRate: 0.4, minSkipRate: 0.5, minConfidence: 0.8
      }));
      localStorage.setItem('douyin_style_pack_policy_baseline_v1', JSON.stringify({
        samples: 28, applyRate: 0.4, undoRate: 0.2, skipRate: 0.3, updatedAt: 123456
      }));
      localStorage.setItem('douyin_autosave_project_id', 'STYLE_PACK_UNRELATED_LOCALSTORAGE_SENTINEL');

      const seedUnrelated = async (name, storeName, keyPath, row) => {
        const other = await new Promise((resolve, reject) => {
          const request = indexedDB.open(name, 1);
          request.onupgradeneeded = () => request.result.createObjectStore(storeName, { keyPath });
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        await new Promise((resolve, reject) => {
          const tx = other.transaction(storeName, 'readwrite');
          for (const item of (Array.isArray(row) ? row : [row])) tx.objectStore(storeName).put(item);
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        other.close();
      };
      await seedUnrelated('douyin_effects_db', 'effects', 'id', [
        { id: 'synthetic-effect-id', name: '合成自定义特效', template: '.synthetic{}', params: { intensity: 0.5 } },
        { id: 'effect-sentinel', name: 'STYLE_PACK_MUST_NOT_BACKUP_EFFECT_SENTINEL' }
      ]);
      await seedUnrelated('douyin_backdrops_db', 'backdrops', 'id', [
        {
          id: 17, name: '合成底衬依赖',
          dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
          isMask: false, createdAt: 123456
        },
        { id: 18, name: 'STYLE_PACK_MUST_NOT_BACKUP_BACKDROP_SENTINEL' }
      ]);
      window.VisualRegistry = {
        getPreset(id) { return id === 'synthetic-effect-id' ? { custom: true } : null; }
      };
      await seedUnrelated('douyin_assets_db', 'assets', 'id', { id: 'asset-sentinel', name: 'STYLE_PACK_MUST_NOT_BACKUP_ASSET_SENTINEL' });
      await seedUnrelated('douyin_cover_projects_db', 'projects', 'id', { id: 'project-sentinel', title: 'STYLE_PACK_MUST_NOT_BACKUP_PROJECT_SENTINEL' });

      const writes = [];
      let closed = false, aborted = false;
      const sink = {
        async write(bytes) { writes.push(bytes.slice()); },
        async close() { closed = true; },
        async abort() { aborted = true; }
      };
      const exported = await LocalBackupCenterCore.exportStylePacksTo(sink, {
        storage: localStorage,
        description: '30MiB合成背景风格包备份'
      });
      const totalBytes = writes.reduce((sum, item) => sum + item.byteLength, 0);
      const archiveBytes = new Uint8Array(totalBytes);
      let offset = 0;
      for (const part of writes) { archiveBytes.set(part, offset); offset += part.byteLength; }
      const file = new File([archiveBytes], 'style-packs-synthetic.dycbak', { type: 'application/octet-stream' });
      const verified = await BackdropPhase0ArchiveRestore.verify(file);
      const visibleText = new TextDecoder().decode(archiveBytes);
      const source = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_style_packs_db');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const sourcePack = await new Promise((resolve, reject) => {
        const tx = source.transaction('packs', 'readonly');
        const request = tx.objectStore('packs').get('stylepack-synthetic-1');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      source.close();
      const output = {
        written: exported.written,
        category: exported.category,
        description: exported.description,
        recordCount: exported.recordCount,
        verified: verified.valid,
        headerIntegrity: verified.headerIntegrity,
        formatVersion: verified.header.formatVersion,
        segmentedRecordMaxBytes: verified.header.limits.segmentedRecordMaxBytes,
        recordSegmentBytes: verified.header.limits.recordSegmentBytes,
        chunkCount: verified.chunkCount,
        databaseNames: verified.header.databases.map(db => db.name).sort(),
        sourceBackgroundLength: sourcePack.background.imageUrl.length,
        dependencyCount: verified.header.categoryBackup.dependencies?.dependencyCount,
        dependencyDatabase: verified.header.databases.find(db => db.name === '__local_backup_center_style_pack_dependencies__'),
        settingsKeys: verified.header.categoryBackup.settingsKeys,
        unrelatedSentinelsAbsent: ![
          'STYLE_PACK_MUST_NOT_BACKUP_EFFECT_SENTINEL',
          'STYLE_PACK_MUST_NOT_BACKUP_BACKDROP_SENTINEL',
          'STYLE_PACK_MUST_NOT_BACKUP_ASSET_SENTINEL',
          'STYLE_PACK_MUST_NOT_BACKUP_PROJECT_SENTINEL',
          'STYLE_PACK_UNRELATED_LOCALSTORAGE_SENTINEL'
        ].some(value => visibleText.includes(value)),
        closed, aborted
      };
      const names = ['douyin_style_packs_db','douyin_effects_db','douyin_backdrops_db','douyin_assets_db','douyin_cover_projects_db'];
      await new Promise(resolve => {
        let pending = names.length;
        for (const name of names) {
          const request = indexedDB.deleteDatabase(name);
          request.onsuccess = request.onerror = request.onblocked = () => { if (--pending === 0) resolve(); };
        }
      });
      return output;
    });

    assert.equal(result.written, true);
    assert.equal(result.category, 'style_packs');
    assert.equal(result.description, '30MiB合成背景风格包备份');
    assert.equal(result.recordCount, 8);
    assert.equal(result.dependencyCount, 3);
    assert.equal(result.verified, true);
    assert.equal(result.headerIntegrity, 'sha256');
    assert.equal(result.formatVersion, 3);
    assert.equal(result.segmentedRecordMaxBytes, 64 * 1024 * 1024);
    assert.equal(result.recordSegmentBytes, 256 * 1024);
    assert.ok(result.chunkCount > 100);
    assert.deepEqual(result.databaseNames, [
      '__local_backup_center_style_pack_dependencies__',
      '__local_backup_center_style_pack_settings__',
      'douyin_style_packs_db'
    ]);
    assert.equal(result.sourceBackgroundLength, 'data:image/png;base64,iVBORw0KGgoA'.length + 4 * 10 * 1024 * 1024);
    assert.deepEqual(result.dependencyDatabase.stores.map(store => ({ name: store.name, count: store.count })).sort((a,b) => a.name.localeCompare(b.name)), [
      { name: 'dependencies', count: 3 }, { name: 'manifest', count: 1 }
    ]);
    assert.deepEqual(result.settingsKeys, [
      'douyin_style_pack_categories_v1',
      'douyin_style_pack_evolve_settings_v1',
      'douyin_style_pack_policy_baseline_v1'
    ]);
    assert.equal(result.unrelatedSentinelsAbsent, true);
    assert.equal(result.closed, true);
    assert.equal(result.aborted, false);
  });
});

test('style pack category backup aborts if a style pack setting changes during backup', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_style_packs_db', 1);
        request.onupgradeneeded = () => {
          const store = request.result.createObjectStore('packs', { keyPath: 'id' });
          store.createIndex('createdAt', 'createdAt', { unique: false });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('packs', 'readwrite');
        tx.objectStore('packs').put({ id: 'stylepack-small', createdAt: 1, name: '合成风格包' });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      localStorage.setItem('douyin_style_pack_categories_v1', '[{"id":"uncategorized","name":"未分类","builtin":true}]');
      localStorage.setItem('douyin_style_pack_evolve_settings_v1', '{"enabled":true}');
      localStorage.setItem('douyin_style_pack_policy_baseline_v1', '{"samples":1}');
      const writes = [];
      let closed = false, aborted = false, changed = false;
      const sink = {
        async write(bytes) { writes.push(bytes.slice()); },
        async close() { closed = true; },
        async abort() { aborted = true; }
      };
      let error = '';
      try {
        await LocalBackupCenterCore.exportStylePacksTo(sink, {
          storage: localStorage,
          onProgress() {
            if (!changed) {
              changed = true;
              localStorage.setItem('douyin_style_pack_evolve_settings_v1', '{"enabled":false}');
            }
          }
        });
      } catch (e) { error = e.message; }
      const request = indexedDB.deleteDatabase('douyin_style_packs_db');
      await new Promise(resolve => { request.onsuccess = request.onerror = request.onblocked = resolve; });
      return { rejected: Boolean(error), error, closed, aborted, changed, wroteHeader: writes.length > 0 };
    });
    assert.equal(result.rejected, true);
    assert.match(result.error, /样式包分类或配置在备份期间发生变化/);
    assert.equal(result.closed, false);
    assert.equal(result.aborted, true);
    assert.equal(result.changed, true);
    assert.equal(result.wroteHeader, true);
  });
});

test('style pack backup aborts when a referenced dependency changes after it was archived', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const seed = async (name, storeName, rows, index = false) => {
        const request = indexedDB.open(name, 1);
        const db = await new Promise((resolve, reject) => {
          request.onupgradeneeded = () => {
            const store = request.result.createObjectStore(storeName, { keyPath: 'id' });
            if (index) store.createIndex('createdAt', 'createdAt', { unique: false });
          };
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite');
          rows.forEach(row => tx.objectStore(storeName).put(row));
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        return db;
      };
      const packDb = await seed('douyin_style_packs_db', 'packs', [{
        id: 'pack-dependency-race', name: '合成依赖竞态包', createdAt: 1,
        effects: [{ id: 'fx-dependency-race' }], backdrop: null, background: null
      }], true);
      const effectDb = await seed('douyin_effects_db', 'effects', [{
        id: 'fx-dependency-race', name: '初始特效', template: 'color:red', params: { strength: 1 }
      }]);
      window.VisualRegistry = {
        getPreset(id) { return id === 'fx-dependency-race' ? { id, custom: true } : null; }
      };
      localStorage.setItem('douyin_style_pack_categories_v1', '[]');
      localStorage.setItem('douyin_style_pack_evolve_settings_v1', '{}');
      localStorage.setItem('douyin_style_pack_policy_baseline_v1', '{}');
      let wrote = false, closed = false, aborted = false;
      const sink = {
        async write() { wrote = true; },
        async close() { closed = true; },
        async abort() { aborted = true; }
      };
      let changed = false;
      let error = '';
      try {
        await LocalBackupCenterCore.exportStylePacksTo(sink, {
          storage: localStorage,
          onProgress(progress) {
            if (!changed && progress.storeName === 'dependencies') {
              changed = true;
              const tx = effectDb.transaction('effects', 'readwrite');
              tx.objectStore('effects').put({
                id: 'fx-dependency-race', name: '修改后的特效',
                template: 'color:blue', params: { strength: 2 }
              });
            }
          }
        });
      } catch (failure) { error = failure.message; }
      const current = await new Promise((resolve, reject) => {
        const request = effectDb.transaction('effects', 'readonly').objectStore('effects').get('fx-dependency-race');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      effectDb.close();
      packDb.close();
      for (const name of ['douyin_style_packs_db', 'douyin_effects_db']) {
        const request = indexedDB.deleteDatabase(name);
        await new Promise(resolve => { request.onsuccess = request.onerror = request.onblocked = resolve; });
      }
      return { changed, error, currentName: current.name, wrote, closed, aborted };
    });
    assert.equal(result.changed, true);
    assert.match(result.error, /样式包依赖在备份期间发生变化/);
    assert.equal(result.currentName, '修改后的特效');
    assert.equal(result.wrote, true);
    assert.equal(result.aborted, true);
    assert.equal(result.closed, false);
  });
});

test('style pack backup aborts when a pack record changes after its archive payload was written', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const request = indexedDB.open('douyin_style_packs_db', 1);
      const db = await new Promise((resolve, reject) => {
        request.onupgradeneeded = () => {
          const store = request.result.createObjectStore('packs', { keyPath: 'id' });
          store.createIndex('createdAt', 'createdAt', { unique: false });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const put = row => new Promise((resolve, reject) => {
        const tx = db.transaction('packs', 'readwrite');
        tx.objectStore('packs').put(row);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      const original = {
        id: 'pack-record-race', name: '初始包', createdAt: 1,
        effects: [{ id: 'fx-pack-race' }], backdrop: null, background: null, style: { color: '#123456' }
      };
      await put(original);
      const effectRequest = indexedDB.open('douyin_effects_db', 1);
      const effectDb = await new Promise((resolve, reject) => {
        effectRequest.onupgradeneeded = () => effectRequest.result.createObjectStore('effects', { keyPath: 'id' });
        effectRequest.onsuccess = () => resolve(effectRequest.result);
        effectRequest.onerror = () => reject(effectRequest.error);
      });
      await new Promise((resolve, reject) => {
        const tx = effectDb.transaction('effects', 'readwrite');
        tx.objectStore('effects').put({ id: 'fx-pack-race', name: '合成特效', template: 'color:red', params: {} });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      window.VisualRegistry = {
        getPreset(id) { return id === 'fx-pack-race' ? { id, custom: true } : null; }
      };
      localStorage.setItem('douyin_style_pack_categories_v1', '[]');
      localStorage.setItem('douyin_style_pack_evolve_settings_v1', '{}');
      localStorage.setItem('douyin_style_pack_policy_baseline_v1', '{}');
      let wrote = false, closed = false, aborted = false;
      const sink = {
        async write() { wrote = true; },
        async close() { closed = true; },
        async abort() { aborted = true; }
      };
      let changed = false;
      let error = '';
      try {
        await LocalBackupCenterCore.exportStylePacksTo(sink, {
          storage: localStorage,
          onProgress(progress) {
            if (!changed && progress.storeName === 'dependencies') {
              changed = true;
              put({ ...original, name: '备份期间被修改', style: { color: '#abcdef' } });
            }
          }
        });
      } catch (failure) { error = failure.message; }
      const current = await new Promise((resolve, reject) => {
        const tx = db.transaction('packs', 'readonly');
        const get = tx.objectStore('packs').get('pack-record-race');
        get.onsuccess = () => resolve(get.result);
        get.onerror = () => reject(get.error);
      });
      db.close();
      effectDb.close();
      for (const name of ['douyin_style_packs_db', 'douyin_effects_db']) {
        const del = indexedDB.deleteDatabase(name);
        await new Promise(resolve => { del.onsuccess = del.onerror = del.onblocked = resolve; });
      }
      return { changed, error, currentName: current.name, wrote, closed, aborted };
    });
    assert.equal(result.changed, true);
    assert.match(result.error, /样式包记录在依赖归档完成前发生变化/);
    assert.equal(result.currentName, '备份期间被修改');
    assert.equal(result.wrote, true);
    assert.equal(result.aborted, true);
    assert.equal(result.closed, false);
  });
});
