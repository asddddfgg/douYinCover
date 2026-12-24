import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

// IndexedDB connection tracker. Installed via addEventListener so it never
// overwrites a business event handler. Records open/close with stacks and
// reports open connections when a delete is blocked.
const IDB_TRACKER = `
(() => {
  const log = [];
  window.__idbConns = log;
  const nativeOpen = indexedDB.open.bind(indexedDB);
  indexedDB.open = function (name, version) {
    const rec = { name, version, openedAt: Date.now(), closed: false, stack: new Error('idb.open').stack };
    log.push(rec);
    const request = nativeOpen(name, version);
    request.addEventListener('success', () => {
      const db = request.result;
      rec.actualVersion = db.version;
      // Keep the handle so a test teardown can deterministically close every
      // connection before deleting the database. This avoids a close/delete
      // race without ever ignoring a blocked deletion.
      Object.defineProperty(rec, 'db', { value: db, enumerable: false });
      db.addEventListener('versionchange', () => {
        log.push({ event: 'versionchange', name, at: Date.now() });
      });
      const nativeClose = db.close.bind(db);
      db.close = function () {
        if (!rec.closed) { rec.closed = true; rec.closedAt = Date.now(); }
        return nativeClose();
      };
    });
    return request;
  };
  const nativeDelete = indexedDB.deleteDatabase.bind(indexedDB);
  indexedDB.deleteDatabase = function (name) {
    const request = nativeDelete(name);
    request.addEventListener('blocked', () => {
      const openConns = log.filter(r => r.name === name && !r.closed && r.actualVersion !== undefined);
      log.push({ event: 'delete-blocked', name, at: Date.now(),
        openConns: openConns.map(c => ({ name: c.name, version: c.actualVersion, stack: c.stack })) });
    });
    return request;
  };
  window.__idbBlockedReport = function () {
    return log.filter(r => r.event === 'delete-blocked');
  };
  // Deterministic teardown: close every tracked connection for a database
  // before a test deliberately deletes it. A later blocked delete is still a
  // hard failure and reports the remaining open stacks.
  window.__idbCloseTracked = function (name) {
    let closed = 0;
    for (const rec of log) {
      if (rec.name !== name || rec.closed || !rec.db) continue;
      try { rec.db.close(); rec.closed = true; rec.closedAt = Date.now(); closed++; } catch (_) {}
    }
    return closed;
  };
})();
`;

const HELPERS = `
window.__qa = {
  seed: async (name, storeName, keyPath, autoIncrement, rows) => {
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
  },
  seedAssets: async (rows) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('douyin_assets_db', 1);
      request.onupgradeneeded = () => {
        const d = request.result;
        if (!d.objectStoreNames.contains('assets')) {
          const s = d.createObjectStore('assets', { keyPath: 'id' });
          s.createIndex('type', 'type', { unique: false });
          s.createIndex('tags', 'tags', { unique: false, multiEntry: true });
          s.createIndex('source', 'source', { unique: false });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction('assets', 'readwrite');
      rows.forEach(row => tx.objectStore('assets').put(row));
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  },
  read: async (name, storeName, key) => {
    const names = (await indexedDB.databases()).map(d => d.name);
    if (!names.includes(name)) return undefined;
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const request = tx.objectStore(storeName).get(key);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    } finally { db.close(); }
  },
  all: async (name, storeName) => {
    const names = (await indexedDB.databases()).map(d => d.name);
    if (!names.includes(name)) return [];
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const request = tx.objectStore(storeName).getAll();
        request.onsuccess = () => resolve(request.result || []);
        request.onerror = () => reject(request.error);
      });
    } finally { db.close(); }
  },
  delDb: async (name) => {
    // A blocked delete is a FAILURE, not success. Previously onblocked resolved
    // and silently masked an undeleted database, which made restore see an
    // unexpected live database state. Report the still-open connections.
    if (window.__idbCloseTracked) window.__idbCloseTracked(name);
    await new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error || new Error('删除数据库失败：' + name));
      request.onblocked = () => {
        const blocked = (window.__idbBlockedReport ? window.__idbBlockedReport() : []).slice(-1)[0];
        const detail = blocked && blocked.openConns && blocked.openConns.length
          ? '；仍打开的连接：' + blocked.openConns.map(c => c.name + ' v' + c.version + ' @ ' + (c.stack || '无堆栈')).join(' | ')
          : '；未追踪到已打开的连接，请检查未包装的打开路径';
        reject(new Error('删除数据库被阻塞：' + name + detail));
      };
    });
    const names = (await indexedDB.databases()).map(d => d.name);
    if (names.includes(name)) throw new Error('删除后数据库仍然存在：' + name);
  },
  dbExists: async (name) => (await indexedDB.databases()).map(d => d.name).includes(name),
  // Clear all records but KEEP the database. Real backdrop deletion is a soft
  // delete that never drops the database, so tests must model "user removed all
  // backdrops" this way rather than dropping the whole database.
  clearStore: async (name, storeName) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(storeName, { keyPath: 'id', autoIncrement: true });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).clear();
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally { db.close(); }
  },
  archive: async (description, isProtection = false) => {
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
    return {
      ...meta,
      fileName: 'qa-asset-repair-' + (isProtection ? 'protection' : 'target') + '.dycbak',
      file: new File([bytes], 'qa-asset-repair.dycbak', { type: 'application/octet-stream' })
    };
  },
  sha256Hex: async (text) => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  },
  stageNames: async () => (await indexedDB.databases()).map(d => d.name).filter(name => name.startsWith('__phase0_restore__')),
  writeJournal: (protection, creates, phase = 'applying') => {
    localStorage.setItem('douyin_local_backup_center_pending_restore_v1', JSON.stringify({
      version: 1,
      category: 'backdrops',
      operationId: '55555555-5555-4555-8555-555555555555',
      phase,
      targetBackupId: 'synthetic-target-backup',
      targetFileName: 'target.dycbak',
      protectionBackupId: protection.backupId,
      protectionFileName: protection.fileName,
      protectionDescription: protection.description,
      stageDatabaseNames: [],
      stageOwnership: [],
      assetRepair: { version: 1, creates },
      startedAt: new Date().toISOString()
    }));
  }
};
`;

