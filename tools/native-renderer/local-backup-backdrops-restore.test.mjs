import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

async function withPage(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-backdrop-restore-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>local backdrop restore</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    for (const file of [
      'backdrop-phase0-record-codec.js',
      'backdrop-phase0-chunk-builder.js',
      'backdrop-phase0-archive-frames.js',
      'backdrop-phase0-cursor-reader.js',
      'backdrop-phase0-archive-restore.js',
      'backdrop-phase0-quarantine.js',
      'db.js',
      'local-backup-center.js',
      'local-backup-center-backdrops-restore.js'
    ]) {
      await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/' + file) });
    }
    await run(page);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('ordinary image and CSS backdrop writes are blocked while the restore lock is held', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      if (!navigator.locks || typeof navigator.locks.request !== 'function') return { supported: false };
      await BackdropDB.getAllBackdrops();
      await CustomBackdropStyleDB.getAll();

      let release;
      let acquiredResolve;
      const acquired = new Promise(resolve => { acquiredResolve = resolve; });
      const held = navigator.locks.request('local-backup-center-restore-v1', { mode: 'exclusive' }, async lock => {
        if (!lock) throw new Error('restore lock was not acquired');
        await new Promise(resolve => {
          release = resolve;
          acquiredResolve();
        });
      });
      await acquired;

      const errors = [];
      try { await BackdropDB.addBackdrop('锁测试图片底衬', 'data:image/png;base64,LOCK'); }
      catch (error) { errors.push(error.message); }
      try { await CustomBackdropStyleDB.put({ id: 'bcs-lock-test', name: '锁测试CSS底衬', css: '.lock-test{}' }); }
      catch (error) { errors.push(error.message); }

      release();
      await held;
      return {
        supported: true,
        errors,
        backdrops: await BackdropDB.getAllBackdrops(),
        styles: await CustomBackdropStyleDB.getAll()
      };
    });

    assert.equal(result.supported, true, 'Chromium must expose Web Locks for the restore safety contract');
    assert.equal(result.errors.length, 2);
    assert.ok(result.errors.every(message => message.includes('另一个窗口正在执行底衬恢复或续清理')));
    assert.deepEqual(result.backdrops, [], 'image backdrop write must not enter IndexedDB while restore holds the lock');
    assert.deepEqual(result.styles, [], 'CSS backdrop write must not enter IndexedDB while restore holds the lock');
  });
});

