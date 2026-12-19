import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

async function withPage(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-style-pack-restore-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>style pack restore</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    for (const file of [
      'backdrop-phase0-record-codec.js',
      'backdrop-phase0-chunk-builder.js',
      'backdrop-phase0-archive-frames.js',
      'backdrop-phase0-cursor-reader.js',
      'backdrop-phase0-archive-restore.js',
      'backdrop-phase0-quarantine.js',
      'style-pack-store.js',
      'style-pack-evolve.js',
      'style-pack-policy.js',
      'style-pack-image-data.js',
      'style-pack-streaming-hash.js',
      'style-pack-dependency-closure.js',
      'style-pack-local-dependency-resolver.js',
      'style-pack-dependency-restore.js',
      'local-backup-center.js',
      'local-backup-center-style-packs-restore.js'
    ]) {
      await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/' + file) });
    }
    await run(page);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('style pack restore merges current-only packs/categories and leaves effects/backdrops/projects untouched', { timeout: 120000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const seed = async (name, storeName, rows, withIndex = false) => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(name, 1);
          request.onupgradeneeded = () => {
            const store = request.result.createObjectStore(storeName, { keyPath: 'id' });
            if (withIndex) store.createIndex('createdAt', 'createdAt', { unique: false });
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
        db.close();
      };
      const del = async (name, storeName, key) => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(name);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite');
          tx.objectStore(storeName).delete(key);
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
      const archive = async (description, rows, categories, evolve, policy, isProtection = false) => {
        await seed('douyin_style_packs_db', 'packs', rows, true);
        localStorage.setItem('douyin_style_pack_categories_v1', JSON.stringify(categories));
        localStorage.setItem('douyin_style_pack_evolve_settings_v1', JSON.stringify(evolve));
        localStorage.setItem('douyin_style_pack_policy_baseline_v1', JSON.stringify(policy));
        const parts = [];
        const sink = { async write(bytes) { parts.push(bytes.slice()); }, async close() {}, async abort() {} };
        const meta = await LocalBackupCenterCore.exportStylePacksTo(sink, {
          storage: localStorage, description, isProtection
        });
        const size = parts.reduce((sum, item) => sum + item.byteLength, 0);
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
        return { ...meta, fileName: 'style-pack-' + (isProtection ? 'protection' : 'target') + '.dycbak',
          file: new File([bytes], 'style-pack-synthetic.dycbak', { type: 'application/octet-stream' }) };
      };
      const target = await archive('目标样式包版本', [
        { id: 'pack-1', version: 1, name: '目标版本风格包', categoryId: 'cat-old', style: { color: '#123456' }, effects: [], backdrop: null, background: { type: 'image', imageUrl: 'data:image/png;base64,iVBORw0KGgoA' + 'AAAA'.repeat(10 * 1024 * 1024) }, createdAt: 100, updatedAt: 100 },
        { id: 'pack-3', version: 1, name: '目标新增风格包', categoryId: 'cat-old', style: { color: '#654321' }, effects: [], backdrop: null, background: null, createdAt: 101, updatedAt: 101 }
      ], [
        { id: 'uncategorized', name: '未分类', builtin: true },
        { id: 'cat-old', name: '备份分类', builtin: false }
      ], { enabled: true, minImpressions: 20, minTryons: 8 }, { samples: 20, applyRate: 0.5, undoRate: 0.2, skipRate: 0.3, updatedAt: 100 });

      await seed('douyin_style_packs_db', 'packs', [
        { id: 'pack-1', version: 1, name: '当前修改风格包', categoryId: 'cat-current', style: { color: '#ff0000' }, effects: [], backdrop: null, background: null, createdAt: 100, updatedAt: 200 },
        { id: 'pack-2', version: 1, name: '当前独有风格包', categoryId: 'cat-current', style: { color: '#00ff00' }, effects: [], backdrop: null, background: null, createdAt: 201, updatedAt: 201 }
      ], true);
      localStorage.setItem('douyin_style_pack_categories_v1', JSON.stringify([
        { id: 'uncategorized', name: '未分类', builtin: true },
        { id: 'cat-current', name: '当前分类', builtin: false }
      ]));
      localStorage.setItem('douyin_style_pack_evolve_settings_v1', '{"enabled":false,"minImpressions":99}');
      localStorage.setItem('douyin_style_pack_policy_baseline_v1', '{"samples":99,"applyRate":0.1}');
      await seed('douyin_effects_db', 'effects', [{ id: 'effect-sentinel', name: 'EFFECT_UNTOUCHED' }]);
      await seed('douyin_backdrops_db', 'backdrops', [{ id: 9, name: 'BACKDROP_UNTOUCHED' }]);
      await seed('douyin_cover_projects_db', 'projects', [{ id: 'project-sentinel', title: 'PROJECT_UNTOUCHED' }]);

      let protection;
      let ownershipJournalAtCleanup = null;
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
      const restored = await LocalBackupCenterStylePacksRestore.restoreStylePacksFrom(target.file, {
        storage: localStorage,
        expectedBackupId: target.backupId,
        expectedDescription: target.description,
        async createProtection() {
          protection = await archive('恢复前保护点 · 样式包', [
            { id: 'pack-1', version: 1, name: '当前修改风格包', categoryId: 'cat-current', style: { color: '#ff0000' }, effects: [], backdrop: null, background: null, createdAt: 100, updatedAt: 200 },
            { id: 'pack-2', version: 1, name: '当前独有风格包', categoryId: 'cat-current', style: { color: '#00ff00' }, effects: [], backdrop: null, background: null, createdAt: 201, updatedAt: 201 }
          ], [
            { id: 'uncategorized', name: '未分类', builtin: true },
            { id: 'cat-current', name: '当前分类', builtin: false }
          ], { enabled: false, minImpressions: 99 }, { samples: 99, applyRate: 0.1 }, true);
          const verified = await BackdropPhase0ArchiveRestore.verify(protection.file);
          return { ...protection, verified: verified.valid && verified.headerIntegrity === 'sha256', category: 'style_packs' };
        }
      });

      const pack1 = await read('douyin_style_packs_db', 'packs', 'pack-1');
      const pack2 = await read('douyin_style_packs_db', 'packs', 'pack-2');
      const pack3 = await read('douyin_style_packs_db', 'packs', 'pack-3');
      const output = {
        restored: restored.restored,
        restoredPackCount: restored.restoredPackCount,
        retainedCurrentOnlyPackCount: restored.retainedCurrentOnlyPackCount,
        protectionVerified: restored.protection.verified,
        protectionMarked: restored.protection.header.categoryBackup.isProtection,
        pack1Name: pack1.name,
        pack1Color: pack1.style.color,
        pack1BackgroundLength: pack1.background.imageUrl.length,
        pack2Name: pack2.name,
        pack3Name: pack3.name,
        categories: JSON.parse(localStorage.getItem('douyin_style_pack_categories_v1')),
        evolve: JSON.parse(localStorage.getItem('douyin_style_pack_evolve_settings_v1')),
        policy: JSON.parse(localStorage.getItem('douyin_style_pack_policy_baseline_v1')),
        unrelatedEffect: (await read('douyin_effects_db', 'effects', 'effect-sentinel')).name,
        unrelatedBackdrop: (await read('douyin_backdrops_db', 'backdrops', 9)).name,
        unrelatedProject: (await read('douyin_cover_projects_db', 'projects', 'project-sentinel')).title,
        stageNames: (await indexedDB.databases()).map(db => db.name).filter(name => name.startsWith('__phase0_restore__')),
        ownershipJournalAtCleanup,
        pendingJournal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1'),
        cleanupWarnings: restored.cleanupWarnings
      };
      const names = ['douyin_style_packs_db','douyin_effects_db','douyin_backdrops_db','douyin_cover_projects_db'];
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
    assert.equal(result.restoredPackCount, 2);
    assert.equal(result.retainedCurrentOnlyPackCount, 1);
    assert.equal(result.protectionVerified, true);
    assert.equal(result.protectionMarked, true);
    assert.equal(result.pack1Name, '目标版本风格包');
    assert.equal(result.pack1Color, '#123456');
    assert.equal(result.pack1BackgroundLength, 'data:image/png;base64,iVBORw0KGgoA'.length + 4 * 10 * 1024 * 1024);
    assert.equal(result.pack2Name, '当前独有风格包');
    assert.equal(result.pack3Name, '目标新增风格包');
    assert.deepEqual(result.categories.map(item => item.id), ['uncategorized','cat-old','cat-current']);
    assert.equal(result.evolve.enabled, true);
    assert.equal(result.evolve.minImpressions, 20);
    assert.equal(result.policy.samples, 20);
    assert.equal(result.unrelatedEffect, 'EFFECT_UNTOUCHED');
    assert.equal(result.unrelatedBackdrop, 'BACKDROP_UNTOUCHED');
    assert.equal(result.unrelatedProject, 'PROJECT_UNTOUCHED');
    assert.deepEqual(result.stageNames, []);
    assert.ok(result.ownershipJournalAtCleanup, 'ownership Journal must be durable before the first stage deletion');
    assert.ok(['completed', 'rolled-back'].includes(result.ownershipJournalAtCleanup.phase));
    assert.ok(result.ownershipJournalAtCleanup.names.length > 0);
    assert.equal(result.ownershipJournalAtCleanup.names.length, result.ownershipJournalAtCleanup.ownership.length);
    assert.ok(result.ownershipJournalAtCleanup.ownership.every((proof, index) =>
      proof.name === result.ownershipJournalAtCleanup.names[index] &&
      proof.operationId === result.ownershipJournalAtCleanup.operationId &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(proof.ownerToken) &&
      /^[0-9a-f]{64}$/.test(proof.schemaSha256)));
    assert.equal(result.pendingJournal, null);
    assert.deepEqual(result.cleanupWarnings, []);
  });
});

