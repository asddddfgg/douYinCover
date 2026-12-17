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

  async function applyStage(stage, storage) {
    const backdropStageDb = stageDatabase(stage, BACKDROP_DB);
    const styleStageDb = stageDatabase(stage, STYLE_DB);
    const settingsStageDb = stageDatabase(stage, SETTINGS_DB);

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

    if (nextMapPresent) storage.setItem(SETTINGS_KEY, JSON.stringify(mergedMap));
    else storage.removeItem(SETTINGS_KEY);
    const actualMap = storage.getItem(SETTINGS_KEY);
    const expectedMap = nextMapPresent ? JSON.stringify(mergedMap) : null;
    if (actualMap !== expectedMap) fail('底衬资源映射恢复后的回读不一致。');

    return {
      backdropCount: backdropResult.targetCount,
      styleCount: styleResult.targetCount,
      retainedHiddenBackdropCount: backdropResult.retainedHiddenCount,
      retainedHiddenStyleCount: styleResult.retainedHiddenCount
    };
  }

  async function cleanupStage(stage) {
    const failures = [];
    for (const database of stage && stage.databases ? stage.databases : []) {
      try { await BackdropPhase0Quarantine.deleteOne(database.name, database.name); }
      catch (error) { failures.push(database.name + '：' + error.message); }
    }
    return failures;
  }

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

  function readPendingJournal(storage) {
    const raw = storage.getItem(JOURNAL_KEY);
    if (raw === null) return null;
    let journal;
    try { journal = JSON.parse(raw); }
    catch (_) { fail('发现无法读取的底衬恢复操作记录；为保护数据，已停止新的恢复操作。'); }
    if (!journal || journal.version !== 1 || !['backdrops', 'style_packs'].includes(journal.category) ||
        typeof journal.protectionBackupId !== 'string' || typeof journal.protectionFileName !== 'string' ||
        !Array.isArray(journal.stageDatabaseNames) ||
        !['applying', 'rollback-required', 'completed', 'rolled-back'].includes(journal.phase)) {
      fail('底衬恢复操作记录格式无效；为保护数据，已停止新的恢复操作。');
    }
    if (journal.phase === 'completed' || journal.phase === 'rolled-back') {
      try { storage.removeItem(JOURNAL_KEY); } catch (_) {}
      return null;
    }
    return journal;
  }

  function writePendingJournal(storage, journal) {
    storage.setItem(JOURNAL_KEY, JSON.stringify(journal));
  }

  function clearPendingJournal(storage, journal, finalPhase) {
    const completed = { ...journal, phase: finalPhase || 'completed', finishedAt: new Date().toISOString() };
    try {
      storage.removeItem(JOURNAL_KEY);
      return null;
    } catch (error) {
      try { storage.setItem(JOURNAL_KEY, JSON.stringify(completed)); } catch (_) {}
      return error.message;
    }
  }

  async function cleanupStageNames(names) {
    const failures = [];
    for (const name of Array.isArray(names) ? names : []) {
      if (!BackdropPhase0Quarantine.isManagedName(name)) continue;
      try { await BackdropPhase0Quarantine.deleteOne(name, name); }
      catch (error) { failures.push(name + '：' + error.message); }
    }
    return failures;
  }

  async function restoreBackdropsFrom(file, options = {}) {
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

    if (isJournalRecovery) {
      let recoveryStage = null;
      let recoveryApplyStarted = false;
      try {
        recoveryStage = await BackdropPhase0ArchiveRestore.restore(file, {
          confirm: header => header.categoryBackup?.category === 'backdrops' &&
            header.categoryBackup?.backupId === pendingJournal.protectionBackupId &&
            header.categoryBackup?.description === headerMeta.description
        });
        const recoveryJournal = {
          ...pendingJournal,
          stageDatabaseNames: Array.from(new Set([
            ...pendingJournal.stageDatabaseNames,
            ...recoveryStage.databases.map(item => item.name)
          ])),
          recoveryAttemptedAt: new Date().toISOString()
        };
        writePendingJournal(storage, recoveryJournal);
        recoveryApplyStarted = true;
        const applied = await applyStage(recoveryStage, storage);
        const uiWarning = await refreshBackdropUi();
        const cleanupWarnings = await cleanupStageNames(recoveryJournal.stageDatabaseNames);
        const journalWarning = clearPendingJournal(storage, recoveryJournal, 'completed');
        return Object.freeze({
          restored: true,
          recovery: true,
          category: 'backdrops',
          backupId: headerMeta.backupId,
          description: headerMeta.description,
          protection: { fileName: pendingJournal.protectionFileName },
          ...applied,
          cleanupWarnings,
          uiWarning,
          journalWarning
        });
      } catch (error) {
        if (recoveryStage && !recoveryApplyStarted) await cleanupStage(recoveryStage);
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
    try {
      protectionStage = await BackdropPhase0ArchiveRestore.restore(protection.file, {
        confirm: header => header.categoryBackup?.category === 'backdrops' &&
          header.categoryBackup?.backupId === protection.backupId &&
          header.categoryBackup?.description === protection.description
      });
      targetStage = await BackdropPhase0ArchiveRestore.restore(file, {
        confirm: header => header.categoryBackup?.category === 'backdrops' &&
          header.categoryBackup?.backupId === headerMeta.backupId &&
          header.categoryBackup?.description === headerMeta.description
      });
      await assertLiveMatchesStage(protectionStage, storage);
      journal = {
        version: 1,
        category: 'backdrops',
        operationId: crypto.randomUUID(),
        phase: 'applying',
        targetBackupId: headerMeta.backupId,
        targetFileName: options.expectedFileName || '',
        protectionBackupId: protection.backupId,
        protectionFileName: protection.fileName,
        protectionDescription: protection.description,
        stageDatabaseNames: [
          ...targetStage.databases.map(item => item.name),
          ...protectionStage.databases.map(item => item.name)
        ],
        startedAt: new Date().toISOString()
      };
      writePendingJournal(storage, journal);
      await assertLiveMatchesStage(protectionStage, storage);
      liveChanged = true;
      const applied = await applyStage(targetStage, storage);
      const uiWarning = await refreshBackdropUi();
      const journalWarning = clearPendingJournal(storage, journal, 'completed');
      const cleanupWarnings = [
        ...(await cleanupStage(targetStage)),
        ...(await cleanupStage(protectionStage))
      ];
      return Object.freeze({
        restored: true,
        category: 'backdrops',
        backupId: headerMeta.backupId,
        description: headerMeta.description,
        protection,
        ...applied,
        cleanupWarnings,
        uiWarning,
        journalWarning
      });
    } catch (error) {
      let rollbackSucceeded = false;
      let rollbackError = null;
      if (liveChanged && protectionStage) {
        try {
          await applyStage(protectionStage, storage);
          rollbackSucceeded = true;
          await refreshBackdropUi();
          const journalWarning = clearPendingJournal(storage, journal, 'rolled-back');
          if (journalWarning) error.message += '；恢复已回滚，但操作记录清理提示：' + journalWarning;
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
        const cleanupWarnings = [
          ...(await cleanupStage(targetStage)),
          ...(await cleanupStage(protectionStage))
        ];
        throw new Error('底衬恢复失败，已自动回滚到恢复前状态。保护备份仍保留。' +
          (cleanupWarnings.length ? '另有隔离暂存库未清理：' + cleanupWarnings.join('；') : '') +
          '原因：' + error.message);
      }
      if (!liveChanged) {
        if (journal) clearPendingJournal(storage, journal, 'rolled-back');
        await cleanupStage(targetStage);
        await cleanupStage(protectionStage);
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
    applyStage
  });
})();