test('backdrop restore stages safely, restores selected rows, hides current-only items, and preserves project lookups', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const seed = async (name, storeName, keyPath, autoIncrement, rows) => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(name, 1);
          request.onupgradeneeded = () => request.result.createObjectStore(storeName, { keyPath, autoIncrement });
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite');
          rows.forEach(row => tx.objectStore(storeName).put(row));
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      };
      const read = async (name, storeName, key) => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(name);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const value = await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readonly');
          const request = tx.objectStore(storeName).get(key);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        db.close();
        return value;
      };
      const archive = async (description, isProtection = false) => {
        const parts = [];
        const sink = {
          async write(bytes) { parts.push(bytes.slice()); },
          async close() {},
          async abort() {}
        };
        const meta = await LocalBackupCenterCore.exportBackdropsTo(sink, {
          storage: localStorage, description, isProtection
        });
        const size = parts.reduce((sum, item) => sum + item.byteLength, 0);
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
        return { ...meta, fileName: 'synthetic-backdrops-' + (isProtection ? 'protection' : 'target') + '.dycbak', file: new File([bytes], 'synthetic-backdrops.dycbak', { type: 'application/octet-stream' }) };
      };

      await seed('douyin_backdrops_db', 'backdrops', 'id', true, [
        { id: 1, name: '原始底衬', dataUrl: 'data:image/png;base64,OLD', isMask: false, createdAt: 100 }
      ]);
      await seed('douyin_custom_backdrop_styles_db', 'styles', 'id', false, [
        { id: 'bcs-old0001', format: 'custom-backdrop-style', version: 1, name: '原始CSS底衬', css: '.old{color:red}', before: '', after: '', createdAt: 100, updatedAt: 100 }
      ]);
      localStorage.setItem('douyin_backdrop_asset_map', JSON.stringify({ '1': 'asset-old' }));
      const target = await archive('旧底衬版本');

      await seed('douyin_backdrops_db', 'backdrops', 'id', true, [
        { id: 1, name: '后来修改的底衬', dataUrl: 'data:image/png;base64,CHANGED', isMask: false, createdAt: 200 },
        { id: 2, name: '当前新增底衬', dataUrl: 'data:image/png;base64,CURRENT', isMask: true, createdAt: 201 }
      ]);
      await seed('douyin_custom_backdrop_styles_db', 'styles', 'id', false, [
        { id: 'bcs-old0001', format: 'custom-backdrop-style', version: 1, name: '后来修改的CSS', css: '.changed{color:blue}', before: '', after: '', createdAt: 100, updatedAt: 200 },
        { id: 'bcs-new0002', format: 'custom-backdrop-style', version: 1, name: '当前新增CSS', css: '.new{color:green}', before: '', after: '', createdAt: 201, updatedAt: 201 }
      ]);
      localStorage.setItem('douyin_backdrop_asset_map', JSON.stringify({ '1': 'asset-current', '2': 'asset-current-only' }));
      await seed('douyin_effects_db', 'effects', 'id', false, [
        { id: 'effect-sentinel', name: 'EFFECT_UNTOUCHED', template: 'color:#fff;' }
      ]);
      await seed('douyin_assets_db', 'assets', 'id', false, [
        { id: 'asset-sentinel', type: 'sticker', name: 'ASSET_UNTOUCHED', data: 'synthetic' }
      ]);
      await seed('douyin_cover_projects_db', 'projects', 'id', false, [
        { id: 'project-sentinel', title: 'PROJECT_UNTOUCHED', layers: [{ backdropId: 2, customBackdropStyleId: 'bcs-new0002' }] }
      ]);
      localStorage.setItem('douyin_autosave_project_id', 'LOCALSTORAGE_UNTOUCHED');

      let protection;
      let ownershipJournalAtCleanup = null;
      const journalWriteLengths = [];
      const journalStorage = {
        getItem(key) { return localStorage.getItem(key); },
        removeItem(key) { return localStorage.removeItem(key); },
        setItem(key, value) {
          if (key === 'douyin_local_backup_center_pending_restore_v1') journalWriteLengths.push(value.length);
          localStorage.setItem(key, value);
        }
      };
      const originalDeleteDatabase = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name) && ownershipJournalAtCleanup === null) {
          const raw = localStorage.getItem('douyin_local_backup_center_pending_restore_v1');
          const journal = raw ? JSON.parse(raw) : null;
          ownershipJournalAtCleanup = journal ? {
            phase: journal.phase,
            operationId: journal.operationId,
            names: journal.stageDatabaseNames,
            ownership: journal.stageOwnership
          } : null;
        }
        return originalDeleteDatabase.call(this, name);
      };
      const restored = await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(target.file, {
        storage: journalStorage,
        expectedBackupId: target.backupId,
        expectedDescription: target.description,
        async createProtection() {
          protection = await archive('恢复前保护点 · 底衬', true);
          const verified = await BackdropPhase0ArchiveRestore.verify(protection.file);
          return { ...protection, verified: verified.valid && verified.headerIntegrity === 'sha256', category: 'backdrops' };
        }
      });

      const oldBackdrop = await read('douyin_backdrops_db', 'backdrops', 1);
      const currentOnlyBackdrop = await read('douyin_backdrops_db', 'backdrops', 2);
      const oldStyle = await read('douyin_custom_backdrop_styles_db', 'styles', 'bcs-old0001');
      const currentOnlyStyle = await read('douyin_custom_backdrop_styles_db', 'styles', 'bcs-new0002');
      const visibleBackdrops = await BackdropDB.getAllBackdrops();
      const referencedArchivedBackdrop = await BackdropDB.getBackdropById(2);
      const styles = await CustomBackdropStyleDB.getAll();
      const stageNames = (await indexedDB.databases()).map(db => db.name).filter(name => name.startsWith('__phase0_restore__'));

      const output = {
        restored: restored.restored,
        backupIdMatches: restored.backupId === target.backupId,
        protectionIsVerified: restored.protection.verified,
        protectionMarked: protection.header.categoryBackup.isProtection,
        restoredBackdropCount: restored.backdropCount,
        restoredStyleCount: restored.styleCount,
        retainedHiddenBackdropCount: restored.retainedHiddenBackdropCount,
        retainedHiddenStyleCount: restored.retainedHiddenStyleCount,
        oldBackdropName: oldBackdrop.name,
        oldBackdropData: oldBackdrop.dataUrl,
        currentOnlyBackdropArchived: currentOnlyBackdrop.backupArchived,
        visibleBackdropIds: visibleBackdrops.map(item => item.id),
        referencedArchivedBackdropName: referencedArchivedBackdrop.name,
        oldStyleCss: oldStyle.css,
        currentOnlyStyleArchived: currentOnlyStyle.backupArchived,
        allStyleIds: styles.map(item => item.id).sort(),
        map: JSON.parse(localStorage.getItem('douyin_backdrop_asset_map')),
        unrelatedEffect: (await read('douyin_effects_db', 'effects', 'effect-sentinel')).name,
        unrelatedAsset: (await read('douyin_assets_db', 'assets', 'asset-sentinel')).name,
        unrelatedProject: (await read('douyin_cover_projects_db', 'projects', 'project-sentinel')).title,
        unrelatedSetting: localStorage.getItem('douyin_autosave_project_id'),
        stageNames,
        ownershipJournalAtCleanup,
        journalWriteLengths,
        cleanupWarnings: restored.cleanupWarnings,
        pendingJournal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1')
      };

      const names = ['douyin_backdrops_db','douyin_custom_backdrop_styles_db','douyin_effects_db','douyin_assets_db','douyin_cover_projects_db'];
      await new Promise(resolve => {
        let pending = names.length;
        for (const name of names) {
          const request = indexedDB.deleteDatabase(name);
          request.onsuccess = request.onerror = request.onblocked = () => { if (--pending === 0) resolve(); };
        }
      });
      return output;
    });

    assert.equal(result.restored, true);
    assert.equal(result.backupIdMatches, true);
    assert.equal(result.protectionIsVerified, true);
    assert.equal(result.protectionMarked, true);
    assert.equal(result.restoredBackdropCount, 1);
    assert.equal(result.restoredStyleCount, 1);
    assert.equal(result.retainedHiddenBackdropCount, 1);
    assert.equal(result.retainedHiddenStyleCount, 1);
    assert.equal(result.oldBackdropName, '原始底衬');
    assert.equal(result.oldBackdropData, 'data:image/png;base64,OLD');
    assert.equal(result.currentOnlyBackdropArchived, true);
    assert.deepEqual(result.visibleBackdropIds, [1]);
    assert.equal(result.referencedArchivedBackdropName, '当前新增底衬');
    assert.equal(result.oldStyleCss, '.old{color:red}');
    assert.equal(result.currentOnlyStyleArchived, true);
    assert.deepEqual(result.allStyleIds, ['bcs-new0002','bcs-old0001']);
    assert.deepEqual(result.map, { '1': 'asset-old', '2': 'asset-current-only' });
    assert.equal(result.unrelatedEffect, 'EFFECT_UNTOUCHED');
    assert.equal(result.unrelatedAsset, 'ASSET_UNTOUCHED');
    assert.equal(result.unrelatedProject, 'PROJECT_UNTOUCHED');
    assert.equal(result.unrelatedSetting, 'LOCALSTORAGE_UNTOUCHED');
    assert.deepEqual(result.stageNames, []);
    assert.deepEqual(result.cleanupWarnings, []);
    assert.ok(result.ownershipJournalAtCleanup, 'ownership Journal must be durable before the first stage deletion');
    assert.ok(['completed', 'rolled-back'].includes(result.ownershipJournalAtCleanup.phase));
    assert.ok(result.ownershipJournalAtCleanup.names.length > 0);
    assert.equal(result.ownershipJournalAtCleanup.names.length, result.ownershipJournalAtCleanup.ownership.length);
    assert.ok(result.ownershipJournalAtCleanup.ownership.every((proof, index) =>
      proof.name === result.ownershipJournalAtCleanup.names[index] &&
      proof.operationId === result.ownershipJournalAtCleanup.operationId &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(proof.ownerToken) &&
      /^[0-9a-f]{64}$/.test(proof.schemaSha256)));
    assert.ok(result.journalWriteLengths.length >= 5, 'Journal must be rewritten before and after stage cleanup');
    assert.ok(result.journalWriteLengths.every(length => length === 16 * 1024),
      'initial, ownership and terminal Journal writes must all fit the pre-reserved fixed capacity');
    assert.equal(result.pendingJournal, null);
  });
});