test('style pack restore automatically rolls back exact pack/category/config state when a setting write fails', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const seed = async (rows) => {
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
          tx.objectStore('packs').clear();
          rows.forEach(row => tx.objectStore('packs').put(row));
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      };
      const readAll = async () => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open('douyin_style_packs_db');
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const rows = await new Promise((resolve, reject) => {
          const tx = db.transaction('packs', 'readonly');
          const request = tx.objectStore('packs').getAll();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        db.close();
        return rows.sort((a,b)=>a.id.localeCompare(b.id));
      };
      const makeArchive = async (description, rows, categories, evolve, policy, isProtection = false) => {
        await seed(rows);
        localStorage.setItem('douyin_style_pack_categories_v1', JSON.stringify(categories));
        localStorage.setItem('douyin_style_pack_evolve_settings_v1', JSON.stringify(evolve));
        localStorage.setItem('douyin_style_pack_policy_baseline_v1', JSON.stringify(policy));
        const parts = [];
        const sink = { async write(bytes) { parts.push(bytes.slice()); }, async close() {}, async abort() {} };
        const meta = await LocalBackupCenterCore.exportStylePacksTo(sink, { storage: localStorage, description, isProtection });
        const size = parts.reduce((sum, item) => sum + item.byteLength, 0);
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
        return { ...meta, fileName: 'style-pack-' + (isProtection ? 'protection' : 'target') + '.dycbak',
          file: new File([bytes], 'style-pack-rollback.dycbak', { type: 'application/octet-stream' }) };
      };
      const target = await makeArchive('目标版本', [
        { id: 'pack-1', name: '目标pack1', style: { color: '#111111' }, createdAt: 1, updatedAt: 1 },
        { id: 'pack-3', name: '目标pack3', style: { color: '#333333' }, createdAt: 3, updatedAt: 3 }
      ], [{ id: 'uncategorized', name: '未分类', builtin: true }, { id: 'cat-target', name: '目标分类', builtin: false }],
      { enabled: true, minImpressions: 20 }, { samples: 20, applyRate: 0.4 });

      const currentRows = [
        { id: 'pack-1', name: '当前pack1', style: { color: '#aaaaaa' }, createdAt: 1, updatedAt: 2 },
        { id: 'pack-2', name: '当前pack2', style: { color: '#bbbbbb' }, createdAt: 2, updatedAt: 2 }
      ];
      const currentCategories = [{ id: 'uncategorized', name: '未分类', builtin: true }, { id: 'cat-current', name: '当前分类', builtin: false }];
      const currentEvolve = { enabled: false, minImpressions: 99 };
      const currentPolicy = { samples: 99, applyRate: 0.1 };
      await seed(currentRows);
      localStorage.setItem('douyin_style_pack_categories_v1', JSON.stringify(currentCategories));
      localStorage.setItem('douyin_style_pack_evolve_settings_v1', JSON.stringify(currentEvolve));
      localStorage.setItem('douyin_style_pack_policy_baseline_v1', JSON.stringify(currentPolicy));

      let protection;
      let failOnce = true;
      const storage = {
        getItem(key) { return localStorage.getItem(key); },
        setItem(key, value) {
          if (key === 'douyin_style_pack_policy_baseline_v1' && failOnce) {
            failOnce = false;
            throw new Error('synthetic policy baseline quota failure');
          }
          localStorage.setItem(key, value);
        },
        removeItem(key) { localStorage.removeItem(key); }
      };
      let message = '';
      try {
        await LocalBackupCenterStylePacksRestore.restoreStylePacksFrom(target.file, {
          storage,
          expectedBackupId: target.backupId,
          expectedDescription: target.description,
          async createProtection() {
            protection = await makeArchive('恢复前保护点 · 样式包', currentRows, currentCategories, currentEvolve, currentPolicy, true);
            const verified = await BackdropPhase0ArchiveRestore.verify(protection.file);
            return { ...protection, verified: verified.valid, category: 'style_packs' };
          }
        });
      } catch (error) { message = error.message; }
      const rows = await readAll();
      const output = {
        message,
        rows,
        categories: JSON.parse(localStorage.getItem('douyin_style_pack_categories_v1')),
        evolve: JSON.parse(localStorage.getItem('douyin_style_pack_evolve_settings_v1')),
        policy: JSON.parse(localStorage.getItem('douyin_style_pack_policy_baseline_v1')),
        pendingJournal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1'),
        stageNames: (await indexedDB.databases()).map(db => db.name).filter(name => name.startsWith('__phase0_restore__'))
      };
      await new Promise(resolve => {
        const request = indexedDB.deleteDatabase('douyin_style_packs_db');
        request.onsuccess = request.onerror = request.onblocked = resolve;
      });
      return output;
    });
    assert.match(result.message, /已恢复样式包和设置的保护版本/);
    assert.match(result.message, /新增依赖可能仍被保留/);
    assert.deepEqual(result.rows.map(item => [item.id,item.name,item.style.color]), [
      ['pack-1','当前pack1','#aaaaaa'],
      ['pack-2','当前pack2','#bbbbbb']
    ]);
    assert.deepEqual(result.categories.map(item => item.id), ['uncategorized','cat-current']);
    assert.deepEqual(result.evolve, { enabled: false, minImpressions: 99 });
    assert.deepEqual(result.policy, { samples: 99, applyRate: 0.1 });
    assert.equal(result.pendingJournal, null);
    assert.deepEqual(result.stageNames, []);
  });
});

