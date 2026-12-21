/* Protected restore for image/shape/CSS backdrop category.
 * Archives are first restored into phase-zero quarantine databases. Live stores
 * are then updated in bounded batches; current-only resources are retained hidden.
 */
(() => {
  'use strict';

  const BACKDROP_DB = 'douyin_backdrops_db';
  const BACKDROP_STORE = 'backdrops';
  const STYLE_DB = 'douyin_custom_backdrop_styles_db';
  const STYLE_STORE = 'styles';
  const SETTINGS_DB = '__local_backup_center_backdrop_settings__';
  const SETTINGS_STORE = 'settings';
  const SETTINGS_KEY = 'douyin_backdrop_asset_map';
  const BATCH_BYTES = 1024 * 1024;
  const MAX_RECORD_BYTES = 64 * 1024 * 1024;
  const MAX_KEYS = 10000;
  const JOURNAL_KEY = 'douyin_local_backup_center_pending_restore_v1';
  const JOURNAL_CAPACITY_CHARS = 16 * 1024;
  const ASSETS_DB = 'douyin_assets_db';
  const ASSETS_STORE = 'assets';
  const ASSET_REPAIR_VERSION = 1;
  // AssetRegistry.registerBackdrop 生成的 id 格式：backdrop-<毫秒时间戳>-<随机数>
  const BACKDROP_ASSET_ID_RE = /^backdrop-\d{10,16}-\d{1,6}$/;

  const fail = message => { throw new Error(message); };
  const stable = value => JSON.stringify(value);

  function assertDependencies() {
    if (!globalThis.BackdropPhase0ArchiveRestore ||
        !globalThis.BackdropPhase0CursorReader ||
        !globalThis.BackdropPhase0RecordCodec ||
        !globalThis.BackdropPhase0Quarantine ||
        !globalThis.LocalBackupCenterCore) {
      fail('底衬分类恢复组件未完整加载。');
    }
  }

  async function openExistingDb(name) {
    const names = new Set((await indexedDB.databases()).map(item => item.name));
    if (!names.has(name)) return null;
    return new Promise((resolve, reject) => {
      let upgrade = false;
      const request = indexedDB.open(name);
      request.onupgradeneeded = () => {
        upgrade = true;
        try { request.transaction.abort(); } catch (_) {}
      };
      request.onsuccess = () => {
        const db = request.result;
        if (upgrade) {
          db.close();
          reject(new Error('隔离/源数据库在只读打开时意外触发升级：' + name));
          return;
        }
        db.onversionchange = () => db.close();
        resolve(db);
      };
      request.onerror = () => reject(request.error || new Error('无法打开数据库：' + name));
      request.onblocked = () => reject(new Error('数据库被其他页面阻塞：' + name));
    });
  }

  async function openLiveDbForWrite(name, storeName, keyPath, autoIncrement) {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (db.version !== 1 || db.objectStoreNames.length !== 1 || !db.objectStoreNames.contains(storeName)) {
          db.createObjectStore(storeName, { keyPath, autoIncrement });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(storeName)) {
          db.close();
          reject(new Error('底衬数据库缺少预期对象仓库：' + name + '/' + storeName));
          return;
        }
        const tx = db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        if (stable(store.keyPath) !== stable(keyPath) || store.autoIncrement !== autoIncrement) {
          db.close();
          reject(new Error('底衬数据库结构不符合恢复契约：' + name + '/' + storeName));
          return;
        }
        tx.oncomplete = () => resolve(db);
        tx.onerror = () => { db.close(); reject(tx.error || new Error('检查底衬数据库结构失败。')); };
      };
      request.onerror = () => reject(request.error || new Error('无法打开底衬数据库：' + name));
      request.onblocked = () => reject(new Error('底衬数据库被其他页面阻塞：' + name));
    });
  }

  async function readDatabaseSchema(databaseName) {
    const db = await openExistingDb(databaseName);
    if (!db) return null;
    try {
      const storeNames = Array.from(db.objectStoreNames).sort();
      const stores = [];
      for (const storeName of storeNames) {
        const tx = db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        const indexes = Array.from(store.indexNames).sort().map(indexName => {
          const index = store.index(indexName);
          return {
            name: index.name,
            keyPath: index.keyPath,
            unique: index.unique,
            multiEntry: index.multiEntry
          };
        });
        stores.push({
          name: store.name,
          keyPath: store.keyPath,
          autoIncrement: store.autoIncrement,
          indexes
        });
        await new Promise((resolve, reject) => {
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error || new Error('读取底衬数据库结构失败。'));
          tx.onabort = () => reject(tx.error || new Error('读取底衬数据库结构事务中止。'));
        });
      }
      return { version: db.version, stores };
    } finally { db.close(); }
  }

  async function readStoreKeys(databaseName, storeName) {
    const db = await openExistingDb(databaseName);
    if (!db) return [];
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const request = tx.objectStore(storeName).openKeyCursor();
        const keys = [];
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          keys.push(cursor.primaryKey);
          if (keys.length > MAX_KEYS) {
            try { tx.abort(); } catch (_) {}
            reject(new Error('底衬资源数量超过恢复安全上限。'));
            return;
          }
          cursor.continue();
        };
        request.onerror = () => reject(request.error || new Error('读取底衬主键失败。'));
        tx.onabort = () => reject(tx.error || new Error('读取底衬主键事务中止。'));
        tx.oncomplete = () => resolve(keys);
      });
    } finally { db.close(); }
  }

  async function markAllArchived(databaseName, storeName, keyPath, autoIncrement) {
    const db = await openLiveDbForWrite(databaseName, storeName, keyPath, autoIncrement);
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const request = tx.objectStore(storeName).openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          const value = cursor.value;
          if (!value || typeof value !== 'object') {
            try { tx.abort(); } catch (_) {}
            reject(new Error('底衬记录不是有效对象，已中止恢复。'));
            return;
          }
          if (value.backupArchived !== true) {
            value.backupArchived = true;
            cursor.update(value);
          }
          cursor.continue();
        };
        request.onerror = () => reject(request.error || new Error('标记旧底衬资源失败。'));
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('标记旧底衬资源事务失败。'));
        tx.onabort = () => reject(tx.error || new Error('标记旧底衬资源事务中止。'));
      });
    } finally { db.close(); }
  }

  async function writeLiveBatch(databaseName, storeName, keyPath, autoIncrement, rows) {
    if (!rows.length) return;
    const db = await openLiveDbForWrite(databaseName, storeName, keyPath, autoIncrement);
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        for (const row of rows) store.put(row.value);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('写入底衬恢复批次失败。'));
        tx.onabort = () => reject(tx.error || new Error('写入底衬恢复批次中止。'));
      });
    } finally { db.close(); }
  }

  async function getLiveRows(databaseName, storeName, keys) {
    const db = await openExistingDb(databaseName);
    if (!db) return keys.map(() => undefined);
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        const values = new Array(keys.length);
        let pending = keys.length;
        if (!pending) { tx.oncomplete = () => resolve(values); return; }
        keys.forEach((key, index) => {
          const request = store.get(key);
          request.onsuccess = () => {
            values[index] = request.result;
            pending--;
          };
          request.onerror = () => reject(request.error || new Error('读取恢复回读记录失败。'));
        });
        tx.oncomplete = () => resolve(values);
        tx.onerror = () => reject(tx.error || new Error('恢复回读事务失败。'));
        tx.onabort = () => reject(tx.error || new Error('恢复回读事务中止。'));
      });
    } finally { db.close(); }
  }

  async function countStore(databaseName, storeName) {
    const db = await openExistingDb(databaseName);
    if (!db) return 0;
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const request = tx.objectStore(storeName).count();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    } finally { db.close(); }
  }

  async function countActiveStore(databaseName, storeName) {
    const db = await openExistingDb(databaseName);
    if (!db) return 0;
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const request = tx.objectStore(storeName).openCursor();
        let count = 0;
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          if (!cursor.value || cursor.value.backupArchived !== true) count++;
          cursor.continue();
        };
        request.onerror = () => reject(request.error);
        tx.oncomplete = () => resolve(count);
        tx.onerror = () => reject(tx.error);
      });
    } finally { db.close(); }
  }

  async function nextNonEmpty(iterator) {
    while (true) {
      const next = await iterator.next();
      if (next.done) return null;
      if (next.value && next.value.byteLength) return next.value;
    }
  }

  async function streamsEqual(left, right) {
    const a = left[Symbol.asyncIterator]();
    const b = right[Symbol.asyncIterator]();
    let ac = null, bc = null, ao = 0, bo = 0;
    while (true) {
      if (!ac || ao >= ac.byteLength) { ac = await nextNonEmpty(a); ao = 0; }
      if (!bc || bo >= bc.byteLength) { bc = await nextNonEmpty(b); bo = 0; }
      if (ac === null || bc === null) return ac === null && bc === null;
      const length = Math.min(ac.byteLength - ao, bc.byteLength - bo);
      for (let i = 0; i < length; i++) if (ac[ao + i] !== bc[bo + i]) return false;
      ao += length;
      bo += length;
    }
  }

  async function verifyTargetRows(stageDb, liveDb, storeName) {
    let afterKey;
    while (true) {
      const batch = await BackdropPhase0CursorReader.readBatch({
        databaseName: stageDb,
        storeName,
        afterKey,
        maxRecords: 64,
        maxBatchBytes: BATCH_BYTES,
        maxRecordBytes: MAX_RECORD_BYTES
      });
      const values = await getLiveRows(liveDb, storeName, batch.rows.map(row => row.key));
      for (let i = 0; i < batch.rows.length; i++) {
        if (!values[i]) fail('底衬恢复后缺少目标记录：' + storeName + '/' + String(batch.rows[i].key));
        const equal = await streamsEqual(
          BackdropPhase0RecordCodec.encodeRecordStream(batch.rows[i].value, batch.rows[i].key, { maxRecordBytes: MAX_RECORD_BYTES }),
          BackdropPhase0RecordCodec.encodeRecordStream(values[i], batch.rows[i].key, { maxRecordBytes: MAX_RECORD_BYTES })
        );
        if (!equal) fail('底衬恢复后记录回读不一致：' + storeName + '/' + String(batch.rows[i].key));
      }
      if (!batch.hasMore) break;
      if (!batch.rows.length) fail('底衬恢复回读批次无进展。');
      afterKey = batch.nextAfterKey;
    }
  }

  async function copyStore(stageDb, sourceStore, liveDb, liveStore, keyPath, autoIncrement) {
    const currentKeys = await readStoreKeys(liveDb, liveStore);
    const targetKeys = await readStoreKeys(stageDb, sourceStore);
    const targetSet = new Set(targetKeys);
    const currentOnlyKeys = currentKeys.filter(key => !targetSet.has(key));
    await markAllArchived(liveDb, liveStore, keyPath, autoIncrement);

    let afterKey;
    let activeTargetCount = 0;
    while (true) {
      const batch = await BackdropPhase0CursorReader.readBatch({
        databaseName: stageDb,
        storeName: sourceStore,
        afterKey,
        maxRecords: 64,
        maxBatchBytes: BATCH_BYTES,
        maxRecordBytes: MAX_RECORD_BYTES
      });
      for (const row of batch.rows) if (!row.value || row.value.backupArchived !== true) activeTargetCount++;
      await writeLiveBatch(liveDb, liveStore, keyPath, autoIncrement, batch.rows);
      if (!batch.hasMore) break;
      if (!batch.rows.length) fail('底衬恢复写入批次无进展。');
      afterKey = batch.nextAfterKey;
    }

    const expectedCount = currentKeys.length + targetKeys.length - currentKeys.filter(key => targetSet.has(key)).length;
    const actualCount = await countStore(liveDb, liveStore);
    if (actualCount !== expectedCount) fail('底衬恢复后的记录数量不一致：' + liveStore);
    const activeCount = await countActiveStore(liveDb, liveStore);
    if (activeCount !== activeTargetCount) fail('底衬恢复后的可用资源数量不一致：' + liveStore);

    if (currentOnlyKeys.length) {
      const preserved = await getLiveRows(liveDb, liveStore, currentOnlyKeys);
      for (let i = 0; i < preserved.length; i++) {
        if (!preserved[i] || preserved[i].backupArchived !== true) {
          fail('当前版本新增底衬资源未被安全隐藏保留：' + liveStore + '/' + String(currentOnlyKeys[i]));
        }
      }
    }
    await verifyTargetRows(stageDb, liveDb, sourceStore);
    return { targetCount: targetKeys.length, activeCount, retainedHiddenCount: currentOnlyKeys.length };
  }

  async function sha256Hex(text) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  }

  async function readAssetsByIds(ids) {
    const db = await openExistingDb(ASSETS_DB);
    if (!db) return ids.map(() => undefined);
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(ASSETS_STORE, 'readonly');
        const store = tx.objectStore(ASSETS_STORE);
        const values = new Array(ids.length);
        if (!ids.length) { tx.oncomplete = () => resolve(values); return; }
        ids.forEach((id, index) => {
          const request = store.get(id);
          request.onsuccess = () => { values[index] = request.result; };
          request.onerror = () => reject(request.error || new Error('读取资产记录失败。'));
        });
        tx.oncomplete = () => resolve(values);
        tx.onerror = () => reject(tx.error || new Error('读取资产事务失败。'));
        tx.onabort = () => reject(tx.error || new Error('读取资产事务中止。'));
      });
    } finally { db.close(); }
  }

  async function openAssetsDbForWrite() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(ASSETS_DB, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        const tx = request.transaction;
        if (!db.objectStoreNames.contains(ASSETS_STORE)) {
          const store = db.createObjectStore(ASSETS_STORE, { keyPath: 'id' });
          store.createIndex('type', 'type', { unique: false });
          store.createIndex('tags', 'tags', { unique: false, multiEntry: true });
          store.createIndex('source', 'source', { unique: false });
        } else if (tx) {
          const store = tx.objectStore(ASSETS_STORE);
          if (!store.indexNames.contains('type')) store.createIndex('type', 'type', { unique: false });
          if (!store.indexNames.contains('tags')) store.createIndex('tags', 'tags', { unique: false, multiEntry: true });
          if (!store.indexNames.contains('source')) store.createIndex('source', 'source', { unique: false });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(ASSETS_STORE)) {
          db.close();
          reject(new Error('资产库缺少预期对象仓库：' + ASSETS_DB + '/' + ASSETS_STORE));
          return;
        }
        const tx = db.transaction(ASSETS_STORE, 'readonly');
        const store = tx.objectStore(ASSETS_STORE);
        let schemaOk = false;
        try {
          schemaOk = stable(store.keyPath) === stable('id') && store.autoIncrement === false &&
            store.indexNames.contains('type') && store.indexNames.contains('tags') && store.indexNames.contains('source') &&
            stable(store.index('type').keyPath) === stable('type') && store.index('type').unique === false && store.index('type').multiEntry === false &&
            stable(store.index('tags').keyPath) === stable('tags') && store.index('tags').unique === false && store.index('tags').multiEntry === true &&
            stable(store.index('source').keyPath) === stable('source') && store.index('source').unique === false && store.index('source').multiEntry === false;
        } catch (_) { schemaOk = false; }
        tx.oncomplete = () => {
          if (!schemaOk) {
            db.close();
            reject(new Error('资产库结构不符合底衬资产补齐契约：' + ASSETS_DB + '/' + ASSETS_STORE));
            return;
          }
          resolve(db);
        };
        tx.onerror = () => { db.close(); reject(tx.error || new Error('检查资产库结构失败。')); };
      };
      request.onerror = () => reject(request.error || new Error('无法打开资产库：' + ASSETS_DB));
      request.onblocked = () => reject(new Error('资产库被其他页面阻塞：' + ASSETS_DB));
    });
  }

  async function writeBackdropAssets(creates) {
    if (!creates.length) return { created: 0, reused: 0 };
    const db = await openAssetsDbForWrite();
    let created = 0;
    let reused = 0;
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(ASSETS_STORE, 'readwrite');
        const store = tx.objectStore(ASSETS_STORE);
        let conflict = null;
        for (const item of creates) {
          const record = item.record;
          const request = store.get(record.id);
          request.onsuccess = () => {
            if (conflict) return;
            const existing = request.result;
            if (existing) {
              if (existing.type === 'backdrop' && existing.data === record.data) {
                reused++;
              } else {
                conflict = new Error('底衬资产补齐时发现冲突：' + record.id + ' 已存在但类型或内容不一致。');
                try { tx.abort(); } catch (_) {}
              }
              return;
            }
            store.put(record);
            created++;
          };
          request.onerror = () => {
            conflict = request.error || new Error('读取待补齐资产失败。');
            try { tx.abort(); } catch (_) {}
          };
        }
        tx.oncomplete = resolve;
        tx.onerror = () => reject(conflict || tx.error || new Error('写入补齐资产失败。'));
        tx.onabort = () => reject(conflict || tx.error || new Error('写入补齐资产事务中止。'));
      });
    } finally { db.close(); }

    const rows = await readAssetsByIds(creates.map(item => item.record.id));
    for (let i = 0; i < creates.length; i++) {
      const expected = creates[i].record;
      const actual = rows[i];
      if (!actual || actual.type !== 'backdrop' || actual.data !== expected.data ||
          actual.name !== expected.name || actual.source !== expected.source ||
          actual.colorable !== expected.colorable || stable(actual.tags) !== stable(expected.tags) ||
          actual.createdAt !== expected.createdAt) {
        fail('补齐资产回读校验不一致：' + expected.id);
      }
    }
    return { created, reused };
  }

  async function compensateCreatedAssets(repair) {
    const creates = repair && Array.isArray(repair.creates) ? repair.creates : [];
    if (!creates.length) return { deleted: 0 };
    const current = await readAssetsByIds(creates.map(item => item.assetId));
    const toDelete = [];
    const failures = [];
    for (let i = 0; i < creates.length; i++) {
      const item = creates[i];
      const existing = current[i];
      if (existing == null) continue;
      if (typeof existing !== 'object' || existing.type !== 'backdrop' ||
          typeof existing.data !== 'string' || existing.createdAt !== item.createdAt) {
        failures.push(item.assetId + '（类型、创建时间或内容已被修改）');
        continue;
      }
      const digest = await sha256Hex(existing.data);
      if (digest !== item.dataSha256) {
        failures.push(item.assetId + '（内容摘要不一致）');
        continue;
      }
      toDelete.push({ assetId: item.assetId, data: existing.data, createdAt: item.createdAt });
    }
    let deleted = 0;
    if (toDelete.length) {
      const db = await openExistingDb(ASSETS_DB);
      if (!db) fail('资产库在补偿删除时意外缺失。');
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction(ASSETS_STORE, 'readwrite');
          const store = tx.objectStore(ASSETS_STORE);
          let changed = null;
          for (const target of toDelete) {
            const request = store.get(target.assetId);
            request.onsuccess = () => {
              if (changed) return;
              const value = request.result;
              if (!value) return;
              if (value.type !== 'backdrop' || value.data !== target.data || value.createdAt !== target.createdAt) {
                changed = new Error('补偿删除资产时内容已变化，已中止删除：' + target.assetId);
                try { tx.abort(); } catch (_) {}
                return;
              }
              store.delete(target.assetId);
              deleted++;
            };
            request.onerror = () => {
              changed = request.error || new Error('补偿删除读取资产失败。');
              try { tx.abort(); } catch (_) {}
            };
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(changed || tx.error || new Error('补偿删除资产事务失败。'));
          tx.onabort = () => reject(changed || tx.error || new Error('补偿删除资产事务中止。'));
        });
      } finally { db.close(); }
    }
    if (failures.length) fail('补偿删除资产校验失败，未删除：' + failures.join('、'));
    return { deleted };
  }

  async function planAssetRepair(targetStage) {
    const backdropStageDb = stageDatabase(targetStage, BACKDROP_DB);
    const settingsStageDb = stageDatabase(targetStage, SETTINGS_DB);
    const backupMapItem = await readStageSettings(settingsStageDb);
    const backupMap = parseBackdropMap(backupMapItem);
    const entries = Object.entries(backupMap);
    const skipped = { noBackdropRecord: 0, invalidAssetId: 0, invalidBackdropData: 0 };
    const keyEntries = [];
    for (const [key, assetId] of entries) {
      const numeric = Number(key);
      if (!Number.isSafeInteger(numeric) || numeric < 0) { skipped.noBackdropRecord++; continue; }
      keyEntries.push({ key, numeric, assetId });
    }
    const uniqueNumeric = Array.from(new Set(keyEntries.map(item => item.numeric)));
    const rows = uniqueNumeric.length ? await getLiveRows(backdropStageDb, BACKDROP_STORE, uniqueNumeric) : [];
    const rowByNumeric = new Map();
    uniqueNumeric.forEach((numeric, index) => rowByNumeric.set(numeric, rows[index]));

    const groups = new Map();
    for (const entry of keyEntries) {
      const row = rowByNumeric.get(entry.numeric);
      if (!row) { skipped.noBackdropRecord++; continue; }
      if (!BACKDROP_ASSET_ID_RE.test(entry.assetId)) { skipped.invalidAssetId++; continue; }
      if (typeof row.dataUrl !== 'string' || !row.dataUrl) { skipped.invalidBackdropData++; continue; }
      if (!groups.has(entry.assetId)) {
        groups.set(entry.assetId, { assetId: entry.assetId, legacyIds: [], dataUrl: row.dataUrl, row });
      } else if (groups.get(entry.assetId).dataUrl !== row.dataUrl) {
        fail('备份映射中多个底衬指向同一资产ID但内容不一致，拒绝恢复：' + entry.assetId);
      }
      groups.get(entry.assetId).legacyIds.push(entry.key);
    }

    const assetIds = Array.from(groups.keys());
    const liveAssets = assetIds.length ? await readAssetsByIds(assetIds) : [];
    const creates = [];
    let reusedCount = 0;
    for (let i = 0; i < assetIds.length; i++) {
      const group = groups.get(assetIds[i]);
      const existing = liveAssets[i];
      if (existing != null) {
        if (typeof existing !== 'object' || existing.type !== 'backdrop' || existing.data !== group.dataUrl) {
          fail('底衬资产映射冲突，拒绝恢复：底衬 ' + group.legacyIds.join('、') + ' 映射的资产 ' + group.assetId +
            ' 已存在但类型或内容不一致（现有类型：' + (existing && existing.type ? existing.type : '未知') + '）。');
        }
        reusedCount++;
        continue;
      }
      const row = group.row;
      const createdAt = typeof row.createdAt === 'number' && Number.isFinite(row.createdAt) ? row.createdAt : Date.now();
      const record = {
        id: group.assetId,
        type: 'backdrop',
        name: typeof row.name === 'string' ? row.name : '',
        data: group.dataUrl,
        tags: row.isMask ? ['backdrop', 'shape', 'mask'] : ['backdrop', 'uploaded'],
        source: 'user',
        colorable: !!row.isMask,
        createdAt
      };
      const dataSha256 = await sha256Hex(record.data);
      creates.push({
        legacyId: group.legacyIds[0],
        legacyIds: group.legacyIds.slice(),
        assetId: group.assetId,
        dataSha256,
        createdAt,
        record
      });
    }
    return {
      creates,
      reusedCount,
      skippedCount: skipped.noBackdropRecord + skipped.invalidAssetId + skipped.invalidBackdropData,
      skippedDetail: skipped,
      totalMapEntries: entries.length
    };
  }

  function validateAssetRepair(repair) {
    if (repair === undefined || repair === null) return;
    if (typeof repair !== 'object' || Array.isArray(repair) || repair.version !== ASSET_REPAIR_VERSION ||
        !Array.isArray(repair.creates) || repair.creates.length > MAX_KEYS) {
      fail('底衬恢复操作记录中的资产补偿清单格式无效；为保护数据，已停止新的恢复操作。');
    }
    for (const item of repair.creates) {
      if (!item || typeof item !== 'object' ||
          typeof item.assetId !== 'string' || !BACKDROP_ASSET_ID_RE.test(item.assetId) ||
          typeof item.dataSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(item.dataSha256) ||
          typeof item.createdAt !== 'number' || !Number.isFinite(item.createdAt)) {
        fail('底衬恢复操作记录中的资产补偿条目无效；为保护数据，已停止新的恢复操作。');
      }
    }
  }

  function parseBackdropMap(item) {
    if (!item || !item.present) return {};
    let value;
    try { value = JSON.parse(item.value); }
    catch (_) { fail('备份中的底衬资源映射不是有效JSON，拒绝恢复。'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('底衬资源映射结构无效，拒绝恢复。');
    for (const [key, assetId] of Object.entries(value)) {
      if (!/^\d+$/.test(key) || typeof assetId !== 'string' || !assetId || assetId.length > 256) {
        fail('底衬资源映射包含无效条目，拒绝恢复。');
      }
    }
    return value;
  }

  async function readStageSettings(stageDb) {
    const batch = await BackdropPhase0CursorReader.readBatch({
      databaseName: stageDb,
      storeName: SETTINGS_STORE,
      maxRecords: 4,
      maxBatchBytes: BATCH_BYTES,
      maxRecordBytes: 16 * 1024 * 1024
    });
    if (batch.rows.length !== 1 || batch.rows[0].key !== SETTINGS_KEY ||
        !batch.rows[0].value || batch.rows[0].value.key !== SETTINGS_KEY ||
        typeof batch.rows[0].value.present !== 'boolean' ||
        (batch.rows[0].value.present ? typeof batch.rows[0].value.value !== 'string' : batch.rows[0].value.value !== null)) {
      fail('底衬备份设置清单无效。');
    }
    return batch.rows[0].value;
  }

  function stageDatabase(stage, sourceName) {
    if (!stage || stage.valid !== true || !Array.isArray(stage.databases)) fail('底衬隔离暂存归档尚未通过完整恢复验证。');
    const item = stage.databases.find(database => database.sourceName === sourceName);
    if (!item || !BackdropPhase0Quarantine.isManagedName(item.name)) {
      fail('底衬隔离暂存数据库缺失或名称不受管理：' + sourceName);
    }
    return item.name;
  }

  async function assertLiveMatchesStage(stage, storage) {
    const backdropStageDb = stageDatabase(stage, BACKDROP_DB);
    const styleStageDb = stageDatabase(stage, STYLE_DB);
    const settingsStageDb = stageDatabase(stage, SETTINGS_DB);
    for (const [stageDb, liveDb, storeName] of [
      [backdropStageDb, BACKDROP_DB, BACKDROP_STORE],
      [styleStageDb, STYLE_DB, STYLE_STORE]
    ]) {
      const [stageSchema, liveSchema] = await Promise.all([
        readDatabaseSchema(stageDb),
        readDatabaseSchema(liveDb)
      ]);
      if (!stageSchema || !liveSchema) {
        fail('底衬数据库存在状态发生变化，可能有其他窗口正在编辑；已取消恢复：' + liveDb);
      }
      if (stable(stageSchema) !== stable(liveSchema)) {
        fail('底衬数据库结构发生变化，可能有其他窗口或程序正在修改；已取消恢复：' + liveDb);
      }
      const [stageKeys, liveKeys] = await Promise.all([
        readStoreKeys(stageDb, storeName),
        readStoreKeys(liveDb, storeName)
      ]);
      if (stable(stageKeys) !== stable(liveKeys)) {
        fail('保护备份后底衬记录主键发生变化，可能有其他窗口正在编辑；已取消恢复。');
      }
      await verifyTargetRows(stageDb, liveDb, storeName);
    }
    const savedMap = await readStageSettings(settingsStageDb);
    const currentMap = storage.getItem(SETTINGS_KEY);
    parseBackdropMap(savedMap);
    parseBackdropMap({ key: SETTINGS_KEY, present: currentMap !== null, value: currentMap });
    if (savedMap.present ? currentMap !== savedMap.value : currentMap !== null) {
      fail('保护备份后底衬资源映射发生变化，可能有其他窗口正在编辑；已取消恢复。');
    }
  }

  async function applyStage(stage, storage, options = {}) {
    const backdropStageDb = stageDatabase(stage, BACKDROP_DB);
    const styleStageDb = stageDatabase(stage, STYLE_DB);
    const settingsStageDb = stageDatabase(stage, SETTINGS_DB);
    let repairPlan = null;
    if (options.repairAssets === true) {
      repairPlan = options.repairPlan;
      if (!repairPlan || !Array.isArray(repairPlan.creates)) fail('底衬资产补齐计划缺失或无效。');
    }

    const [currentBackdropKeys, targetBackdropKeys, currentRawMap, backupMapItem] = await Promise.all([
      readStoreKeys(BACKDROP_DB, BACKDROP_STORE),
      readStoreKeys(backdropStageDb, BACKDROP_STORE),
      Promise.resolve(storage.getItem(SETTINGS_KEY)),
      readStageSettings(settingsStageDb)
    ]);
    const currentMapItem = { key: SETTINGS_KEY, present: currentRawMap !== null, value: currentRawMap };
    const currentMap = parseBackdropMap(currentMapItem);
    const backupMap = parseBackdropMap(backupMapItem);
    const targetIds = new Set(targetBackdropKeys);
    const mergedMap = { ...backupMap };
    for (const [key, value] of Object.entries(currentMap)) {
      if (!targetIds.has(Number(key)) && !Object.prototype.hasOwnProperty.call(mergedMap, key)) mergedMap[key] = value;
    }
    const nextMapPresent = backupMapItem.present || Object.keys(mergedMap).length > 0;

    const backdropResult = await copyStore(
      backdropStageDb, BACKDROP_STORE, BACKDROP_DB, BACKDROP_STORE, 'id', true
    );
    const styleResult = await copyStore(
      styleStageDb, STYLE_STORE, STYLE_DB, STYLE_STORE, 'id', false
    );
    let assetRepairResult = { repairedAssetCount: 0, reusedAssetCount: 0, skippedAssetMapCount: 0 };
    if (repairPlan) {
      const assetWrite = await writeBackdropAssets(repairPlan.creates);
      assetRepairResult = {
        repairedAssetCount: assetWrite.created,
        reusedAssetCount: (repairPlan.reusedCount || 0) + assetWrite.reused,
        skippedAssetMapCount: repairPlan.skippedCount || 0
      };
    }

    if (nextMapPresent) storage.setItem(SETTINGS_KEY, JSON.stringify(mergedMap));
    else storage.removeItem(SETTINGS_KEY);
    const actualMap = storage.getItem(SETTINGS_KEY);
    const expectedMap = nextMapPresent ? JSON.stringify(mergedMap) : null;
    if (actualMap !== expectedMap) fail('底衬资源映射恢复后的回读不一致。');

    return {
      backdropCount: backdropResult.targetCount,
      styleCount: styleResult.targetCount,
      retainedHiddenBackdropCount: backdropResult.retainedHiddenCount,
      retainedHiddenStyleCount: styleResult.retainedHiddenCount,
      ...assetRepairResult
    };
  }

  // cleanupStage is ownership-gated; missing legacy proofs preserve the entire stage set.

  async function refreshBackdropUi() {
    try {
      if (typeof globalThis.refreshCustomBackdropCache === 'function') await globalThis.refreshCustomBackdropCache();
      if (globalThis.CustomBackdropWorkshop && typeof CustomBackdropWorkshop.load === 'function') {
        await CustomBackdropWorkshop.load();
      }
      if (typeof globalThis.renderBackdropGrid === 'function') globalThis.renderBackdropGrid();
      if (typeof globalThis.renderCanvas === 'function') await globalThis.renderCanvas();
    } catch (error) {
      // Storage verification is already complete; surface UI refresh separately.
      return error.message;
    }
    return null;
  }

  async function refreshAssetRegistry() {
    try {
      if (globalThis.AssetRegistry && typeof globalThis.AssetRegistry.refresh === 'function') {
        await globalThis.AssetRegistry.refresh();
      }
    } catch (error) {
      return error.message;
    }
    return null;
  }

  async function refreshAfterRestore() {
    const assetWarning = await refreshAssetRegistry();
    const uiWarning = await refreshBackdropUi();
    return [assetWarning, uiWarning].filter(Boolean).join('；') || null;
  }

  function assertManagedStageDatabaseNames(names) {
    if (!Array.isArray(names) || !names.every(name => BackdropPhase0Quarantine.isManagedName(name))) {
      fail('完成终态恢复记录包含非法暂存库名称；为保护数据，已停止清理并保留原记录。');
    }
    return names;
  }
  const STAGE_OPERATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const STAGE_OWNER_TOKEN_RE = STAGE_OPERATION_ID_RE;
  const STAGE_SCHEMA_HASH_RE = /^[0-9a-f]{64}$/;

  function validateStageOwnership(names, ownership, operationId) {
    assertManagedStageDatabaseNames(names);
    if (typeof operationId !== 'string' || !STAGE_OPERATION_ID_RE.test(operationId) ||
        !Array.isArray(ownership) || ownership.length !== names.length) {
      fail('恢复操作记录缺少完整隔离库所有权凭证；为保护现场，已停止清理和恢复。');
    }
    const seen = new Set();
    for (let index = 0; index < names.length; index++) {
      const item = ownership[index];
      if (!item || typeof item !== 'object' || Array.isArray(item) ||
          Object.keys(item).sort().join(',') !== 'name,operationId,ownerToken,schemaSha256' ||
          item.name !== names[index] || seen.has(item.name) ||
          item.operationId !== operationId ||
          typeof item.ownerToken !== 'string' || !STAGE_OWNER_TOKEN_RE.test(item.ownerToken) ||
          typeof item.schemaSha256 !== 'string' || !STAGE_SCHEMA_HASH_RE.test(item.schemaSha256)) {
        fail('恢复操作记录中的隔离库所有权凭证无效或与名称不匹配；已停止清理。');
      }
      seen.add(item.name);
    }
    return ownership;
  }

  function stageOwnershipOf(stage, operationId) {
    if (!stage || !Array.isArray(stage.databases)) fail('隔离恢复结果缺少数据库清单；拒绝自动清理。');
    const names = stage.databases.map(item => item && item.name);
    const ownership = stage.databases.map(item => item && item.ownership);
    validateStageOwnership(names, ownership, operationId || stage.operationId);
    return ownership.map(item => ({ name: item.name, operationId: item.operationId,
      ownerToken: item.ownerToken, schemaSha256: item.schemaSha256 }));
  }

  function mergeStageEntries(names, ownership, stage, operationId) {
    validateStageOwnership(names, ownership, operationId);
    const added = stageOwnershipOf(stage, operationId);
    const mergedNames = names.slice(), mergedOwnership = ownership.map(item => ({ ...item }));
    for (const item of added) {
      if (mergedNames.includes(item.name)) fail('恢复操作包含重复隔离库名称；已停止清理。');
      mergedNames.push(item.name);
      mergedOwnership.push(item);
    }
    validateStageOwnership(mergedNames, mergedOwnership, operationId);
    return { names: mergedNames, ownership: mergedOwnership };
  }

  async function cleanupStage(stage, operationId) {
    const ownership = stageOwnershipOf(stage, operationId);
    await BackdropPhase0Quarantine.deleteOwnedBatch(ownership.map(proof => ({ name: proof.name, proof })));
    return [];
  }

  async function cleanupStageEntries(names, ownership, operationId) {
    validateStageOwnership(names, ownership, operationId);
    await BackdropPhase0Quarantine.deleteOwnedBatch(ownership.map(proof => ({ name: proof.name, proof })));
    return [];
  }
  async function cleanupStagesAndRestoreError(stages, error, operationId) {
    const names = [], ownership = [];
    for (const stage of stages || []) {
      if (!stage) continue;
      const proofs = stageOwnershipOf(stage, operationId);
      for (const proof of proofs) {
        if (names.includes(proof.name)) fail('失败恢复清理清单包含重复隔离库；已停止删除。');
        names.push(proof.name);
        ownership.push(proof);
      }
    }
    const failed = error && Array.isArray(error.restoreDatabases) ? error.restoreDatabases : [];
    for (const item of failed) {
      if (!item || typeof item.name !== 'string' ||
          item.ownership === null || item.ownership === undefined) {
        fail('失败恢复现场存在未登记或缺失凭证的隔离库；为保留完整证据，整批停止自动清理。');
      }
      const proof = item.ownership;
      validateStageOwnership([item.name], [proof], operationId);
      if (names.includes(item.name)) fail('失败恢复清理清单包含重复隔离库；已停止删除。');
      names.push(item.name);
      ownership.push(proof);
    }
    validateStageOwnership(names, ownership, operationId);
    await BackdropPhase0Quarantine.deleteOwnedBatch(ownership.map(proof => ({ name: proof.name, proof })));
    return [];
  }


  async function presentStageEntries(names, ownership, operationId) {
    validateStageOwnership(names, ownership, operationId);
    let available;
    try { available = await BackdropPhase0Quarantine.list(); }
    catch (_) { return { names: names.slice(), ownership: ownership.map(item => ({ ...item })), enumFailed: true }; }
    const remainingNames = [], remainingOwnership = [];
    for (let index = 0; index < names.length; index++) {
      const name = names[index], proof = ownership[index];
      let record, exactExists;
      try {
        record = await BackdropPhase0Quarantine.readOwnershipRecord(name);
        // The namespace listing can be incomplete. Probe the exact database
        // independently before dropping its Journal evidence.
        exactExists = await BackdropPhase0Quarantine.existsExact(name);
      } catch (_) {
        return { names: names.slice(), ownership: ownership.map(item => ({ ...item })), enumFailed: true };
      }
      if (available.includes(name) || exactExists || record !== null) {
        remainingNames.push(name);
        remainingOwnership.push({ ...proof });
      }
    }
    return { names: remainingNames, ownership: remainingOwnership, enumFailed: false };
  }


  async function recoverJournalOwnedStages(storage, journal) {
    // IndexedDB.databases() is a useful namespace hint, not a complete source
    // of truth. Reconcile the durable ownership registry independently so a
    // partially enumerated database list cannot hide a stage from this operation.
    const listed = await BackdropPhase0Quarantine.list();
    const registered = await BackdropPhase0Quarantine.listOwnershipRecords();
    const candidates = new Map();
    for (const name of listed) candidates.set(name, null);
    for (const record of registered) {
      if (!record || record.operationId !== journal.operationId) continue;
      if (typeof record.name !== 'string' || !BackdropPhase0Quarantine.isManagedName(record.name)) {
        fail('发现与本次恢复关联的隔离现场，但登记名称无效；为保护数据，已停止续办。');
      }
      candidates.set(record.name, record);
    }

    const names = journal.stageDatabaseNames.slice();
    const ownership = journal.stageOwnership.map(item => ({ ...item }));
    const known = new Set(names);
    let discovered = false;
    for (const [name, registeredRecord] of candidates) {
      if (known.has(name)) continue;
      const record = registeredRecord || await BackdropPhase0Quarantine.readOwnershipRecord(name);
      if (!record || record.operationId !== journal.operationId) continue;
      if (record.version !== 1 || record.name !== name ||
          typeof record.ownerToken !== 'string' ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(record.ownerToken) ||
          typeof record.schemaSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(record.schemaSha256)) {
        fail('发现与本次恢复关联的隔离现场，但所有权凭证无效；为保护数据，已停止续办。');
      }
      names.push(name);
      ownership.push({
        name,
        operationId: record.operationId,
        ownerToken: record.ownerToken,
        schemaSha256: record.schemaSha256
      });
      known.add(name);
      discovered = true;
    }
    if (!discovered) return journal;
    const reconciled = { ...journal, stageDatabaseNames: names, stageOwnership: ownership };
    validateStageOwnership(reconciled.stageDatabaseNames, reconciled.stageOwnership, reconciled.operationId);
    // Persist and read back the recovered ownership list before creating any
    // additional stage or attempting cleanup. If quota is still exhausted,
    // this fails closed and the next retry can rediscover the same registered stages.
    writePendingJournal(storage, reconciled);
    return reconciled;
  }

  function readPendingJournal(storage) {
    const raw = storage.getItem(JOURNAL_KEY);
    if (raw === null) return null;
    let journal;
    try { journal = JSON.parse(raw); }
    catch (_) { fail('发现无法读取的底衬恢复操作记录；为保护数据，已停止新的恢复操作。'); }
    if (!journal || journal.version !== 1 || !['backdrops', 'style_packs'].includes(journal.category) ||
        typeof journal.protectionBackupId !== 'string' || typeof journal.protectionFileName !== 'string' ||
        !Array.isArray(journal.stageDatabaseNames) ||
        typeof journal.operationId !== 'string' || !STAGE_OPERATION_ID_RE.test(journal.operationId) ||
        !['applying', 'rollback-required', 'completed', 'rolled-back'].includes(journal.phase)) {
      fail('底衬恢复操作记录格式无效；为保护数据，已停止新的恢复操作。');
    }
    validateStageOwnership(journal.stageDatabaseNames, journal.stageOwnership, journal.operationId);
    if (journal.dataFinalized === true) {
      // BD-RISK-178: retain finalized terminal journal so refresh can resume
      // cleanup; validate strictly and fail closed on any tamper/corruption.
      if (journal.category !== 'backdrops' ||
          !['completed', 'rolled-back', 'restore-not-applied'].includes(journal.finalOutcome) ||
          journal.phase !== terminalPhaseOf(journal.finalOutcome) ||
          typeof journal.finalizedAt !== 'string' || !Number.isFinite(Date.parse(journal.finalizedAt)) ||
          journal.restoreCompleted !== (journal.finalOutcome === 'completed') ||
          journal.rollbackCompleted !== (journal.finalOutcome === 'rolled-back') ||
          journal.restoreNotApplied !== (journal.finalOutcome === 'restore-not-applied')) {
        fail('完成终态恢复记录格式无效；为保护数据，已停止新的恢复操作。');
      }
      assertManagedStageDatabaseNames(journal.stageDatabaseNames);
      validateAssetRepair(journal.assetRepair);
      return journal;
    }
    if (journal.phase === 'completed' || journal.phase === 'rolled-back') {
      if (journal.stageDatabaseNames.length === 0) {
        try { storage.removeItem(JOURNAL_KEY); } catch (_) {}
        return null;
      }
      if (!journal.stageDatabaseNames.every(name => BackdropPhase0Quarantine.isManagedName(name))) {
        fail('旧版完成终态恢复记录包含非法暂存库名称；为保护数据，已停止恢复。');
      }
      const finalOutcome = journal.phase === 'completed'
        ? 'completed'
        : (journal.restoreNotApplied === true ? 'restore-not-applied' : 'rolled-back');
      return {
        ...journal,
        dataFinalized: true,
        finalOutcome,
        restoreCompleted: finalOutcome === 'completed',
        rollbackCompleted: finalOutcome === 'rolled-back',
        restoreNotApplied: finalOutcome === 'restore-not-applied',
        finalizedAt: typeof journal.finishedAt === 'string' && Number.isFinite(Date.parse(journal.finishedAt))
          ? journal.finishedAt
          : (typeof journal.startedAt === 'string' && Number.isFinite(Date.parse(journal.startedAt))
            ? journal.startedAt : new Date().toISOString())
      };
    }
    validateAssetRepair(journal.assetRepair);
    return journal;
  }

  function writePendingJournal(storage, journal) {
    // Keep the serialized Journal at a fixed size. The initial write reserves
    // enough localStorage capacity for later stage ownership and terminal fields;
    // every subsequent write replaces the same-size value instead of growing it.
    delete journal.capacityReserve;
    const empty = JSON.stringify({ ...journal, capacityReserve: '' });
    const reserveLength = JOURNAL_CAPACITY_CHARS - empty.length;
    if (reserveLength < 0) fail('底衬恢复操作记录超过安全容量上限，已停止恢复。');
    journal.capacityReserve = 'x'.repeat(reserveLength);
    const serialized = JSON.stringify(journal);
    if (serialized.length !== JOURNAL_CAPACITY_CHARS) {
      fail('底衬恢复操作记录容量预留计算不一致，已停止恢复。');
    }
    storage.setItem(JOURNAL_KEY, serialized);
    const raw = storage.getItem(JOURNAL_KEY);
    if (raw === null) fail('底衬恢复操作记录写入后未能读回，已停止恢复。');
    let readBack;
    try { readBack = JSON.parse(raw); }
    catch (_) { fail('底衬恢复操作记录读回后无法解析，已停止恢复。'); }
    if (stable(readBack) !== stable(journal)) {
      fail('底衬恢复操作记录读回与预期不一致，已停止恢复。');
    }
  }

  function terminalPhaseOf(outcome) {
    if (outcome === 'rolled-back' || outcome === 'restore-not-applied') return 'rolled-back';
    return 'completed';
  }

  // BD-RISK-178 stage 1: the literal terminal phase is the durable completion
  // marker; stageDatabaseNames lists stages still to clean. The journal is only
  // deleted after all stages are gone, so a refresh mid-cleanup can resume.
  function finalizedJournal(journal, outcome) {
    assertManagedStageDatabaseNames(journal.stageDatabaseNames);
    return {
      ...journal,
      phase: terminalPhaseOf(outcome),
      dataFinalized: true,
      finalOutcome: outcome,
      restoreCompleted: outcome === 'completed',
      rollbackCompleted: outcome === 'rolled-back',
      restoreNotApplied: outcome === 'restore-not-applied',
      stageDatabaseNames: journal.stageDatabaseNames.slice(),
      stageOwnership: journal.stageOwnership.map(item => ({ ...item })),
      finalizedAt: new Date().toISOString()
    };
  }

  function writeFinalizedJournal(storage, finalized) {
    if (Object.prototype.hasOwnProperty.call(finalized, 'capacityReserve')) {
      writePendingJournal(storage, finalized);
      return;
    }
    // Legacy journals created before fixed-capacity reservation retain their
    // original shape and bytes; do not rewrite forensic evidence merely to add
    // the new reservation field during a cleanup-only recovery.
    const serialized = JSON.stringify(finalized);
    storage.setItem(JOURNAL_KEY, serialized);
    const raw = storage.getItem(JOURNAL_KEY);
    if (raw === null) fail('完成终态恢复记录写入后未能读回，已停止暂存库清理。');
    let readBack;
    try { readBack = JSON.parse(raw); }
    catch (_) { fail('完成终态恢复记录读回后无法解析，已停止暂存库清理。'); }
    if (stable(readBack) !== stable(finalized)) {
      fail('完成终态恢复记录读回与预期不一致，已停止暂存库清理。');
    }
  }

  async function stageNameExists(name) {
    return BackdropPhase0Quarantine.existsExact(name);
  }

  async function presentStageNames(names) {
    assertManagedStageDatabaseNames(names);
    let available;
    try { available = await BackdropPhase0Quarantine.list(); }
    catch (error) { return { names: Array.isArray(names) ? names.slice() : [], enumFailed: true }; }
    const present = [];
    for (const name of (Array.isArray(names) ? names : [])) {
      if (!BackdropPhase0Quarantine.isManagedName(name)) continue;
      if (available.includes(name) || await stageNameExists(name)) present.push(name);
    }
    return { names: present, enumFailed: false };
  }

  function clearPendingJournal(storage, journal, finalPhase) {
    const completed = { ...journal, phase: finalPhase || 'completed', finishedAt: new Date().toISOString() };
    try {
      storage.removeItem(JOURNAL_KEY);
      return null;
    } catch (error) {
      try { writeFinalizedJournal(storage, completed); } catch (_) {}
      return error.message;
    }
  }

  async function finalizeTerminal(storage, journal, outcome) {
    const finalized = finalizedJournal(journal, outcome);
    writeFinalizedJournal(storage, finalized);
    return resumeFinalizedCleanup(storage, finalized);
  }

  async function resumeFinalizedCleanup(storage, finalized) {
    const cleanupWarnings = await cleanupStageEntries(finalized.stageDatabaseNames, finalized.stageOwnership, finalized.operationId)
      .then(() => []).catch(error => [error.message]);
    const present = await presentStageEntries(finalized.stageDatabaseNames, finalized.stageOwnership, finalized.operationId);
    const afterCleanup = { ...finalized, stageDatabaseNames: present.names, stageOwnership: present.ownership };
    writeFinalizedJournal(storage, afterCleanup);
    if (present.names.length || present.enumFailed) {
      return { cleanupWarnings, journalWarning: null, pendingCleanup: true,
        pendingFinalize: false, outcome: finalized.finalOutcome };
    }
    const journalWarning = clearPendingJournal(storage, afterCleanup, terminalPhaseOf(finalized.finalOutcome));
    return { cleanupWarnings, journalWarning, pendingCleanup: false,
      pendingFinalize: journalWarning !== null, outcome: finalized.finalOutcome };
  }

  async function cleanupStageNames(names, ownership, operationId) {
    try { await cleanupStageEntries(names, ownership, operationId); return []; }
    catch (error) { return [error.message]; }
  }

  const RESTORE_LOCK_NAME = 'local-backup-center-restore-v1';

  async function restoreBackdropsFrom(file, options = {}) {
    return withRestoreLock(() => restoreBackdropsFromGuarded(file, options));
  }

  async function withRestoreLock(task) {
    const locks = globalThis.navigator && globalThis.navigator.locks;
    if (!locks || typeof locks.request !== 'function') {
      fail('当前浏览器不支持跨标签页备份恢复互斥锁，已停止恢复。请使用支持 Web Locks 的 Chromium 浏览器。');
    }
    return locks.request(RESTORE_LOCK_NAME, { mode: 'exclusive', ifAvailable: true }, async lock => {
      if (!lock) fail('另一个窗口正在执行备份恢复或续清理，请等待完成后重试。');
      return task();
    });
  }

  async function restoreBackdropsFromGuarded(file, options = {}) {
    assertDependencies();
    const storage = options.storage || localStorage;
    const pendingJournal = readPendingJournal(storage);
    const verified = await BackdropPhase0ArchiveRestore.verify(file);
    const headerMeta = verified.header && verified.header.categoryBackup;
    if (!verified.valid || verified.headerIntegrity !== 'sha256' ||
        !headerMeta || headerMeta.category !== 'backdrops' ||
        typeof headerMeta.backupId !== 'string' || typeof headerMeta.description !== 'string') {
      fail('所选文件不是完整有效的底衬分类备份。');
    }
    if (options.expectedBackupId && headerMeta.backupId !== options.expectedBackupId) {
      fail('所选历史记录与底衬备份文件ID不一致，拒绝恢复。');
    }
    if (options.expectedDescription !== undefined && headerMeta.description !== options.expectedDescription) {
      fail('所选历史记录说明与底衬备份文件不一致，拒绝恢复。');
    }

    const isJournalRecovery = options.isJournalRecovery === true &&
      pendingJournal && pendingJournal.category === 'backdrops' && pendingJournal.protectionBackupId === headerMeta.backupId &&
      pendingJournal.protectionFileName === (options.expectedFileName || pendingJournal.protectionFileName) &&
      pendingJournal.protectionDescription === headerMeta.description && headerMeta.isProtection === true;
    if (options.isJournalRecovery && !isJournalRecovery) {
      fail('所选文件不是上次未完成恢复对应的保护版本。');
    }
    if (pendingJournal && pendingJournal.category !== 'backdrops') {
      fail('发现样式包恢复尚未完成，请先恢复样式包对应的保护版本。');
    }
    if (pendingJournal && !isJournalRecovery) {
      fail('发现上次未完成的底衬恢复。请先从历史记录中恢复对应的保护版本。');
    }

    let recoveryPendingJournal = pendingJournal;
    if (isJournalRecovery && pendingJournal.dataFinalized !== true) {
      recoveryPendingJournal = await recoverJournalOwnedStages(storage, pendingJournal);
    }

    if (isJournalRecovery) {
      // BD-RISK-178 refresh resume: data phase already finalized and durable;
      // only staged cleanup remains. Do not replay the protection snapshot.
      if (recoveryPendingJournal.dataFinalized === true) {
        const resumed = await resumeFinalizedCleanup(storage, recoveryPendingJournal);
        return Object.freeze({
          restored: true, recovery: true, resumedCleanup: true, category: 'backdrops',
          backupId: recoveryPendingJournal.targetBackupId || headerMeta.backupId,
          description: recoveryPendingJournal.protectionDescription,
          protection: { fileName: recoveryPendingJournal.protectionFileName },
          cleanupWarnings: resumed.cleanupWarnings, journalWarning: resumed.journalWarning,
          pendingCleanup: resumed.pendingCleanup, pendingFinalize: resumed.pendingFinalize,
          uiWarning: null
        });
      }
      let recoveryStage = null;
      let recoveryJournal = null;
      let recoveryApplyStarted = false;
      try {
        recoveryStage = await BackdropPhase0ArchiveRestore.restore(file, {
          operationId: recoveryPendingJournal.operationId,
          confirm: header => header.categoryBackup?.category === 'backdrops' &&
            header.categoryBackup?.backupId === recoveryPendingJournal.protectionBackupId &&
            header.categoryBackup?.description === headerMeta.description
        });
        const mergedStages = mergeStageEntries(
          recoveryPendingJournal.stageDatabaseNames, recoveryPendingJournal.stageOwnership, recoveryStage, recoveryPendingJournal.operationId
        );
        recoveryJournal = {
          ...recoveryPendingJournal,
          stageDatabaseNames: mergedStages.names,
          stageOwnership: mergedStages.ownership,
          recoveryAttemptedAt: new Date().toISOString()
        };
        writePendingJournal(storage, recoveryJournal);
        recoveryApplyStarted = true;
        await compensateCreatedAssets(recoveryJournal.assetRepair);
        const applied = await applyStage(recoveryStage, storage, { repairAssets: false });
        const uiWarning = await refreshAfterRestore();
        // BD-RISK-178: finalize durably before cleanup; delete journal only when
        // all staged databases are confirmed gone.
        const terminal = await finalizeTerminal(storage, recoveryJournal, 'completed');
        return Object.freeze({
          restored: true,
          recovery: true,
          category: 'backdrops',
          backupId: headerMeta.backupId,
          description: headerMeta.description,
          protection: { fileName: recoveryPendingJournal.protectionFileName },
          ...applied,
          cleanupWarnings: terminal.cleanupWarnings,
          uiWarning,
          journalWarning: terminal.journalWarning,
          pendingCleanup: terminal.pendingCleanup,
          pendingFinalize: terminal.pendingFinalize,
          operationId: recoveryJournal.operationId
        });
      } catch (error) {
        if (!recoveryApplyStarted) {
          try { await cleanupStagesAndRestoreError([recoveryStage], error, recoveryPendingJournal.operationId); }
          catch (_) { /* preserve every uncertain stage as recovery evidence */ }
        }
        if (recoveryJournal && recoveryApplyStarted) {
          try {
            writePendingJournal(storage, {
              ...recoveryJournal,
              phase: 'rollback-required',
              lastError: error.message,
              failedAt: new Date().toISOString()
            });
          } catch (_) {}
        }
        const names = recoveryStage && recoveryStage.databases
          ? recoveryStage.databases.map(item => item.name) : (error.restoreDatabases || []).map(item => item.name);
        throw new Error('保护版本恢复尚未完成.请不要编辑底衬，可再次选择同一保护版本重试。' +
          '原因：' + error.message + (names.length ? '；隔离暂存库：' + names.join('、') : ''));
      }
    }

    if (typeof options.createProtection !== 'function') {
      fail('恢复前必须先创建并验证当前底衬保护备份。');
    }
    const protection = await options.createProtection({ description: '恢复前保护点 · 底衬' });
    if (!protection || protection.verified !== true || protection.category !== 'backdrops' ||
        !(protection.file instanceof Blob) || typeof protection.backupId !== 'string' ||
        typeof protection.fileName !== 'string' || typeof protection.description !== 'string') {
      fail('恢复前底衬保护备份未通过验证，已取消恢复。');
    }

    let protectionStage = null;
    let targetStage = null;
    let liveChanged = false;
    let journal = null;
    let journalPersisted = false;
    const operationId = crypto.randomUUID();
    try {
      // Persist and read back a minimal, valid recovery record BEFORE creating
      // any isolated IndexedDB database. If localStorage is full or unavailable,
      // the operation stops here and cannot leave unjournaled staging databases.
      journal = {
        version: 1,
        category: 'backdrops',
        operationId,
        phase: 'applying',
        targetBackupId: headerMeta.backupId,
        targetFileName: options.expectedFileName || '',
        protectionBackupId: protection.backupId,
        protectionFileName: protection.fileName,
        protectionDescription: protection.description,
        stageDatabaseNames: [],
        stageOwnership: [],
        assetRepair: { version: ASSET_REPAIR_VERSION, creates: [] },
        startedAt: new Date().toISOString()
      };
      writePendingJournal(storage, journal);
      journalPersisted = true;

      protectionStage = await BackdropPhase0ArchiveRestore.restore(protection.file, {
        operationId,
        confirm: header => header.categoryBackup?.category === 'backdrops' &&
          header.categoryBackup?.backupId === protection.backupId &&
          header.categoryBackup?.description === protection.description
      });
      const protectionEntries = stageOwnershipOf(protectionStage, operationId);
      journal = {
        ...journal,
        stageDatabaseNames: protectionEntries.map(item => item.name),
        stageOwnership: protectionEntries
      };
      writePendingJournal(storage, journal);

      targetStage = await BackdropPhase0ArchiveRestore.restore(file, {
        operationId,
        confirm: header => header.categoryBackup?.category === 'backdrops' &&
          header.categoryBackup?.backupId === headerMeta.backupId &&
          header.categoryBackup?.description === headerMeta.description
      });
      const targetEntries = stageOwnershipOf(targetStage, operationId);
      journal = {
        ...journal,
        stageDatabaseNames: [...journal.stageDatabaseNames, ...targetEntries.map(item => item.name)],
        stageOwnership: [...journal.stageOwnership, ...targetEntries]
      };
      writePendingJournal(storage, journal);

      await assertLiveMatchesStage(protectionStage, storage);
      const assetRepairPlan = await planAssetRepair(targetStage);
      journal = {
        ...journal,
        assetRepair: {
          version: ASSET_REPAIR_VERSION,
          creates: assetRepairPlan.creates.map(item => ({
            legacyId: item.legacyId,
            assetId: item.assetId,
            dataSha256: item.dataSha256,
            createdAt: item.createdAt
          }))
        }
      };
      writePendingJournal(storage, journal);
      await assertLiveMatchesStage(protectionStage, storage);
      liveChanged = true;
      const applied = await applyStage(targetStage, storage, {
        repairAssets: true,
        repairPlan: assetRepairPlan
      });
      const uiWarning = await refreshAfterRestore();
      // BD-RISK-178: journal.stageDatabaseNames lists target+protection staged DBs.
      const terminal = await finalizeTerminal(storage, journal, 'completed');
      return Object.freeze({
        restored: true,
        category: 'backdrops',
        backupId: headerMeta.backupId,
        description: headerMeta.description,
        protection,
        ...applied,
        cleanupWarnings: terminal.cleanupWarnings,
        uiWarning,
        journalWarning: terminal.journalWarning,
        pendingCleanup: terminal.pendingCleanup,
        pendingFinalize: terminal.pendingFinalize,
        operationId: journal.operationId
      });
    } catch (error) {
      let rollbackSucceeded = false;
      let rollbackError = null;
      if (liveChanged && protectionStage) {
        try {
          await compensateCreatedAssets(journal && journal.assetRepair);
          await applyStage(protectionStage, storage, { repairAssets: false });
          rollbackSucceeded = true;
          await refreshAfterRestore();
        } catch (failure) {
          rollbackError = failure;
          try {
            writePendingJournal(storage, {
              ...journal,
              phase: 'rollback-required',
              lastError: failure.message,
              failedAt: new Date().toISOString()
            });
          } catch (_) {}
        }
      }
      if (rollbackSucceeded) {
        // BD-RISK-178: successful rollback is a durable finalized data phase.
        const rollbackJournal = journal && Array.isArray(journal.stageDatabaseNames) && journal.stageDatabaseNames.length
          ? journal
          : { ...(journal || {}), stageDatabaseNames: [
              ...(targetStage && targetStage.databases ? targetStage.databases.map(item => item.name) : []),
              ...(protectionStage && protectionStage.databases ? protectionStage.databases.map(item => item.name) : [])
            ], stageOwnership: [
              ...(targetStage ? stageOwnershipOf(targetStage, operationId) : []),
              ...(protectionStage ? stageOwnershipOf(protectionStage, operationId) : [])
            ], operationId };
        const terminal = await finalizeTerminal(storage, rollbackJournal, 'rolled-back');
        if (terminal.journalWarning) error.message += '；恢复已回滚，但操作记录清理提示：' + terminal.journalWarning;
        throw new Error('底衬恢复失败，已自动回滚到恢复前状态。保护备份仍保留。' +
          (terminal.cleanupWarnings.length ? '另有隔离暂存库未清理：' + terminal.cleanupWarnings.join('；') : '') +
          '原因：' + error.message);
      }
      if (!liveChanged) {
        if (journal && journalPersisted) {
          const knownStages = [
            ...(targetStage ? stageOwnershipOf(targetStage, operationId) : []),
            ...(protectionStage ? stageOwnershipOf(protectionStage, operationId) : [])
          ];
          const knownNames = new Set(journal.stageDatabaseNames);
          const missing = knownStages.filter(item => !knownNames.has(item.name));
          const noChangeJournal = {
            ...journal,
            stageDatabaseNames: missing.length
              ? [...journal.stageDatabaseNames, ...missing.map(item => item.name)]
              : journal.stageDatabaseNames,
            stageOwnership: missing.length
              ? [...journal.stageOwnership, ...missing]
              : journal.stageOwnership,
            // No live writes have occurred on this branch, so no asset repair
            // compensation is needed. Drop the potentially large unapplied plan
            // before writing the terminal Journal and cleaning owned stages.
            assetRepair: { version: ASSET_REPAIR_VERSION, creates: [] }
          };
          try {
            await finalizeTerminal(storage, noChangeJournal, 'restore-not-applied');
          } catch (journalError) {
            // Do not delete any stage when a terminal journal cannot be confirmed.
            throw new Error(error.message + '；恢复操作记录未能完成终态确认，保护备份和隔离现场均已保留。原因：' + journalError.message);
          }
        } else if (!journalPersisted) {
          // The preflight record failed before staging began. There should be no
          // owned stage to clean; if one unexpectedly exists, preserve it.
          if (targetStage || protectionStage || (error.restoreDatabases && error.restoreDatabases.length)) {
            throw new Error(error.message + '；恢复操作记录未能预先写入，隔离现场已保留，实时数据未修改。');
          }
        }
      }
      if (rollbackError) {
        const stageNames = [
          ...(targetStage && targetStage.databases ? targetStage.databases.map(item => item.name) : []),
          ...(protectionStage && protectionStage.databases ? protectionStage.databases.map(item => item.name) : []),
          ...(error.restoreDatabases ? error.restoreDatabases.map(item => item.name) : [])
        ];
        throw new Error('底衬恢复失败，自动回滚也未完成。请保留本次保护备份和隔离暂存库，不要继续编辑。' +
          '恢复错误：' + error.message + '；回滚错误：' + rollbackError.message +
          (stageNames.length ? '；隔离暂存库：' + Array.from(new Set(stageNames)).join('、') : ''));
      }
      if (error.restoreDatabases && error.restoreDatabases.length) {
        throw new Error(error.message + '；不完整隔离暂存库已保留：' + error.restoreDatabases.map(item => item.name).join('、'));
      }
      throw error;
    }
  }

  globalThis.LocalBackupCenterBackdropsRestore = Object.freeze({
    restoreBackdropsFrom,
    applyStage,
    assertLiveMatchesStage
  });
})();
