/* Protected, category-only Style Pack restore.
 * Current-only packs/categories are preserved on normal restore. The protection
 * restore uses exact replacement so a failed operation can be rolled back.
 */
(() => {
  'use strict';

  const DB_NAME = 'douyin_style_packs_db';
  const STORE = 'packs';
  const SETTINGS_DB = '__local_backup_center_style_pack_settings__';
  const SETTINGS_STORE = 'settings';
  const SETTINGS_KEYS = [
    'douyin_style_pack_categories_v1',
    'douyin_style_pack_evolve_settings_v1',
    'douyin_style_pack_policy_baseline_v1'
  ];
  const JOURNAL_KEY = 'douyin_local_backup_center_pending_restore_v1';
  const BATCH_BYTES = 1024 * 1024;
  const MAX_RECORD_BYTES = 64 * 1024 * 1024;
  const MAX_KEYS = 10000;
  const fail = message => { throw new Error(message); };
  const stable = value => JSON.stringify(value);

  function assertDependencies() {
    if (!globalThis.BackdropPhase0ArchiveRestore ||
        !globalThis.BackdropPhase0CursorReader ||
        !globalThis.BackdropPhase0RecordCodec ||
        !globalThis.BackdropPhase0Quarantine ||
        !globalThis.LocalBackupCenterCore) {
      fail('样式包分类恢复组件未完整加载。');
    }
  }

  function readPendingJournal(storage) {
    const raw = storage.getItem(JOURNAL_KEY);
    if (raw === null) return null;
    let journal;
    try { journal = JSON.parse(raw); }
    catch (_) { fail('发现无法读取的本地恢复操作记录；为保护数据，已停止新的恢复操作。'); }
    if (!journal || journal.version !== 1 || !['backdrops', 'style_packs'].includes(journal.category) ||
        typeof journal.protectionBackupId !== 'string' || typeof journal.protectionFileName !== 'string' ||
        !Array.isArray(journal.stageDatabaseNames) ||
        !['applying', 'rollback-required', 'completed', 'rolled-back'].includes(journal.phase)) {
      fail('本地恢复操作记录格式无效；为保护数据，已停止新的恢复操作。');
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
        if (upgrade) { db.close(); reject(new Error('数据库只读打开时意外触发升级：' + name)); return; }
        db.onversionchange = () => db.close();
        resolve(db);
      };
      request.onerror = () => reject(request.error || new Error('无法打开数据库：' + name));
      request.onblocked = () => reject(new Error('数据库被其他页面阻塞：' + name));
    });
  }

  async function openLiveDbForWrite() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (db.version !== 1 || db.objectStoreNames.length !== 1 || !db.objectStoreNames.contains(STORE)) {
          const store = db.createObjectStore(STORE, { keyPath: 'id' });
          store.createIndex('createdAt', 'createdAt', { unique: false });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.close();
          reject(new Error('样式包数据库缺少packs仓库。'));
          return;
        }
        const tx = db.transaction(STORE, 'readonly');
        const store = tx.objectStore(STORE);
        const indexes = Array.from(store.indexNames, name => {
          const index = store.index(name);
          return { name: index.name, keyPath: index.keyPath, unique: index.unique, multiEntry: index.multiEntry };
        });
        const expected = [{ name: 'createdAt', keyPath: 'createdAt', unique: false, multiEntry: false }];
        if (stable(store.keyPath) !== stable('id') || store.autoIncrement !== false || stable(indexes) !== stable(expected)) {
          db.close();
          reject(new Error('样式包数据库结构与当前版本不一致。'));
          return;
        }
        tx.oncomplete = () => resolve(db);
        tx.onerror = () => { db.close(); reject(tx.error || new Error('检查样式包数据库结构失败。')); };
        tx.onabort = () => { db.close(); reject(tx.error || new Error('检查样式包数据库结构中止。')); };
      };
      request.onerror = () => reject(request.error || new Error('无法打开样式包数据库。'));
      request.onblocked = () => reject(new Error('样式包数据库被其他页面阻塞。'));
    });
  }

  async function validateLiveStylePackSchema() {
    const db = await openExistingDb(DB_NAME);
    if (!db) return;
    try {
      if (db.version !== 1 || db.objectStoreNames.length !== 1 || !db.objectStoreNames.contains(STORE)) {
        fail('当前样式包数据库版本或仓库结构不符合备份契约。');
      }
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readonly');
        const store = tx.objectStore(STORE);
        const indexes = Array.from(store.indexNames, name => {
          const index = store.index(name);
          return { name: index.name, keyPath: index.keyPath, unique: index.unique, multiEntry: index.multiEntry };
        });
        const expected = [{ name: 'createdAt', keyPath: 'createdAt', unique: false, multiEntry: false }];
        if (stable(store.keyPath) !== stable('id') || store.autoIncrement !== false || stable(indexes) !== stable(expected)) {
          reject(new Error('当前样式包数据库索引或主键结构不符合备份契约。'));
          try { tx.abort(); } catch (_) {}
          return;
        }
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('检查样式包数据库结构失败。'));
        tx.onabort = () => reject(tx.error || new Error('检查样式包数据库结构中止。'));
      });
    } finally { db.close(); }
  }

  async function readStoreKeys(databaseName) {
    const db = await openExistingDb(databaseName);
    if (!db) return [];
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readonly');
        const request = tx.objectStore(STORE).openKeyCursor();
        const keys = [];
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          keys.push(cursor.primaryKey);
          if (keys.length > MAX_KEYS) {
            try { tx.abort(); } catch (_) {}
            reject(new Error('样式包数量超过恢复安全上限。'));
            return;
          }
          cursor.continue();
        };
        request.onerror = () => reject(request.error || new Error('读取样式包主键失败。'));
        tx.onabort = () => reject(tx.error || new Error('读取样式包主键事务中止。'));
        tx.oncomplete = () => resolve(keys);
      });
    } finally { db.close(); }
  }

  async function writeLiveBatch(rows) {
    if (!rows.length) return;
    const db = await openLiveDbForWrite();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        const store = tx.objectStore(STORE);
        for (const row of rows) store.put(row.value);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('写入样式包恢复批次失败。'));
        tx.onabort = () => reject(tx.error || new Error('写入样式包恢复批次中止。'));
      });
    } finally { db.close(); }
  }

  async function deleteLiveKeys(keys) {
    if (!keys.length) return;
    const db = await openLiveDbForWrite();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        const store = tx.objectStore(STORE);
        keys.forEach(key => store.delete(key));
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('回滚样式包新增记录失败。'));
        tx.onabort = () => reject(tx.error || new Error('回滚样式包新增记录事务中止。'));
      });
    } finally { db.close(); }
  }

  async function getLiveRows(keys) {
    const db = await openExistingDb(DB_NAME);
    if (!db) return keys.map(() => undefined);
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readonly');
        const store = tx.objectStore(STORE);
        const values = new Array(keys.length);
        if (!keys.length) { tx.oncomplete = () => resolve(values); return; }
        keys.forEach((key, index) => {
          const request = store.get(key);
          request.onsuccess = () => { values[index] = request.result; };
          request.onerror = () => reject(request.error || new Error('读取样式包回读记录失败。'));
        });
        tx.oncomplete = () => resolve(values);
        tx.onerror = () => reject(tx.error || new Error('样式包回读事务失败。'));
        tx.onabort = () => reject(tx.error || new Error('样式包回读事务中止。'));
      });
    } finally { db.close(); }
  }

  async function countLive() {
    const db = await openExistingDb(DB_NAME);
    if (!db) return 0;
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readonly');
        const request = tx.objectStore(STORE).count();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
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

  async function verifyTargetRows(stageDb) {
    let afterKey;
    while (true) {
      const batch = await BackdropPhase0CursorReader.readBatch({
        databaseName: stageDb,
        storeName: STORE,
        afterKey,
        maxRecords: 64,
        maxBatchBytes: BATCH_BYTES,
        maxRecordBytes: MAX_RECORD_BYTES
      });
      const values = await getLiveRows(batch.rows.map(row => row.key));
      for (let i = 0; i < batch.rows.length; i++) {
        if (!values[i]) fail('样式包恢复后缺少目标记录：' + String(batch.rows[i].key));
        const equal = await streamsEqual(
          BackdropPhase0RecordCodec.encodeRecordStream(batch.rows[i].value, batch.rows[i].key, { maxRecordBytes: MAX_RECORD_BYTES }),
          BackdropPhase0RecordCodec.encodeRecordStream(values[i], batch.rows[i].key, { maxRecordBytes: MAX_RECORD_BYTES })
        );
        if (!equal) fail('样式包恢复后记录回读不一致：' + String(batch.rows[i].key));
      }
      if (!batch.hasMore) break;
      if (!batch.rows.length) fail('样式包恢复回读批次无进展。');
      afterKey = batch.nextAfterKey;
    }
  }

  function stageDatabase(stage, sourceName) {
    if (!stage || stage.valid !== true || !Array.isArray(stage.databases)) fail('样式包隔离暂存归档尚未通过完整恢复验证。');
    const item = stage.databases.find(database => database.sourceName === sourceName);
    if (!item || !BackdropPhase0Quarantine.isManagedName(item.name)) fail('样式包隔离暂存数据库缺失或名称不受管理：' + sourceName);
    return item.name;
  }

  async function readStageSettings(stageDb) {
    const batch = await BackdropPhase0CursorReader.readBatch({
      databaseName: stageDb,
      storeName: SETTINGS_STORE,
      maxRecords: 8,
      maxBatchBytes: BATCH_BYTES,
      maxRecordBytes: 16 * 1024 * 1024
    });
    const values = new Map(batch.rows.map(row => [row.key, row.value]));
    if (batch.hasMore || values.size !== SETTINGS_KEYS.length) fail('样式包设置清单数量不正确。');
    for (const key of SETTINGS_KEYS) {
      const item = values.get(key);
      if (!item || item.key !== key || typeof item.present !== 'boolean' ||
          (item.present ? typeof item.value !== 'string' : item.value !== null)) {
        fail('样式包设置清单无效：' + key);
      }
    }
    return values;
  }

  function sanitizeCategories(item) {
    if (!item || !item.present) return [];
    let list;
    try { list = JSON.parse(item.value); }
    catch (_) { fail('样式包分类数据不是有效JSON，拒绝恢复。'); }
    if (!Array.isArray(list)) fail('样式包分类数据结构无效，拒绝恢复。');
    return list.map(value => {
      if (!value || value.id === undefined || value.id === null ||
          typeof value.name !== 'string' || !value.name.trim()) {
        fail('样式包分类中存在无效条目，拒绝恢复。');
      }
      return { id: String(value.id), name: value.name, builtin: Boolean(value.builtin) };
    });
  }

  function mergeCategories(backup, current) {
    const result = [];
    const ids = new Set();
    for (const item of [...backup, ...current]) {
      if (!item || !item.id || !item.name || ids.has(item.id)) continue;
      ids.add(item.id);
      result.push(item);
    }
    if (!ids.has('uncategorized')) result.unshift({ id: 'uncategorized', name: '未分类', builtin: true });
    return result;
  }

  async function assertLiveMatchesStage(stage, storage) {
    const packStageDb = stageDatabase(stage, DB_NAME);
    const settingsStageDb = stageDatabase(stage, SETTINGS_DB);
    await validateLiveStylePackSchema();
    const [stageKeys, liveKeys] = await Promise.all([
      readStoreKeys(packStageDb),
      readStoreKeys(DB_NAME)
    ]);
    if (stable(stageKeys) !== stable(liveKeys)) fail('保护备份后样式包主键发生变化，可能有其他窗口正在编辑；已取消恢复。');
    await verifyTargetRows(packStageDb);
    const saved = await readStageSettings(settingsStageDb);
    for (const key of SETTINGS_KEYS) {
      const current = storage.getItem(key);
      const item = saved.get(key);
      if (item.present ? current !== item.value : current !== null) {
        fail('保护备份后样式包分类或配置发生变化，可能有其他窗口正在编辑；已取消恢复。');
      }
    }
    sanitizeCategories(saved.get(SETTINGS_KEYS[0]));
    sanitizeCategories({ key: SETTINGS_KEYS[0], present: storage.getItem(SETTINGS_KEYS[0]) !== null, value: storage.getItem(SETTINGS_KEYS[0]) });
  }

  async function applyStage(stage, storage, mode = 'merge') {
    const packStageDb = stageDatabase(stage, DB_NAME);
    const settingsStageDb = stageDatabase(stage, SETTINGS_DB);
    const settings = await readStageSettings(settingsStageDb);
    const currentCategoriesRaw = storage.getItem(SETTINGS_KEYS[0]);
    const currentCategoriesItem = {
      key: SETTINGS_KEYS[0],
      present: currentCategoriesRaw !== null,
      value: currentCategoriesRaw
    };
    const backupCategoriesItem = settings.get(SETTINGS_KEYS[0]);
    const backupCategories = sanitizeCategories(backupCategoriesItem);
    const currentCategories = sanitizeCategories(currentCategoriesItem);
    const nextCategories = mode === 'replace'
      ? (backupCategoriesItem.present ? backupCategoriesItem.value : null)
      : ((backupCategoriesItem.present || currentCategoriesItem.present)
        ? JSON.stringify(mergeCategories(backupCategories, currentCategories)) : null);

    const currentKeys = await readStoreKeys(DB_NAME);
    const targetKeys = await readStoreKeys(packStageDb);
    const targetSet = new Set(targetKeys);
    const currentOnlyKeys = currentKeys.filter(key => !targetSet.has(key));
    if (mode === 'replace') await deleteLiveKeys(currentOnlyKeys);

    let afterKey;
    while (true) {
      const batch = await BackdropPhase0CursorReader.readBatch({
        databaseName: packStageDb,
        storeName: STORE,
        afterKey,
        maxRecords: 64,
        maxBatchBytes: BATCH_BYTES,
        maxRecordBytes: MAX_RECORD_BYTES
      });
      await writeLiveBatch(batch.rows);
      if (!batch.hasMore) break;
      if (!batch.rows.length) fail('样式包恢复写入批次无进展。');
      afterKey = batch.nextAfterKey;
    }

    const expectedCount = mode === 'replace'
      ? targetKeys.length
      : currentKeys.length + targetKeys.length - currentKeys.filter(key => targetSet.has(key)).length;
    const actualCount = await countLive();
    if (actualCount !== expectedCount) fail('样式包恢复后的记录数量不一致。');
    await verifyTargetRows(packStageDb);

    const nextValues = new Map();
    nextValues.set(SETTINGS_KEYS[0], nextCategories);
    for (const key of SETTINGS_KEYS.slice(1)) {
      const item = settings.get(key);
      nextValues.set(key, item.present ? item.value : null);
    }
    for (const key of SETTINGS_KEYS) {
      const value = nextValues.get(key);
      if (value === null) storage.removeItem(key);
      else storage.setItem(key, value);
    }
    for (const key of SETTINGS_KEYS) {
      const expected = nextValues.get(key);
      if (storage.getItem(key) !== expected) fail('样式包设置恢复后回读不一致：' + key);
    }
    return {
      restoredPackCount: targetKeys.length,
      retainedCurrentOnlyPackCount: mode === 'merge' ? currentOnlyKeys.length : 0,
      mode
    };
  }

  async function refreshStylePackUi() {
    try {
      if (globalThis.StylePackUI && typeof StylePackUI.refresh === 'function') await StylePackUI.refresh();
      if (globalThis.StylePackUI && typeof StylePackUI.refreshSelected === 'function') await StylePackUI.refreshSelected();
    } catch (error) { return error.message; }
    return null;
  }

  async function restoreStylePacksFrom(file, options = {}) {
    assertDependencies();
    const storage = options.storage || localStorage;
    const pendingJournal = readPendingJournal(storage);
    if (pendingJournal && pendingJournal.category !== 'style_packs') {
      fail('发现其他类别尚未完成的恢复操作，请先恢复对应保护版本。');
    }
    const verified = await BackdropPhase0ArchiveRestore.verify(file);
    const headerMeta = verified.header && verified.header.categoryBackup;
    if (!verified.valid || verified.headerIntegrity !== 'sha256' || verified.header.formatVersion !== 3 ||
        !headerMeta || headerMeta.version !== 1 || headerMeta.category !== 'style_packs' ||
        stable(headerMeta.settingsKeys) !== stable(SETTINGS_KEYS) ||
        headerMeta.restoreMode !== 'merge-preserve-current-only' ||
        typeof headerMeta.backupId !== 'string' || typeof headerMeta.description !== 'string') {
      fail('所选文件不是完整有效的样式包分类备份。');
    }
    if (options.expectedBackupId && headerMeta.backupId !== options.expectedBackupId) fail('历史记录与样式包备份文件ID不一致。');
    if (options.expectedDescription !== undefined && headerMeta.description !== options.expectedDescription) fail('历史记录说明与样式包备份文件不一致。');

    const isJournalRecovery = options.isJournalRecovery === true &&
      pendingJournal && pendingJournal.protectionBackupId === headerMeta.backupId &&
      pendingJournal.protectionFileName === (options.expectedFileName || pendingJournal.protectionFileName) &&
      pendingJournal.protectionDescription === headerMeta.description && headerMeta.isProtection === true;
    if (options.isJournalRecovery && !isJournalRecovery) fail('所选文件不是上次未完成恢复对应的样式包保护版本。');
    if (pendingJournal && !isJournalRecovery) fail('发现上次未完成的样式包恢复，请先恢复对应保护版本。');

    if (isJournalRecovery) {
      let recoveryStage = null;
      let recoveryApplyStarted = false;
      try {
        recoveryStage = await BackdropPhase0ArchiveRestore.restore(file, {
          confirm: header => header.categoryBackup?.category === 'style_packs' &&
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
        await validateLiveStylePackSchema();
        writePendingJournal(storage, recoveryJournal);
        recoveryApplyStarted = true;
        const applied = await applyStage(recoveryStage, storage, 'replace');
        const uiWarning = await refreshStylePackUi();
        const cleanupWarnings = await cleanupStageNames(recoveryJournal.stageDatabaseNames);
        const journalWarning = clearPendingJournal(storage, recoveryJournal, 'completed');
        return Object.freeze({
          restored: true, recovery: true, category: 'style_packs',
          backupId: headerMeta.backupId, description: headerMeta.description,
          protection: { fileName: pendingJournal.protectionFileName },
          ...applied, cleanupWarnings, uiWarning, journalWarning
        });
      } catch (error) {
        if (recoveryStage && !recoveryApplyStarted) await cleanupStageNames(recoveryStage.databases.map(item => item.name));
        const names = recoveryStage && recoveryStage.databases
          ? recoveryStage.databases.map(item => item.name) : (error.restoreDatabases || []).map(item => item.name);
        throw new Error('样式包保护版本恢复尚未完成。请不要修改样式包，可再次选择同一保护版本重试。' +
          '原因：' + error.message + (names.length ? '；隔离暂存库：' + names.join('、') : ''));
      }
    }

    if (typeof options.createProtection !== 'function') fail('恢复前必须先创建并验证当前样式包保护备份。');
    const protection = await options.createProtection({ description: '恢复前保护点 · 样式包' });
    if (!protection || protection.verified !== true || protection.category !== 'style_packs' ||
        !(protection.file instanceof Blob) || typeof protection.backupId !== 'string' ||
        typeof protection.fileName !== 'string' || typeof protection.description !== 'string') {
      fail('恢复前样式包保护备份未通过验证，已取消恢复。');
    }

    let protectionStage = null;
    let targetStage = null;
    let liveChanged = false;
    let journal = null;
    try {
      protectionStage = await BackdropPhase0ArchiveRestore.restore(protection.file, {
        confirm: header => header.categoryBackup?.category === 'style_packs' &&
          header.categoryBackup?.backupId === protection.backupId &&
          header.categoryBackup?.description === protection.description
      });
      targetStage = await BackdropPhase0ArchiveRestore.restore(file, {
        confirm: header => header.categoryBackup?.category === 'style_packs' &&
          header.categoryBackup?.backupId === headerMeta.backupId &&
          header.categoryBackup?.description === headerMeta.description
      });
      await assertLiveMatchesStage(protectionStage, storage);
      journal = {
        version: 1,
        category: 'style_packs',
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
      const applied = await applyStage(targetStage, storage, 'merge');
      const uiWarning = await refreshStylePackUi();
      const journalWarning = clearPendingJournal(storage, journal, 'completed');
      const cleanupWarnings = [
        ...(await cleanupStageNames(targetStage.databases.map(item => item.name))),
        ...(await cleanupStageNames(protectionStage.databases.map(item => item.name)))
      ];
      return Object.freeze({
        restored: true, recovery: false, category: 'style_packs',
        backupId: headerMeta.backupId, description: headerMeta.description,
        protection, ...applied, cleanupWarnings, uiWarning, journalWarning
      });
    } catch (error) {
      let rollbackSucceeded = false;
      let rollbackError = null;
      if (liveChanged && protectionStage) {
        try {
          await applyStage(protectionStage, storage, 'replace');
          rollbackSucceeded = true;
          await refreshStylePackUi();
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
          ...(await cleanupStageNames(targetStage.databases.map(item => item.name))),
          ...(await cleanupStageNames(protectionStage.databases.map(item => item.name)))
        ];
        throw new Error('样式包恢复失败，已自动回滚到恢复前状态。保护备份仍保留。' +
          (cleanupWarnings.length ? '另有隔离暂存库未清理：' + cleanupWarnings.join('；') : '') +
          '原因：' + error.message);
      }
      if (!liveChanged) {
        if (journal) clearPendingJournal(storage, journal, 'rolled-back');
        if (targetStage) await cleanupStageNames(targetStage.databases.map(item => item.name));
        if (protectionStage) await cleanupStageNames(protectionStage.databases.map(item => item.name));
      }
      if (rollbackError) {
        const stageNames = [
          ...(targetStage && targetStage.databases ? targetStage.databases.map(item => item.name) : []),
          ...(protectionStage && protectionStage.databases ? protectionStage.databases.map(item => item.name) : []),
          ...(error.restoreDatabases ? error.restoreDatabases.map(item => item.name) : [])
        ];
        throw new Error('样式包恢复失败，自动回滚也未完成。请保留保护备份和隔离暂存库，不要继续修改样式包。' +
          '恢复错误：' + error.message + '；回滚错误：' + rollbackError.message +
          (stageNames.length ? '；隔离暂存库：' + Array.from(new Set(stageNames)).join('、') : ''));
      }
      if (error.restoreDatabases && error.restoreDatabases.length) {
        throw new Error(error.message + '；不完整隔离暂存库已保留：' + error.restoreDatabases.map(item => item.name).join('、'));
      }
      throw error;
    }
  }

  globalThis.LocalBackupCenterStylePacksRestore = Object.freeze({
    restoreStylePacksFrom,
    applyStage
  });
})();