test('interrupted style pack restore is recovered from its persisted protection version and blocks pack edits', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const seed = async rows => {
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
          tx.objectStore('packs').clear();
          rows.forEach(row => tx.objectStore('packs').put(row));
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      };
      const readAll = async () => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open('douyin_style_packs_db');
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const rows = await new Promise((resolve, reject) => {
          const tx = db.transaction('packs', 'readonly');
          const request = tx.objectStore('packs').getAll();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        db.close();
        return rows.sort((a,b)=>a.id.localeCompare(b.id));
      };
      const makeArchive = async (description, rows, categories, evolve, policy, isProtection = false) => {
        await seed(rows);
        localStorage.setItem('douyin_style_pack_categories_v1', JSON.stringify(categories));
        localStorage.setItem('douyin_style_pack_evolve_settings_v1', JSON.stringify(evolve));
        localStorage.setItem('douyin_style_pack_policy_baseline_v1', JSON.stringify(policy));
        const parts = [];
        const sink = { async write(bytes) { parts.push(bytes.slice()); }, async close() {}, async abort() {} };
        const meta = await LocalBackupCenterCore.exportStylePacksTo(sink, { storage: localStorage, description, isProtection });
        const size = parts.reduce((sum, item) => sum + item.byteLength, 0);
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
        return { ...meta, fileName: 'style-pack-protection.dycbak',
          file: new File([bytes], 'style-pack-protection.dycbak', { type: 'application/octet-stream' }) };
      };
      const protectionRows = [
        { id: 'pack-1', name: '操作前pack1', style: { color: '#111111' }, createdAt: 1, updatedAt: 1 }
      ];
      const protection = await makeArchive('恢复前保护点 · 样式包', protectionRows,
        [{ id: 'uncategorized', name: '未分类', builtin: true }, { id: 'cat-before', name: '操作前分类', builtin: false }],
        { enabled: true, minImpressions: 20 }, { samples: 20, applyRate: 0.4 }, true);
      await seed([
        { id: 'pack-1', name: '中断后pack1', style: { color: '#aaaaaa' }, createdAt: 1, updatedAt: 2 },
        { id: 'pack-2', name: '中断新增pack2', style: { color: '#bbbbbb' }, createdAt: 2, updatedAt: 2 }
      ]);
      localStorage.setItem('douyin_style_pack_categories_v1', JSON.stringify([
        { id: 'uncategorized', name: '未分类', builtin: true },
        { id: 'cat-after', name: '中断后分类', builtin: false }
      ]));
      localStorage.setItem('douyin_style_pack_evolve_settings_v1', '{"enabled":false}');
      localStorage.setItem('douyin_style_pack_policy_baseline_v1', '{"samples":99}');
      localStorage.setItem('douyin_local_backup_center_pending_restore_v1', JSON.stringify({
        version: 1,
        category: 'style_packs',
        operationId: '77777777-7777-4777-8777-777777777777',
        phase: 'applying',
        targetBackupId: 'synthetic-style-pack-target',
        targetFileName: 'target.dycbak',
        protectionBackupId: protection.backupId,
        protectionFileName: protection.fileName,
        protectionDescription: protection.description,
        stageDatabaseNames: [],
        stageOwnership: [],
        startedAt: new Date().toISOString()
      }));
      let editBlocked = false;
      let settingsWriteBlocked = false;
      try { await StylePackStore.put({ id: 'pack-should-not-write', name: 'blocked', createdAt: 3 }); }
      catch (error) { editBlocked = /样式包恢复尚未完成/.test(error.message); }
      try { StylePackEvolve.saveSettings({ enabled: false }); }
      catch (error) { settingsWriteBlocked = /样式包恢复尚未完成/.test(error.message); }

      const recovered = await LocalBackupCenterStylePacksRestore.restoreStylePacksFrom(protection.file, {
        storage: localStorage,
        expectedBackupId: protection.backupId,
        expectedDescription: protection.description,
        expectedFileName: protection.fileName,
        isJournalRecovery: true
      });
      const rows = await readAll();
      const output = {
        recovered: recovered.recovery,
        editBlocked,
        settingsWriteBlocked,
        rows,
        categories: JSON.parse(localStorage.getItem('douyin_style_pack_categories_v1')),
        evolve: JSON.parse(localStorage.getItem('douyin_style_pack_evolve_settings_v1')),
        policy: JSON.parse(localStorage.getItem('douyin_style_pack_policy_baseline_v1')),
        pendingJournal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1'),
        stageNames: (await indexedDB.databases()).map(db => db.name).filter(name => name.startsWith('__phase0_restore__'))
      };
      const request = indexedDB.deleteDatabase('douyin_style_packs_db');
      await new Promise(resolve => { request.onsuccess = request.onerror = request.onblocked = resolve; });
      return output;
    });
    assert.equal(result.recovered, true);
    assert.equal(result.editBlocked, true);
    assert.equal(result.settingsWriteBlocked, true);
    assert.deepEqual(result.rows.map(item => [item.id,item.name]), [['pack-1','操作前pack1']]);
    assert.deepEqual(result.categories.map(item => item.id), ['uncategorized','cat-before']);
    assert.deepEqual(result.evolve, { enabled: true, minImpressions: 20 });
    assert.deepEqual(result.policy, { samples: 20, applyRate: 0.4 });
    assert.equal(result.pendingJournal, null);
    assert.deepEqual(result.stageNames, []);
  });
});


test('remaps a conflicting custom effect ID and preserves the current effect', { timeout: 120000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const seed = async (name, storeName, rows, withIndex = false) => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(name, 1);
          request.onupgradeneeded = () => {
            const store = request.result.createObjectStore(storeName, { keyPath: 'id' });
            if (withIndex) store.createIndex('createdAt', 'createdAt', { unique: false });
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
        db.close();
      };
      const put = async (name, storeName, row) => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(name);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite');
          tx.objectStore(storeName).put(row);
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      };
      const makeArchive = async (description, isProtection = false) => {
        const writes = [];
        const sink = {
          async write(bytes) { writes.push(bytes.slice()); },
          async close() {},
          async abort() {}
        };
        const result = await LocalBackupCenterCore.exportStylePacksTo(sink, {
          storage: localStorage, description, isProtection
        });
        const size = writes.reduce((sum, part) => sum + part.byteLength, 0);
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const part of writes) { bytes.set(part, offset); offset += part.byteLength; }
        return {
          file: new File([bytes], description + '.dycbak', { type: 'application/octet-stream' }),
          backupId: result.backupId,
          description
        };
      };

      await seed('douyin_style_packs_db', 'packs', [
        { id: 'pack-target', name: '带自定义特效的备份包', effects: [{ id: 'effect-one' }], backdrop: null, background: null, createdAt: 1, updatedAt: 1 }
      ], true);
      await seed('douyin_effects_db', 'effects', [
        { id: 'effect-one', name: '原始特效', template: '.original{}', params: { intensity: 0.4 } }
      ]);
      window.VisualRegistry = { getPreset(id) { return id === 'effect-one' ? { custom: true } : null; } };
      localStorage.setItem('douyin_style_pack_categories_v1', '[{"id":"uncategorized","name":"未分类","builtin":true}]');
      localStorage.setItem('douyin_style_pack_evolve_settings_v1', '{"enabled":true}');
      localStorage.setItem('douyin_style_pack_policy_baseline_v1', '{"samples":1}');

      const target = await makeArchive('目标依赖版本');
      await put('douyin_style_packs_db', 'packs', {
        id: 'pack-current', name: '当前本地包', effects: [], backdrop: null, background: null, createdAt: 2, updatedAt: 2
      });
      await put('douyin_effects_db', 'effects', {
        id: 'effect-one', name: '同ID但内容已变', template: '.changed{}', params: { intensity: 0.9 }
      });
      const livePack = { effects: [{ id: 'effect-one' }] };
      const liveResolver = StylePackLocalDependencyResolver.create({ packs: [livePack] });
      const liveManifest = await StylePackDependencyClosure.createManifest([livePack], liveResolver.resolve);

      let protection;
      const restored = await LocalBackupCenterStylePacksRestore.restoreStylePacksFrom(target.file, {
        storage: localStorage,
        createProtection: async () => {
          protection = await makeArchive('恢复前保护点', true);
          return {
            file: protection.file,
            backupId: protection.backupId,
            fileName: 'protection.dycbak',
            description: protection.description,
            verified: true,
            category: 'style_packs'
          };
        }
      });

      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_style_packs_db');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const current = await new Promise((resolve, reject) => {
        const tx = db.transaction('packs', 'readonly');
        const request = tx.objectStore('packs').get('pack-current');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const targetLive = await new Promise((resolve, reject) => {
        const tx = db.transaction('packs', 'readonly');
        const request = tx.objectStore('packs').get('pack-target');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      db.close();
      const effectDb = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_effects_db');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const effects = await new Promise((resolve, reject) => {
        const tx = effectDb.transaction('effects', 'readonly');
        const request = tx.objectStore('effects').getAll();
        request.onsuccess = () => resolve(request.result || []);
        request.onerror = () => reject(request.error);
      });
      effectDb.close();
      const originalEffect = effects.find(item => item.id === 'effect-one');
      const restoredEffect = effects.find(item => item.id === targetLive?.effects?.[0]?.id);
      const pending = localStorage.getItem('douyin_local_backup_center_pending_restore_v1');
      return {
        restored: restored.restored,
        dependencyIdRemapped: targetLive?.effects?.[0]?.id !== 'effect-one',
        targetEffectTemplate: restoredEffect?.template,
        originalEffectTemplate: originalEffect?.template,
        currentPackPreserved: current?.id === 'pack-current',
        noJournalWritten: pending === null
      };
    });

    assert.equal(result.restored, true);
    assert.equal(result.dependencyIdRemapped, true);
    assert.equal(result.targetEffectTemplate, '.original{}');
    assert.equal(result.originalEffectTemplate, '.changed{}');
    assert.equal(result.currentPackPreserved, true);
    assert.equal(result.noJournalWritten, true);
  });
});


