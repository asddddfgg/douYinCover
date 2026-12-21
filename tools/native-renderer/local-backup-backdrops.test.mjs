import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

async function withPage(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-backdrops-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>local backup backdrops</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    for (const file of [
      'backdrop-phase0-record-codec.js',
      'backdrop-phase0-chunk-builder.js',
      'backdrop-phase0-archive-frames.js',
      'backdrop-phase0-cursor-reader.js',
      'backdrop-phase0-archive-restore.js',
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

test('backdrop category backup streams a 30MiB synthetic image record and excludes other categories', { timeout: 120000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const openDb = (name, storeName, keyPath, autoIncrement = false) => new Promise((resolve, reject) => {
        const request = indexedDB.open(name, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(storeName, { keyPath, autoIncrement });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const seed = async (name, storeName, keyPath, rows, autoIncrement = false) => {
        const db = await openDb(name, storeName, keyPath, autoIncrement);
        await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite');
          rows.forEach(row => tx.objectStore(storeName).put(row));
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      };
      const largeDataUrl = 'data:image/png;base64,' + 'A'.repeat(30 * 1024 * 1024);
      await seed('douyin_backdrops_db', 'backdrops', 'id', [
        { id: 1, name: '合成大底衬', dataUrl: largeDataUrl, isMask: false, createdAt: 123456 }
      ], true);
      await seed('douyin_custom_backdrop_styles_db', 'styles', 'id', [
        { id: 'bcs-abcdefgh', format: 'custom-backdrop-style', version: 1, name: '合成CSS底衬', css: 'background:#123456;', before: '', after: '', createdAt: 100, updatedAt: 200 }
      ]);
      await seed('douyin_assets_db', 'assets', 'id', [
        { id: 'sticker-sentinel', type: 'sticker', name: 'DO_NOT_BACKUP_STICKER_SENTINEL', data: 'synthetic' }
      ]);
      await seed('douyin_effects_db', 'effects', 'id', [
        { id: 'effect-sentinel', name: 'DO_NOT_BACKUP_EFFECT_SENTINEL', template: 'color:#fff;' }
      ]);
      await seed('douyin_cover_projects_db', 'projects', 'id', [
        { id: 'project-sentinel', title: 'DO_NOT_BACKUP_PROJECT_SENTINEL' }
      ]);
      await seed('douyin_style_packs_db', 'packs', 'id', [
        { id: 'style-pack-sentinel', name: 'DO_NOT_BACKUP_STYLE_PACK_SENTINEL' }
      ]);
      localStorage.setItem('douyin_backdrop_asset_map', JSON.stringify({ '1': 'legacy-backdrop-asset-1' }));
      localStorage.setItem('douyin_autosave_project_id', 'DO_NOT_BACKUP_LOCALSTORAGE_SENTINEL');

      const writes = [];
      let closed = false, aborted = false;
      const sink = {
        async write(bytes) { writes.push(bytes.slice()); },
        async close() { closed = true; },
        async abort() { aborted = true; }
      };
      const exported = await LocalBackupCenterCore.exportBackdropsTo(sink, {
        storage: localStorage,
        description: '30MiB合成底衬分段备份'
      });
      const totalBytes = writes.reduce((sum, item) => sum + item.byteLength, 0);
      const archiveBytes = new Uint8Array(totalBytes);
      let offset = 0;
      for (const part of writes) { archiveBytes.set(part, offset); offset += part.byteLength; }
      const file = new File([archiveBytes], 'backdrops-synthetic.dycbak', { type: 'application/octet-stream' });
      const verified = await BackdropPhase0ArchiveRestore.verify(file);
      const visibleText = new TextDecoder().decode(archiveBytes);
      const sourceDb = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_backdrops_db');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const sourceRow = await new Promise((resolve, reject) => {
        const tx = sourceDb.transaction('backdrops', 'readonly');
        const request = tx.objectStore('backdrops').get(1);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      sourceDb.close();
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
        sourceDataUrlLength: sourceRow.dataUrl.length,
        mapSetting: JSON.parse(localStorage.getItem('douyin_backdrop_asset_map')),
        unrelatedSentinelsAbsent: ![
          'DO_NOT_BACKUP_STICKER_SENTINEL',
          'DO_NOT_BACKUP_EFFECT_SENTINEL',
          'DO_NOT_BACKUP_PROJECT_SENTINEL',
          'DO_NOT_BACKUP_STYLE_PACK_SENTINEL',
          'DO_NOT_BACKUP_LOCALSTORAGE_SENTINEL'
        ].some(value => visibleText.includes(value)),
        closed, aborted
      };
      await new Promise(resolve => {
        const names = ['douyin_backdrops_db','douyin_custom_backdrop_styles_db','douyin_assets_db','douyin_effects_db','douyin_cover_projects_db','douyin_style_packs_db'];
        let pending = names.length;
        for (const name of names) {
          const request = indexedDB.deleteDatabase(name);
          request.onsuccess = request.onerror = request.onblocked = () => { if (--pending === 0) resolve(); };
        }
      });
      return output;
    });

    assert.equal(result.written, true);
    assert.equal(result.category, 'backdrops');
    assert.equal(result.description, '30MiB合成底衬分段备份');
    assert.equal(result.recordCount, 3);
    assert.equal(result.verified, true);
    assert.equal(result.headerIntegrity, 'sha256');
    assert.equal(result.formatVersion, 3);
    assert.equal(result.segmentedRecordMaxBytes, 64 * 1024 * 1024);
    assert.equal(result.recordSegmentBytes, 256 * 1024);
    assert.ok(result.chunkCount > 100);
    assert.deepEqual(result.databaseNames, [
      '__local_backup_center_backdrop_settings__',
      'douyin_backdrops_db',
      'douyin_custom_backdrop_styles_db'
    ]);
    assert.equal(result.sourceDataUrlLength, 30 * 1024 * 1024 + 'data:image/png;base64,'.length);
    assert.deepEqual(result.mapSetting, { '1': 'legacy-backdrop-asset-1' });
    assert.equal(result.unrelatedSentinelsAbsent, true);
    assert.equal(result.closed, true);
    assert.equal(result.aborted, false);
  });
});

test('repeated manual backdrop backups keep immutable dated snapshots and unique identities', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_backdrops_db', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('backdrops', { keyPath: 'id', autoIncrement: true });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const put = async rows => new Promise((resolve, reject) => {
        const tx = db.transaction('backdrops', 'readwrite');
        rows.forEach(row => tx.objectStore('backdrops').put(row));
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('synthetic backdrop write failed'));
      });
      await put([{ id: 1, name: '第一次备份的图片底衬', dataUrl: 'data:image/png;base64,FIRST', isMask: false, createdAt: 100 }]);
      db.close();

      const makeBackup = async description => {
        const chunks = [];
        const sink = { async write(bytes) { chunks.push(bytes.slice()); }, async close() {}, async abort() {} };
        const meta = await LocalBackupCenterCore.exportBackdropsTo(sink, { storage: localStorage, description });
        const size = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        const file = new File([bytes], 'snapshot.dycbak', { type: 'application/octet-stream' });
        const verified = await BackdropPhase0ArchiveRestore.verify(file);
        return { meta, bytes: Array.from(bytes), valid: verified.valid, integrity: verified.headerIntegrity,
          header: verified.header.categoryBackup };
      };
      const first = await makeBackup('第一次手动版本');
      const firstFrozen = first.bytes.slice();
      const db2 = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_backdrops_db');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db2.transaction('backdrops', 'readwrite');
        tx.objectStore('backdrops').put({ id: 1, name: '第二次备份的图片底衬', dataUrl: 'data:image/png;base64,SECOND', isMask: false, createdAt: 200 });
        tx.objectStore('backdrops').put({ id: 2, name: '第二次新增形状蒙版', dataUrl: 'data:image/svg+xml;base64,SHAPE', isMask: true, createdAt: 201 });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('synthetic backdrop update failed'));
      });
      db2.close();
      const second = await makeBackup('第二次手动版本');
      return {
        firstValid: first.valid, firstIntegrity: first.integrity, firstDescription: first.header.description,
        firstBackupId: first.header.backupId, firstCreatedAt: first.header.createdAt,
        firstBytesStillIdentical: JSON.stringify(first.bytes) === JSON.stringify(firstFrozen),
        secondValid: second.valid, secondIntegrity: second.integrity, secondDescription: second.header.description,
        secondBackupId: second.header.backupId, secondCreatedAt: second.header.createdAt,
        snapshotsDiffer: JSON.stringify(first.bytes) !== JSON.stringify(second.bytes),
        distinctIds: first.header.backupId !== second.header.backupId,
        orderedTimes: Date.parse(second.header.createdAt) >= Date.parse(first.header.createdAt)
      };
    });
    assert.equal(result.firstValid, true);
    assert.equal(result.firstIntegrity, 'sha256');
    assert.equal(result.firstDescription, '第一次手动版本');
    assert.ok(result.firstBackupId);
    assert.ok(Number.isFinite(Date.parse(result.firstCreatedAt)));
    assert.equal(result.firstBytesStillIdentical, true, 'creating a later backup must not mutate the earlier archive bytes');
    assert.equal(result.secondValid, true);
    assert.equal(result.secondIntegrity, 'sha256');
    assert.equal(result.secondDescription, '第二次手动版本');
    assert.ok(result.secondBackupId);
    assert.equal(result.snapshotsDiffer, true, 'a later backup must capture the later live data');
    assert.equal(result.distinctIds, true, 'each manual backup must have a unique identity');
    assert.equal(result.orderedTimes, true, 'backup timestamps must be monotonic for this sequential fixture');
  });
});