async function withPage(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-backdrop-asset-repair-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>backdrop asset repair</title>');
    const page = await browser.newPage();
    await page.addInitScript({ content: IDB_TRACKER });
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
    await page.addScriptTag({ content: HELPERS });
    await run(page);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}

const ASSET_A = 'backdrop-1700000000000-111111';
const ASSET_B = 'backdrop-1700000000001-222222';

test('QA-01: restore rebuilds missing backdrop assets, keeps sentinels, excludes assets db from archive, and is idempotent', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const ASSET_A = 'backdrop-1700000000000-111111';
      const ASSET_B = 'backdrop-1700000000001-222222';
      window.__refreshCalls = 0;
      window.AssetRegistry = { refresh: async () => { window.__refreshCalls++; } };
      const q = window.__qa;
      await q.seed('douyin_backdrops_db', 'backdrops', 'id', true, [
        { id: 1, name: '真实图片底衬', dataUrl: 'data:image/png;base64,IMG1', isMask: false, createdAt: 111 },
        { id: 2, name: '形状蒙版', dataUrl: 'data:image/svg+xml;base64,MASK2', isMask: true, createdAt: 222 }
      ]);
      await q.seed('douyin_custom_backdrop_styles_db', 'styles', 'id', false, [
        { id: 'bcs-qa01-1', format: 'custom-backdrop-style', version: 1, name: 'CSS底衬', css: '.x{}', before: '', after: '', createdAt: 1, updatedAt: 1 }
      ]);
      localStorage.setItem('douyin_backdrop_asset_map', JSON.stringify({ '1': ASSET_A, '2': ASSET_B }));
      const target = await q.archive('QA01 目标版本');
      const archiveDbNames = target.header.databases.map(item => item.name);

      const sentinels = [
        { id: 'sticker-1700000000002-333333', type: 'sticker', name: 'STICKER_SENTINEL', data: 'data:image/png;base64,STICKER', tags: ['sticker'], source: 'user', colorable: false, createdAt: 1 },
        { id: 'bgImage-1700000000003-444444', type: 'bgImage', name: 'BG_SENTINEL', data: 'data:image/png;base64,BG', tags: ['bg'], source: 'user', colorable: false, createdAt: 2 },
        { id: 'font-1700000000004-555555', type: 'font', name: 'FONT_SENTINEL', data: 'FONTDATA', tags: ['font'], source: 'user', colorable: false, createdAt: 3 },
        { id: 'backdrop-1700000000005-666666', type: 'backdrop', name: 'OTHER_BACKDROP_SENTINEL', data: 'data:image/png;base64,OTHER', tags: ['backdrop', 'uploaded'], source: 'user', colorable: false, createdAt: 4 }
      ];
      await q.seedAssets(sentinels);

      // 模拟应用内删除底衬：清空记录并清除映射，但保留底衬数据库本身。
      // 真实产品用软删除 / clear，从不 drop 整个数据库；恢复安全检查要求
      // live 库存在（B10），因此这里不能用 delDb 删库。
      await q.clearStore('douyin_backdrops_db', 'backdrops');
      localStorage.setItem('douyin_backdrop_asset_map', '{}');

      const protectionRef = {};
      const first = await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(target.file, {
        storage: localStorage,
        expectedBackupId: target.backupId,
        expectedDescription: target.description,
        async createProtection() {
          const p = await q.archive('恢复前保护点 · 底衬', true);
          const verified = await BackdropPhase0ArchiveRestore.verify(p.file);
          protectionRef.current = p;
          return { ...p, verified: verified.valid && verified.headerIntegrity === 'sha256', category: 'backdrops' };
        }
      });
      const assetA = await q.read('douyin_assets_db', 'assets', ASSET_A);
      const assetB = await q.read('douyin_assets_db', 'assets', ASSET_B);
      const afterFirstAssets = await q.all('douyin_assets_db', 'assets');
      const sentinelSnapshots = [];
      for (const s of sentinels) sentinelSnapshots.push(await q.read('douyin_assets_db', 'assets', s.id));

      // 连续第二次恢复同一备份：必须复用已有资产，不产生重复
      const second = await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(target.file, {
        storage: localStorage,
        expectedBackupId: target.backupId,
        expectedDescription: target.description,
        async createProtection() {
          const p = await q.archive('恢复前保护点 · 底衬', true);
          const verified = await BackdropPhase0ArchiveRestore.verify(p.file);
          return { ...p, verified: verified.valid && verified.headerIntegrity === 'sha256', category: 'backdrops' };
        }
      });
      const afterSecondAssets = await q.all('douyin_assets_db', 'assets');
      const visibleBackdrops = await BackdropDB.getAllBackdrops();

      return {
        archiveDbNames,
        first: {
          repaired: first.repairedAssetCount,
          reused: first.reusedAssetCount,
          skipped: first.skippedAssetMapCount,
          backdropCount: first.backdropCount
        },
        second: {
          repaired: second.repairedAssetCount,
          reused: second.reusedAssetCount,
          skipped: second.skippedAssetMapCount
        },
        assetA, assetB,
        sentinelSnapshots,
        sentinels,
        afterFirstIds: afterFirstAssets.map(a => a.id).sort(),
        afterSecondIds: afterSecondAssets.map(a => a.id).sort(),
        assetsEqualAfterSecond: JSON.stringify(afterFirstAssets.sort((x, y) => x.id.localeCompare(y.id))) === JSON.stringify(afterSecondAssets.sort((x, y) => x.id.localeCompare(y.id))),
        map: JSON.parse(localStorage.getItem('douyin_backdrop_asset_map')),
        backdropIds: visibleBackdrops.map(b => b.id).sort((a, b) => a - b),
        refreshCalls: window.__refreshCalls,
        journal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1'),
        stageNames: await q.stageNames()
      };
    });

    assert.deepEqual(result.archiveDbNames, ['douyin_backdrops_db', 'douyin_custom_backdrop_styles_db', '__local_backup_center_backdrop_settings__']);
    assert.ok(!result.archiveDbNames.includes('douyin_assets_db'));
    assert.equal(result.first.repaired, 2);
    assert.equal(result.first.reused, 0);
    assert.equal(result.first.skipped, 0);
    assert.equal(result.first.backdropCount, 2);
    assert.equal(result.assetA.type, 'backdrop');
    assert.equal(result.assetA.name, '真实图片底衬');
    assert.equal(result.assetA.data, 'data:image/png;base64,IMG1');
    assert.deepEqual(result.assetA.tags, ['backdrop', 'uploaded']);
    assert.equal(result.assetA.source, 'user');
    assert.equal(result.assetA.colorable, false);
    assert.equal(result.assetA.createdAt, 111);
    assert.equal(result.assetB.type, 'backdrop');
    assert.equal(result.assetB.name, '形状蒙版');
    assert.equal(result.assetB.data, 'data:image/svg+xml;base64,MASK2');
    assert.deepEqual(result.assetB.tags, ['backdrop', 'shape', 'mask']);
    assert.equal(result.assetB.colorable, true);
    assert.equal(result.assetB.createdAt, 222);
    for (let i = 0; i < result.sentinels.length; i++) {
      assert.deepEqual(result.sentinelSnapshots[i], result.sentinels[i]);
    }
    assert.equal(result.second.repaired, 0);
    assert.equal(result.second.reused, 2);
    assert.equal(result.second.skipped, 0);
    assert.deepEqual(result.afterFirstIds, result.afterSecondIds);
    assert.equal(result.afterSecondIds.length, 6);
    assert.equal(result.assetsEqualAfterSecond, true);
    assert.deepEqual(result.map, { '1': ASSET_A, '2': ASSET_B });
    assert.deepEqual(result.backdropIds, [1, 2]);
    assert.equal(result.refreshCalls, 2);
    assert.equal(result.journal, null);
    assert.deepEqual(result.stageNames, []);
  });
});