test('backdrop restore automatically rolls back if mapping write fails', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const seed = async (name, storeName, keyPath, autoIncrement, rows) => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(name, 1);
          request.onupgradeneeded = () => request.result.createObjectStore(storeName, { keyPath, autoIncrement });
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite');
          rows.forEach(row => tx.objectStore(storeName).put(row));
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      };
      const read = async (name, storeName, key) => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(name);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const value = await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readonly');
          const request = tx.objectStore(storeName).get(key);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        db.close();
        return value;
      };
      const makeArchive = async (description, isProtection = false) => {
        const parts = [];
        const sink = { async write(bytes) { parts.push(bytes.slice()); }, async close() {}, async abort() {} };
        const meta = await LocalBackupCenterCore.exportBackdropsTo(sink, { storage: localStorage, description, isProtection });
        const size = parts.reduce((sum, item) => sum + item.byteLength, 0);
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
        return { ...meta, fileName: 'rollback-backdrops-' + description + '.dycbak', file: new File([bytes], 'rollback-backdrops.dycbak', { type: 'application/octet-stream' }) };
      };

      await seed('douyin_backdrops_db', 'backdrops', 'id', true, [
        { id: 1, name: '目标旧底衬', dataUrl: 'target', isMask: false }
      ]);
      await seed('douyin_custom_backdrop_styles_db', 'styles', 'id', false, [
        { id: 'bcs-rollback1', format: 'custom-backdrop-style', version: 1, name: '目标旧CSS', css: '.target{}', before: '', after: '', createdAt: 1, updatedAt: 1 }
      ]);
      localStorage.setItem('douyin_backdrop_asset_map', '{"1":"target-asset"}');
      const target = await makeArchive('目标版本');

      await seed('douyin_backdrops_db', 'backdrops', 'id', true, [
        { id: 1, name: '当前底衬', dataUrl: 'current', isMask: false },
        { id: 2, name: '当前新增底衬', dataUrl: 'current-only', isMask: false }
      ]);
      await seed('douyin_custom_backdrop_styles_db', 'styles', 'id', false, [
        { id: 'bcs-rollback1', format: 'custom-backdrop-style', version: 1, name: '当前CSS', css: '.current{}', before: '', after: '', createdAt: 1, updatedAt: 2 },
        { id: 'bcs-rollback2', format: 'custom-backdrop-style', version: 1, name: '当前新增CSS', css: '.current-only{}', before: '', after: '', createdAt: 2, updatedAt: 2 }
      ]);
      localStorage.setItem('douyin_backdrop_asset_map', '{"1":"current-asset","2":"current-only-asset"}');

      let failOnce = true;
      const storage = {
        getItem(key) { return localStorage.getItem(key); },
        setItem(key, value) {
          if (key === 'douyin_backdrop_asset_map' && failOnce) {
            failOnce = false;
            throw new Error('synthetic localStorage quota failure');
          }
          localStorage.setItem(key, value);
        },
        removeItem(key) { localStorage.removeItem(key); }
      };
      let message = '';
      try {
        await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(target.file, {
          storage,
          expectedBackupId: target.backupId,
          expectedDescription: target.description,
          async createProtection() {
            const protection = await makeArchive('恢复前保护点 · 底衬', true);
            const verified = await BackdropPhase0ArchiveRestore.verify(protection.file);
            return { ...protection, verified: verified.valid, category: 'backdrops' };
          }
        });
      } catch (error) { message = error.message; }

      const row1 = await read('douyin_backdrops_db', 'backdrops', 1);
      const row2 = await read('douyin_backdrops_db', 'backdrops', 2);
      const style1 = await read('douyin_custom_backdrop_styles_db', 'styles', 'bcs-rollback1');
      const style2 = await read('douyin_custom_backdrop_styles_db', 'styles', 'bcs-rollback2');
      const stageNames = (await indexedDB.databases()).map(db => db.name).filter(name => name.startsWith('__phase0_restore__'));
      const output = {
        message,
        row1: row1.name,
        row1Data: row1.dataUrl,
        row1Archived: row1.backupArchived === true,
        row2: row2.name,
        row2Archived: row2.backupArchived === true,
        style1: style1.name,
        style1Css: style1.css,
        style1Archived: style1.backupArchived === true,
        style2: style2.name,
        style2Archived: style2.backupArchived === true,
        map: localStorage.getItem('douyin_backdrop_asset_map'),
        stageNames,
        pendingJournal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1')
      };
      await new Promise(resolve => {
        let pending = 2;
        for (const name of ['douyin_backdrops_db','douyin_custom_backdrop_styles_db']) {
          const request = indexedDB.deleteDatabase(name);
          request.onsuccess = request.onerror = request.onblocked = () => { if (--pending === 0) resolve(); };
        }
      });
      return output;
    });
    assert.match(result.message, /已自动回滚到恢复前状态/);
    assert.equal(result.row1, '当前底衬');
    assert.equal(result.row1Data, 'current');
    assert.equal(result.row1Archived, false);
    assert.equal(result.row2, '当前新增底衬');
    assert.equal(result.row2Archived, false);
    assert.equal(result.style1, '当前CSS');
    assert.equal(result.style1Css, '.current{}');
    assert.equal(result.style1Archived, false);
    assert.equal(result.style2, '当前新增CSS');
    assert.equal(result.style2Archived, false);
    assert.equal(result.map, '{"1":"current-asset","2":"current-only-asset"}');
    assert.deepEqual(result.stageNames, []);
    assert.equal(result.pendingJournal, null);
  });
});