test('backdrop category backup aborts if the mapping changes during backup', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_backdrops_db', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('backdrops', { keyPath: 'id', autoIncrement: true });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('backdrops', 'readwrite');
        tx.objectStore('backdrops').add({ name: '合成底衬', dataUrl: 'data:image/png;base64,AAAA', isMask: false });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      localStorage.setItem('douyin_backdrop_asset_map', '{"1":"before"}');
      const writes = [];
      let closed = false, aborted = false, changed = false;
      const sink = {
        async write(bytes) { writes.push(bytes.slice()); },
        async close() { closed = true; },
        async abort() { aborted = true; }
      };
      let error = '';
      try {
        await LocalBackupCenterCore.exportBackdropsTo(sink, {
          storage: localStorage,
          onProgress() {
            if (!changed) {
              changed = true;
              localStorage.setItem('douyin_backdrop_asset_map', '{"1":"after"}');
            }
          }
        });
      } catch (e) { error = e.message; }
      const names = ['douyin_backdrops_db'];
      await new Promise(resolve => {
        const request = indexedDB.deleteDatabase(names[0]);
        request.onsuccess = request.onerror = request.onblocked = resolve;
      });
      return { rejected: Boolean(error), error, closed, aborted, changed, wroteHeader: writes.length > 0 };
    });
    assert.equal(result.rejected, true);
    assert.match(result.error, /底衬设置在备份期间发生变化/);
    assert.equal(result.closed, false);
    assert.equal(result.aborted, true);
    assert.equal(result.changed, true);
    assert.equal(result.wroteHeader, true);
  });
});