test('restores missing and conflicting style-pack dependencies across all custom resource stores', { timeout: 120000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const makePng = color => {
        const canvas = document.createElement('canvas');
        canvas.width = 1; canvas.height = 1;
        const context = canvas.getContext('2d');
        context.fillStyle = color; context.fillRect(0, 0, 1, 1);
        return canvas.toDataURL('image/png');
      };
      const originalPng = makePng('#e53935');
      const changedPng = makePng('#1e88e5');
      const seed = async (name, storeName, rows, options = {}) => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(name, 1);
          request.onupgradeneeded = () => {
            const store = request.result.createObjectStore(storeName, {
              keyPath: 'id', autoIncrement: options.autoIncrement === true
            });
            (options.indexes || []).forEach(index => store.createIndex(index.name, index.keyPath, {
              unique: false, multiEntry: index.multiEntry === true
            }));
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
        db.close();
      };
      const put = async (name, storeName, row) => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(name);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite');
          tx.objectStore(storeName).put(row);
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
      const del = async (name, storeName, key) => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(name);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite');
          tx.objectStore(storeName).delete(key);
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error || new Error('删除合成测试记录失败。'));
          tx.onabort = () => reject(tx.error || new Error('删除合成测试记录事务中止。'));
        });
        db.close();
      };
      const makeArchive = async (description, isProtection = false) => {
        const writes = [];
        const sink = {
          async write(bytes) { writes.push(bytes.slice()); },
          async close() {},
          async abort() {}
        };
        const result = await LocalBackupCenterCore.exportStylePacksTo(sink, {
          storage: localStorage, description, isProtection
        });
        const size = writes.reduce((sum, part) => sum + part.byteLength, 0);
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const part of writes) { bytes.set(part, offset); offset += part.byteLength; }
        return {
          file: new File([bytes], description + '.dycbak', { type: 'application/octet-stream' }),
          backupId: result.backupId,
          description
        };
      };

      const originalEffect = {
        id: 'effect-one', name: '原始特效', template: '.original{}',
        params: { intensity: 0.4 }, hidden: false, deleted: false
      };
      const originalBackdrop = {
        id: 9, name: '原始图片底衬', dataUrl: originalPng, isMask: false, createdAt: 100
      };
      const originalCss = {
        id: 'bcs-12345678', format: 'douyin-custom-backdrop', version: 1,
        name: '原始CSS底衬', css: 'background-color:#fff', before: '', after: '', createdAt: 100
      };
      const originalAsset = {
        id: 'bgImage-original', type: 'bgImage', name: '原始背景图',
        data: originalPng, tags: ['bgImage'], source: 'user', colorable: false, createdAt: 100
      };
      await seed('douyin_style_packs_db', 'packs', [
        {
          id: 'pack-dependency-closure', name: '图片依赖测试包',
          effects: [{ id: 'effect-one', params: { intensity: 0.4 } }],
          backdrop: { type: 'custom', customId: 9, opacity: 1 },
          background: { type: 'image', customImageId: 17 },
          createdAt: 1, updatedAt: 1
        },
        {
          id: 'pack-css-closure', name: 'CSS底衬依赖测试包',
          effects: [], backdrop: { type: 'custom-css', customStyleId: 'bcs-12345678', opacity: 1 },
          background: null, createdAt: 2, updatedAt: 2
        }
      ], { indexes: [{ name: 'createdAt', keyPath: 'createdAt' }] });
      await seed('douyin_effects_db', 'effects', [originalEffect]);
      await seed('douyin_backdrops_db', 'backdrops', [originalBackdrop], { autoIncrement: true });
      await seed('douyin_custom_backdrop_styles_db', 'styles', [originalCss]);
      await seed('douyin_assets_db', 'assets', [originalAsset], {
        indexes: [
          { name: 'type', keyPath: 'type' },
          { name: 'tags', keyPath: 'tags', multiEntry: true },
          { name: 'source', keyPath: 'source' }
        ]
      });
      localStorage.setItem('douyin_bgimage_asset_map', JSON.stringify({ 17: 'bgImage-original' }));
      window.VisualRegistry = {
        getSnapshot() { return { presets: [{ id: 'effect-one', custom: true }] }; },
        getPreset(id) {
          return id === 'effect-one' || String(id).startsWith('effect-restore-')
            ? { id, custom: true } : null;
        }
      };
      localStorage.setItem('douyin_style_pack_categories_v1', '[{"id":"uncategorized","name":"未分类","builtin":true}]');
      localStorage.setItem('douyin_style_pack_evolve_settings_v1', '{"enabled":true}');
      localStorage.setItem('douyin_style_pack_policy_baseline_v1', '{"samples":1}');

      const target = await makeArchive('四类依赖原始版本');
      await put('douyin_effects_db', 'effects', {
        ...originalEffect, name: '当前特效', template: '.changed{}', params: { intensity: 0.9 }
      });
      await put('douyin_backdrops_db', 'backdrops', {
        ...originalBackdrop, name: '当前图片底衬', dataUrl: changedPng
      });
      // Same semantic backdrop content under another ID must be reused, not duplicated.
      await put('douyin_backdrops_db', 'backdrops', {
        ...originalBackdrop, id: 10, name: '本地同内容但不同名称的底衬', createdAt: 200
      });
      await put('douyin_custom_backdrop_styles_db', 'styles', {
        ...originalCss, name: '当前CSS底衬', css: 'background-color:#000'
      });
      await put('douyin_assets_db', 'assets', {
        ...originalAsset, name: '当前背景图', data: changedPng
      });
      // The CSS dependency is absent at restore time; the other three IDs conflict.
      await del('douyin_custom_backdrop_styles_db', 'styles', 'bcs-12345678');
      await del('douyin_style_packs_db', 'packs', 'pack-dependency-closure');
      await del('douyin_style_packs_db', 'packs', 'pack-css-closure');
      await put('douyin_style_packs_db', 'packs', {
        id: 'pack-current', name: '恢复时当前独有包',
        effects: [], backdrop: null, background: null, createdAt: 3, updatedAt: 3
      });

      const protection = await makeArchive('四类依赖恢复前保护点', true);
      const restored = await LocalBackupCenterStylePacksRestore.restoreStylePacksFrom(target.file, {
        storage: localStorage,
        createProtection: async () => ({
          file: protection.file,
          backupId: protection.backupId,
          fileName: 'protection.dycbak',
          description: protection.description,
          verified: true,
          category: 'style_packs'
        })
      });

      const pack = await read('douyin_style_packs_db', 'packs', 'pack-dependency-closure');
      const cssPack = await read('douyin_style_packs_db', 'packs', 'pack-css-closure');
      const currentPack = await read('douyin_style_packs_db', 'packs', 'pack-current');
      const effect = await read('douyin_effects_db', 'effects', pack.effects[0].id);
      const oldEffect = await read('douyin_effects_db', 'effects', 'effect-one');
      const backdrop = await read('douyin_backdrops_db', 'backdrops', pack.backdrop.customId);
      const oldBackdrop = await read('douyin_backdrops_db', 'backdrops', 9);
      const css = await read('douyin_custom_backdrop_styles_db', 'styles', cssPack.backdrop.customStyleId);
      const oldCss = await read('douyin_custom_backdrop_styles_db', 'styles', 'bcs-12345678');
      const asset = await read('douyin_assets_db', 'assets', pack.background.customImageId);
      const oldAsset = await read('douyin_assets_db', 'assets', 'bgImage-original');
      return {
        restored: restored.restored,
        dependencySummary: restored.dependencySummary,
        effectRemapped: pack.effects[0].id !== 'effect-one',
        effectRestored: effect?.template === '.original{}',
        oldEffectPreserved: oldEffect?.template === '.changed{}',
        backdropRemapped: pack.backdrop.customId !== 9,
        backdropReusedEquivalent: pack.backdrop.customId === 10,
        backdropRestored: backdrop?.dataUrl === originalPng,
        oldBackdropPreserved: oldBackdrop?.dataUrl === changedPng,
        cssRemapped: cssPack.backdrop.customStyleId !== 'bcs-12345678',
        cssRestored: css?.css === 'background-color:#fff',
        cssRestoredUnderOriginalId: cssPack.backdrop.customStyleId === 'bcs-12345678' && css?.css === 'background-color:#fff',
        currentPackPreserved: currentPack?.name === '恢复时当前独有包',
        assetRemapped: pack.background.customImageId !== 17 && pack.background.customImageId !== 'bgImage-original',
        assetRestored: asset?.data === originalPng && asset?.type === 'bgImage',
        oldAssetPreserved: oldAsset?.data === changedPng,
        noJournal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1') === null
      };
    });

    assert.equal(result.restored, true);
    assert.deepEqual(result.dependencySummary, { addedCount: 3, reusedCount: 1, remappedCount: 3 });
    assert.equal(result.effectRemapped, true);
    assert.equal(result.effectRestored, true);
    assert.equal(result.oldEffectPreserved, true);
    assert.equal(result.backdropRemapped, true);
    assert.equal(result.backdropReusedEquivalent, true, '同内容不同ID应优先复用现有底衬');
    assert.equal(result.backdropRestored, true);
    assert.equal(result.oldBackdropPreserved, true);
    assert.equal(result.cssRemapped, false, '缺失CSS依赖应在原ID下补齐，不应无故重映射');
    assert.equal(result.cssRestored, true);
    assert.equal(result.cssRestoredUnderOriginalId, true);
    assert.equal(result.currentPackPreserved, true);
    assert.equal(result.assetRemapped, true);
    assert.equal(result.assetRestored, true);
    assert.equal(result.oldAssetPreserved, true);
    assert.equal(result.noJournal, true);
  });
});