test('interrupted backdrop restore can be recovered from its persisted protection version', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const seed = async (name, storeName, keyPath, autoIncrement, rows) => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(name, 1);
          request.onupgradeneeded = () => request.result.createObjectStore(storeName, { keyPath, autoIncrement });
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite');
          rows.forEach(row => tx.objectStore(storeName).put(row));
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      };
      const read = async (name, storeName, key) => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(name);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const value = await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readonly');
          const request = tx.objectStore(storeName).get(key);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        db.close();
        return value;
      };
      const makeArchive = async (description, isProtection) => {
        const parts = [];
        const sink = { async write(bytes) { parts.push(bytes.slice()); }, async close() {}, async abort() {} };
        const meta = await LocalBackupCenterCore.exportBackdropsTo(sink, { storage: localStorage, description, isProtection });
        const size = parts.reduce((sum, item) => sum + item.byteLength, 0);
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
        return { ...meta, fileName: 'interrupted-protection.dycbak', file: new File([bytes], 'interrupted-protection.dycbak', { type: 'application/octet-stream' }) };
      };

      await seed('douyin_backdrops_db', 'backdrops', 'id', true, [
        { id: 1, name: '操作前底衬', dataUrl: 'before', isMask: false }
      ]);
      await seed('douyin_custom_backdrop_styles_db', 'styles', 'id', false, [
        { id: 'bcs-pending01', format: 'custom-backdrop-style', version: 1, name: '操作前CSS', css: '.before{}', before: '', after: '', createdAt: 1, updatedAt: 1 }
      ]);
      localStorage.setItem('douyin_backdrop_asset_map', '{"1":"asset-before"}');
      const protection = await makeArchive('恢复前保护点 · 底衬', true);

      await seed('douyin_backdrops_db', 'backdrops', 'id', true, [
        { id: 1, name: '中断后部分底衬', dataUrl: 'partial', isMask: false },
        { id: 2, name: '中断时新增底衬', dataUrl: 'partial-only', isMask: false }
      ]);
      await seed('douyin_custom_backdrop_styles_db', 'styles', 'id', false, [
        { id: 'bcs-pending01', format: 'custom-backdrop-style', version: 1, name: '中断后部分CSS', css: '.partial{}', before: '', after: '', createdAt: 1, updatedAt: 2 },
        { id: 'bcs-pending02', format: 'custom-backdrop-style', version: 1, name: '中断时新增CSS', css: '.partial-only{}', before: '', after: '', createdAt: 2, updatedAt: 2 }
      ]);
      localStorage.setItem('douyin_backdrop_asset_map', '{"1":"asset-partial","2":"asset-partial-only"}');
      localStorage.setItem('douyin_local_backup_center_pending_restore_v1', JSON.stringify({
        version: 1,
        category: 'backdrops',
        operationId: '66666666-6666-4666-8666-666666666666',
        phase: 'applying',
        targetBackupId: 'synthetic-target-backup',
        targetFileName: 'target.dycbak',
        protectionBackupId: protection.backupId,
        protectionFileName: protection.fileName,
        protectionDescription: protection.description,
        stageDatabaseNames: [],
        stageOwnership: [],
        startedAt: new Date().toISOString()
      }));
      let imageWriteBlocked = false;
      let cssWriteBlocked = false;
      try { await BackdropDB.addBackdrop('不应写入', 'data:image/png;base64,AAAA'); }
      catch (error) { imageWriteBlocked = /恢复尚未完成/.test(error.message); }
      try { await CustomBackdropStyleDB.put({ id: 'bcs-blocked01', format: 'custom-backdrop-style', version: 1, name: '不应写入', css: '.blocked{}', before: '', after: '', createdAt: 1, updatedAt: 1 }); }
      catch (error) { cssWriteBlocked = /恢复尚未完成/.test(error.message); }

      const recovered = await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(protection.file, {
        storage: localStorage,
        expectedBackupId: protection.backupId,
        expectedDescription: protection.description,
        expectedFileName: protection.fileName,
        isJournalRecovery: true
      });
      const row1 = await read('douyin_backdrops_db', 'backdrops', 1);
      const row2 = await read('douyin_backdrops_db', 'backdrops', 2);
      const style1 = await read('douyin_custom_backdrop_styles_db', 'styles', 'bcs-pending01');
      const style2 = await read('douyin_custom_backdrop_styles_db', 'styles', 'bcs-pending02');
      const stageNames = (await indexedDB.databases()).map(db => db.name).filter(name => name.startsWith('__phase0_restore__'));
      const output = {
        recovery: recovered.recovery,
        imageWriteBlocked,
        cssWriteBlocked,
        row1: row1.name,
        row1Data: row1.dataUrl,
        row2Archived: row2.backupArchived === true,
        style1: style1.name,
        style1Css: style1.css,
        style2Archived: style2.backupArchived === true,
        map: localStorage.getItem('douyin_backdrop_asset_map'),
        pendingJournal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1'),
        stageNames
      };
      await new Promise(resolve => {
        let pending = 2;
        for (const name of ['douyin_backdrops_db','douyin_custom_backdrop_styles_db']) {
          const request = indexedDB.deleteDatabase(name);
          request.onsuccess = request.onerror = request.onblocked = () => { if (--pending === 0) resolve(); };
        }
      });
      return output;
    });
    assert.equal(result.recovery, true);
    assert.equal(result.imageWriteBlocked, true);
    assert.equal(result.cssWriteBlocked, true);
    assert.equal(result.row1, '操作前底衬');
    assert.equal(result.row1Data, 'before');
    assert.equal(result.row2Archived, true);
    assert.equal(result.style1, '操作前CSS');
    assert.equal(result.style1Css, '.before{}');
    assert.equal(result.style2Archived, true);
    assert.equal(result.map, '{"1":"asset-before","2":"asset-partial-only"}');
    assert.equal(result.pendingJournal, null);
    assert.deepEqual(result.stageNames, []);
  });
});