test('QA-01: preflight fails closed on asset type or content conflict without touching live data', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const q = window.__qa;
      const targetAssetId = 'backdrop-1700000000009-999999';
      await q.seed('douyin_backdrops_db', 'backdrops', 'id', true, [
        { id: 1, name: '目标底衬', dataUrl: 'data:image/png;base64,TARGET', isMask: false, createdAt: 1 }
      ]);
      await q.seed('douyin_custom_backdrop_styles_db', 'styles', 'id', false, []);
      localStorage.setItem('douyin_backdrop_asset_map', JSON.stringify({ '1': targetAssetId }));
      const target = await q.archive('冲突测试目标');

      // 当前状态：底衬内容与目标不同，映射不同
      await q.delDb('douyin_backdrops_db');
      await q.seed('douyin_backdrops_db', 'backdrops', 'id', true, [
        { id: 1, name: '当前底衬', dataUrl: 'data:image/png;base64,CURRENT', isMask: false, createdAt: 2 }
      ]);
      localStorage.setItem('douyin_backdrop_asset_map', JSON.stringify({ '1': 'backdrop-1700000000008-888888' }));

      const sentinels = [
        { id: targetAssetId, type: 'sticker', name: 'TYPE_CONFLICT', data: 'data:image/png;base64,TARGET', tags: ['sticker'], source: 'user', colorable: false, createdAt: 3 },
        { id: 'sticker-1700000000010-101010', type: 'sticker', name: 'STICKER_SENTINEL', data: 'KEEP', tags: [], source: 'user', colorable: false, createdAt: 4 }
      ];
      await q.seedAssets(sentinels);

      let typeConflictError = '';
      try {
        await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(target.file, {
          storage: localStorage,
          expectedBackupId: target.backupId,
          expectedDescription: target.description,
          async createProtection() {
            const p = await q.archive('保护点', true);
            const verified = await BackdropPhase0ArchiveRestore.verify(p.file);
            return { ...p, verified: verified.valid, category: 'backdrops' };
          }
        });
      } catch (error) { typeConflictError = error.message; }
      const afterTypeConflict = {
        backdrops: await q.all('douyin_backdrops_db', 'backdrops'),
        map: localStorage.getItem('douyin_backdrop_asset_map'),
        assets: await q.all('douyin_assets_db', 'assets'),
        journal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1'),
        stages: await q.stageNames()
      };

      // 内容冲突：同 id 的 backdrop 资产已存在但内容不同
      await q.delDb('douyin_assets_db');
      await q.seedAssets([
        { id: targetAssetId, type: 'backdrop', name: '内容不同', data: 'data:image/png;base64,DIFFERENT', tags: ['backdrop', 'uploaded'], source: 'user', colorable: false, createdAt: 3 },
        sentinels[1]
      ]);
      let dataConflictError = '';
      try {
        await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(target.file, {
          storage: localStorage,
          expectedBackupId: target.backupId,
          expectedDescription: target.description,
          async createProtection() {
            const p = await q.archive('保护点', true);
            const verified = await BackdropPhase0ArchiveRestore.verify(p.file);
            return { ...p, verified: verified.valid, category: 'backdrops' };
          }
        });
      } catch (error) { dataConflictError = error.message; }
      const afterDataConflict = {
        backdrops: await q.all('douyin_backdrops_db', 'backdrops'),
        map: localStorage.getItem('douyin_backdrop_asset_map'),
        assets: await q.all('douyin_assets_db', 'assets'),
        journal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1'),
        stages: await q.stageNames()
      };

      return { targetAssetId, typeConflictError, dataConflictError, afterTypeConflict, afterDataConflict, sentinels };
    });

    assert.match(result.typeConflictError, /冲突/);
    assert.match(result.typeConflictError, /类型或内容不一致/);
    assert.equal(result.afterTypeConflict.backdrops[0].name, '当前底衬');
    assert.equal(result.afterTypeConflict.map, JSON.stringify({ '1': 'backdrop-1700000000008-888888' }));
    assert.equal(result.afterTypeConflict.assets.length, 2);
    assert.equal(result.afterTypeConflict.assets.find(a => a.id === result.targetAssetId).type, 'sticker');
    assert.equal(result.afterTypeConflict.assets.find(a => a.id === result.targetAssetId).data, 'data:image/png;base64,TARGET');
    assert.equal(result.afterTypeConflict.journal, null);
    assert.deepEqual(result.afterTypeConflict.stages, []);

    assert.match(result.dataConflictError, /冲突/);
    assert.equal(result.afterDataConflict.backdrops[0].name, '当前底衬');
    assert.equal(result.afterDataConflict.map, JSON.stringify({ '1': 'backdrop-1700000000008-888888' }));
    assert.equal(result.afterDataConflict.assets.length, 2);
    assert.equal(result.afterDataConflict.assets.find(a => a.id === result.targetAssetId).data, 'data:image/png;base64,DIFFERENT');
    assert.equal(result.afterDataConflict.assets.find(a => a.id === 'sticker-1700000000010-101010').name, 'STICKER_SENTINEL');
    assert.equal(result.afterDataConflict.journal, null);
    assert.deepEqual(result.afterDataConflict.stages, []);
  });
});