test('fails closed before writing when a required AssetRegistry index is missing', { timeout: 120000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const makePng = () => {
        const canvas = document.createElement('canvas');
        canvas.width = 1; canvas.height = 1;
        return canvas.toDataURL('image/png');
      };
      const seed = async (name, storeName, rows, options = {}) => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(name, 1);
          request.onupgradeneeded = () => {
            const store = request.result.createObjectStore(storeName, {
              keyPath: options.keyPath || 'id',
              autoIncrement: options.autoIncrement === true
            });
            (options.indexes || []).forEach(index => store.createIndex(index.name, index.keyPath, {
              unique: index.unique === true,
              multiEntry: index.multiEntry === true
            }));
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
        db.close();
      };
      const sourceRecord = { id: 'bgImage-source', type: 'bgImage', data: makePng() };
      const targetRecord = { ...sourceRecord, id: 'bgImage-target' };
      const payloadKey = 'backgroundImage:string:bgImage-source';
      await seed('douyin_assets_db', 'assets', [], {
        indexes: [
          { name: 'type', keyPath: 'type' },
          { name: 'source', keyPath: 'source' }
        ]
      });
      await seed('synthetic_style_pack_dependency_stage', 'dependencies', [{
        key: payloadKey,
        record: sourceRecord
      }], { keyPath: 'key' });
      let error = null;
      try {
        await StylePackDependencyRestore.applyPlan({
          databases: [{
            sourceName: '__local_backup_center_style_pack_dependencies__',
            name: 'synthetic_style_pack_dependency_stage'
          }]
        }, {
          writes: [{
            type: 'backgroundImage',
            id: 'bgImage-target',
            payloadKey,
            expectedHash: await StylePackStreamingHash.hashRecord(targetRecord)
          }]
        });
      } catch (caught) {
        error = caught && caught.message ? caught.message : String(caught);
      }
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_assets_db');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const target = await new Promise((resolve, reject) => {
        const tx = db.transaction('assets', 'readonly');
        const request = tx.objectStore('assets').get('bgImage-target');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      db.close();
      return { error, targetWasNotWritten: target === undefined };
    });
    assert.match(result.error || '', /缺少必需索引/);
    assert.equal(result.targetWasNotWritten, true);
  });
});


test('treats hidden and cross-type dependency records as occupied IDs, not missing resources', { timeout: 120000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const makePng = color => {
        const canvas = document.createElement('canvas');
        canvas.width = 1; canvas.height = 1;
        const context = canvas.getContext('2d');
        context.fillStyle = color; context.fillRect(0, 0, 1, 1);
        return canvas.toDataURL('image/png');
      };
      const seed = async (name, storeName, rows, options = {}) => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(name, 1);
          request.onupgradeneeded = () => {
            const store = request.result.createObjectStore(storeName, {
              keyPath: options.keyPath || 'id',
              autoIncrement: options.autoIncrement === true
            });
            (options.indexes || []).forEach(index => store.createIndex(index.name, index.keyPath, {
              unique: index.unique === true,
              multiEntry: index.multiEntry === true
            }));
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
      const hiddenBackdrop = {
        id: 9, name: '已隐藏的当前底衬', dataUrl: makePng('#1565c0'),
        isMask: false, backupArchived: true
      };
      const wrongTypeAsset = {
        id: 'bgImage-occupied', type: 'sticker', name: '当前贴纸占用ID',
        data: makePng('#2e7d32'), tags: ['sticker'], source: 'user'
      };
      const archivedBackdrop = {
        id: 9, name: '归档底衬', dataUrl: makePng('#c62828'), isMask: false
      };
      const archivedBackground = {
        id: 'bgImage-occupied', type: 'bgImage', name: '归档背景图',
        data: makePng('#f9a825')
      };
      const backdropKey = 'backdrop:number:9';
      const backgroundKey = 'backgroundImage:string:bgImage-occupied';
      await seed('douyin_backdrops_db', 'backdrops', [hiddenBackdrop], { autoIncrement: true });
      await seed('douyin_assets_db', 'assets', [wrongTypeAsset], {
        indexes: [
          { name: 'type', keyPath: 'type' },
          { name: 'tags', keyPath: 'tags', multiEntry: true },
          { name: 'source', keyPath: 'source' }
        ]
      });
      await seed('synthetic_occupied_dependency_stage', 'dependencies', [
        { key: backdropKey, record: archivedBackdrop },
        { key: backgroundKey, record: archivedBackground }
      ], { keyPath: 'key' });
      const plan = await StylePackDependencyRestore.createPlan({
        databases: [{
          sourceName: '__local_backup_center_style_pack_dependencies__',
          name: 'synthetic_occupied_dependency_stage'
        }]
      }, {
        version: 1,
        dependencies: [
          { kind: 'custom', type: 'backdrop', id: 9, paths: ['packs[0].backdrop.customId'] },
          { kind: 'custom', type: 'backgroundImage', id: 'bgImage-occupied', sourceId: 'bgImage-occupied', paths: ['packs[1].background.customImageId'] }
        ]
      });
      const hiddenAfter = await read('douyin_backdrops_db', 'backdrops', 9);
      const wrongTypeAfter = await read('douyin_assets_db', 'assets', 'bgImage-occupied');
      const backdropMap = plan.mappings.find(item => item.type === 'backdrop');
      const assetMap = plan.mappings.find(item => item.type === 'backgroundImage');
      return {
        backdropRemapped: backdropMap.toId !== 9 && backdropMap.toId > 9,
        backgroundRemapped: assetMap.toId !== 'bgImage-occupied',
        twoWrites: plan.writes.length === 2,
        hiddenRecordPreserved: hiddenAfter.backupArchived === true && hiddenAfter.dataUrl === hiddenBackdrop.dataUrl,
        wrongTypeRecordPreserved: wrongTypeAfter.type === 'sticker' && wrongTypeAfter.data === wrongTypeAsset.data
      };
    });
    assert.equal(result.backdropRemapped, true);
    assert.equal(result.backgroundRemapped, true);
    assert.equal(result.twoWrites, true);
    assert.equal(result.hiddenRecordPreserved, true);
    assert.equal(result.wrongTypeRecordPreserved, true);
  });
});