test('failed automatic rollback leaves a journal and the protection point can finish recovery', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const seed = async (name, storeName, keyPath, autoIncrement, rows) => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(name, 1);
          request.onupgradeneeded = () => request.result.createObjectStore(storeName, { keyPath, autoIncrement });
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite');
          rows.forEach(row => tx.objectStore(storeName).put(row));
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      };
      const read = async (name, storeName, key) => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(name);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const value = await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readonly');
          const request = tx.objectStore(storeName).get(key);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        db.close();
        return value;
      };
      const makeArchive = async (description, isProtection = false) => {
        const parts = [];
        const sink = { async write(bytes) { parts.push(bytes.slice()); }, async close() {}, async abort() {} };
        const meta = await LocalBackupCenterCore.exportBackdropsTo(sink, { storage: localStorage, description, isProtection });
        const size = parts.reduce((sum, item) => sum + item.byteLength, 0);
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
        return { ...meta, fileName: 'journal-protection.dycbak', file: new File([bytes], 'journal-protection.dycbak', { type: 'application/octet-stream' }) };
      };

      await seed('douyin_backdrops_db', 'backdrops', 'id', true, [
        { id: 1, name: '目标底衬', dataUrl: 'target', isMask: false }
      ]);
      await seed('douyin_custom_backdrop_styles_db', 'styles', 'id', false, [
        { id: 'bcs-journal01', format: 'custom-backdrop-style', version: 1, name: '目标CSS', css: '.target{}', before: '', after: '', createdAt: 1, updatedAt: 1 }
      ]);
      localStorage.setItem('douyin_backdrop_asset_map', '{"1":"target"}');
      const target = await makeArchive('目标版本');

      await seed('douyin_backdrops_db', 'backdrops', 'id', true, [
        { id: 1, name: '恢复前底衬', dataUrl: 'before', isMask: false }
      ]);
      await seed('douyin_custom_backdrop_styles_db', 'styles', 'id', false, [
        { id: 'bcs-journal01', format: 'custom-backdrop-style', version: 1, name: '恢复前CSS', css: '.before{}', before: '', after: '', createdAt: 1, updatedAt: 1 }
      ]);
      localStorage.setItem('douyin_backdrop_asset_map', '{"1":"before"}');
      let protection;
      const storage = {
        getItem(key) { return localStorage.getItem(key); },
        setItem(key, value) {
          if (key === 'douyin_backdrop_asset_map') throw new Error('synthetic persistent map write failure');
          localStorage.setItem(key, value);
        },
        removeItem(key) { localStorage.removeItem(key); }
      };
      let firstError = '';
      try {
        await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(target.file, {
          storage,
          expectedBackupId: target.backupId,
          expectedDescription: target.description,
          expectedFileName: target.fileName,
          async createProtection() {
            protection = await makeArchive('恢复前保护点 · 底衬', true);
            const verified = await BackdropPhase0ArchiveRestore.verify(protection.file);
            return { ...protection, verified: verified.valid, category: 'backdrops' };
          }
        });
      } catch (error) { firstError = error.message; }
      const journal = JSON.parse(localStorage.getItem('douyin_local_backup_center_pending_restore_v1'));
      const recovered = await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(protection.file, {
        storage: localStorage,
        expectedBackupId: protection.backupId,
        expectedDescription: protection.description,
        expectedFileName: protection.fileName,
        isJournalRecovery: true
      });
      const row = await read('douyin_backdrops_db', 'backdrops', 1);
      const style = await read('douyin_custom_backdrop_styles_db', 'styles', 'bcs-journal01');
      const output = {
        firstError,
        journalPhase: journal.phase,
        journalHasProtection: journal.protectionBackupId === protection.backupId,
        recovered: recovered.recovery,
        row: row.name,
        rowData: row.dataUrl,
        style: style.name,
        styleCss: style.css,
        map: localStorage.getItem('douyin_backdrop_asset_map'),
        pendingJournal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1')
      };
      await new Promise(resolve => {
        let pending = 2;
        for (const name of ['douyin_backdrops_db','douyin_custom_backdrop_styles_db']) {
          const request = indexedDB.deleteDatabase(name);
          request.onsuccess = request.onerror = request.onblocked = () => { if (--pending === 0) resolve(); };
        }
      });
      return output;
    });
    assert.match(result.firstError, /自动回滚也未完成/);
    assert.equal(result.journalPhase, 'rollback-required');
    assert.equal(result.journalHasProtection, true);
    assert.equal(result.recovered, true);
    assert.equal(result.row, '恢复前底衬');
    assert.equal(result.rowData, 'before');
    assert.equal(result.style, '恢复前CSS');
    assert.equal(result.styleCss, '.before{}');
    assert.equal(result.map, '{"1":"before"}');
    assert.equal(result.pendingJournal, null);
  });
});