test('QA-01: invalid id formats and legacy map entries are skipped and preserved, while valid entries still repair', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const q = window.__qa;
      const validId = 'backdrop-1700000000011-111111';
      await q.seed('douyin_backdrops_db', 'backdrops', 'id', true, [
        { id: 1, name: '合法ID底衬', dataUrl: 'data:image/png;base64,VALID', isMask: false, createdAt: 10 },
        { id: 2, name: '非法ID底衬', dataUrl: 'data:image/png;base64,LEGACY', isMask: false, createdAt: 11 }
      ]);
      await q.seed('douyin_custom_backdrop_styles_db', 'styles', 'id', false, []);
      localStorage.setItem('douyin_backdrop_asset_map', JSON.stringify({
        '1': validId,
        '2': 'legacy-asset-id',
        '99': 'backdrop-1700000000012-222222'
      }));
      const target = await q.archive('历史映射测试');

      await q.delDb('douyin_backdrops_db');
      await q.seed('douyin_backdrops_db', 'backdrops', 'id', true, []);
      localStorage.setItem('douyin_backdrop_asset_map', '{}');
      await q.seedAssets([
        { id: 'sticker-1700000000013-333333', type: 'sticker', name: 'SENTINEL', data: 'KEEP', tags: [], source: 'user', colorable: false, createdAt: 1 }
      ]);

      const restored = await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(target.file, {
        storage: localStorage,
        expectedBackupId: target.backupId,
        expectedDescription: target.description,
        async createProtection() {
          const p = await q.archive('保护点', true);
          const verified = await BackdropPhase0ArchiveRestore.verify(p.file);
          return { ...p, verified: verified.valid, category: 'backdrops' };
        }
      });
      const assets = await q.all('douyin_assets_db', 'assets');
      return {
        repaired: restored.repairedAssetCount,
        reused: restored.reusedAssetCount,
        skipped: restored.skippedAssetMapCount,
        map: JSON.parse(localStorage.getItem('douyin_backdrop_asset_map')),
        assetIds: assets.map(a => a.id).sort(),
        validAsset: assets.find(a => a.id === validId),
        sentinel: assets.find(a => a.id === 'sticker-1700000000013-333333')
      };
    });

    assert.equal(result.repaired, 1);
    assert.equal(result.reused, 0);
    assert.equal(result.skipped, 2);
    assert.deepEqual(result.map, {
      '1': 'backdrop-1700000000011-111111',
      '2': 'legacy-asset-id',
      '99': 'backdrop-1700000000012-222222'
    });
    assert.deepEqual(result.assetIds, ['backdrop-1700000000011-111111', 'sticker-1700000000013-333333']);
    assert.equal(result.validAsset.data, 'data:image/png;base64,VALID');
    assert.equal(result.sentinel.name, 'SENTINEL');
  });
});