test('interrupted dependency insertion is preserved during protection recovery', { timeout: 120000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const packDbRequest = indexedDB.open('douyin_style_packs_db', 1);
      const packDb = await new Promise((resolve, reject) => {
        packDbRequest.onupgradeneeded = () => {
          const store = packDbRequest.result.createObjectStore('packs', { keyPath: 'id' });
          store.createIndex('createdAt', 'createdAt', { unique: false });
        };
        packDbRequest.onsuccess = () => resolve(packDbRequest.result);
        packDbRequest.onerror = () => reject(packDbRequest.error);
      });
      await new Promise((resolve, reject) => {
        const tx = packDb.transaction('packs', 'readwrite');
        tx.objectStore('packs').put({
          id: 'pack-crash-dependency', name: '中断后的样式包',
          effects: [], backdrop: null, background: null, createdAt: 2
        });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      packDb.close();

      const effect = {
        id: 'effect-restore-crash-synthetic', name: '恢复中断时已写入的特效',
        template: '.synthetic{}', params: { strength: 1 }, hidden: false, deleted: false
      };
      const effectDbRequest = indexedDB.open('douyin_effects_db', 1);
      const effectDb = await new Promise((resolve, reject) => {
        effectDbRequest.onupgradeneeded = () => effectDbRequest.result.createObjectStore('effects', { keyPath: 'id' });
        effectDbRequest.onsuccess = () => resolve(effectDbRequest.result);
        effectDbRequest.onerror = () => reject(effectDbRequest.error);
      });
      await new Promise((resolve, reject) => {
        const tx = effectDb.transaction('effects', 'readwrite');
        tx.objectStore('effects').add(effect);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      effectDb.close();

      const protectionPack = {
        id: 'pack-before-crash', name: '操作前保护包',
        effects: [], backdrop: null, background: null, createdAt: 1
      };
      const seedProtection = async () => {
        const dbRequest = indexedDB.open('douyin_style_packs_db');
        const db = await new Promise((resolve, reject) => {
          dbRequest.onsuccess = () => resolve(dbRequest.result);
          dbRequest.onerror = () => reject(dbRequest.error);
        });
        await new Promise((resolve, reject) => {
          const tx = db.transaction('packs', 'readwrite');
          tx.objectStore('packs').clear();
          tx.objectStore('packs').put(protectionPack);
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      };
      await seedProtection();
      localStorage.setItem('douyin_style_pack_categories_v1', '[{"id":"uncategorized","name":"未分类","builtin":true}]');
      localStorage.setItem('douyin_style_pack_evolve_settings_v1', '{}');
      localStorage.setItem('douyin_style_pack_policy_baseline_v1', '{}');
      const parts = [];
      const sink = { async write(bytes) { parts.push(bytes.slice()); }, async close() {}, async abort() {} };
      const backup = await LocalBackupCenterCore.exportStylePacksTo(sink, {
        storage: localStorage, description: '崩溃恢复依赖回滚保护点', isProtection: true
      });
      const size = parts.reduce((sum, item) => sum + item.byteLength, 0);
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
      const file = new File([bytes], 'crash-protection.dycbak', { type: 'application/octet-stream' });
      const expectedHash = await StylePackStreamingHash.hashRecord(effect);
      localStorage.setItem('douyin_local_backup_center_pending_restore_v1', JSON.stringify({
        version: 1,
        category: 'style_packs',
        operationId: '88888888-8888-4888-8888-888888888888',
        phase: 'applying',
        targetBackupId: 'synthetic-target',
        targetFileName: 'target.dycbak',
        protectionBackupId: backup.backupId,
        protectionFileName: 'crash-protection.dycbak',
        protectionDescription: backup.description,
        stageDatabaseNames: [],
        stageOwnership: [],
        dependencyWrites: [{
          type: 'effect',
          id: effect.id,
          expectedHash,
          state: 'committed'
        }],
        startedAt: new Date().toISOString()
      }));

      const recovered = await LocalBackupCenterStylePacksRestore.restoreStylePacksFrom(file, {
        storage: localStorage,
        expectedBackupId: backup.backupId,
        expectedDescription: backup.description,
        expectedFileName: 'crash-protection.dycbak',
        isJournalRecovery: true
      });
      const checkDbRequest = indexedDB.open('douyin_effects_db');
      const checkDb = await new Promise((resolve, reject) => {
        checkDbRequest.onsuccess = () => resolve(checkDbRequest.result);
        checkDbRequest.onerror = () => reject(checkDbRequest.error);
      });
      const remaining = await new Promise((resolve, reject) => {
        const tx = checkDb.transaction('effects', 'readonly');
        const request = tx.objectStore('effects').get(effect.id);
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = () => reject(request.error);
      });
      checkDb.close();
      for (const name of ['douyin_style_packs_db', 'douyin_effects_db']) {
        const request = indexedDB.deleteDatabase(name);
        await new Promise(resolve => { request.onsuccess = request.onerror = request.onblocked = resolve; });
      }
      return {
        recovered: recovered.recovery === true,
        dependencyPreserved: remaining?.template === effect.template,
        preservationWarning: recovered.uiWarning || '',
        journalCleared: localStorage.getItem('douyin_local_backup_center_pending_restore_v1') === null
      };
    });
    assert.equal(result.recovered, true);
    assert.equal(result.dependencyPreserved, true, '浏览器重启后不得自动删除可能已被用户引用的依赖');
    assert.match(result.preservationWarning, /安全保留/);
    assert.equal(result.journalCleared, true);
  });
});


test('dependency rollback succeeds when only the application cache refresh fails', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const record = {
        id: 'effect-cache-refresh-failure',
        name: '仅用于回滚缓存失败测试',
        template: '.rollback{}',
        params: { strength: 1 },
        hidden: false,
        deleted: false
      };
      const openRequest = indexedDB.open('douyin_effects_db', 1);
      const db = await new Promise((resolve, reject) => {
        openRequest.onupgradeneeded = () => openRequest.result.createObjectStore('effects', { keyPath: 'id' });
        openRequest.onsuccess = () => resolve(openRequest.result);
        openRequest.onerror = () => reject(openRequest.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('effects', 'readwrite');
        tx.objectStore('effects').add(record);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();

      const originalEffectsDB = globalThis.EffectsDB;
      globalThis.EffectsDB = {
        async getAllEffects() { throw new Error('合成缓存刷新故障'); }
      };
      let rollback;
      let error = null;
      try {
        rollback = await StylePackDependencyRestore.rollbackWrites([{
          type: 'effect',
          id: record.id,
          expectedHash: await StylePackStreamingHash.hashRecord(record),
          state: 'committed'
        }]);
      } catch (caught) {
        error = caught && caught.message ? caught.message : String(caught);
      } finally {
        globalThis.EffectsDB = originalEffectsDB;
      }

      const checkRequest = indexedDB.open('douyin_effects_db');
      const checkDb = await new Promise((resolve, reject) => {
        checkRequest.onsuccess = () => resolve(checkRequest.result);
        checkRequest.onerror = () => reject(checkRequest.error);
      });
      const remaining = await new Promise((resolve, reject) => {
        const tx = checkDb.transaction('effects', 'readonly');
        const request = tx.objectStore('effects').get(record.id);
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = () => reject(request.error);
      });
      checkDb.close();
      const del = indexedDB.deleteDatabase('douyin_effects_db');
      await new Promise(resolve => { del.onsuccess = del.onerror = del.onblocked = resolve; });
      return {
        error,
        rolledBack: rollback?.rolledBack === true,
        cacheWarning: rollback?.cacheWarning,
        recordRemoved: remaining === null
      };
    });
    assert.equal(result.error, null);
    assert.equal(result.rolledBack, true);
    assert.match(result.cacheWarning || '', /合成缓存刷新故障/);
    assert.equal(result.recordRemoved, true, '缓存刷新失败不得被误判为依赖数据回滚失败');
  });
});


test('dependency compensation refuses to delete a resource changed after the interrupted restore', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const original = {
        id: 'effect-rollback-user-change',
        name: '恢复事务原始写入',
        template: '.transaction{}',
        params: { strength: 1 },
        hidden: false,
        deleted: false
      };
      const changed = {
        ...original,
        name: '中断后用户主动修改',
        template: '.user-change{}'
      };
      const openRequest = indexedDB.open('douyin_effects_db', 1);
      const db = await new Promise((resolve, reject) => {
        openRequest.onupgradeneeded = () => openRequest.result.createObjectStore('effects', { keyPath: 'id' });
        openRequest.onsuccess = () => resolve(openRequest.result);
        openRequest.onerror = () => reject(openRequest.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('effects', 'readwrite');
        tx.objectStore('effects').add(changed);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();

      const originalEffectsDB = globalThis.EffectsDB;
      globalThis.EffectsDB = { async getAllEffects() { return [changed]; } };
      let error = '';
      try {
        await StylePackDependencyRestore.rollbackWrites([{
          type: 'effect',
          id: original.id,
          expectedHash: await StylePackStreamingHash.hashRecord(original),
          state: 'committed'
        }]);
      } catch (caught) { error = caught && caught.message ? caught.message : String(caught); }
      finally { globalThis.EffectsDB = originalEffectsDB; }

      const checkRequest = indexedDB.open('douyin_effects_db');
      const checkDb = await new Promise((resolve, reject) => {
        checkRequest.onsuccess = () => resolve(checkRequest.result);
        checkRequest.onerror = () => reject(checkRequest.error);
      });
      const remaining = await new Promise((resolve, reject) => {
        const tx = checkDb.transaction('effects', 'readonly');
        const request = tx.objectStore('effects').get(changed.id);
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = () => reject(request.error);
      });
      checkDb.close();
      const del = indexedDB.deleteDatabase('douyin_effects_db');
      await new Promise(resolve => { del.onsuccess = del.onerror = del.onblocked = resolve; });
      return {
        error,
        preserved: remaining?.name === changed.name && remaining?.template === changed.template
      };
    });
    assert.match(result.error, /依赖内容已变化，拒绝自动删除/);
    assert.equal(result.preserved, true, '用户在中断后修改的依赖必须保留');
  });
});