test('journal quota failure is rejected before any isolated database is created', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const seed = async (name, storeName, keyPath, autoIncrement, rows) => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(name, 1);
          request.onupgradeneeded = () => request.result.createObjectStore(storeName, { keyPath, autoIncrement });
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite');
          rows.forEach(row => tx.objectStore(storeName).put(row));
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      };
      const makeArchive = async (description, isProtection = false) => {
        const parts = [];
        const sink = { async write(bytes) { parts.push(bytes.slice()); }, async close() {}, async abort() {} };
        const meta = await LocalBackupCenterCore.exportBackdropsTo(sink, {
          storage: localStorage, description, isProtection
        });
        const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
        let offset = 0;
        for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
        const fileName = 'quota-' + (isProtection ? 'protection' : 'target') + '.dycbak';
        return { ...meta, fileName, file: new File([bytes], fileName, { type: 'application/octet-stream' }) };
      };
      await seed('douyin_backdrops_db', 'backdrops', 'id', true, [
        { id: 1, name: 'quota-original', dataUrl: 'data:image/png;base64,ORIGINAL', isMask: false, createdAt: 1 }
      ]);
      await seed('douyin_custom_backdrop_styles_db', 'styles', 'id', false, []);
      localStorage.setItem('douyin_backdrop_asset_map', '{}');
      const target = await makeArchive('quota-target');
      const beforeNames = (await indexedDB.databases()).map(item => item.name).filter(name => name.startsWith('__phase0_restore__'));
      const storage = {
        getItem(key) { return localStorage.getItem(key); },
        removeItem(key) { return localStorage.removeItem(key); },
        setItem(key, value) {
          if (key === 'douyin_local_backup_center_pending_restore_v1') {
            throw new DOMException('synthetic quota exceeded', 'QuotaExceededError');
          }
          localStorage.setItem(key, value);
        }
      };
      let protectionCreated = false;
      let error = '';
      try {
        await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(target.file, {
          storage,
          expectedBackupId: target.backupId,
          expectedDescription: target.description,
          async createProtection() {
            protectionCreated = true;
            const protection = await makeArchive('quota-protection', true);
            const verified = await BackdropPhase0ArchiveRestore.verify(protection.file);
            return { ...protection, verified: verified.valid && verified.headerIntegrity === 'sha256', category: 'backdrops' };
          }
        });
      } catch (caught) { error = caught.message; }
      const afterNames = (await indexedDB.databases()).map(item => item.name).filter(name => name.startsWith('__phase0_restore__'));
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_backdrops_db');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const live = await new Promise((resolve, reject) => {
        const tx = db.transaction('backdrops', 'readonly');
        const request = tx.objectStore('backdrops').get(1);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      db.close();
      return {
        protectionCreated, error, beforeNames, afterNames,
        liveName: live.name, liveData: live.dataUrl,
        journal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1')
      };
    });
    assert.equal(result.protectionCreated, true);
    assert.match(result.error, /synthetic quota exceeded/);
    assert.deepEqual(result.afterNames, result.beforeNames);
    assert.equal(result.liveName, 'quota-original');
    assert.equal(result.liveData, 'data:image/png;base64,ORIGINAL');
    assert.equal(result.journal, null);
  });
});