test('QA-01: shared assetId across two backdrops is repaired once and shared mapping is preserved', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const q = window.__qa;
      const sharedId = 'backdrop-1700000000014-444444';
      await q.seed('douyin_backdrops_db', 'backdrops', 'id', true, [
        { id: 1, name: '共享底衬一', dataUrl: 'data:image/png;base64,SHARED', isMask: false, createdAt: 20 },
        { id: 2, name: '共享底衬二', dataUrl: 'data:image/png;base64,SHARED', isMask: false, createdAt: 21 }
      ]);
      await q.seed('douyin_custom_backdrop_styles_db', 'styles', 'id', false, []);
      localStorage.setItem('douyin_backdrop_asset_map', JSON.stringify({ '1': sharedId, '2': sharedId }));
      const target = await q.archive('共享资产目标');

      await q.delDb('douyin_backdrops_db');
      await q.seed('douyin_backdrops_db', 'backdrops', 'id', true, []);
      localStorage.setItem('douyin_backdrop_asset_map', '{}');
      await q.seedAssets([
        { id: 'sticker-1700000000015-555555', type: 'sticker', name: 'SENTINEL', data: 'KEEP', tags: [], source: 'user', colorable: false, createdAt: 1 }
      ]);

      const first = await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(target.file, {
        storage: localStorage,
        expectedBackupId: target.backupId,
        expectedDescription: target.description,
        async createProtection() {
          const p = await q.archive('保护点', true);
          const verified = await BackdropPhase0ArchiveRestore.verify(p.file);
          return { ...p, verified: verified.valid, category: 'backdrops' };
        }
      });
      const assetsAfterFirst = await q.all('douyin_assets_db', 'assets');
      const mapAfterFirst = JSON.parse(localStorage.getItem('douyin_backdrop_asset_map'));

      const second = await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(target.file, {
        storage: localStorage,
        expectedBackupId: target.backupId,
        expectedDescription: target.description,
        async createProtection() {
          const p = await q.archive('保护点', true);
          const verified = await BackdropPhase0ArchiveRestore.verify(p.file);
          return { ...p, verified: verified.valid, category: 'backdrops' };
        }
      });
      const assetsAfterSecond = await q.all('douyin_assets_db', 'assets');

      // 同一资产ID对应不同内容：预检必须拒绝。
      // Clear the asset records instead of dropping the database: this case only
      // needs a clean asset store, and dropping a just-closed DB can race with
      // Chromium's connection teardown on Linux. Deletion semantics are covered
      // by the dedicated "creates douyin_assets_db" case below.
      await q.clearStore('douyin_assets_db', 'assets');
      await q.delDb('douyin_backdrops_db');
      await q.seed('douyin_backdrops_db', 'backdrops', 'id', true, [
        { id: 1, name: '共享一', dataUrl: 'data:image/png;base64,ONE', isMask: false, createdAt: 1 },
        { id: 2, name: '共享二', dataUrl: 'data:image/png;base64,TWO', isMask: false, createdAt: 2 }
      ]);
      localStorage.setItem('douyin_backdrop_asset_map', JSON.stringify({ '1': sharedId, '2': sharedId }));
      const badTarget = await q.archive('共享内容不一致目标');
      await q.delDb('douyin_backdrops_db');
      await q.seed('douyin_backdrops_db', 'backdrops', 'id', true, []);
      localStorage.setItem('douyin_backdrop_asset_map', '{}');
      let sharedConflictError = '';
      try {
        await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(badTarget.file, {
          storage: localStorage,
          expectedBackupId: badTarget.backupId,
          expectedDescription: badTarget.description,
          async createProtection() {
            const p = await q.archive('保护点', true);
            const verified = await BackdropPhase0ArchiveRestore.verify(p.file);
            return { ...p, verified: verified.valid, category: 'backdrops' };
          }
        });
      } catch (error) { sharedConflictError = error.message; }

      return {
        sharedId,
        first: { repaired: first.repairedAssetCount, reused: first.reusedAssetCount },
        second: { repaired: second.repairedAssetCount, reused: second.reusedAssetCount },
        mapAfterFirst,
        assetIdsFirst: assetsAfterFirst.map(a => a.id).sort(),
        assetIdsSecond: assetsAfterSecond.map(a => a.id).sort(),
        sharedAsset: assetsAfterFirst.find(a => a.id === sharedId),
        sharedConflictError
      };
    });

    assert.equal(result.first.repaired, 1);
    assert.equal(result.first.reused, 0);
    assert.deepEqual(result.mapAfterFirst, { '1': result.sharedId, '2': result.sharedId });
    assert.deepEqual(result.assetIdsFirst, [result.sharedId, 'sticker-1700000000015-555555']);
    assert.deepEqual(result.assetIdsSecond, result.assetIdsFirst);
    assert.equal(result.second.repaired, 0);
    assert.equal(result.second.reused, 1);
    assert.equal(result.sharedAsset.data, 'data:image/png;base64,SHARED');
    assert.match(result.sharedConflictError, /内容不一致/);
  });
});

test('QA-01: automatic rollback removes only assets created by the failed restore and preserves pre-state dangling map', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const q = window.__qa;
      const targetAssetId = 'backdrop-1700000000016-666666';
      const beforeAssetId = 'backdrop-1700000000017-777777';
      await q.seed('douyin_backdrops_db', 'backdrops', 'id', true, [
        { id: 1, name: '目标底衬', dataUrl: 'data:image/png;base64,TARGET', isMask: false, createdAt: 30 }
      ]);
      await q.seed('douyin_custom_backdrop_styles_db', 'styles', 'id', false, []);
      localStorage.setItem('douyin_backdrop_asset_map', JSON.stringify({ '1': targetAssetId }));
      const target = await q.archive('回滚测试目标');

      // 恢复前状态：映射本身悬空（资产不存在），验证回滚不会顺手修复保护版本
      await q.delDb('douyin_backdrops_db');
      await q.seed('douyin_backdrops_db', 'backdrops', 'id', true, [
        { id: 1, name: '恢复前底衬', dataUrl: 'data:image/png;base64,BEFORE', isMask: false, createdAt: 31 }
      ]);
      localStorage.setItem('douyin_backdrop_asset_map', JSON.stringify({ '1': beforeAssetId }));
      const sentinel = { id: 'sticker-1700000000018-888888', type: 'sticker', name: 'SENTINEL', data: 'KEEP', tags: [], source: 'user', colorable: false, createdAt: 1 };
      await q.seedAssets([sentinel]);

      let failOnce = true;
      const storage = {
        getItem(key) { return localStorage.getItem(key); },
        setItem(key, value) {
          if (key === 'douyin_backdrop_asset_map' && failOnce) {
            failOnce = false;
            throw new Error('synthetic map write failure');
          }
          localStorage.setItem(key, value);
        },
        removeItem(key) { localStorage.removeItem(key); }
      };
      let errorMessage = '';
      try {
        await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(target.file, {
          storage,
          expectedBackupId: target.backupId,
          expectedDescription: target.description,
          async createProtection() {
            const p = await q.archive('恢复前保护点 · 底衬', true);
            const verified = await BackdropPhase0ArchiveRestore.verify(p.file);
            return { ...p, verified: verified.valid, category: 'backdrops' };
          }
        });
      } catch (error) { errorMessage = error.message; }

      const assets = await q.all('douyin_assets_db', 'assets');
      const backdrops = await q.all('douyin_backdrops_db', 'backdrops');
      return {
        errorMessage,
        assetIds: assets.map(a => a.id).sort(),
        sentinel: assets.find(a => a.id === sentinel.id),
        targetAssetExists: Boolean(assets.find(a => a.id === targetAssetId)),
        beforeAssetExists: Boolean(assets.find(a => a.id === beforeAssetId)),
        backdropName: backdrops[0].name,
        backdropData: backdrops[0].dataUrl,
        map: localStorage.getItem('douyin_backdrop_asset_map'),
        journal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1'),
        stageNames: await q.stageNames()
      };
    });

    assert.match(result.errorMessage, /已自动回滚到恢复前状态/);
    assert.deepEqual(result.assetIds, ['sticker-1700000000018-888888']);
    assert.equal(result.sentinel.name, 'SENTINEL');
    assert.equal(result.targetAssetExists, false);
    assert.equal(result.beforeAssetExists, false);
    assert.equal(result.backdropName, '恢复前底衬');
    assert.equal(result.backdropData, 'data:image/png;base64,BEFORE');
    assert.equal(result.map, JSON.stringify({ '1': 'backdrop-1700000000017-777777' }));
    assert.equal(result.journal, null);
    assert.deepEqual(result.stageNames, []);
  });
});