test('dependency apply journals committed writes and marks ID collisions as not-written', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const stageName = 'synthetic_dependency_write_state_stage';
      const stageRequest = indexedDB.open(stageName, 1);
      const stageDb = await new Promise((resolve, reject) => {
        stageRequest.onupgradeneeded = () => stageRequest.result.createObjectStore('dependencies', { keyPath: 'key' });
        stageRequest.onsuccess = () => resolve(stageRequest.result);
        stageRequest.onerror = () => reject(stageRequest.error);
      });
      const successRecord = {
        id: 'effect-restore-success-state',
        name: '成功写入状态测试',
        template: '.success{}',
        params: { strength: 1 },
        hidden: false,
        deleted: false
      };
      const collisionRecord = {
        id: 'effect-restore-collision-state',
        name: '归档候选',
        template: '.archive{}',
        params: { strength: 1 },
        hidden: false,
        deleted: false
      };
      await new Promise((resolve, reject) => {
        const tx = stageDb.transaction('dependencies', 'readwrite');
        tx.objectStore('dependencies').put({
          key: 'effect:string:' + successRecord.id,
          record: successRecord
        });
        tx.objectStore('dependencies').put({
          key: 'effect:string:' + collisionRecord.id,
          record: collisionRecord
        });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      stageDb.close();

      const effectRequest = indexedDB.open('douyin_effects_db', 1);
      const effectDb = await new Promise((resolve, reject) => {
        effectRequest.onupgradeneeded = () => effectRequest.result.createObjectStore('effects', { keyPath: 'id' });
        effectRequest.onsuccess = () => resolve(effectRequest.result);
        effectRequest.onerror = () => reject(effectRequest.error);
      });
      const liveCollision = { ...collisionRecord, name: '用户已有资源', template: '.user{}' };
      await new Promise((resolve, reject) => {
        const tx = effectDb.transaction('effects', 'readwrite');
        tx.objectStore('effects').add(liveCollision);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      effectDb.close();

      const originalGlobals = {
        EffectsDB: globalThis.EffectsDB,
        renderEffectsGrid: globalThis.renderEffectsGrid,
        refreshCustomBackdropCache: globalThis.refreshCustomBackdropCache,
        CustomBackdropWorkshop: globalThis.CustomBackdropWorkshop,
        AssetRegistry: globalThis.AssetRegistry
      };
      globalThis.EffectsDB = { async getAllEffects() { return [liveCollision, successRecord]; } };
      globalThis.renderEffectsGrid = undefined;
      globalThis.refreshCustomBackdropCache = undefined;
      globalThis.CustomBackdropWorkshop = undefined;
      globalThis.AssetRegistry = undefined;

      const stage = {
        databases: [{
          sourceName: '__local_backup_center_style_pack_dependencies__',
          name: stageName
        }]
      };
      const successStates = [];
      await StylePackDependencyRestore.applyPlan(stage, {
        writes: [{
          type: 'effect',
          id: successRecord.id,
          payloadKey: 'effect:string:' + successRecord.id,
          expectedHash: await StylePackStreamingHash.hashRecord(successRecord)
        }]
      }, {
        async onWriteState(item, state) { successStates.push(state); }
      });

      const collisionStates = [];
      let collisionError = '';
      try {
        await StylePackDependencyRestore.applyPlan(stage, {
          writes: [{
            type: 'effect',
            id: collisionRecord.id,
            payloadKey: 'effect:string:' + collisionRecord.id,
            expectedHash: await StylePackStreamingHash.hashRecord(collisionRecord)
          }]
        }, {
          async onWriteState(item, state) { collisionStates.push(state); }
        });
      } catch (error) { collisionError = error.message; }

      const checkRequest = indexedDB.open('douyin_effects_db');
      const checkDb = await new Promise((resolve, reject) => {
        checkRequest.onsuccess = () => resolve(checkRequest.result);
        checkRequest.onerror = () => reject(checkRequest.error);
      });
      const liveAfter = await new Promise((resolve, reject) => {
        const tx = checkDb.transaction('effects', 'readonly');
        const get = tx.objectStore('effects').get(collisionRecord.id);
        get.onsuccess = () => resolve(get.result || null);
        get.onerror = () => reject(get.error);
      });
      checkDb.close();
      Object.assign(globalThis, originalGlobals);
      for (const name of [stageName, 'douyin_effects_db']) {
        const del = indexedDB.deleteDatabase(name);
        await new Promise(resolve => { del.onsuccess = del.onerror = del.onblocked = resolve; });
      }
      return {
        successStates,
        collisionStates,
        collisionError,
        collisionPreserved: liveAfter?.template === '.user{}'
      };
    });
    assert.deepEqual(result.successStates, ['committed']);
    assert.deepEqual(result.collisionStates, ['not-written']);
    assert.match(result.collisionError, /写入依赖失败|事务中止/);
    assert.equal(result.collisionPreserved, true);
  });
});


test('dependency rollback preserves matching records when journal ownership is pending or not-written', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const record = {
        id: 'effect-rollback-ambiguous-owner',
        name: '必须保留的同哈希资源',
        template: '.preserve{}',
        params: { strength: 1 },
        hidden: false,
        deleted: false
      };
      const request = indexedDB.open('douyin_effects_db', 1);
      const db = await new Promise((resolve, reject) => {
        request.onupgradeneeded = () => request.result.createObjectStore('effects', { keyPath: 'id' });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('effects', 'readwrite');
        tx.objectStore('effects').put(record);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();

      const originalEffectsDB = globalThis.EffectsDB;
      globalThis.EffectsDB = { async getAllEffects() { return [record]; } };
      const expectedHash = await StylePackStreamingHash.hashRecord(record);
      let pendingError = '';
      let pendingRollback = null;
      try {
        pendingRollback = await StylePackDependencyRestore.rollbackWrites([{
          type: 'effect', id: record.id, expectedHash, state: 'pending'
        }]);
      } catch (error) { pendingError = error.message; }

      const checkRequest = indexedDB.open('douyin_effects_db');
      const checkDb = await new Promise((resolve, reject) => {
        checkRequest.onsuccess = () => resolve(checkRequest.result);
        checkRequest.onerror = () => reject(checkRequest.error);
      });
      const afterPending = await new Promise((resolve, reject) => {
        const tx = checkDb.transaction('effects', 'readonly');
        const get = tx.objectStore('effects').get(record.id);
        get.onsuccess = () => resolve(get.result || null);
        get.onerror = () => reject(get.error);
      });
      const notWritten = await StylePackDependencyRestore.rollbackWrites([{
        type: 'effect', id: record.id, expectedHash, state: 'not-written'
      }]);
      const afterNotWritten = await new Promise((resolve, reject) => {
        const tx = checkDb.transaction('effects', 'readonly');
        const get = tx.objectStore('effects').get(record.id);
        get.onsuccess = () => resolve(get.result || null);
        get.onerror = () => reject(get.error);
      });
      checkDb.close();
      globalThis.EffectsDB = originalEffectsDB;
      const del = indexedDB.deleteDatabase('douyin_effects_db');
      await new Promise(resolve => { del.onsuccess = del.onerror = del.onblocked = resolve; });
      return {
        pendingError,
        pendingRollbackSucceeded: pendingRollback?.rolledBack === true,
        preservedPendingIds: pendingRollback?.preserved || [],
        preservedAfterPending: afterPending?.template === record.template,
        notWrittenRolledBack: notWritten.rolledBack === true,
        preservedAfterNotWritten: afterNotWritten?.template === record.template
      };
    });
    assert.equal(result.pendingError, '');
    assert.equal(result.pendingRollbackSucceeded, true);
    assert.deepEqual(result.preservedPendingIds, ['effect/effect-rollback-ambiguous-owner']);
    assert.equal(result.preservedAfterPending, true);
    assert.equal(result.notWrittenRolledBack, true);
    assert.equal(result.preservedAfterNotWritten, true);
  });
});


test('malformed persisted dependency rollback entries fail closed before protection restore', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const error = await page.evaluate(async () => {
      localStorage.setItem('douyin_local_backup_center_pending_restore_v1', JSON.stringify({
        version: 1,
        category: 'style_packs',
        operationId: '44444444-4444-4444-8444-444444444444',
        phase: 'applying',
        protectionBackupId: 'protection-id',
        protectionFileName: 'protection.dycbak',
        stageDatabaseNames: [],
        stageOwnership: [],
        dependencyWrites: [{
          type: 'effect',
          id: '',
          expectedHash: 'a'.repeat(64)
        }]
      }));
      try {
        await LocalBackupCenterStylePacksRestore.restoreStylePacksFrom(new Blob([]), {
          storage: localStorage
        });
        return '';
      } catch (caught) {
        return caught && caught.message ? caught.message : String(caught);
      }
    });
    assert.match(error, /恢复日志中的依赖回滚记录ID无效/);
  });
});


