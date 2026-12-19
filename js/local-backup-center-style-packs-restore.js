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
  const DEPENDENCY_DB = '__local_backup_center_style_pack_dependencies__';
  const DEPENDENCY_MANIFEST_STORE = 'manifest';
  const DEPENDENCY_RECORDS_STORE = 'dependencies';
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
        !globalThis.LocalBackupCenterCore ||
        !globalThis.StylePackDependencyRestore) {
      fail('样式包分类恢复组件未完整加载。');
    }
  }

  function validateJournalDependencyWrites(journal) {
    const writes = journal.dependencyWrites === undefined ? [] : journal.dependencyWrites;
    if (!Array.isArray(writes)) fail('恢复日志中的依赖回滚清单格式无效。');
    const seen = new Set();
    for (const item of writes) {
      if (!item || typeof item !== 'object' ||
          !['effect', 'backdrop', 'cssBackdrop', 'backgroundImage'].includes(item.type) ||
          typeof item.expectedHash !== 'string' || !/^[a-f0-9]{64}$/i.test(item.expectedHash) ||
          (item.state !== undefined && !['pending', 'committed', 'not-written'].includes(item.state))) {
        fail('恢复日志中的依赖回滚记录无效；为保护现有资源，已停止恢复。');
      }
      const validId = item.type === 'backdrop'
        ? Number.isSafeInteger(item.id) && item.id > 0
        : typeof item.id === 'string' && item.id.length > 0 && item.id.length <= 512;
      if (!validId) fail('恢复日志中的依赖回滚记录ID无效；为保护现有资源，已停止恢复。');
      const key = item.type + ':' + typeof item.id + ':' + String(item.id);
      if (seen.has(key)) fail('恢复日志中的依赖回滚清单存在重复资源身份。');
      seen.add(key);
    }
    return true;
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
        // A successful namespace listing may still omit a live database.
        // Keep its Journal proof unless exact-name opening confirms absence.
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


  function readPendingJournal(storage) {
    const raw = storage.getItem(JOURNAL_KEY);
    if (raw === null) return null;
    let journal;
    try { journal = JSON.parse(raw); }
    catch (_) { fail('发现无法读取的本地恢复操作记录；为保护数据，已停止新的恢复操作。'); }
    if (!journal || journal.version !== 1 || !['backdrops', 'style_packs'].includes(journal.category) ||
        typeof journal.protectionBackupId !== 'string' || typeof journal.protectionFileName !== 'string' ||
        !Array.isArray(journal.stageDatabaseNames) ||
        typeof journal.operationId !== 'string' || !STAGE_OPERATION_ID_RE.test(journal.operationId) ||
        !['applying', 'rollback-required', 'completed', 'rolled-back'].includes(journal.phase)) {
      fail('本地恢复操作记录格式无效；为保护数据，已停止新的恢复操作。');
    }
    validateStageOwnership(journal.stageDatabaseNames, journal.stageOwnership, journal.operationId);
    if (journal.dataFinalized === true) {
      // BD-RISK-178 terminal journal: data phase done and durably recorded; only
      // staged cleanup remains. Validate strictly so a corrupt/tampered finalized
      // marker fails closed, and RETAIN the journal so a refresh can resume cleanup.
      if (journal.category !== 'style_packs' ||
          !['completed', 'rolled-back', 'restore-not-applied'].includes(journal.finalOutcome) ||
          journal.phase !== terminalPhaseOf(journal.finalOutcome) ||
          typeof journal.finalizedAt !== 'string' || !Number.isFinite(Date.parse(journal.finalizedAt)) ||
          journal.restoreCompleted !== (journal.finalOutcome === 'completed') ||
          journal.rollbackCompleted !== (journal.finalOutcome === 'rolled-back') ||
          journal.restoreNotApplied !== (journal.finalOutcome === 'restore-not-applied')) {
        fail('完成终态恢复记录格式无效；为保护数据，已停止新的恢复操作。');
      }
      assertManagedStageDatabaseNames(journal.stageDatabaseNames);
      if (journal.category === 'style_packs') validateJournalDependencyWrites(journal);
      return journal;
    }
    if (journal.phase === 'completed' || journal.phase === 'rolled-back') {
      if (journal.stageDatabaseNames.length === 0) {
        try { storage.removeItem(JOURNAL_KEY); } catch (_) {}
        return null;
      }
      // Legacy terminal journal with owned staged databases: promote it to the
      // same cleanup-only state instead of deleting the only cleanup manifest.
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
    if (journal.category === 'style_packs') validateJournalDependencyWrites(journal);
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

  function terminalPhaseOf(outcome) {
    if (outcome === 'rolled-back' || outcome === 'restore-not-applied') return 'rolled-back';
    return 'completed';
  }

  // BD-RISK-178 stage 1: persist a verifiable terminal journal BEFORE any stage
  // cleanup. The literal terminal phase ('completed'/'rolled-back') is the durable
  // completion marker; stageDatabaseNames holds the stages still to clean. The
  // journal is deleted only after all stages are confirmed gone, so a refresh
  // between terminal-write and full cleanup can resume from the retained journal.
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
    // Persist, then read back and compare byte-for-byte (stable key order from
    // JSON.stringify of the same object shape). Failure is fail-closed: no stage
    // may be deleted until the terminal journal is proven durable.
    storage.setItem(JOURNAL_KEY, JSON.stringify(finalized));
    const raw = storage.getItem(JOURNAL_KEY);
    if (raw === null) fail('完成终态恢复记录写入后未能读回，已停止暂存库清理。');
    let readBack;
    try { readBack = JSON.parse(raw); }
    catch (_) { fail('完成终态恢复记录读回后无法解析，已停止暂存库清理。'); }
    if (stable(readBack) !== stable(finalized)) {
      fail('完成终态恢复记录读回与预期不一致，已停止暂存库清理。');
    }
  }

  // Removes only stages that are truly gone (absent from a successful namespace
  // enumeration AND independently probed). Enumeration failure keeps the name in
  // the journal so cleanup can be resumed; it never proves absence.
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

  async function stageNameExists(name) {
    return BackdropPhase0Quarantine.existsExact(name);
  }

  // One terminal lifecycle used by every success/rollback path:
  //   1. write + read-back-verify finalized journal (fail-closed)
  //   2. preflight and clean up all staged databases through deleteOwnedBatch ownership proofs
  //   3. persist the remaining staged list; if any remain, keep the finalized
  //      journal for resumable cleanup after refresh
  //   4. only when no stages remain, delete the journal
  async function finalizeTerminal(storage, journal, outcome) {
    const finalized = finalizedJournal(journal, outcome);
    writeFinalizedJournal(storage, finalized);
    return resumeFinalizedCleanup(storage, finalized);
  }

  async function resumeFinalizedCleanup(storage, finalized) {
    const cleanupWarnings = await cleanupStageNames(finalized.stageDatabaseNames, finalized.stageOwnership, finalized.operationId);
    const present = await presentStageEntries(finalized.stageDatabaseNames, finalized.stageOwnership, finalized.operationId);
    const afterCleanup = { ...finalized, stageDatabaseNames: present.names, stageOwnership: present.ownership };
    // Persist the reduced list (still finalized) so a crash mid-retry resumes
    // from the accurate remaining set. If enumeration failed we keep all names.
    writeFinalizedJournal(storage, afterCleanup);
    if (present.names.length || present.enumFailed) {
      return { cleanupWarnings, journalWarning: null, pendingCleanup: true,
        pendingFinalize: false, outcome: finalized.finalOutcome };
    }
    // All stages gone. Now (and only now) may the journal be removed. A removal
    // failure is a journalWarning, not a restore failure: the restore itself
    // succeeded; the finalized journal remains as resumable evidence.
    const journalWarning = clearPendingJournal(storage, afterCleanup, terminalPhaseOf(finalized.finalOutcome));
    return { cleanupWarnings, journalWarning, pendingCleanup: false,
      pendingFinalize: journalWarning !== null, outcome: finalized.finalOutcome };
  }

  async function cleanupStageNames(names, ownership, operationId) {
    try { await cleanupStageEntries(names, ownership, operationId); return []; }
    catch (error) { return [error.message]; }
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

  function dependencyKey(item) {
    return item.type + ':' + typeof item.id + ':' + String(item.id);
  }

  function rebasePackDependency(item, packIndex) {
    const prefix = 'packs[0]';
    const replacement = 'packs[' + packIndex + ']';
    const copy = { ...item };
    if (copy.type === 'embeddedImage') {
      if (typeof copy.id !== 'string' || !copy.id.startsWith(prefix)) fail('内嵌图片依赖路径无法映射到原始样式包。');
      copy.id = replacement + copy.id.slice(prefix.length);
    }
    copy.paths = copy.paths.map(path => {
      if (typeof path !== 'string' || !path.startsWith(prefix)) fail('样式包依赖路径无法映射到原始样式包。');
      return replacement + path.slice(prefix.length);
    }).sort();
    return copy;
  }

  async function scanStagePacks(packStageDb, callback) {
    let afterKey;
    let packIndex = 0;
    while (true) {
      const batch = await BackdropPhase0CursorReader.readBatch({
        databaseName: packStageDb,
        storeName: STORE,
        afterKey,
        maxRecords: 16,
        maxBatchBytes: BATCH_BYTES,
        maxRecordBytes: MAX_RECORD_BYTES
      });
      if (!batch.rows.length && batch.hasMore) fail('样式包依赖验证游标批次无进展。');
      for (const row of batch.rows) {
        await callback(row.value, row.key, packIndex);
        packIndex++;
      }
      afterKey = batch.nextAfterKey;
      if (!batch.hasMore) break;
    }
    return packIndex;
  }

  async function readStageDependencyManifest(dependencyStageDb) {
    const batch = await BackdropPhase0CursorReader.readBatch({
      databaseName: dependencyStageDb,
      storeName: DEPENDENCY_MANIFEST_STORE,
      maxRecords: 2,
      maxBatchBytes: BATCH_BYTES,
      maxRecordBytes: MAX_RECORD_BYTES
    });
    if (batch.hasMore || batch.rows.length !== 1) fail('样式包依赖manifest记录数量无效。');
    const row = batch.rows[0];
    if (row.key !== 'manifest' || !row.value || row.value.id !== 'manifest' ||
        !row.value.manifest || row.value.manifest.version !== 1 ||
        !Array.isArray(row.value.manifest.dependencies)) {
      fail('样式包依赖manifest结构无效。');
    }
    return row.value.manifest;
  }

  async function verifyDependencyPayloadRecord(row, metadata) {
    const item = row && row.value;
    if (!item || item.key !== row.key || row.key !== dependencyKey(metadata) ||
        item.type !== metadata.type || item.id !== metadata.id ||
        item.kind !== metadata.kind || item.formatVersion !== metadata.formatVersion ||
        item.contentHash !== metadata.contentHash || item.sourceId !== metadata.sourceId) {
      fail('样式包依赖载荷身份与manifest不一致：' + String(row && row.key));
    }
    if (!globalThis.StylePackStreamingHash || typeof StylePackStreamingHash.hashRecord !== 'function') {
      fail('缺少流式哈希组件，无法验证样式包依赖载荷。');
    }
    if (metadata.kind === 'builtin') {
      if (metadata.type !== 'effect' || item.record !== undefined || item.data !== undefined || item.sourceId !== undefined) {
        fail('内置特效依赖载荷结构无效。');
      }
      const hash = await StylePackStreamingHash.hashRecord({ type: 'effect', id: metadata.id });
      if (hash !== metadata.contentHash) fail('内置特效依赖哈希不匹配：' + String(metadata.id));
      return;
    }
    if (metadata.kind === 'embedded') {
      if (metadata.type !== 'embeddedImage' || item.record !== undefined || item.data !== undefined || item.sourceId !== undefined) {
        fail('内嵌图片依赖应由样式包记录承载，不得重复存储图片数据。');
      }
      return;
    }
    if (metadata.kind !== 'custom' || !item.record || typeof item.record !== 'object' ||
        Object.prototype.hasOwnProperty.call(item, 'data')) {
      fail('自定义样式包依赖载荷结构无效：' + String(metadata.id));
    }
    const hash = await StylePackStreamingHash.hashRecord(item.record);
    if (hash !== metadata.contentHash) fail('自定义样式包依赖内容哈希不匹配：' + String(metadata.id));

    const fullItem = {
      type: metadata.type,
      id: metadata.id,
      kind: metadata.kind,
      formatVersion: metadata.formatVersion,
      contentHash: metadata.contentHash,
      paths: metadata.paths,
      record: item.record,
      ...(metadata.sourceId !== undefined ? { sourceId: metadata.sourceId } : {})
    };
    StylePackDependencyClosure.validateManifestAgainstReferences(
      { version: 1, dependencies: [fullItem] },
      [{ type: metadata.type, id: metadata.id, paths: metadata.paths }]
    );

    if (metadata.type === 'effect') {
      const record = item.record;
      if (typeof record.name !== 'string' || !record.name.trim() ||
          (!record.template && !record.css) || !record.params ||
          typeof record.params !== 'object' || Array.isArray(record.params)) {
        fail('归档中的自定义特效记录结构无效：' + String(metadata.id));
      }
    } else if (metadata.type === 'cssBackdrop') {
      if (!StylePackLocalDependencyResolver ||
          typeof StylePackLocalDependencyResolver.validateCssBackdrop !== 'function') {
        fail('缺少CSS底衬安全校验器。');
      }
      StylePackLocalDependencyResolver.validateCssBackdrop(item.record, globalThis.CSS);
    }
  }

  function isMissingLiveDependencyError(error) {
    const message = error && error.message ? error.message : String(error);
    return message.startsWith('本地自定义依赖不存在：') ||
      message.startsWith('旧版背景图片ID没有有效AssetRegistry映射：') ||
      message.startsWith('依赖数据库不存在：');
  }

  function isAmbiguousEffectError(error) {
    const message = error && error.message ? error.message : String(error);
    return message.startsWith('无法确认特效是内置还是自定义：');
  }

  async function isLiveEffectRecordAbsent(id) {
    try {
      const record = await StylePackLocalDependencyResolver.readRecord(indexedDB, {
        name: 'douyin_effects_db',
        store: 'effects'
      }, id);
      return !record;
    } catch (error) {
      if (error && typeof error.message === 'string' &&
          error.message.startsWith('依赖数据库不存在：')) {
        return true;
      }
      throw error;
    }
  }

  async function scanLiveDanglingDependencies() {
    if (!globalThis.StylePackDependencyClosure ||
        typeof StylePackDependencyClosure.extractPackReferences !== 'function' ||
        !globalThis.StylePackLocalDependencyResolver ||
        typeof StylePackLocalDependencyResolver.create !== 'function') {
      fail('样式包依赖验证组件未完整加载。');
    }
    const dangling = new Map();
    const databaseNames = await indexedDB.databases();
    if (!Array.isArray(databaseNames) || !databaseNames.some(item => item && item.name === DB_NAME)) {
      return dangling;
    }
    const checked = new Map();
    let afterKey;
    while (true) {
      const batch = await BackdropPhase0CursorReader.readBatch({
        databaseName: DB_NAME,
        storeName: STORE,
        afterKey,
        maxRecords: 16,
        maxBatchBytes: BATCH_BYTES,
        maxRecordBytes: MAX_RECORD_BYTES
      });
      if (!batch.rows.length && batch.hasMore) fail('样式包实时依赖扫描批次无进展。');
      for (const row of batch.rows) {
        const pack = row.value;
        const references = StylePackDependencyClosure.extractPackReferences(pack, 0);
        const resolver = StylePackLocalDependencyResolver.create({ packs: [pack] });
        for (const reference of references) {
          if (reference.type === 'embeddedImage') continue;
          const key = dependencyKey(reference);
          if (checked.has(key)) {
            if (checked.get(key) === false) dangling.set(key, reference);
            continue;
          }
          try {
            await resolver.resolve({ type: reference.type, id: reference.id, paths: reference.paths.slice() });
            checked.set(key, true);
          } catch (error) {
            if (isMissingLiveDependencyError(error)) {
              checked.set(key, false);
              dangling.set(key, reference);
            } else if (reference.type === 'effect' && isAmbiguousEffectError(error) &&
                await isLiveEffectRecordAbsent(reference.id)) {
              checked.set(key, false);
              dangling.set(key, reference);
            } else {
              throw error;
            }
          }
        }
      }
      afterKey = batch.nextAfterKey;
      if (!batch.hasMore) break;
    }
    return dangling;
  }

  async function createProtectionDependencyFallback(targetStage, targetClosure) {
    const dangling = await scanLiveDanglingDependencies();
    if (!dangling.size) return null;
    const danglingKeys = Array.from(dangling.keys()).sort();
    if (targetClosure.legacy) {
      fail('所选样式包备份为旧版归档，不包含依赖资源载荷，无法补齐当前缺失依赖：' +
        danglingKeys.join('、') + '。请先恢复或补齐缺失依赖后再重试。');
    }
    const dependencyStageDb = stageDatabase(targetStage, DEPENDENCY_DB);
    const manifestByKey = new Map();
    for (const item of targetClosure.manifest.dependencies) {
      manifestByKey.set(dependencyKey(item), item);
    }
    const entries = new Map();
    const unresolved = [];
    for (const key of danglingKeys) {
      const item = manifestByKey.get(key);
      if (!item || item.kind !== 'custom' ||
          !['effect', 'backdrop', 'cssBackdrop', 'backgroundImage'].includes(item.type)) {
        unresolved.push(key);
        continue;
      }
      const payload = await StylePackLocalDependencyResolver.readRecord(indexedDB, {
        name: dependencyStageDb,
        store: DEPENDENCY_RECORDS_STORE
      }, key);
      if (!payload) { unresolved.push(key); continue; }
      await verifyDependencyPayloadRecord({ key, value: payload }, item);
      if (!payload.record || typeof payload.record !== 'object' || Array.isArray(payload.record)) {
        unresolved.push(key);
        continue;
      }
      const expectedRecordId = item.sourceId !== undefined ? item.sourceId : item.id;
      if (String(payload.record.id) !== String(expectedRecordId)) {
        unresolved.push(key);
        continue;
      }
      entries.set(key, { item, record: payload.record });
    }
    if (unresolved.length) {
      fail('当前存在无法由所选样式包备份补齐的缺失依赖，已取消恢复：' + unresolved.join('、'));
    }
    return Object.freeze({
      async resolve(reference, liveError) {
        const missing = isMissingLiveDependencyError(liveError);
        const ambiguousEffect = reference.type === 'effect' && isAmbiguousEffectError(liveError);
        if (!missing && !ambiguousEffect) throw liveError;
        const key = dependencyKey(reference);
        const entry = entries.get(key);
        if (!entry || reference.type !== entry.item.type ||
            typeof reference.id !== typeof entry.item.id ||
            String(reference.id) !== String(entry.item.id)) {
          throw liveError;
        }
        if (ambiguousEffect && !(await isLiveEffectRecordAbsent(reference.id))) throw liveError;
        const resolved = {
          kind: 'custom',
          formatVersion: entry.item.formatVersion,
          contentHash: entry.item.contentHash,
          record: structuredClone(entry.record)
        };
        if (entry.item.sourceId !== undefined) resolved.sourceId = entry.item.sourceId;
        return resolved;
      }
    });
  }

  async function validateStageDependencyClosure(stage, headerMeta, options = {}) {
    if (!globalThis.StylePackDependencyClosure ||
        typeof StylePackDependencyClosure.extractPackReferences !== 'function' ||
        typeof StylePackDependencyClosure.createManifest !== 'function' ||
        !globalThis.StylePackLocalDependencyResolver ||
        typeof StylePackLocalDependencyResolver.create !== 'function') {
      fail('样式包依赖验证组件未完整加载。');
    }
    const packStageDb = stageDatabase(stage, DB_NAME);
    const dependencyMeta = headerMeta && headerMeta.dependencies;
    if (!dependencyMeta || dependencyMeta.version !== 1) {
      await scanStagePacks(packStageDb, async pack => {
        const resolver = StylePackLocalDependencyResolver.create({ packs: [pack] });
        await StylePackDependencyClosure.createManifest([pack], resolver.resolve);
      });
      return Object.freeze({ legacy: true, dependencyCount: null });
    }
    if (dependencyMeta.mode !== 'closed-manifest-with-detached-payloads' ||
        dependencyMeta.databaseName !== DEPENDENCY_DB ||
        dependencyMeta.manifestStoreName !== DEPENDENCY_MANIFEST_STORE ||
        dependencyMeta.recordsStoreName !== DEPENDENCY_RECORDS_STORE ||
        !Number.isSafeInteger(dependencyMeta.dependencyCount) || dependencyMeta.dependencyCount < 0) {
      fail('样式包依赖闭包头信息无效。');
    }

    const dependencyStageDb = stageDatabase(stage, DEPENDENCY_DB);
    const manifest = await readStageDependencyManifest(dependencyStageDb);
    if (manifest.dependencies.length !== dependencyMeta.dependencyCount) {
      fail('样式包依赖manifest数量与归档头不一致。');
    }
    const metadataByKey = new Map();
    for (const item of manifest.dependencies) {
      const key = dependencyKey(item);
      if (metadataByKey.has(key)) fail('样式包依赖manifest存在重复身份：' + key);
      metadataByKey.set(key, item);
    }

    const payloadKeys = new Set();
    let afterKey;
    while (true) {
      const batch = await BackdropPhase0CursorReader.readBatch({
        databaseName: dependencyStageDb,
        storeName: DEPENDENCY_RECORDS_STORE,
        afterKey,
        maxRecords: 16,
        maxBatchBytes: BATCH_BYTES,
        maxRecordBytes: MAX_RECORD_BYTES
      });
      if (!batch.rows.length && batch.hasMore) fail('样式包依赖载荷验证批次无进展。');
      for (const row of batch.rows) {
        if (payloadKeys.has(row.key)) fail('样式包依赖载荷存在重复主键：' + String(row.key));
        const metadata = metadataByKey.get(row.key);
        if (!metadata) fail('样式包归档包含manifest未声明的依赖载荷：' + String(row.key));
        await verifyDependencyPayloadRecord(row, metadata);
        payloadKeys.add(row.key);
      }
      afterKey = batch.nextAfterKey;
      if (!batch.hasMore) break;
    }
    if (payloadKeys.size !== dependencyMeta.dependencyCount) {
      fail('样式包依赖载荷数量与manifest不一致。');
    }

    const references = new Map();
    const livePaths = new Map();
    await scanStagePacks(packStageDb, async (pack, _key, packIndex) => {
      const refs = StylePackDependencyClosure.extractPackReferences(pack, packIndex);
      for (const ref of refs) {
        const key = dependencyKey(ref);
        let current = references.get(key);
        if (!current) {
          current = { type: ref.type, id: ref.id, paths: new Set() };
          references.set(key, current);
        }
        for (const path of ref.paths) current.paths.add(path);
      }

      const resolver = StylePackLocalDependencyResolver.create({ packs: [pack] });
      if (options.compareLive !== false) {
        const resolveDependency = options.dependencyFallback &&
            typeof options.dependencyFallback.resolve === 'function'
          ? async reference => {
              try { return await resolver.resolve(reference); }
              catch (error) { return await options.dependencyFallback.resolve(reference, error); }
            }
          : reference => resolver.resolve(reference);
        const liveManifest = await StylePackDependencyClosure.createManifest([pack], resolveDependency);
        for (const localItem of liveManifest.dependencies) {
          const item = rebasePackDependency(localItem, packIndex);
          const key = dependencyKey(item);
          const archived = metadataByKey.get(key);
          if (!archived || archived.kind !== item.kind ||
              archived.formatVersion !== item.formatVersion ||
              archived.contentHash !== item.contentHash ||
              archived.sourceId !== item.sourceId) {
            fail('当前本地依赖与备份时的依赖内容不一致或已缺失：' + key);
          }
          let paths = livePaths.get(key);
          if (!paths) { paths = new Set(); livePaths.set(key, paths); }
          for (const path of item.paths) paths.add(path);
        }
      } else {
        for (const ref of refs) {
          const key = dependencyKey(ref);
          const archived = metadataByKey.get(key);
          if (!archived) fail('归档manifest缺少样式包引用：' + key);
          if (archived.kind === 'builtin') {
            const preset = globalThis.VisualRegistry && VisualRegistry.getPreset
              ? VisualRegistry.getPreset(ref.id) : null;
            if (!preset || preset.custom !== false) fail('归档内置特效当前不存在或身份已变化：' + key);
          } else if (ref.type === 'embeddedImage') {
            const localPath = ref.id.replace(/^packs\[\d+\]/, 'packs[0]');
            const resolved = await resolver.resolve({
              type: ref.type, id: localPath, paths: [localPath]
            });
            if (resolved.kind !== 'embedded' || resolved.contentHash !== archived.contentHash) {
              fail('归档样式包内嵌图片与manifest哈希不一致：' + key);
            }
          }
        }
      }
    });

    const referenceList = Array.from(references.values()).map(item => ({
      type: item.type, id: item.id, paths: Array.from(item.paths).sort()
    }));
    StylePackDependencyClosure.validateManifestAgainstReferences(manifest, referenceList, {
      externalPayloads: true
    });
    if (options.compareLive !== false) {
      if (livePaths.size !== metadataByKey.size) fail('样式包依赖引用与本地可用依赖数量不一致。');
      for (const [key, item] of metadataByKey) {
        const paths = Array.from(livePaths.get(key) || []).sort();
        if (JSON.stringify(paths) !== JSON.stringify(item.paths.slice().sort())) {
          fail('样式包依赖在样式包记录中的引用位置与manifest不一致：' + key);
        }
      }
    }
    return Object.freeze({ legacy: false, dependencyCount: payloadKeys.size, manifest });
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

  const RESTORE_LOCK_NAME = 'local-backup-center-restore-v1';

  async function restoreStylePacksFrom(file, options = {}) {
    return withRestoreLock(() => restoreStylePacksFromGuarded(file, options));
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

  async function restoreStylePacksFromGuarded(file, options = {}) {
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
      // BD-RISK-178 refresh resume: the data phase was already finalized and
      // verified durable; only staged cleanup remains. Never replay the
      // protection snapshot over data the user may have edited since.
      if (pendingJournal.dataFinalized === true) {
        const resumed = await resumeFinalizedCleanup(storage, pendingJournal);
        return Object.freeze({
          restored: true, recovery: true, resumedCleanup: true, category: 'style_packs',
          backupId: pendingJournal.targetBackupId || headerMeta.backupId,
          description: pendingJournal.protectionDescription,
          protection: { fileName: pendingJournal.protectionFileName },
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
          operationId: pendingJournal.operationId,
          confirm: header => header.categoryBackup?.category === 'style_packs' &&
            header.categoryBackup?.backupId === pendingJournal.protectionBackupId &&
            header.categoryBackup?.description === headerMeta.description
        });
        // Journal recovery must validate the protection archive independently of
        // the currently live dependencies: those may be exactly what the
        // interrupted target restore failed to write. The verified protection
        // payload is the authority for restoring the pre-operation dependency set.
        const recoveryClosure = await validateStageDependencyClosure(
          recoveryStage, headerMeta, { compareLive: false }
        );
        const recoveryDependencyPlan = recoveryClosure.legacy
          ? Object.freeze({ version: 1, mappings: [], writes: [], dependencyCount: 0 })
          : await StylePackDependencyRestore.createPlan(recoveryStage, recoveryClosure.manifest);
        await StylePackDependencyRestore.rewriteStagePacks(recoveryStage, recoveryDependencyPlan);
        const recoveryDependencyWrites = Array.isArray(pendingJournal.dependencyWrites)
          ? pendingJournal.dependencyWrites.map(item => ({ ...item })) : [];
        for (const item of recoveryDependencyPlan.writes) {
          const existing = recoveryDependencyWrites.find(write =>
            write.type === item.type && typeof write.id === typeof item.id &&
            String(write.id) === String(item.id)
          );
          if (existing) {
            // The recovery archive is now the source of truth for this ID.
            // Reset stale pending/committed acknowledgements before this write.
            existing.expectedHash = item.expectedHash;
            existing.state = 'pending';
          } else {
            recoveryDependencyWrites.push({
              type: item.type, id: item.id, expectedHash: item.expectedHash, state: 'pending'
            });
          }
        }
        const mergedStages = mergeStageEntries(
          pendingJournal.stageDatabaseNames, pendingJournal.stageOwnership, recoveryStage, pendingJournal.operationId
        );
        recoveryJournal = {
          ...pendingJournal,
          stageDatabaseNames: mergedStages.names,
          stageOwnership: mergedStages.ownership,
          dependencyWrites: recoveryDependencyWrites,
          recoveryAttemptedAt: new Date().toISOString()
        };
        await validateLiveStylePackSchema();
        writePendingJournal(storage, recoveryJournal);
        recoveryApplyStarted = true;
        await StylePackDependencyRestore.assertPlanStillValid(recoveryDependencyPlan);
        await StylePackDependencyRestore.applyPlan(recoveryStage, recoveryDependencyPlan, {
          onWriteState: async (item, state) => {
            recoveryJournal = {
              ...recoveryJournal,
              dependencyWrites: recoveryJournal.dependencyWrites.map(write =>
                write.type === item.type && typeof write.id === typeof item.id &&
                String(write.id) === String(item.id) ? { ...write, state } : write)
            };
            writePendingJournal(storage, recoveryJournal);
          }
        });
        await StylePackDependencyRestore.verifyAppliedPlan(recoveryDependencyPlan);
        const applied = await applyStage(recoveryStage, storage, 'replace');
        const dependencyRollback = await StylePackDependencyRestore.rollbackWrites(
          recoveryJournal.dependencyWrites || [], { preserveAll: true }
        );
        const uiWarnings = [
          dependencyRollback && dependencyRollback.cacheWarning
            ? '资源缓存刷新失败：' + dependencyRollback.cacheWarning : null,
          dependencyRollback && dependencyRollback.preserved && dependencyRollback.preserved.length
            ? '因恢复曾中断，已安全保留' + dependencyRollback.preserved.length +
              '项依赖，未自动删除（防止误删中断后可能已被使用的资源）：' + dependencyRollback.preserved.join('、') : null,
          await refreshStylePackUi()
        ].filter(Boolean);
        const uiWarning = uiWarnings.length ? uiWarnings.join('；') : null;
        // BD-RISK-178: finalize the terminal journal (durable + read-back verified)
        // BEFORE staged cleanup, then resume cleanup; journal is deleted only
        // after every staged database is confirmed gone.
        const terminal = await finalizeTerminal(storage, recoveryJournal, 'completed');
        return Object.freeze({
          restored: true, recovery: true, category: 'style_packs',
          backupId: headerMeta.backupId, description: headerMeta.description,
          protection: { fileName: pendingJournal.protectionFileName },
          ...applied, cleanupWarnings: terminal.cleanupWarnings, uiWarning,
          journalWarning: terminal.journalWarning,
          pendingCleanup: terminal.pendingCleanup, pendingFinalize: terminal.pendingFinalize,
          operationId: recoveryJournal.operationId
        });
      } catch (error) {
        if (!recoveryApplyStarted) {
          try { await cleanupStagesAndRestoreError([recoveryStage], error, pendingJournal.operationId); }
          catch (_) { /* preserve every uncertain stage as recovery evidence */ }
        }
        const names = recoveryStage && recoveryStage.databases
          ? recoveryStage.databases.map(item => item.name) : (error.restoreDatabases || []).map(item => item.name);
        throw new Error('样式包保护版本恢复尚未完成。请不要修改样式包，可再次选择同一保护版本重试。' +
          '原因：' + error.message + (names.length ? '；隔离暂存库：' + names.join('、') : ''));
      }
    }

    if (typeof options.createProtection !== 'function') fail('恢复前必须先创建并验证当前样式包保护备份。');

    let protection = null;
    let protectionStage = null;
    let targetStage = null;
    let liveChanged = false;
    let journal = null;
    const operationId = crypto.randomUUID();
    try {
      targetStage = await BackdropPhase0ArchiveRestore.restore(file, {
        operationId,
        confirm: header => header.categoryBackup?.category === 'style_packs' &&
          header.categoryBackup?.backupId === headerMeta.backupId &&
          header.categoryBackup?.description === headerMeta.description
      });
      if (!headerMeta.dependencies || headerMeta.dependencies.version !== 1) {
        const legacyDangling = await scanLiveDanglingDependencies();
        if (legacyDangling.size) {
          fail('所选样式包备份为旧版归档，不包含依赖资源载荷，无法补齐当前缺失依赖：' +
            Array.from(legacyDangling.keys()).sort().join('、') + '。请先恢复或补齐缺失依赖后再重试。');
        }
      }
      const targetClosure = await validateStageDependencyClosure(targetStage, headerMeta, {
        compareLive: false
      });
      const dependencyFallback = await createProtectionDependencyFallback(targetStage, targetClosure);
      const targetCleanupWarnings = await cleanupStage(targetStage, operationId);
      if (targetCleanupWarnings.length) {
        fail('目标备份隔离暂存库清理失败，已取消恢复：' + targetCleanupWarnings.join('；'));
      }
      targetStage = null;
      protection = await options.createProtection({
        description: '恢复前保护点 · 样式包',
        ...(dependencyFallback ? { dependencyFallback } : {})
      });
      if (!protection || protection.verified !== true || protection.category !== 'style_packs' ||
          !(protection.file instanceof Blob) || typeof protection.backupId !== 'string' ||
          typeof protection.fileName !== 'string' || typeof protection.description !== 'string') {
        fail('恢复前样式包保护备份未通过验证，已取消恢复。');
      }
      protectionStage = await BackdropPhase0ArchiveRestore.restore(protection.file, {
        operationId,
        confirm: header => header.categoryBackup?.category === 'style_packs' &&
          header.categoryBackup?.backupId === protection.backupId &&
          header.categoryBackup?.description === protection.description
      });
      await validateStageDependencyClosure(protectionStage, {
        dependencies: protectionStage.header?.categoryBackup?.dependencies
      }, dependencyFallback ? { dependencyFallback } : {});
      targetStage = await BackdropPhase0ArchiveRestore.restore(file, {
        operationId,
        confirm: header => header.categoryBackup?.category === 'style_packs' &&
          header.categoryBackup?.backupId === headerMeta.backupId &&
          header.categoryBackup?.description === headerMeta.description
      });
      const targetRestoreClosure = await validateStageDependencyClosure(targetStage, headerMeta, {
        compareLive: false
      });
      const dependencyPlan = targetRestoreClosure.legacy
        ? Object.freeze({ version: 1, mappings: [], writes: [], dependencyCount: 0 })
        : await StylePackDependencyRestore.createPlan(targetStage, targetRestoreClosure.manifest);
      const dependencySummary = Object.freeze({
        addedCount: dependencyPlan.writes.length,
        reusedCount: dependencyPlan.mappings.filter(item => item.reused).length,
        remappedCount: dependencyPlan.mappings.filter(item => item.toId !== item.fromId).length
      });
      await StylePackDependencyRestore.rewriteStagePacks(targetStage, dependencyPlan);
      await assertLiveMatchesStage(protectionStage, storage);
      journal = {
        version: 1,
        category: 'style_packs',
        operationId,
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
        stageOwnership: [
          ...stageOwnershipOf(targetStage, operationId),
          ...stageOwnershipOf(protectionStage, operationId)
        ],
        dependencyWrites: dependencyPlan.writes.map(item => ({
          type: item.type, id: item.id, expectedHash: item.expectedHash, state: 'pending'
        })),
        startedAt: new Date().toISOString()
      };
      writePendingJournal(storage, journal);
      await assertLiveMatchesStage(protectionStage, storage);
      await StylePackDependencyRestore.assertPlanStillValid(dependencyPlan);
      liveChanged = true;
      await StylePackDependencyRestore.applyPlan(targetStage, dependencyPlan, {
        onWriteState: async (item, state) => {
          journal = {
            ...journal,
            dependencyWrites: journal.dependencyWrites.map(write =>
              write.type === item.type && typeof write.id === typeof item.id &&
              String(write.id) === String(item.id) ? { ...write, state } : write)
          };
          writePendingJournal(storage, journal);
        }
      });
      await StylePackDependencyRestore.verifyAppliedPlan(dependencyPlan);
      const applied = await applyStage(targetStage, storage, 'merge');
      const uiWarning = await refreshStylePackUi();
      // BD-RISK-178: journal.stageDatabaseNames already lists target+protection
      // staged databases; finalize durably before cleaning and delete only after.
      const terminal = await finalizeTerminal(storage, journal, 'completed');
      return Object.freeze({
        restored: true, recovery: false, category: 'style_packs',
        backupId: headerMeta.backupId, description: headerMeta.description,
        protection, ...applied, dependencySummary,
        cleanupWarnings: terminal.cleanupWarnings, uiWarning,
        journalWarning: terminal.journalWarning,
        pendingCleanup: terminal.pendingCleanup, pendingFinalize: terminal.pendingFinalize,
        operationId: journal.operationId
      });
    } catch (error) {
      let rollbackSucceeded = false;
      let rollbackError = null;
      if (liveChanged && protectionStage) {
        try {
          await applyStage(protectionStage, storage, 'replace');
          const dependencyRollback = await StylePackDependencyRestore.rollbackWrites(
            journal && journal.dependencyWrites || [], { preserveAll: true }
          );
          rollbackSucceeded = true;
          if (dependencyRollback && dependencyRollback.cacheWarning) {
            error.message += '；新增依赖已回滚，但资源缓存刷新失败：' + dependencyRollback.cacheWarning;
          }
          if (dependencyRollback && dependencyRollback.preserved && dependencyRollback.preserved.length) {
            error.message += '；为防止误删其他窗口或作品可能已引用的素材，另有' +
              dependencyRollback.preserved.length + '项新增依赖已安全保留、未自动删除：' +
              dependencyRollback.preserved.join('、');
          }
          await refreshStylePackUi();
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
        // BD-RISK-178: a successful rollback is itself a durable, finalized data
        // phase. Finalize before cleanup; delete journal only after all stages gone.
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
        throw new Error('样式包恢复失败，已恢复样式包和设置的保护版本；为避免误删可能已被作品引用的素材，新增依赖可能仍被保留。保护备份仍保留。' +
          (terminal.cleanupWarnings.length ? '另有隔离暂存库未清理：' + terminal.cleanupWarnings.join('；') : '') +
          '原因：' + error.message);
      }
      if (!liveChanged) {
        // No live write occurred. Still finalize the journal durably before any
        // cleanup so a refresh can resume if deletion is interrupted.
        if (journal) {
          const noChangeJournal = Array.isArray(journal.stageDatabaseNames) && journal.stageDatabaseNames.length
            ? journal
            : { ...journal, stageDatabaseNames: [
                ...(targetStage && targetStage.databases ? targetStage.databases.map(item => item.name) : []),
                ...(protectionStage && protectionStage.databases ? protectionStage.databases.map(item => item.name) : [])
              ], stageOwnership: [
                ...(targetStage ? stageOwnershipOf(targetStage, operationId) : []),
                ...(protectionStage ? stageOwnershipOf(protectionStage, operationId) : [])
              ], operationId };
          await finalizeTerminal(storage, noChangeJournal, 'restore-not-applied');
        } else {
          try { await cleanupStagesAndRestoreError([targetStage, protectionStage], error, operationId); }
          catch (_) { /* preserve every uncertain stage as recovery evidence */ }
        }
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