test('QA-01: interrupted restore compensation handles both before-asset and after-asset journal windows', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const q = window.__qa;
      const assetId = 'backdrop-1700000000019-999999';
      const originalData = 'data:image/png;base64,INTERRUPTED';
      const dataSha256 = await q.sha256Hex(originalData);
      const creates = [{ legacyId: '1', assetId, dataSha256, createdAt: 123 }];

      const makeProtection = async () => {
        await q.seed('douyin_backdrops_db', 'backdrops', 'id', true, [
          { id: 1, name: '操作前底衬', dataUrl: 'data:image/png;base64,BEFORE', isMask: false, createdAt: 40 }
        ]);
        await q.seed('douyin_custom_backdrop_styles_db', 'styles', 'id', false, []);
        localStorage.setItem('douyin_backdrop_asset_map', JSON.stringify({ '1': 'backdrop-1700000000020-202020' }));
        const p = await q.archive('中断保护点', true);
        await q.delDb('douyin_backdrops_db');
        return p;
      };
      const seedPartialState = async () => {
        await q.seed('douyin_backdrops_db', 'backdrops', 'id', true, [
          { id: 1, name: '中断后底衬', dataUrl: 'data:image/png;base64,PARTIAL', isMask: false, createdAt: 41 }
        ]);
        await q.seed('douyin_custom_backdrop_styles_db', 'styles', 'id', false, []);
        localStorage.setItem('douyin_backdrop_asset_map', JSON.stringify({ '1': assetId }));
      };
      const runRecovery = async (protection) => LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(protection.file, {
        storage: localStorage,
        expectedBackupId: protection.backupId,
        expectedDescription: protection.description,
        expectedFileName: protection.fileName,
        isJournalRecovery: true
      });

      const sentinel = { id: 'sticker-1700000000021-212121', type: 'sticker', name: 'SENTINEL', data: 'KEEP', tags: [], source: 'user', colorable: false, createdAt: 1 };

      // 窗口 A：journal 已写入但资产尚未创建
      await q.seedAssets([sentinel]);
      let protection = await makeProtection();
      await seedPartialState();
      q.writeJournal(protection, creates, 'applying');
      const recoveryA = await runRecovery(protection);
      const assetsA = await q.all('douyin_assets_db', 'assets');
      const backdropA = (await q.all('douyin_backdrops_db', 'backdrops'))[0];

      // 窗口 B：资产已创建但恢复未完成（applying）
      await q.delDb('douyin_assets_db');
      await q.delDb('douyin_backdrops_db');
      await q.seedAssets([
        sentinel,
        { id: assetId, type: 'backdrop', name: '中断底衬', data: originalData, tags: ['backdrop', 'uploaded'], source: 'user', colorable: false, createdAt: 123 }
      ]);
      protection = await makeProtection();
      await seedPartialState();
      q.writeJournal(protection, creates, 'applying');
      const recoveryB = await runRecovery(protection);
      const assetsB = await q.all('douyin_assets_db', 'assets');
      const backdropB = (await q.all('douyin_backdrops_db', 'backdrops'))[0];

      // 窗口 C：rollback-required 状态，资产已创建
      await q.delDb('douyin_assets_db');
      await q.delDb('douyin_backdrops_db');
      await q.seedAssets([
        sentinel,
        { id: assetId, type: 'backdrop', name: '中断底衬', data: originalData, tags: ['backdrop', 'uploaded'], source: 'user', colorable: false, createdAt: 123 }
      ]);
      protection = await makeProtection();
      await seedPartialState();
      q.writeJournal(protection, creates, 'rollback-required');
      const recoveryC = await runRecovery(protection);
      const assetsC = await q.all('douyin_assets_db', 'assets');
      const backdropC = (await q.all('douyin_backdrops_db', 'backdrops'))[0];

      return {
        recoveryA: recoveryA.recovery,
        recoveryB: recoveryB.recovery,
        recoveryC: recoveryC.recovery,
        assetsA: assetsA.map(a => a.id).sort(),
        assetsB: assetsB.map(a => a.id).sort(),
        assetsC: assetsC.map(a => a.id).sort(),
        backdropA: backdropA.name,
        backdropB: backdropB.name,
        backdropC: backdropC.name,
        mapA: localStorage.getItem('douyin_backdrop_asset_map'),
        journal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1'),
        stageNames: await q.stageNames()
      };
    });

    assert.equal(result.recoveryA, true);
    assert.deepEqual(result.assetsA, ['sticker-1700000000021-212121']);
    assert.equal(result.backdropA, '操作前底衬');
    assert.equal(result.recoveryB, true);
    assert.deepEqual(result.assetsB, ['sticker-1700000000021-212121']);
    assert.equal(result.backdropB, '操作前底衬');
    assert.equal(result.recoveryC, true);
    assert.deepEqual(result.assetsC, ['sticker-1700000000021-212121']);
    assert.equal(result.backdropC, '操作前底衬');
    assert.equal(result.mapA, JSON.stringify({ '1': 'backdrop-1700000000020-202020' }));
    assert.equal(result.journal, null);
    assert.deepEqual(result.stageNames, []);
  });
});