test('BD-RISK-178 style packs: partial finalized cleanup survives page reload and resumes without replaying protection data', { timeout: 120000 }, async () => {
  await withPage(async page => {
    const first = await page.evaluate(async () => {
      const KEY = 'douyin_local_backup_center_pending_restore_v1';
      const seed = async (name, storeName, rows, withIndex = false) => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(name, 1);
          request.onupgradeneeded = () => {
            const store = request.result.createObjectStore(storeName, { keyPath: 'id' });
            if (withIndex) store.createIndex('createdAt', 'createdAt', { unique: false });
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
        db.close();
      };
      await seed('douyin_style_packs_db', 'packs', [{
        id: 'pack-before', version: 1, name: '保护点中的样式包', categoryId: 'uncategorized',
        style: { color: '#123456' }, effects: [], backdrop: null, background: null,
        createdAt: 100, updatedAt: 100
      }], true);
      localStorage.setItem('douyin_style_pack_categories_v1', JSON.stringify([
        { id: 'uncategorized', name: '未分类', builtin: true }
      ]));
      localStorage.setItem('douyin_style_pack_evolve_settings_v1', JSON.stringify({
        enabled: true, minImpressions: 20, minTryons: 8
      }));
      localStorage.setItem('douyin_style_pack_policy_baseline_v1', JSON.stringify({
        samples: 20, applyRate: 0.5, undoRate: 0.2, skipRate: 0.3, updatedAt: 100
      }));

      const parts = [];
      const sink = { async write(bytes) { parts.push(bytes.slice()); }, async close() {}, async abort() {} };
      const meta = await LocalBackupCenterCore.exportStylePacksTo(sink, {
        storage: localStorage, description: 'BD-RISK-178 样式包恢复前保护点', isProtection: true
      });
      const size = parts.reduce((sum, part) => sum + part.byteLength, 0);
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
      const fileName = '20261219-120000-style-packs-' + meta.backupId + '.dycbak';
      const file = new File([bytes], fileName, { type: 'application/octet-stream' });
      const confirm = header => header.categoryBackup?.category === 'style_packs' &&
        header.categoryBackup?.backupId === meta.backupId &&
        header.categoryBackup?.description === meta.description;
      const stage = await BackdropPhase0ArchiveRestore.restore(file, { confirm });
      const secondStage = await BackdropPhase0ArchiveRestore.restore(file, {
        operationId: stage.operationId, confirm
      });
      const stageDatabases = [...stage.databases, ...secondStage.databases];
      const names = stageDatabases.map(item => item.name);
      const ownership = stageDatabases.map(item => item.ownership);
      if (names.length < 2) throw new Error('synthetic protection archive must create two independently owned staged databases');

      const journal = {
        version: 1, category: 'style_packs', operationId: stage.operationId,
        phase: 'completed', dataFinalized: true, finalOutcome: 'completed',
        restoreCompleted: true, rollbackCompleted: false, restoreNotApplied: false,
        finalizedAt: new Date().toISOString(),
        targetBackupId: meta.backupId, targetFileName: fileName,
        protectionBackupId: meta.backupId, protectionFileName: fileName,
        protectionDescription: meta.description,
        stageDatabaseNames: names.slice(), stageOwnership: ownership,
        dependencyWrites: [], startedAt: new Date().toISOString()
      };
      localStorage.setItem(KEY, JSON.stringify(journal));

      // A user edit after the durable terminal marker must survive cleanup retry.
      const live = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_style_packs_db');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = live.transaction('packs', 'readwrite');
        tx.objectStore('packs').put({
          id: 'user-edit-after-finalize', version: 1, name: '终态后用户编辑',
          categoryId: 'uncategorized', style: { color: '#abcdef' }, effects: [],
          backdrop: null, background: null, createdAt: 200, updatedAt: 200
        });
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
      });
      live.close();

      const failedName = names[0];
      const originalOpen = IDBFactory.prototype.open;
      const originalDatabases = IDBFactory.prototype.databases;
      IDBFactory.prototype.open = function (name, ...args) {
        if (name === failedName) throw new Error('synthetic exact stage probe failure');
        return originalOpen.call(this, name, ...args);
      };
      IDBFactory.prototype.databases = function (...args) {
        return originalDatabases.apply(this, args).then(items => items.filter(item => item.name !== failedName));
      };
      let probeError = '';
      let probeResult = null;
      try {
        probeResult = await LocalBackupCenterStylePacksRestore.restoreStylePacksFrom(file, {
          storage: localStorage, expectedBackupId: meta.backupId,
          expectedDescription: meta.description, expectedFileName: fileName,
          isJournalRecovery: true
        });
      } catch (error) { probeError = error && error.message ? error.message : String(error); }
      finally {
        IDBFactory.prototype.open = originalOpen;
        IDBFactory.prototype.databases = originalDatabases;
      }
      const probeJournalRetained = localStorage.getItem(KEY) === JSON.stringify(journal);
      const probeStageExists = await BackdropPhase0Quarantine.existsExact(failedName);

      const originalDelete = IDBFactory.prototype.deleteDatabase;
      let injected = false;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (name === failedName && !injected) {
          injected = true;
          throw new Error('synthetic staged database deletion failure');
        }
        return originalDelete.call(this, name);
      };
      let firstRestore;
      try {
        firstRestore = await LocalBackupCenterStylePacksRestore.restoreStylePacksFrom(file, {
          storage: localStorage, expectedBackupId: meta.backupId,
          expectedDescription: meta.description, expectedFileName: fileName,
          isJournalRecovery: true
        });
      } finally {
        IDBFactory.prototype.deleteDatabase = originalDelete;
      }
      const firstJournal = JSON.parse(localStorage.getItem(KEY));
      const firstStageExists = await BackdropPhase0Quarantine.existsExact(failedName);
      return {
        archiveBytes: Array.from(bytes), fileName, backupId: meta.backupId, description: meta.description,
        failedName, probeError, probePending: probeResult && probeResult.pendingCleanup,
        probeJournalRetained, probeStageExists,
        firstPending: firstRestore.pendingCleanup,
        firstJournalNames: firstJournal && firstJournal.stageDatabaseNames,
        firstJournalFinalized: firstJournal && firstJournal.dataFinalized === true,
        firstStageExists
      };
    });

    assert.equal(first.probeError, '', 'probe failure is handled as a retained-cleanup state, not a false absence');
    assert.equal(first.probePending, true, 'exact-probe failure must keep cleanup pending');
    assert.equal(first.probeJournalRetained, true, 'probe failure must preserve the exact finalized journal');
    assert.equal(first.probeStageExists, true, 'probe failure must not delete the live staged database');
    assert.equal(first.firstPending, true, 'failed staged deletion must remain resumable');
    assert.equal(first.firstJournalFinalized, true, 'the durable terminal journal must remain finalized');
    assert.deepEqual(first.firstJournalNames, [first.failedName], 'journal must retain only the stage whose deletion failed');
    assert.equal(first.firstStageExists, true, 'failed stage must remain on disk');

    // Reload the actual file page: only IndexedDB + localStorage survive, not JS globals.
    await page.reload();
    for (const file of [
      'backdrop-phase0-record-codec.js',
      'backdrop-phase0-chunk-builder.js',
      'backdrop-phase0-archive-frames.js',
      'backdrop-phase0-cursor-reader.js',
      'backdrop-phase0-archive-restore.js',
      'backdrop-phase0-quarantine.js',
      'style-pack-store.js',
      'style-pack-evolve.js',
      'style-pack-policy.js',
      'style-pack-image-data.js',
      'style-pack-streaming-hash.js',
      'style-pack-dependency-closure.js',
      'style-pack-local-dependency-resolver.js',
      'style-pack-dependency-restore.js',
      'local-backup-center.js',
      'local-backup-center-style-packs-restore.js'
    ]) {
      await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/' + file) });
    }
    const second = await page.evaluate(async data => {
      const KEY = 'douyin_local_backup_center_pending_restore_v1';
      const pendingBeforeRetry = localStorage.getItem(KEY);
      const file = new File([new Uint8Array(data.archiveBytes)], data.fileName, {
        type: 'application/octet-stream'
      });
      const restored = await LocalBackupCenterStylePacksRestore.restoreStylePacksFrom(file, {
        storage: localStorage, expectedBackupId: data.backupId,
        expectedDescription: data.description, expectedFileName: data.fileName,
        isJournalRecovery: true
      });
      const remainingStages = (await indexedDB.databases()).map(item => item.name)
        .filter(name => name.startsWith('__phase0_restore__'));
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_style_packs_db');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const userEdit = await new Promise((resolve, reject) => {
        const request = db.transaction('packs', 'readonly')
          .objectStore('packs').get('user-edit-after-finalize');
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = () => reject(request.error);
      });
      db.close();
      return {
        pendingBeforeRetry: pendingBeforeRetry !== null,
        pendingCleanup: restored.pendingCleanup,
        journal: localStorage.getItem(KEY),
        remainingStages,
        userEdit
      };
    }, first);
    assert.equal(second.pendingBeforeRetry, true, 'finalized journal must survive a real page reload');
    assert.equal(second.pendingCleanup, false, 'retry after reload must finish cleanup');
    assert.equal(second.journal, null, 'journal may be removed only after all stages are gone');
    assert.deepEqual(second.remainingStages, [], 'no staged database may remain after retry');
    assert.ok(second.userEdit, 'cleanup-only retry must not replay the protection archive over later user edits');
    assert.equal(second.userEdit.name, '终态后用户编辑');
  });
});