test('retry reconciles registered staging databases when a post-stage journal write ran out of quota', { timeout: 120000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const seed = async (name, storeName, rows, autoIncrement = false) => {
        const request = indexedDB.open(name, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(storeName, { keyPath: 'id', autoIncrement });
        const db = await new Promise((resolve, reject) => {
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite');
          rows.forEach(row => tx.objectStore(storeName).put(row));
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      };
      const readLive = async () => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open('douyin_backdrops_db');
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const value = await new Promise((resolve, reject) => {
          const tx = db.transaction('backdrops', 'readonly');
          const request = tx.objectStore('backdrops').get(1);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        db.close();
        return value;
      };
      const archive = async (description, isProtection = false) => {
        const parts = [];
        const sink = { async write(bytes) { parts.push(bytes.slice()); }, async close() {}, async abort() {} };
        const meta = await LocalBackupCenterCore.exportBackdropsTo(sink, { storage: localStorage, description, isProtection });
        const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
        let offset = 0;
        for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
        const fileName = 'quota-retry-' + (isProtection ? 'protection' : 'target') + '.dycbak';
        return { ...meta, fileName, file: new File([bytes], fileName, { type: 'application/octet-stream' }) };
      };

      await seed('douyin_backdrops_db', 'backdrops', [
        { id: 1, name: '目标版本', dataUrl: 'data:image/png;base64,TARGET', isMask: false, createdAt: 1 }
      ], true);
      await seed('douyin_custom_backdrop_styles_db', 'styles', []);
      localStorage.setItem('douyin_backdrop_asset_map', '{}');
      const target = await archive('quota-retry-target');
      await seed('douyin_backdrops_db', 'backdrops', [
        { id: 1, name: '当前保护版本', dataUrl: 'data:image/png;base64,PROTECTED', isMask: false, createdAt: 2 }
      ], true);
      const protectionHolder = {};
      let journalWrites = 0;
      const failingStorage = {
        getItem(key) { return localStorage.getItem(key); },
        removeItem(key) { return localStorage.removeItem(key); },
        setItem(key, value) {
          if (key === 'douyin_local_backup_center_pending_restore_v1') {
            journalWrites++;
            if (journalWrites === 2 || journalWrites === 3) {
              throw new DOMException('synthetic quota exceeded after stage creation', 'QuotaExceededError');
            }
          }
          localStorage.setItem(key, value);
        }
      };
      let firstError = '';
      try {
        await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(target.file, {
          storage: failingStorage,
          expectedBackupId: target.backupId,
          expectedDescription: target.description,
          async createProtection() {
            const protection = await archive('quota-retry-protection', true);
            protectionHolder.meta = protection;
            const verified = await BackdropPhase0ArchiveRestore.verify(protection.file);
            return { ...protection, verified: verified.valid && verified.headerIntegrity === 'sha256', category: 'backdrops' };
          }
        });
      } catch (error) { firstError = error.message; }
      const journalAfterFailure = JSON.parse(localStorage.getItem('douyin_local_backup_center_pending_restore_v1'));
      const stagedAfterFailure = (await indexedDB.databases()).map(item => item.name)
        .filter(name => name.startsWith('__phase0_restore__'));
      const liveAfterFailure = await readLive();
      const protection = protectionHolder.meta;
      // Simulate a browser that omits an existing isolated database from
      // indexedDB.databases(). The ownership registry must still reconcile it
      // into the journal; cleanup must fail closed on the inconsistent view.
      const omittedStage = stagedAfterFailure[0];
      const nativeDatabases = indexedDB.databases;
      Object.defineProperty(indexedDB, 'databases', {
        configurable: true,
        value: async function() {
          return (await nativeDatabases.call(indexedDB)).filter(item => item.name !== omittedStage);
        }
      });
      let partialEnumerationResult = null, partialEnumerationError = '';
      try {
        partialEnumerationResult = await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(protection.file, {
          storage: localStorage,
          expectedBackupId: protection.backupId,
          expectedDescription: protection.description,
          expectedFileName: protection.fileName,
          isJournalRecovery: true
        });
      } catch (error) { partialEnumerationError = error.message; }
      finally { delete indexedDB.databases; }
      const journalAfterPartialEnumeration = JSON.parse(localStorage.getItem('douyin_local_backup_center_pending_restore_v1'));
      const liveAfterPartialEnumeration = await readLive();
      const finalRetry = await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(protection.file, {
        storage: localStorage,
        expectedBackupId: protection.backupId,
        expectedDescription: protection.description,
        expectedFileName: protection.fileName,
        isJournalRecovery: true
      });
      const stagedAfterRetry = (await indexedDB.databases()).map(item => item.name)
        .filter(name => name.startsWith('__phase0_restore__'));
      const liveAfterRetry = await readLive();
      return {
        firstError, journalWrites,
        journalNamesAfterFailure: journalAfterFailure.stageDatabaseNames,
        stagedAfterFailure, liveAfterFailure: liveAfterFailure.name,
        partialEnumerationError,
        partialEnumerationPendingCleanup: partialEnumerationResult && partialEnumerationResult.pendingCleanup,
        partialEnumerationWarnings: partialEnumerationResult && partialEnumerationResult.cleanupWarnings,
        journalNamesAfterPartialEnumeration: journalAfterPartialEnumeration.stageDatabaseNames,
        liveAfterPartialEnumeration: liveAfterPartialEnumeration.name,
        retryRestored: finalRetry.restored, retryRecovery: finalRetry.recovery,
        stagedAfterRetry, liveAfterRetry: liveAfterRetry.name,
        journalAfterRetry: localStorage.getItem('douyin_local_backup_center_pending_restore_v1')
      };
    });

    assert.match(result.firstError, /QuotaExceededError|quota exceeded/i);
    assert.ok(result.stagedAfterFailure.length > 0, 'fault injection must leave a registered isolated stage');
    assert.deepEqual(result.journalNamesAfterFailure, [], 'the failed journal update must leave the initial journal unchanged');
    assert.equal(result.liveAfterFailure, '当前保护版本', 'live backdrop must remain unchanged before retry');
    assert.equal(result.partialEnumerationError, '');
    assert.equal(result.partialEnumerationPendingCleanup, true,
      'an incomplete database listing must retain the finalized journal and report pending cleanup');
    assert.ok(result.partialEnumerationWarnings.some(message => /枚举结果与实际打开结果不一致/.test(message)));
    assert.ok(result.journalNamesAfterPartialEnumeration.includes(result.stagedAfterFailure[0]),
      'ownership-registry reconciliation must persist the stage omitted by indexedDB.databases()');
    assert.equal(result.liveAfterPartialEnumeration, '当前保护版本');
    assert.equal(result.retryRestored, true);
    assert.equal(result.retryRecovery, true);
    assert.deepEqual(result.stagedAfterRetry, [], 'retry must clean both orphaned and newly-created owned stages');
    assert.equal(result.liveAfterRetry, '当前保护版本', 'retry must restore the verified protection version');
    assert.equal(result.journalAfterRetry, null);
  });
});