test('QA-01: compensation refuses to delete assets whose content or metadata changed and keeps rollback-required journal', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const q = window.__qa;
      const changedContentId = 'backdrop-1700000000022-222222';
      const changedCreatedAtId = 'backdrop-1700000000023-232323';
      const originalData = 'data:image/png;base64,ORIGINAL';
      const originalHash = await q.sha256Hex(originalData);

      await q.seed('douyin_backdrops_db', 'backdrops', 'id', true, [
        { id: 1, name: '操作前底衬', dataUrl: 'data:image/png;base64,BEFORE', isMask: false, createdAt: 50 }
      ]);
      await q.seed('douyin_custom_backdrop_styles_db', 'styles', 'id', false, []);
      localStorage.setItem('douyin_backdrop_asset_map', JSON.stringify({ '1': 'backdrop-1700000000024-242424' }));
      const protection = await q.archive('补偿校验保护点', true);

      await q.delDb('douyin_backdrops_db');
      await q.seed('douyin_backdrops_db', 'backdrops', 'id', true, [
        { id: 1, name: '中断后底衬', dataUrl: 'data:image/png;base64,PARTIAL', isMask: false, createdAt: 51 }
      ]);
      localStorage.setItem('douyin_backdrop_asset_map', JSON.stringify({ '1': changedContentId }));

      const sentinel = { id: 'sticker-1700000000025-252525', type: 'sticker', name: 'SENTINEL', data: 'KEEP', tags: [], source: 'user', colorable: false, createdAt: 1 };
      const modifiedAsset = { id: changedContentId, type: 'backdrop', name: '中断底衬', data: 'data:image/png;base64,MODIFIED_BY_OTHER', tags: ['backdrop', 'uploaded'], source: 'user', colorable: false, createdAt: 123 };
      const timeChangedAsset = { id: changedCreatedAtId, type: 'backdrop', name: '中断底衬', data: originalData, tags: ['backdrop', 'uploaded'], source: 'user', colorable: false, createdAt: 999 };
      await q.seedAssets([sentinel, modifiedAsset, timeChangedAsset]);

      q.writeJournal(protection, [
        { legacyId: '1', assetId: changedContentId, dataSha256: originalHash, createdAt: 123 },
        { legacyId: '2', assetId: changedCreatedAtId, dataSha256: originalHash, createdAt: 123 }
      ], 'applying');

      let recoveryError = '';
      try {
        await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(protection.file, {
          storage: localStorage,
          expectedBackupId: protection.backupId,
          expectedDescription: protection.description,
          expectedFileName: protection.fileName,
          isJournalRecovery: true
        });
      } catch (error) { recoveryError = error.message; }

      const assets = await q.all('douyin_assets_db', 'assets');
      const journalRaw = localStorage.getItem('douyin_local_backup_center_pending_restore_v1');
      return {
        recoveryError,
        assetIds: assets.map(a => a.id).sort(),
        modifiedAsset: assets.find(a => a.id === changedContentId),
        timeChangedAsset: assets.find(a => a.id === changedCreatedAtId),
        sentinel: assets.find(a => a.id === sentinel.id),
        journalPhase: journalRaw ? JSON.parse(journalRaw).phase : null,
        journalHasRepair: journalRaw ? Array.isArray(JSON.parse(journalRaw).assetRepair?.creates) : false,
        stageNames: await q.stageNames()
      };
    });

    assert.match(result.recoveryError, /保护版本恢复尚未完成/);
    assert.match(result.recoveryError, /补偿删除资产校验失败/);
    assert.deepEqual(result.assetIds, [
      'backdrop-1700000000022-222222',
      'backdrop-1700000000023-232323',
      'sticker-1700000000025-252525'
    ]);
    assert.equal(result.modifiedAsset.data, 'data:image/png;base64,MODIFIED_BY_OTHER');
    assert.equal(result.timeChangedAsset.createdAt, 999);
    assert.equal(result.sentinel.name, 'SENTINEL');
    assert.equal(result.journalPhase, 'rollback-required');
    assert.equal(result.journalHasRepair, true);
  });
});

test('QA-01: rollback failure keeps rollback-required journal with asset repair intent and recovery completes', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const q = window.__qa;
      const targetAssetId = 'backdrop-1700000000026-262626';
      const beforeAssetId = 'backdrop-1700000000027-272727';
      await q.seed('douyin_backdrops_db', 'backdrops', 'id', true, [
        { id: 1, name: '目标底衬', dataUrl: 'data:image/png;base64,TARGET', isMask: false, createdAt: 60 }
      ]);
      await q.seed('douyin_custom_backdrop_styles_db', 'styles', 'id', false, []);
      localStorage.setItem('douyin_backdrop_asset_map', JSON.stringify({ '1': targetAssetId }));
      const target = await q.archive('回滚失败目标');

      await q.delDb('douyin_backdrops_db');
      await q.seed('douyin_backdrops_db', 'backdrops', 'id', true, [
        { id: 1, name: '恢复前底衬', dataUrl: 'data:image/png;base64,BEFORE', isMask: false, createdAt: 61 }
      ]);
      localStorage.setItem('douyin_backdrop_asset_map', JSON.stringify({ '1': beforeAssetId }));
      const sentinel = { id: 'sticker-1700000000028-282828', type: 'sticker', name: 'SENTINEL', data: 'KEEP', tags: [], source: 'user', colorable: false, createdAt: 1 };
      await q.seedAssets([sentinel]);

      const storage = {
        getItem(key) { return localStorage.getItem(key); },
        setItem(key, value) {
          if (key === 'douyin_backdrop_asset_map') throw new Error('synthetic persistent map failure');
          localStorage.setItem(key, value);
        },
        removeItem(key) { localStorage.removeItem(key); }
      };
      let firstError = '';
      let protection = null;
      try {
        await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(target.file, {
          storage,
          expectedBackupId: target.backupId,
          expectedDescription: target.description,
          async createProtection() {
            const p = await q.archive('恢复前保护点 · 底衬', true);
            const verified = await BackdropPhase0ArchiveRestore.verify(p.file);
            protection = { ...p, verified: verified.valid, category: 'backdrops' };
            return protection;
          }
        });
      } catch (error) { firstError = error.message; }

      const journalRaw = localStorage.getItem('douyin_local_backup_center_pending_restore_v1');
      const journal = journalRaw ? JSON.parse(journalRaw) : null;
      const assetsAfterFailure = await q.all('douyin_assets_db', 'assets');

      const recovered = await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(protection.file, {
        storage: localStorage,
        expectedBackupId: protection.backupId,
        expectedDescription: protection.description,
        expectedFileName: protection.fileName,
        isJournalRecovery: true
      });
      const assetsAfterRecovery = await q.all('douyin_assets_db', 'assets');
      const backdrops = await q.all('douyin_backdrops_db', 'backdrops');
      return {
        firstError,
        journalPhase: journal && journal.phase,
        journalCreates: journal && journal.assetRepair && journal.assetRepair.creates,
        assetsAfterFailure: assetsAfterFailure.map(a => a.id).sort(),
        recovered: recovered.recovery,
        assetsAfterRecovery: assetsAfterRecovery.map(a => a.id).sort(),
        sentinel: assetsAfterRecovery.find(a => a.id === sentinel.id),
        backdropName: backdrops[0].name,
        map: localStorage.getItem('douyin_backdrop_asset_map'),
        journalAfter: localStorage.getItem('douyin_local_backup_center_pending_restore_v1'),
        stageNames: await q.stageNames()
      };
    });

    assert.match(result.firstError, /自动回滚也未完成/);
    assert.equal(result.journalPhase, 'rollback-required');
    assert.equal(result.journalCreates.length, 1);
    assert.equal(result.journalCreates[0].assetId, 'backdrop-1700000000026-262626');
    assert.deepEqual(result.assetsAfterFailure, ['sticker-1700000000028-282828']);
    assert.equal(result.recovered, true);
    assert.deepEqual(result.assetsAfterRecovery, ['sticker-1700000000028-282828']);
    assert.equal(result.sentinel.name, 'SENTINEL');
    assert.equal(result.backdropName, '恢复前底衬');
    assert.equal(result.map, JSON.stringify({ '1': 'backdrop-1700000000027-272727' }));
    assert.equal(result.journalAfter, null);
    assert.deepEqual(result.stageNames, []);
  });
});

test('QA-01: restore creates douyin_assets_db with AssetRegistry-compatible schema when the database does not exist', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const q = window.__qa;
      const assetId = 'backdrop-1700000000029-292929';
      await q.seed('douyin_backdrops_db', 'backdrops', 'id', true, [
        { id: 1, name: '无资产库底衬', dataUrl: 'data:image/png;base64,NOASSETSDB', isMask: false, createdAt: 70 }
      ]);
      await q.seed('douyin_custom_backdrop_styles_db', 'styles', 'id', false, []);
      localStorage.setItem('douyin_backdrop_asset_map', JSON.stringify({ '1': assetId }));
      const target = await q.archive('无资产库目标');

      // 底衬库只清空记录（模拟用户删光底衬），保留库本身以满足恢复安全检查；
      // assets 库确实可由产品按需新建，因此这里真正删除它以验证重建。
      await q.clearStore('douyin_backdrops_db', 'backdrops');
      await q.delDb('douyin_assets_db');
      localStorage.setItem('douyin_backdrop_asset_map', '{}');

      const restored = await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(target.file, {
        storage: localStorage,
        expectedBackupId: target.backupId,
        expectedDescription: target.description,
        async createProtection() {
          const p = await q.archive('保护点', true);
          const verified = await BackdropPhase0ArchiveRestore.verify(p.file);
          return { ...p, verified: verified.valid, category: 'backdrops' };
        }
      });
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_assets_db');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const tx = db.transaction('assets', 'readonly');
      const store = tx.objectStore('assets');
      const schema = {
        version: db.version,
        keyPath: store.keyPath,
        autoIncrement: store.autoIncrement,
        indexes: Array.from(store.indexNames).sort(),
        tagsMultiEntry: store.index('tags').multiEntry,
        tagsUnique: store.index('tags').unique
      };
      const record = await new Promise((resolve, reject) => {
        const request = store.get(assetId);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      db.close();
      return {
        repaired: restored.repairedAssetCount,
        schema,
        record,
        databases: (await indexedDB.databases()).map(d => d.name).sort()
      };
    });

    assert.equal(result.repaired, 1);
    assert.deepEqual(result.schema, {
      version: 1,
      keyPath: 'id',
      autoIncrement: false,
      indexes: ['source', 'tags', 'type'],
      tagsMultiEntry: true,
      tagsUnique: false
    });
    assert.equal(result.record.type, 'backdrop');
    assert.equal(result.record.data, 'data:image/png;base64,NOASSETSDB');
    assert.deepEqual(result.record.tags, ['backdrop', 'uploaded']);
    assert.ok(result.databases.includes('douyin_assets_db'));
  });
});