test('oversized asset-repair journal aborts before live writes and safely cleans owned stages', { timeout: 120000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const seed = async (name, storeName, keyPath, autoIncrement, rows) => {
        const request = indexedDB.open(name, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(storeName, { keyPath, autoIncrement });
        const db = await new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
        await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite');
          rows.forEach(row => tx.objectStore(storeName).put(row));
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      };
      const makeArchive = async (description, isProtection = false) => {
        const chunks = [];
        const sink = { async write(bytes) { chunks.push(bytes.slice()); }, async close() {}, async abort() {} };
        const meta = await LocalBackupCenterCore.exportBackdropsTo(sink, { storage: localStorage, description, isProtection });
        const bytes = new Uint8Array(chunks.reduce((sum, item) => sum + item.byteLength, 0));
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        const fileName = 'capacity-' + (isProtection ? 'protection' : 'target') + '.dycbak';
        return { ...meta, fileName, file: new File([bytes], fileName, { type: 'application/octet-stream' }) };
      };
      const targetRows = Array.from({ length: 250 }, (_, index) => ({
        id: index + 1, name: 'capacity-target-' + (index + 1),
        dataUrl: 'data:image/png;base64,AA==', isMask: false, createdAt: 100 + index
      }));
      const targetMap = {};
      targetRows.forEach(row => { targetMap[String(row.id)] = 'backdrop-1700000000000-' + (row.id + 100); });
      await seed('douyin_backdrops_db', 'backdrops', 'id', true, targetRows);
      await seed('douyin_custom_backdrop_styles_db', 'styles', 'id', false, []);
      localStorage.setItem('douyin_backdrop_asset_map', JSON.stringify(targetMap));
      const target = await makeArchive('capacity-target');

      await seed('douyin_backdrops_db', 'backdrops', 'id', true, [
        { id: 1, name: 'capacity-live-original', dataUrl: 'data:image/png;base64,ORIGINAL', isMask: false, createdAt: 1 }
      ]);
      await seed('douyin_custom_backdrop_styles_db', 'styles', 'id', false, []);
      await seed('douyin_assets_db', 'assets', 'id', false, []);
      localStorage.setItem('douyin_backdrop_asset_map', '{}');
      const storage = {
        getItem(key) { return localStorage.getItem(key); },
        removeItem(key) { return localStorage.removeItem(key); },
        setItem(key, value) { localStorage.setItem(key, value); }
      };
      let error = '';
      try {
        await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(target.file, {
          storage, expectedBackupId: target.backupId, expectedDescription: target.description,
          async createProtection() {
            const protection = await makeArchive('capacity-protection', true);
            const verified = await BackdropPhase0ArchiveRestore.verify(protection.file);
            return { ...protection, verified: verified.valid && verified.headerIntegrity === 'sha256', category: 'backdrops' };
          }
        });
      } catch (caught) { error = caught.message; }
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_backdrops_db');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const live = await new Promise((resolve, reject) => {
        const tx = db.transaction('backdrops', 'readonly');
        const request = tx.objectStore('backdrops').get(1);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      db.close();
      return {
        error, liveName: live.name, liveData: live.dataUrl,
        map: localStorage.getItem('douyin_backdrop_asset_map'),
        stages: (await indexedDB.databases()).map(item => item.name).filter(name => name.startsWith('__phase0_restore__')),
        journal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1')
      };
    });
    assert.match(result.error, /超过安全容量上限/);
    assert.equal(result.liveName, 'capacity-live-original');
    assert.equal(result.liveData, 'data:image/png;base64,ORIGINAL');
    assert.equal(result.map, '{}');
    assert.deepEqual(result.stages, []);
    assert.equal(result.journal, null);
  });
});


test('backdrop restore: live database absence and schema drift fail closed before any restore write', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const seed = async (name, storeName, keyPath, autoIncrement, rows = []) => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(name, 1);
          request.onupgradeneeded = () => request.result.createObjectStore(storeName, { keyPath, autoIncrement });
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite');
          rows.forEach(row => tx.objectStore(storeName).put(row));
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('seed aborted'));
        });
        db.close();
      };
      const stageBackdrop = '__phase0_restore__schema_backdrop__00000000-0000-4000-8000-000000000041';
      const stageStyle = '__phase0_restore__schema_style__00000000-0000-4000-8000-000000000042';
      const stageSettings = '__phase0_restore__schema_settings__00000000-0000-4000-8000-000000000043';
      await seed(stageBackdrop, 'backdrops', 'id', true);
      await seed(stageStyle, 'styles', 'id', false);
      await seed(stageSettings, 'settings', 'key', false, [
        { key: 'douyin_backdrop_asset_map', present: false, value: null }
      ]);
      await seed('douyin_custom_backdrop_styles_db', 'styles', 'id', false);
      const stage = {
        valid: true,
        databases: [
          { sourceName: 'douyin_backdrops_db', name: stageBackdrop },
          { sourceName: 'douyin_custom_backdrop_styles_db', name: stageStyle },
          { sourceName: '__local_backup_center_backdrop_settings__', name: stageSettings }
        ]
      };
      let missingError = '';
      try { await LocalBackupCenterBackdropsRestore.assertLiveMatchesStage(stage, localStorage); }
      catch (error) { missingError = error.message; }
      await seed('douyin_backdrops_db', 'backdrops', 'otherId', true);
      let schemaError = '';
      try { await LocalBackupCenterBackdropsRestore.assertLiveMatchesStage(stage, localStorage); }
      catch (error) { schemaError = error.message; }
      return { missingError, schemaError };
    });
    assert.match(result.missingError, /数据库存在状态发生变化/);
    assert.match(result.schemaError, /数据库结构发生变化/);
  });
});

