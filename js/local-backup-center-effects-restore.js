/* Local Backup Center — crash-consistent selective effects restore. */
(() => {
  'use strict';

  const DB_NAME = 'douyin_effects_db';
  const STORE_NAME = 'effects';
  const SETTINGS_DB = '__local_backup_center_settings__';
  const SETTINGS_STORE = 'settings';
  const MAX_RECORDS = 10000;
  const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
  const CHUNK_BYTES = 1024 * 1024;
  const MAX_RECORD_BYTES = 16 * 1024 * 1024;
  const SETTINGS_KEYS = globalThis.LocalBackupCenterCore?.effectSettingKeys || [];
  const JOURNAL_KEY = 'douyin_local_backup_center_pending_restore_v1';
  const RESTORE_LOCK_NAME = 'local-backup-center-restore-v1';
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const KNOWN_CATEGORIES = ['effects', 'backdrops', 'style_packs'];
  const JOURNAL_PHASES = ['applying', 'rollback-required', 'completed', 'rolled-back'];
  const TERMINAL_PHASES = ['completed', 'rolled-back'];
  const EFFECT_STATES_KEY = 'douyin_effects_states_v3';
  const STORAGE_GUARD_KEYS = new Set([JOURNAL_KEY, ...SETTINGS_KEYS]);

  const fail = message => { throw new Error(message); };
  const stable = value => JSON.stringify(value);
  const messageOf = error => error && error.message ? error.message : String(error);
  const FINGERPRINT_RE = /^sha256:[0-9a-f]{64}$/;

  function storeNameForSource(sourceName) {
    if (sourceName === DB_NAME) return STORE_NAME;
    if (sourceName === SETTINGS_DB) return SETTINGS_STORE;
    fail('隔离库来源不受本次特效恢复授权：' + String(sourceName));
  }

  function ownershipEntry(name, sourceName) {
    if (!BackdropPhase0Quarantine.isManagedName(name)) {
      fail('隔离库名称不属于受控命名空间，已停止。');
    }
    return { name, sourceName, storeName: storeNameForSource(sourceName), fingerprint: null };
  }

  async function fingerprint(value) {
    const subtle = globalThis.crypto && globalThis.crypto.subtle;
    if (!subtle || typeof subtle.digest !== 'function') {
      fail('当前环境不支持 Web Crypto SHA-256，已停止恢复与清理。');
    }
    const bytes = new TextEncoder().encode(stable(value));
    let digest;
    try {
      digest = await subtle.digest('SHA-256', bytes);
    } catch (error) {
      fail('Web Crypto SHA-256 指纹计算失败，已停止：' + messageOf(error));
    }
    if (!digest || Object.prototype.toString.call(digest) !== '[object ArrayBuffer]' ||
        digest.byteLength !== 32) {
      fail('Web Crypto SHA-256 返回了无效摘要类型或长度，已停止。');
    }
    const digestBytes = new Uint8Array(digest);
    if (digestBytes.length !== 32) {
      fail('Web Crypto SHA-256 返回了无效摘要，已停止。');
    }
    return 'sha256:' + Array.from(digestBytes, byte => byte.toString(16).padStart(2, '0')).join('');
  }

  async function dataFingerprint(data, version = 2) {
    const rows = normalizeRows(data.rows || []);
    const settings = data.settings || [];
    // R1/R2 journals did not include database presence/schema. Preserve their exact
    // payload shape for recovery compatibility; new journals use the full snapshot.
    if (version === 1) return fingerprint({ rows, settings });
    if (version !== 2) fail('恢复操作记录的数据指纹版本未知，已停止。');

    const databasePresent = data.databasePresent === true;
    let schema = null;
    if (databasePresent) {
      const actual = data.schema;
      if (!actual || actual.databaseName !== DB_NAME ||
          actual.databaseVersion !== 1 || actual.storeName !== STORE_NAME ||
          stable(actual.keyPath) !== stable('id') || actual.autoIncrement !== false ||
          !Array.isArray(actual.indexes) || actual.indexes.length !== 0 ||
          actual.count !== rows.length) {
        fail('实时特效数据库存在状态或结构无法确认，数据指纹计算已停止。');
      }
      schema = {
        databaseName: actual.databaseName,
        databaseVersion: actual.databaseVersion,
        storeName: actual.storeName,
        keyPath: actual.keyPath,
        autoIncrement: actual.autoIncrement,
        indexes: [],
        count: actual.count
      };
    } else if (data.schema !== null && data.schema !== undefined) {
      fail('特效数据库不存在但快照仍包含数据库结构，数据指纹计算已停止。');
    }
    return fingerprint({ databasePresent, schema, rows, settings });
  }

  function expectedRestoredSnapshot(current, targetData, plan) {
    const databasePresent = current.databasePresent || targetData.effects.length > 0;
    let schema = null;
    if (databasePresent) {
      if (current.databasePresent) {
        if (!current.schema) fail('恢复前特效数据库结构缺失，无法建立预期快照。');
        schema = { ...current.schema, count: plan.mergedRows.length };
      } else {
        schema = {
          databaseName: DB_NAME,
          databaseVersion: 1,
          storeName: STORE_NAME,
          keyPath: 'id',
          autoIncrement: false,
          indexes: [],
          count: plan.mergedRows.length
        };
      }
    }
    return {
      databasePresent,
      schema,
      rows: normalizeRows(plan.mergedRows),
      settings: plan.nextSettings
    };
  }

  async function expectedApplyIntermediateFingerprints(current, expectedData, nextSettings) {
    const workingSettings = (current.settings || []).map(item => ({ ...item }))
      .sort((a, b) => a.key < b.key ? -1 : (a.key > b.key ? 1 : 0));
    const targets = (nextSettings || []).map(item => ({ ...item }))
      .sort((a, b) => a.key < b.key ? -1 : (a.key > b.key ? 1 : 0));
    if (workingSettings.length !== targets.length ||
        workingSettings.some((item, index) => item.key !== targets[index].key)) {
      fail('恢复设置快照与目标设置键集合不一致，无法建立安全中间态指纹。');
    }
    const fingerprints = [];
    for (const target of targets) {
      fingerprints.push(await dataFingerprint({
        ...expectedData,
        settings: workingSettings.map(item => ({ ...item }))
      }, 2));
      const index = workingSettings.findIndex(item => item.key === target.key);
      if (index < 0) fail('恢复设置中间态缺少目标键：' + target.key);
      workingSettings[index] = { ...target };
    }
    return Array.from(new Set(fingerprints));
  }

  function normalizeStageValues(entry, values) {
    if (entry.sourceName === DB_NAME) return normalizeRows(values);
    return values.slice()
      .sort((a, b) => a.key < b.key ? -1 : (a.key > b.key ? 1 : 0));
  }

  async function readOwnedStageRows(entry) {
    const schema = await BackdropPhase0CursorReader.inspectStore(entry.name, entry.storeName);
    if (schema.databaseName !== entry.name || schema.storeName !== entry.storeName) {
      fail('隔离库身份与登记信息不一致：' + entry.name);
    }
    const rows = [];
    let afterKey;
    while (true) {
      const batch = await BackdropPhase0CursorReader.readBatch({
        databaseName: entry.name,
        storeName: entry.storeName,
        afterKey,
        maxRecords: 256,
        maxBatchBytes: CHUNK_BYTES,
        maxRecordBytes: MAX_RECORD_BYTES
      });
      if (!batch.rows.length && batch.hasMore) fail('隔离库读取无进展：' + entry.name);
      rows.push(...batch.rows);
      if (rows.length > MAX_RECORDS) fail('隔离库记录数超过安全上限：' + entry.name);
      if (!batch.hasMore) break;
      afterKey = batch.nextAfterKey;
    }
    if (rows.length !== schema.count) fail('隔离库盘点数量不一致：' + entry.name);
    return normalizeStageValues(entry, rows.map(item => item.value));
  }

  const OWNERSHIP_STORE = '__local_backup_center_stage_ownership_v1__';
  const OWNERSHIP_KEY = 'ownership';

  function openExistingStageDatabase(name, version, onUpgrade) {
    return new Promise((resolve, reject) => {
      const request = version === undefined ? indexedDB.open(name) : indexedDB.open(name, version);
      let settled = false;
      const rejectOnce = error => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      request.onupgradeneeded = event => {
        // indexedDB.open(name) creates a database when it is absent. Abort that
        // implicit creation so a concurrent deletion cannot become an empty orphan.
        if (event.oldVersion === 0) {
          const error = new Error('隔离库已不存在，拒绝重新创建：' + name);
          error.code = 'STAGE_DATABASE_MISSING';
          try { request.transaction.abort(); } catch (_) {}
          rejectOnce(error);
          return;
        }
        if (typeof onUpgrade === 'function') {
          try { onUpgrade(request.result, event); }
          catch (error) {
            try { request.transaction.abort(); } catch (_) {}
            rejectOnce(error);
          }
        }
      };
      request.onsuccess = () => {
        if (settled) {
          try { request.result.close(); } catch (_) {}
          return;
        }
        settled = true;
        resolve(request.result);
      };
      request.onerror = () => rejectOnce(request.error || new Error('打开现有隔离库失败：' + name));
      request.onblocked = () => rejectOnce(new Error('隔离库被其他页面阻塞，无法打开：' + name));
    });
  }

  async function stageDatabaseExists(name) {
    try {
      const db = await openExistingStageDatabase(name);
      try { db.close(); } catch (_) {}
      return true;
    } catch (error) {
      if (error && error.code === 'STAGE_DATABASE_MISSING') return false;
      throw error;
    }
  }

  function readStageOwnershipMarker(name) {
    return new Promise((resolve, reject) => {
      openExistingStageDatabase(name).then(db => {
        if (!db.objectStoreNames.contains(OWNERSHIP_STORE)) {
          db.close();
          resolve(null);
          return;
        }
        const tx = db.transaction(OWNERSHIP_STORE, 'readonly');
        const get = tx.objectStore(OWNERSHIP_STORE).get(OWNERSHIP_KEY);
        get.onsuccess = () => resolve(get.result || null);
        get.onerror = () => reject(get.error || new Error('读取隔离库内部归属标记失败：' + name));
        tx.oncomplete = () => db.close();
        tx.onerror = () => { db.close(); reject(tx.error || new Error('读取隔离库内部归属标记事务失败：' + name)); };
        tx.onabort = () => { db.close(); reject(tx.error || new Error('读取隔离库内部归属标记事务中止：' + name)); };
      }).catch(reject);
    });
  }

  async function writeStageOwnershipMarker(entry, marker) {
    const schema = await BackdropPhase0CursorReader.inspectStore(entry.name, entry.storeName);
    const db = await openExistingStageDatabase(entry.name, schema.databaseVersion + 1, opened => {
      if (!opened.objectStoreNames.contains(OWNERSHIP_STORE)) {
        opened.createObjectStore(OWNERSHIP_STORE, { keyPath: 'key' });
      }
    });
    try {
      if (!db.objectStoreNames.contains(OWNERSHIP_STORE)) {
        fail('隔离库内部归属标记仓库未创建：' + entry.name);
      }
      await new Promise((resolve, reject) => {
        const tx = db.transaction(OWNERSHIP_STORE, 'readwrite');
        tx.objectStore(OWNERSHIP_STORE).put({ key: OWNERSHIP_KEY, ...marker });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('写入隔离库内部归属标记失败：' + entry.name));
        tx.onabort = () => reject(tx.error || new Error('写入隔离库内部归属标记事务中止：' + entry.name));
      });
    } finally {
      db.close();
    }
    const actual = await readStageOwnershipMarker(entry.name);
    if (!actual || stable(actual) !== stable({ key: OWNERSHIP_KEY, ...marker })) {
      fail('隔离库内部归属标记写入后回读不一致：' + entry.name);
    }
  }

  function assertStageOwnershipMarker(marker, entry, operationId, contentFingerprint) {
    if (!marker || marker.key !== OWNERSHIP_KEY ||
        marker.format !== 'local-backup-center-stage-ownership:v1' ||
        marker.databaseName !== entry.name ||
        marker.sourceName !== entry.sourceName ||
        marker.storeName !== entry.storeName ||
        marker.operationId !== operationId ||
        marker.contentFingerprint !== contentFingerprint) {
      fail('隔离库内部归属标记与当前恢复操作不一致，拒绝删除：' + entry.name);
    }
  }

  // The journal is not the sole source of attribution: each staged database carries
  // a separately stored ownership marker written before live data changes. This detects
  // journal-only name/ownership substitution. It is not a defense against arbitrary
  // same-origin script, which can rewrite both the journal and IndexedDB marker.
  async function assignOwnershipFingerprints(entries, operationId) {
    if (typeof operationId !== 'string' || !UUID_RE.test(operationId)) {
      fail('隔离库归属登记缺少有效 operationId，已停止。');
    }
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        fail('隔离库归属登记条目无效，已停止。');
      }
      if (!BackdropPhase0Quarantine.isManagedName(entry.name) ||
          ![DB_NAME, SETTINGS_DB].includes(entry.sourceName) ||
          entry.storeName !== storeNameForSource(entry.sourceName)) {
        fail('隔离库归属登记来源无效，已停止：' + String(entry.name));
      }
      const rows = await readOwnedStageRows(entry);
      const contentFingerprint = await fingerprint({ operationId, sourceName: entry.sourceName, rows });
      if (entry.fingerprint && entry.fingerprint !== contentFingerprint) {
        fail('隔离库内容与 journal 归属指纹不一致，拒绝登记：' + entry.name);
      }
      const marker = {
        format: 'local-backup-center-stage-ownership:v1',
        databaseName: entry.name,
        sourceName: entry.sourceName,
        storeName: entry.storeName,
        operationId,
        contentFingerprint
      };
      const existingMarker = await readStageOwnershipMarker(entry.name);
      if (existingMarker) {
        assertStageOwnershipMarker(existingMarker, entry, operationId, contentFingerprint);
      } else {
        await writeStageOwnershipMarker(entry, marker);
      }
      entry.fingerprint = contentFingerprint;
    }
    return entries;
  }

  async function verifyOwnedStage(entry, operationId) {
    if (!entry || !BackdropPhase0Quarantine.isManagedName(entry.name) ||
        ![DB_NAME, SETTINGS_DB].includes(entry.sourceName) ||
        entry.storeName !== storeNameForSource(entry.sourceName) ||
        typeof entry.fingerprint !== 'string' || !FINGERPRINT_RE.test(entry.fingerprint)) {
      fail('隔离库归属信息无效，已停止清理：' + String(entry && entry.name));
    }
    const marker = await readStageOwnershipMarker(entry.name);
    assertStageOwnershipMarker(marker, entry, operationId, entry.fingerprint);
    const rows = await readOwnedStageRows(entry);
    const actual = await fingerprint({ operationId, sourceName: entry.sourceName, rows });
    if (actual !== entry.fingerprint) {
      fail('隔离库内容与本次操作登记不一致，拒绝删除：' + entry.name);
    }
  }

  async function resolveDataStage(journal, storage) {
    if (!journal || typeof journal.dataFingerprint !== 'string' || !FINGERPRINT_RE.test(journal.dataFingerprint)) {
      fail('恢复操作记录缺少数据阶段校验信息，已停止。');
    }
    const current = await readCurrentEffects(storage);
    const version = journal.dataFingerprintVersion === undefined ? 1 : journal.dataFingerprintVersion;
    const actual = await dataFingerprint(current, version);
    // A failed initial restore may leave the exact target snapshot live. That
    // digest is not a completion marker: the matching state is still eligible
    // for protection recovery. Preserve F2's ambiguity guard for any unknown edit.
    if (journal.phase === 'rollback-required' && journal.recoveryAttemptedAt === undefined) {
      if (typeof journal.preRestoreDataFingerprint === 'string' &&
          Array.isArray(journal.intermediateDataFingerprints)) {
        if (actual === journal.preRestoreDataFingerprint) return 'not-restored';
        if (actual === journal.dataFingerprint || journal.intermediateDataFingerprints.includes(actual)) {
          return 'partially-applied';
        }
      }
      return 'ambiguous';
    }
    // A protection-recovery attempt writes its attempt marker before preparing
    // replacement fingerprints. No live data write is allowed until the second
    // journal write (recoveryFingerprintsPrepared=true) is durable. Therefore,
    // after a crash in this narrow window, the ORIGINAL rollback-required
    // fingerprints remain authoritative and can safely classify the unchanged
    // live snapshot; treating it as ambiguous would permanently strand recovery.
    if (journal.recoveryAttemptedAt !== undefined && journal.recoveryFingerprintsPrepared !== true) {
      if (typeof journal.preRestoreDataFingerprint === 'string' &&
          Array.isArray(journal.intermediateDataFingerprints)) {
        if (actual === journal.preRestoreDataFingerprint) return 'not-restored';
        if (actual === journal.dataFingerprint || journal.intermediateDataFingerprints.includes(actual)) {
          return 'partially-applied';
        }
      }
      return 'ambiguous';
    }
    if (actual === journal.dataFingerprint) return 'restored';
    // Once a completion state was durably recorded, a later mismatch is a
    // subsequent user edit: cleanup only, never reapply the old protection.
    if (journal.restoreCompleted === true || journal.rollbackCompleted === true ||
        journal.restoreNotApplied === true) return 'restored-edited';
    // New journals distinguish the exact pre-write snapshot and every legal
    // intermediate state of the IndexedDB write + ordered localStorage writes.
    // This check must precede rollback-required handling: that phase describes
    // an incomplete operation, not proof that the current live data is safe to
    // overwrite. Any unrecognized snapshot remains ambiguous and fails closed.
    if (typeof journal.preRestoreDataFingerprint === 'string' &&
        Array.isArray(journal.intermediateDataFingerprints)) {
      if (actual === journal.preRestoreDataFingerprint) return 'not-restored';
      if (journal.intermediateDataFingerprints.includes(actual)) return 'partially-applied';
      return 'ambiguous';
    }
    // Legacy journals cannot prove that the live snapshot is the exact
    // pre-write state or a legal intermediate state. In particular,
    // rollback-required is an operation phase, not evidence of data ownership.
    // Fail closed and preserve the protection backup + quarantine databases.
    if (journal.phase === 'rollback-required') return 'ambiguous';
    // Legacy non-rollback journals retain their historical retry behavior.
    return 'not-restored';
  }

  function assertDependencies() {
    if (!globalThis.BackdropPhase0ArchiveFrames ||
        !globalThis.BackdropPhase0RecordCodec ||
        !globalThis.BackdropPhase0CursorReader ||
        !globalThis.BackdropPhase0ArchiveRestore ||
        !globalThis.BackdropPhase0Quarantine ||
        !globalThis.LocalBackupCenterCore) {
      fail('本地备份中心恢复组件未完整加载。');
    }
    if (!SETTINGS_KEYS.length) fail('特效设置键清单缺失，已停止恢复。');
    if (!globalThis.crypto || typeof globalThis.crypto.randomUUID !== 'function') {
      fail('当前浏览器缺少安全随机UUID，已停止恢复。');
    }
    if (!globalThis.crypto.subtle || typeof globalThis.crypto.subtle.digest !== 'function') {
      fail('当前浏览器缺少 Web Crypto SHA-256，已停止恢复与清理。');
    }
  }

  function journalCategoryLabel(category) {
    return category === 'effects' ? '特效' : (category === 'backdrops' ? '底衬' : '样式包');
  }

  function readPendingJournal(storage) {
    const raw = storage.getItem(JOURNAL_KEY);
    if (raw === null) return { state: 'none', journal: null };
    let journal;
    try { journal = JSON.parse(raw); }
    catch (_) { return { state: 'invalid', journal: null }; }
    if (!journal || typeof journal !== 'object' || Array.isArray(journal) ||
        journal.version !== 1 || !KNOWN_CATEGORIES.includes(journal.category) ||
        typeof journal.protectionBackupId !== 'string' ||
        typeof journal.protectionFileName !== 'string' ||
        !Array.isArray(journal.stageDatabaseNames) ||
        journal.stageDatabaseNames.some(name => typeof name !== 'string' || !name) ||
        !JOURNAL_PHASES.includes(journal.phase)) {
      return { state: 'invalid', journal: null };
    }
    // P4/F2/F3: effects journals must pass strict structural validation before any
    // terminal cleanup or stage cleanup. backdrops/style_packs keep HEAD semantics.
    if (journal.category === 'effects') {
      // New journals pin the fingerprint algorithm. Legacy SHA-256 journals without
      // this marker remain readable; fnv64 fingerprints and unknown markers are rejected
      // by the strict SHA-256 format checks below.
      if (journal.fingerprintAlgorithm !== undefined &&
          journal.fingerprintAlgorithm !== 'sha256:v1') {
        return { state: 'invalid', journal: null };
      }
      if (!journal.protectionBackupId || !journal.protectionFileName ||
          typeof journal.operationId !== 'string' || !UUID_RE.test(journal.operationId) ||
          typeof journal.targetBackupId !== 'string' || !journal.targetBackupId ||
          typeof journal.targetFileName !== 'string' ||
          typeof journal.protectionDescription !== 'string' || !journal.protectionDescription ||
          typeof journal.startedAt !== 'string' || !journal.startedAt ||
          typeof journal.dataFingerprint !== 'string' || !FINGERPRINT_RE.test(journal.dataFingerprint) ||
          (journal.dataFingerprintVersion !== undefined &&
            ![1, 2].includes(journal.dataFingerprintVersion)) ||
          (journal.restoreCompleted !== undefined && typeof journal.restoreCompleted !== 'boolean') ||
          (journal.rollbackCompleted !== undefined && typeof journal.rollbackCompleted !== 'boolean') ||
          (journal.restoreNotApplied !== undefined && typeof journal.restoreNotApplied !== 'boolean') ||
          (journal.recoveryAttemptedAt !== undefined &&
            (typeof journal.recoveryAttemptedAt !== 'string' || !Number.isFinite(Date.parse(journal.recoveryAttemptedAt)))) ||
          (journal.recoveryFingerprintsPrepared !== undefined &&
            (typeof journal.recoveryFingerprintsPrepared !== 'boolean' || journal.recoveryAttemptedAt === undefined ||
             (journal.recoveryFingerprintsPrepared === true && journal.preRestoreDataFingerprint === undefined))) ||
          ((journal.preRestoreDataFingerprint === undefined) !==
            (journal.intermediateDataFingerprints === undefined)) ||
          (journal.preRestoreDataFingerprint !== undefined &&
            (!FINGERPRINT_RE.test(journal.preRestoreDataFingerprint) ||
             !Array.isArray(journal.intermediateDataFingerprints) ||
             journal.intermediateDataFingerprints.length > SETTINGS_KEYS.length ||
             journal.intermediateDataFingerprints.some(value =>
               typeof value !== 'string' || !FINGERPRINT_RE.test(value)))) ||
          (journal.restoreCompleted === true && (journal.rollbackCompleted === true || journal.restoreNotApplied === true)) ||
          (journal.rollbackCompleted === true && journal.restoreNotApplied === true) ||
          (journal.phase === 'rollback-required' &&
            (journal.rollbackCompleted === true || journal.restoreNotApplied === true)) ||
          !Array.isArray(journal.stageOwnership)) {
        return { state: 'invalid', journal: null };
      }
      const names = new Set(journal.stageDatabaseNames);
      const owned = new Set();
      for (const item of journal.stageOwnership) {
        const expectedStore = item && item.sourceName === DB_NAME ? STORE_NAME
          : (item && item.sourceName === SETTINGS_DB ? SETTINGS_STORE : null);
        if (!item || typeof item !== 'object' || Array.isArray(item) ||
            !BackdropPhase0Quarantine.isManagedName(item.name) ||
            expectedStore === null ||
            item.storeName !== expectedStore ||
            typeof item.fingerprint !== 'string' || !FINGERPRINT_RE.test(item.fingerprint) ||
            owned.has(item.name)) {
          return { state: 'invalid', journal: null };
        }
        owned.add(item.name);
      }
      if (owned.size !== names.size || Array.from(owned).some(name => !names.has(name))) {
        return { state: 'invalid', journal: null };
      }
    }
    if (TERMINAL_PHASES.includes(journal.phase)) {
      if (journal.category === 'effects' && journal.stageDatabaseNames.length) {
        // Legacy R1-R4 rollback code could persist a terminal record before
        // stage cleanup. Do not discard the only ownership list; normalize it
        // into a resumable cleanup state instead.
        journal = {
          ...journal,
          phase: 'applying',
          restoreCompleted: journal.phase === 'completed',
          rollbackCompleted: journal.phase === 'rolled-back' && journal.restoreNotApplied !== true,
          restoreNotApplied: journal.phase === 'rolled-back' && journal.restoreNotApplied === true
        };
      } else {
        try { storage.removeItem(JOURNAL_KEY); } catch (_) {}
        return { state: 'none', journal: null };
      }
    }
    if (journal.category !== 'effects') return { state: 'other', journal };
    return { state: 'effects', journal };
  }

  function verifyJournalWrite(storage, journal) {
    const raw = storage.getItem(JOURNAL_KEY);
    if (raw === null) return '恢复操作记录写入后未能读回。';
    try {
      if (stable(JSON.parse(raw)) !== stable(journal)) return '恢复操作记录写入后与预期不一致。';
    } catch (_) {
      return '恢复操作记录写入后无法解析。';
    }
    return null;
  }

  function writePendingJournal(storage, journal) {
    try {
      storage.setItem(JOURNAL_KEY, JSON.stringify(journal));
    } catch (error) {
      fail('恢复操作记录写入失败，实时数据尚未修改：' + messageOf(error));
    }
    const warning = verifyJournalWrite(storage, journal);
    if (!warning) return;
    // P2: distinguish a failed setItem from a persisted journal that failed readback/ownership.
    // Never delete a journal whose ownership cannot be confirmed.
    let owned;
    try { owned = currentOwnedJournal(storage, journal); }
    catch (_) { owned = undefined; }
    if (owned && owned.operationId === journal.operationId) {
      fail('恢复操作记录已写入但读回校验失败；实时数据未修改，记录可能仍保留门禁。请保留恢复前保护备份，并从历史记录中恢复对应保护版本。');
    }
    fail('恢复操作记录读回失败且无法确认归属，已停止；实时数据未修改，未删除任何记录。');
  }

  function currentOwnedJournal(storage, journal) {
    const raw = storage.getItem(JOURNAL_KEY);
    if (raw === null) return null;
    let current;
    try { current = JSON.parse(raw); } catch (_) { return undefined; }
    if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined;
    return current.operationId === journal.operationId ? current : undefined;
  }

  function writeOwnedJournal(storage, journal) {
    if (currentOwnedJournal(storage, journal) === undefined) {
      fail('恢复操作记录已被其他操作更新，未覆盖其他恢复操作的记录。');
    }
    writePendingJournal(storage, journal);
  }

  function writeJournalTerminal(storage, journal, phase) {
    if (!journal || typeof journal.operationId !== 'string') return '恢复操作记录缺少操作标识，无法写入终态。';
    const terminal = { ...journal, phase, finishedAt: new Date().toISOString() };
    try {
      writeOwnedJournal(storage, terminal);
      return null;
    } catch (error) {
      return messageOf(error);
    }
  }

  function clearJournalOwned(storage, journal) {
    try {
      if (currentOwnedJournal(storage, journal) === undefined) {
        return '恢复操作记录已被其他操作更新，未删除其他恢复操作的记录。';
      }
      storage.removeItem(JOURNAL_KEY);
      if (storage.getItem(JOURNAL_KEY) !== null) return '恢复操作记录清理后重新读取仍未清除。';
      return null;
    } catch (error) {
      return messageOf(error);
    }
  }

  function createStorageGuard() {
    let conflict = null;
    const handler = event => {
      if (!event || !STORAGE_GUARD_KEYS.has(event.key) || conflict) return;
      conflict = event.key === JOURNAL_KEY
        ? '检测到其他标签页在恢复期间修改恢复操作记录，已停止本次特效恢复。'
        : '检测到其他标签页在恢复期间修改特效设置，已停止本次特效恢复。';
    };
    const listen = typeof globalThis.addEventListener === 'function';
    const unlisten = typeof globalThis.removeEventListener === 'function';
    if (listen) globalThis.addEventListener('storage', handler);
    return {
      assert() { if (conflict) fail(conflict); },
      dispose() { if (listen && unlisten) globalThis.removeEventListener('storage', handler); }
    };
  }

  function uniquePush(list, value) {
    if (typeof value !== 'string' || !value || list.includes(value)) return;
    list.push(value);
  }

  async function retainPresentStageEntries(entries, availableNames) {
    const available = Array.isArray(availableNames) ? availableNames : await BackdropPhase0Quarantine.list();
    const present = [];
    for (const entry of (Array.isArray(entries) ? entries : [])) {
      if (!entry || typeof entry.name !== 'string') continue;
      if (available.includes(entry.name) || await stageDatabaseExists(entry.name)) present.push(entry);
    }
    return present;
  }

  async function cleanupStageNames(entries, operationId) {
    const deleted = [];
    const failures = [];
    const items = Array.isArray(entries) ? entries : [];
    const seen = new Set();
    let available;
    try {
      available = await BackdropPhase0Quarantine.list();
    } catch (error) {
      // Enumeration failure is not the same as "not found". Keep every name in the journal.
      return {
        deleted,
        failures: items.map(item => ({ name: item && item.name, message: '隔离库枚举失败：' + messageOf(error) })),
        enumFailed: true
      };
    }

    // Phase 1: verify the complete set before deleting anything. Effects journals
    // carry their own content fingerprint, while the quarantine registry carries
    // the database/schema deletion proof. Both must agree for every existing stage.
    const candidates = [];
    for (const entry of items) {
      const name = entry && entry.name;
      if (typeof name !== 'string' || !name || seen.has(name)) {
        failures.push({ name, message: '隔离库清理清单包含空名称或重复名称，整批停止。' });
        continue;
      }
      seen.add(name);
      if (!BackdropPhase0Quarantine.isManagedName(name) ||
          ![DB_NAME, SETTINGS_DB].includes(entry.sourceName) ||
          entry.storeName !== storeNameForSource(entry.sourceName) ||
          typeof entry.fingerprint !== 'string' || !FINGERPRINT_RE.test(entry.fingerprint)) {
        failures.push({ name, message: '隔离库归属信息无效，整批停止。' });
        continue;
      }

      let exists = available.includes(name);
      try {
        if (!exists) exists = await stageDatabaseExists(name);
      } catch (error) {
        failures.push({ name, message: '无法确认隔离库是否存在：' + messageOf(error) });
        continue;
      }

      let record;
      try {
        record = await BackdropPhase0Quarantine.readOwnershipRecord(name);
      } catch (error) {
        failures.push({ name, message: '无法读取隔离库所有权登记：' + messageOf(error) });
        continue;
      }

      // A database and its registry entry both absent is an idempotently completed
      // deletion. A registry-only residue is still cleaned using its exact proof.
      if (!exists && !record) {
        deleted.push(name);
        continue;
      }
      if (!record || record.name !== name || record.sourceName !== entry.sourceName ||
          typeof record.operationId !== 'string' || !record.operationId ||
          typeof record.ownerToken !== 'string' ||
          typeof record.schemaSha256 !== 'string') {
        failures.push({ name, message: '隔离库缺少匹配的所有权登记，整批停止。' });
        continue;
      }

      try {
        if (exists) await verifyOwnedStage(entry, operationId);
      } catch (error) {
        failures.push({ name, message: messageOf(error) });
        continue;
      }
      candidates.push({
        name,
        proof: {
          operationId: record.operationId,
          ownerToken: record.ownerToken,
          schemaSha256: record.schemaSha256
        }
      });
    }

    // Any failed preflight blocks every destructive action in this batch.
    if (failures.length) {
      for (const item of candidates) {
        failures.push({ name: item.name, message: '同批其他隔离库预检失败，整批未开始删除。' });
      }
      return { deleted, failures, enumFailed: false };
    }

    if (candidates.length) {
      try {
        // The caller already owns the shared restore lock. Use the proof-based
        // batch API directly; deleteOne is the separately locked manual UI path.
        await BackdropPhase0Quarantine.deleteOwnedBatch(candidates);
      } catch (error) {
        // The batch API continues after an individual deletion fault. Reconcile
        // both stores so the journal retains only databases or registry records
        // that still exist; if reconciliation itself fails, retain every candidate.
        let currentNames;
        try {
          currentNames = await BackdropPhase0Quarantine.list();
        } catch (recheckError) {
          for (const item of candidates) {
            failures.push({ name: item.name, message: '批量清理后重新枚举失败，保留原凭证：' + messageOf(recheckError) });
          }
          return { deleted, failures, enumFailed: true };
        }
        for (const item of candidates) {
          try {
            const exists = currentNames.includes(item.name) || await stageDatabaseExists(item.name);
            const record = await BackdropPhase0Quarantine.readOwnershipRecord(item.name);
            if (exists || record) {
              failures.push({ name: item.name, message: '隔离库整批所有权清理未完成：' + messageOf(error) });
            } else {
              deleted.push(item.name);
            }
          } catch (recheckError) {
            failures.push({ name: item.name, message: '批量清理后无法确认隔离库状态：' + messageOf(recheckError) });
          }
        }
        return { deleted, failures, enumFailed: false };
      }
    }

    // Phase 2: independently confirm both database and registry are gone.
    let remaining;
    try {
      remaining = await BackdropPhase0Quarantine.list();
    } catch (error) {
      return {
        deleted,
        failures: items.map(item => ({ name: item && item.name, message: '清理后重新枚举失败：' + messageOf(error) })),
        enumFailed: true
      };
    }
    for (const entry of items) {
      const name = entry && entry.name;
      if (deleted.includes(name)) continue;
      try {
        const exists = remaining.includes(name) || await stageDatabaseExists(name);
        const record = await BackdropPhase0Quarantine.readOwnershipRecord(name);
        if (exists || record) {
          failures.push({ name, message: '清理后隔离数据库或所有权登记仍然存在。' });
        } else {
          deleted.push(name);
        }
      } catch (error) {
        failures.push({ name, message: '清理后无法确认数据库与所有权登记状态：' + messageOf(error) });
      }
    }
    return { deleted, failures, enumFailed: false };
  }

  function cleanupWarningText(failures) {
    return failures.map(item => item.name + '：' + item.message);
  }

  function validateEffect(value, key) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.getPrototypeOf(value) !== Object.prototype) {
      fail('归档中的特效记录不是普通对象。');
    }
    if (typeof value.id !== 'string' || !value.id || value.id.length > 200 ||
        value.id !== key || typeof value.name !== 'string' || !value.name.trim() || value.name.length > 200) {
      fail('归档中的特效ID/名称无效，或与主键不一致。');
    }
    if (typeof value.template !== 'string' && typeof value.css !== 'string') {
      fail('归档中的特效缺少template/css定义。');
    }
    for (const field of ['template', 'css', 'legacyCss']) {
      if (value[field] !== undefined &&
          (typeof value[field] !== 'string' || value[field].length > 1024 * 1024)) {
        fail('归档中的特效字段过大或类型无效：' + field);
      }
    }
    if (value.params !== undefined &&
        (!value.params || typeof value.params !== 'object' || Array.isArray(value.params))) {
      fail('归档中的特效参数结构无效。');
    }
    for (const field of ['hidden', 'deleted']) {
      if (value[field] !== undefined && typeof value[field] !== 'boolean') {
        fail('归档中的特效状态字段无效。');
      }
    }
    return value;
  }

  function validateEffectsHeader(header) {
    if (!header || typeof header !== 'object' || Array.isArray(header) ||
        header.format !== 'douyin-backdrop-archive' || header.formatVersion !== 2) {
      fail('归档不是受支持的特效分类备份，拒绝恢复。');
    }
    const meta = header.categoryBackup;
    if (!meta || meta.version !== 1 || meta.category !== 'effects' ||
        typeof meta.backupId !== 'string' || !UUID_RE.test(meta.backupId) ||
        typeof meta.createdAt !== 'string' || !Number.isFinite(Date.parse(meta.createdAt)) ||
        typeof meta.description !== 'string' || meta.description.length > 500 ||
        (meta.isProtection !== undefined && typeof meta.isProtection !== 'boolean') ||
        !Array.isArray(meta.settingsKeys) || stable(meta.settingsKeys) !== stable(SETTINGS_KEYS)) {
      fail('归档不是受支持的特效分类备份，拒绝恢复。');
    }
    if (!Array.isArray(header.databases)) fail('特效备份Header数据库清单无效。');
    const names = header.databases.map(database => database && database.name);
    if (names.some(name => name !== DB_NAME && name !== SETTINGS_DB) ||
        new Set(names).size !== names.length) {
      fail('特效备份Header包含未授权数据库。');
    }
    const settingsDb = header.databases.find(database => database.name === SETTINGS_DB);
    if (!settingsDb || settingsDb.version !== 1 || !Array.isArray(settingsDb.stores) ||
        settingsDb.stores.length !== 1 || settingsDb.stores[0].name !== SETTINGS_STORE ||
        settingsDb.stores[0].keyPath !== 'key' || settingsDb.stores[0].autoIncrement !== false ||
        !Array.isArray(settingsDb.stores[0].indexes) || settingsDb.stores[0].indexes.length !== 0 ||
        settingsDb.stores[0].count !== SETTINGS_KEYS.length) {
      fail('特效备份设置仓库结构不符合契约。');
    }
    const effectsDb = header.databases.find(database => database.name === DB_NAME);
    if (effectsDb && (effectsDb.version !== 1 || !Array.isArray(effectsDb.stores) ||
        effectsDb.stores.length !== 1 || effectsDb.stores[0].name !== STORE_NAME ||
        effectsDb.stores[0].keyPath !== 'id' || effectsDb.stores[0].autoIncrement !== false ||
        !Array.isArray(effectsDb.stores[0].indexes) || effectsDb.stores[0].indexes.length !== 0)) {
      fail('特效备份数据仓库结构不符合契约。');
    }
    return meta;
  }

  function headerEffectsCount(header) {
    const database = header.databases.find(item => item.name === DB_NAME);
    const store = database && database.stores.find(item => item.name === STORE_NAME);
    return store ? store.count : 0;
  }

  async function verifyEffectsArchive(file) {
    assertDependencies();
    if (!(file instanceof Blob) || typeof file.stream !== 'function') {
      throw new TypeError('请选择本地特效备份文件。');
    }
    const verified = await BackdropPhase0ArchiveRestore.verify(file);
    if (!verified || verified.valid !== true || verified.headerIntegrity !== 'sha256') {
      fail('特效备份缺少完整性锚定或未通过完整验证，拒绝恢复。');
    }
    const meta = validateEffectsHeader(verified.header);
    const expectedTotal = verified.header.databases.reduce(
      (total, database) => total + database.stores.reduce((sum, store) => sum + store.count, 0), 0);
    if (verified.recordCount !== expectedTotal) fail('特效备份记录数量与Header清单不一致。');
    if (verified.recordCount > MAX_RECORDS + SETTINGS_KEYS.length) fail('特效备份记录数量超过安全上限。');
    return { verified, meta };
  }

  function parseChunkRecords(chunk) {
    const payload = chunk.payload;
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const rows = [];
    let offset = 0;
    while (offset < payload.byteLength) {
      if (offset + 4 > payload.byteLength) fail('特效归档记录长度前缀截断。');
      const length = view.getUint32(offset, false);
      offset += 4;
      if (!length || length > MAX_RECORD_BYTES || offset + length > payload.byteLength) {
        fail('特效归档记录长度无效或截断。');
      }
      const record = BackdropPhase0RecordCodec.decodeRecord(payload.slice(offset, offset + length), {
        maxRecordBytes: MAX_RECORD_BYTES,
        maxNodes: 100000,
        maxDepth: 256
      });
      offset += length;
      rows.push({ key: record.primaryKey, value: record.value });
    }
    return rows;
  }

  async function readEffectsArchive(file) {
    assertDependencies();
    if (!file || typeof file.stream !== 'function') throw new TypeError('请选择本地备份文件。');
    const effects = [];
    const settings = new Map();
    let header = null;
    let totalBytes = 0;
    let totalRecords = 0;
    const reader = BackdropPhase0ArchiveFrames.createReader(file.stream());
    let result;
    try {
      result = await reader.read(async chunk => {
        totalBytes += chunk.payload.byteLength;
        if (totalBytes > MAX_TOTAL_BYTES) fail('特效备份超过64MiB安全读取预算。');
        const rows = parseChunkRecords(chunk);
        totalRecords += rows.length;
        if (totalRecords > MAX_RECORDS + SETTINGS_KEYS.length) fail('特效备份记录数量超过安全上限。');
        if (chunk.header.databaseName === DB_NAME && chunk.header.storeName === STORE_NAME) {
          for (const row of rows) effects.push(validateEffect(row.value, row.key));
        } else if (chunk.header.databaseName === SETTINGS_DB && chunk.header.storeName === SETTINGS_STORE) {
          for (const row of rows) {
            const value = row.value;
            if (!value || typeof value !== 'object' || typeof value.key !== 'string' ||
                row.key !== value.key || !SETTINGS_KEYS.includes(value.key) ||
                typeof value.present !== 'boolean' ||
                (value.present ? typeof value.value !== 'string' : value.value !== null) ||
                settings.has(value.key)) {
              fail('特效备份中的设置记录无效或重复。');
            }
            settings.set(value.key, { key: value.key, present: value.present, value: value.value });
          }
        } else {
          fail('特效备份包含未授权的数据类别或对象仓库。');
        }
      }, value => {
        header = value;
        validateEffectsHeader(value);
      });
    } finally {
      try { await reader.cancel(); } catch (_) {}
    }
    if (result.headerIntegrity !== 'sha256') fail('特效备份Header缺少完整性锚定。');
    if (!header || settings.size !== SETTINGS_KEYS.length) fail('特效备份缺少完整设置清单。');
    const expectedEffects = headerEffectsCount(header);
    if (effects.length !== expectedEffects ||
        totalRecords !== expectedEffects + SETTINGS_KEYS.length) {
      fail('特效备份记录数量与Header清单不一致。');
    }
    const ids = new Set();
    for (const effect of effects) {
      if (ids.has(effect.id)) fail('特效备份包含重复ID。');
      ids.add(effect.id);
    }
    return {
      header,
      effects,
      settings: SETTINGS_KEYS.map(key => settings.get(key)),
      recordCount: totalRecords,
      chunkCount: result.chunkCount,
      byteLength: totalBytes
    };
  }

  function readSettings(storage) {
    return SETTINGS_KEYS.map(key => {
      const value = storage.getItem(key);
      return { key, present: value !== null, value };
    }).sort((a, b) => a.key < b.key ? -1 : (a.key > b.key ? 1 : 0));
  }

  function assertEffectsSchema(schema) {
    if (!schema) return;
    if (schema.databaseName !== DB_NAME || schema.storeName !== STORE_NAME ||
        schema.databaseVersion !== 1 || stable(schema.keyPath) !== stable('id') ||
        schema.autoIncrement !== false || !Array.isArray(schema.indexes) || schema.indexes.length !== 0) {
      fail('当前特效数据库结构不符合恢复契约，已停止恢复。');
    }
  }

  function normalizeRows(rows) {
    return rows.slice().sort((a, b) => a.id < b.id ? -1 : (a.id > b.id ? 1 : 0));
  }

  async function readCurrentEffects(storage) {
    const names = new Set((await indexedDB.databases()).map(item => item.name));
    const rows = [];
    let schema = null;
    if (names.has(DB_NAME)) {
      schema = await BackdropPhase0CursorReader.inspectStore(DB_NAME, STORE_NAME);
      assertEffectsSchema(schema);
      let afterKey;
      while (true) {
        const batch = await BackdropPhase0CursorReader.readBatch({
          databaseName: DB_NAME, storeName: STORE_NAME, afterKey,
          maxRecords: 256, maxBatchBytes: CHUNK_BYTES, maxRecordBytes: MAX_RECORD_BYTES
        });
        rows.push(...batch.rows.map(row => row.value));
        if (rows.length > MAX_RECORDS) fail('当前特效库超过恢复安全上限。');
        if (!batch.hasMore) break;
        if (!batch.rows.length) fail('当前特效库读取无进展，已停止恢复。');
        afterKey = batch.nextAfterKey;
      }
      if (rows.length !== schema.count) fail('当前特效库盘点数量不一致。');
    }
    return { rows: normalizeRows(rows), settings: readSettings(storage), schema, databasePresent: names.has(DB_NAME) };
  }

  function parseStateObject(raw) {
    if (raw === null) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  function makeRestorePlan(archive, current) {
    const targetIds = new Set(archive.effects.map(effect => effect.id));
    const currentOnly = current.rows.filter(effect => !targetIds.has(effect.id));
    const mergedRows = archive.effects.map(effect => structuredClone(effect));
    for (const effect of currentOnly) {
      mergedRows.push({ ...structuredClone(effect), hidden: true });
    }
    const backupSettings = new Map(archive.settings.map(item => [item.key, item]));
    const currentSettings = new Map(current.settings.map(item => [item.key, item]));
    const nextSettings = new Map();
    for (const key of SETTINGS_KEYS) {
      const item = backupSettings.get(key);
      if (!item) fail('恢复计划缺少特效设置：' + key);
      nextSettings.set(key, { ...item });
    }
    const backupState = backupSettings.get(EFFECT_STATES_KEY);
    const backupStateObject = parseStateObject(backupState && backupState.present ? backupState.value : null);
    const currentState = currentSettings.get(EFFECT_STATES_KEY);
    const currentStateObject = parseStateObject(currentState && currentState.present ? currentState.value : null);
    const mergedState = { ...backupStateObject };
    for (const effect of currentOnly) {
      const old = currentStateObject[effect.id];
      mergedState[effect.id] = {
        ...(old && typeof old === 'object' && !Array.isArray(old) ? old : {}),
        hidden: true,
        deleted: false,
        pinned: false
      };
    }
    if (currentOnly.length) {
      nextSettings.set(EFFECT_STATES_KEY, {
        key: EFFECT_STATES_KEY,
        present: true,
        value: JSON.stringify(mergedState)
      });
    }
    return {
      mergedRows: normalizeRows(mergedRows),
      currentOnlyCount: currentOnly.length,
      nextSettings: SETTINGS_KEYS.map(key => nextSettings.get(key))
        .sort((a, b) => a.key < b.key ? -1 : (a.key > b.key ? 1 : 0))
    };
  }

  function stageDatabase(stage, sourceName, optional, label) {
    if (!stage || stage.valid !== true || !Array.isArray(stage.databases)) {
      fail(label + '隔离暂存归档尚未通过完整恢复验证。');
    }
    const item = stage.databases.find(database => database.sourceName === sourceName);
    if (!item) {
      if (optional) return null;
      fail(label + '隔离暂存数据库缺失：' + sourceName);
    }
    if (item.complete !== true || !BackdropPhase0Quarantine.isManagedName(item.name)) {
      fail(label + '隔离暂存数据库未完成或名称不受管理：' + sourceName);
    }
    return item.name;
  }

  async function readStageArchive(stage, label) {
    const effectsDb = stageDatabase(stage, DB_NAME, true, label);
    const settingsDb = stageDatabase(stage, SETTINGS_DB, false, label);
    const effects = [];
    if (effectsDb) {
      const expectedCount = headerEffectsCount(stage.header);
      let afterKey;
      while (true) {
        const batch = await BackdropPhase0CursorReader.readBatch({
          databaseName: effectsDb, storeName: STORE_NAME, afterKey,
          maxRecords: 256, maxBatchBytes: CHUNK_BYTES, maxRecordBytes: MAX_RECORD_BYTES
        });
        if (!batch.rows.length && batch.hasMore) fail(label + '隔离特效库读取无进展，已停止恢复。');
        for (const row of batch.rows) {
          if (typeof row.key !== 'string' || !row.value || row.value.id !== row.key) {
            fail(label + '隔离特效记录主键无效。');
          }
          effects.push(validateEffect(row.value, row.key));
        }
        if (effects.length > MAX_RECORDS) fail(label + '隔离特效库超过恢复安全上限。');
        if (!batch.hasMore) break;
        afterKey = batch.nextAfterKey;
      }
      if (effects.length !== expectedCount) fail(label + '隔离暂存特效记录数与归档清单不一致。');
    } else if (stage.header.databases.some(database => database.name === DB_NAME)) {
      fail(label + '隔离暂存缺少特效数据库。');
    }
    const ids = new Set();
    for (const effect of effects) {
      if (ids.has(effect.id)) fail(label + '隔离暂存特效包含重复ID。');
      ids.add(effect.id);
    }

    const settingsRows = [];
    let afterKey;
    while (true) {
      const batch = await BackdropPhase0CursorReader.readBatch({
        databaseName: settingsDb, storeName: SETTINGS_STORE, afterKey,
        maxRecords: SETTINGS_KEYS.length + 1, maxBatchBytes: CHUNK_BYTES, maxRecordBytes: MAX_RECORD_BYTES
      });
      if (!batch.rows.length && batch.hasMore) fail(label + '隔离设置库读取无进展，已停止恢复。');
      settingsRows.push(...batch.rows);
      if (settingsRows.length > SETTINGS_KEYS.length) fail(label + '隔离暂存设置记录数量超过契约。');
      if (!batch.hasMore) break;
      afterKey = batch.nextAfterKey;
    }
    const map = new Map();
    for (const row of settingsRows) {
      const value = row.value;
      if (!value || typeof value !== 'object' || Array.isArray(value) ||
          typeof value.key !== 'string' || row.key !== value.key ||
          !SETTINGS_KEYS.includes(value.key) || typeof value.present !== 'boolean' ||
          (value.present ? typeof value.value !== 'string' : value.value !== null) ||
          map.has(value.key)) {
        fail(label + '隔离暂存设置记录无效或重复。');
      }
      map.set(value.key, { key: value.key, present: value.present, value: value.value });
    }
    if (map.size !== SETTINGS_KEYS.length) fail(label + '隔离暂存设置清单不完整。');
    const settings = SETTINGS_KEYS.map(key => map.get(key))
      .sort((a, b) => a.key < b.key ? -1 : (a.key > b.key ? 1 : 0));
    return { effects: normalizeRows(effects), settings, hasEffectsDb: Boolean(effectsDb) };
  }

  function trackStageDatabases(stage, label, tracked, ownership) {
    if (!stage || !Array.isArray(stage.databases)) fail(label + '隔离暂存结果缺少数据库清单。');
    for (const item of stage.databases) {
      if (!item || ![DB_NAME, SETTINGS_DB].includes(item.sourceName) ||
          !BackdropPhase0Quarantine.isManagedName(item.name)) {
        fail(label + '发现非本次授权来源的隔离数据库，已停止。');
      }
      uniquePush(tracked, item.name);
      if (Array.isArray(ownership) && !ownership.some(entry => entry && entry.name === item.name)) {
        ownership.push(ownershipEntry(item.name, item.sourceName));
      }
    }
    return stage;
  }

  async function restoreStage(file, expected, label, tracked, ownership) {
    if (!(file instanceof Blob) || typeof file.stream !== 'function') {
      fail(label + '归档文件不可读取，已取消恢复。');
    }
    if (expected.fileName && file.name && file.name !== expected.fileName) {
      fail(label + '归档文件名与预期不一致，已取消恢复。');
    }
    let result;
    try {
      result = await BackdropPhase0ArchiveRestore.restore(file, {
        confirm: header => {
          const meta = validateEffectsHeader(header);
          if (meta.backupId !== expected.backupId) fail(label + '归档身份与预期不一致，已取消恢复。');
          if (meta.description !== expected.description) fail(label + '归档说明与预期不一致，已取消恢复。');
          if (expected.isProtection !== undefined && Boolean(meta.isProtection) !== expected.isProtection) {
            fail(label + '归档保护点标识与预期不一致，已取消恢复。');
          }
          return true;
        }
      });
    } catch (error) {
      const created = error && Array.isArray(error.restoreDatabases) ? error.restoreDatabases : [];
      for (const item of created) {
        if (item && [DB_NAME, SETTINGS_DB].includes(item.sourceName) &&
            BackdropPhase0Quarantine.isManagedName(item.name)) {
          uniquePush(tracked, item.name);
          if (Array.isArray(ownership) && !ownership.some(entry => entry && entry.name === item.name)) {
            ownership.push(ownershipEntry(item.name, item.sourceName));
          }
        }
      }
      throw error;
    }
    if (!result || result.valid !== true || result.headerIntegrity !== 'sha256') {
      fail(label + '隔离暂存归档未通过完整验证。');
    }
    return trackStageDatabases(result, label, tracked, ownership);
  }

  async function verifyProtection(protection, options) {
    if (!protection || typeof protection !== 'object' ||
        protection.verified !== true || protection.category !== 'effects' ||
        typeof protection.backupId !== 'string' || !UUID_RE.test(protection.backupId) ||
        typeof protection.fileName !== 'string' || !protection.fileName.trim() ||
        typeof protection.description !== 'string' || !protection.description.trim() ||
        protection.isProtection !== true ||
        !(protection.file instanceof Blob) || typeof protection.file.stream !== 'function') {
      fail('恢复前保护备份未通过验证，已取消恢复。');
    }
    if (protection.file.name && protection.file.name !== protection.fileName) {
      fail('恢复前保护备份文件名与文件身份不一致，已取消恢复。');
    }
    if (options && options.expectedProtectionFileName &&
        options.expectedProtectionFileName !== protection.fileName) {
      fail('恢复前保护备份文件名与预期不一致，已取消恢复。');
    }
    let verifiedResult;
    try { verifiedResult = await verifyEffectsArchive(protection.file); }
    catch (error) { fail('恢复前保护备份未通过验证：' + messageOf(error)); }
    const meta = verifiedResult.meta;
    if (meta.backupId !== protection.backupId ||
        meta.description !== protection.description ||
        meta.category !== 'effects' || meta.isProtection !== true) {
      fail('恢复前保护备份未通过验证：归档头身份与返回元数据不一致，已取消恢复。');
    }
    return verifiedResult;
  }

  function openEffectsDbForWrite() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME);
      let createdFresh = false;
      request.onupgradeneeded = event => {
        if (event && event.oldVersion === 0) createdFresh = true;
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.close();
          reject(new Error('特效数据库缺少预期对象仓库，拒绝修改。'));
          return;
        }
        resolve({ db, createdFresh });
      };
      request.onerror = () => reject(request.error || new Error('无法打开特效数据库。'));
      request.onblocked = () => reject(new Error('特效数据库被其他页面阻塞，未执行恢复。'));
    });
  }

  function performWriteTransaction(db, rows, label, expectedSnapshot) {
    return new Promise(resolve => {
      let tx;
      let syncError = null;
      let settled = false;
      const settle = result => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      try {
        tx = db.transaction(STORE_NAME, 'readwrite');
      } catch (error) {
        settle({ committed: false, error: error instanceof Error ? error : new Error(messageOf(error)) });
        return;
      }
      tx.oncomplete = () => {
        settle(syncError
          ? { committed: true, error: new Error(label + '写入过程中发生同步异常，但事务仍已完成提交：' + syncError.message) }
          : { committed: true, error: null });
      };
      tx.onabort = () => {
        const reason = syncError || tx.error || new Error(label + '事务中止。');
        settle({ committed: false, error: new Error(syncError
          ? label + '写入事务已中止，未提交任何修改：' + syncError.message
          : messageOf(reason)) });
      };

      // The read and conditional clear/put deliberately share one readwrite
      // transaction. Requests are queued synchronously; no await occurs while
      // the transaction is active. A tab edit queued before this transaction
      // commits first and is therefore visible to this comparison.
      try {
        const store = tx.objectStore(STORE_NAME);
        const actualKeyPath = store.keyPath;
        const actualIndexes = Array.from(store.indexNames);
        const expectedSchema = expectedSnapshot && expectedSnapshot.schema;
        if (expectedSnapshot && expectedSnapshot.databasePresent === true &&
            (!expectedSchema || db.version !== expectedSchema.databaseVersion ||
             stable(actualKeyPath) !== stable(expectedSchema.keyPath) ||
             store.autoIncrement !== expectedSchema.autoIncrement ||
             actualIndexes.length !== expectedSchema.indexes.length)) {
          syncError = new Error('特效数据库结构在恢复写入前发生变化，已拒绝覆盖。');
          tx.abort();
          return;
        }
        const read = store.getAll();
        read.onsuccess = () => {
          try {
            const actualRows = normalizeRows(read.result || []);
            const expectedRows = normalizeRows(expectedSnapshot && expectedSnapshot.rows || []);
            if (stable(actualRows) !== stable(expectedRows)) {
              syncError = new Error('检测到其他窗口在最后一次快照检查后修改了特效记录；原子写入比较失败，已保留并发编辑。');
              tx.abort();
              return;
            }
            store.clear();
            for (const row of rows) store.put(row);
          } catch (error) {
            syncError = error instanceof Error ? error : new Error(messageOf(error));
            try { tx.abort(); } catch (_) {}
          }
        };
        read.onerror = () => {
          syncError = read.error || new Error('恢复写入前无法读取特效记录。');
          try { tx.abort(); } catch (_) {}
        };
      } catch (error) {
        syncError = error instanceof Error ? error : new Error(messageOf(error));
        try { tx.abort(); } catch (_) {}
      }
    });
  }

  async function writeEffectsRows(rows, expectedSnapshot) {
    if (!expectedSnapshot || typeof expectedSnapshot.databasePresent !== 'boolean' ||
        !Array.isArray(expectedSnapshot.rows)) {
      fail('特效库写入缺少经过核验的预期快照，已停止。');
    }
    const opened = await openEffectsDbForWrite();
    let outcome;
    try {
      if (expectedSnapshot.databasePresent === opened.createdFresh) {
        fail('特效数据库是否存在的状态在恢复写入前发生变化，已拒绝覆盖。');
      }
      outcome = await performWriteTransaction(opened.db, rows, '特效库', expectedSnapshot);
    } finally {
      try { opened.db.close(); } catch (_) {}
    }
    if (outcome.committed && !outcome.error) {
      return { committed: true, createdFresh: opened.createdFresh };
    }
    let error = outcome.error || new Error('写入特效库失败。');
    // Never delete a freshly created database after an aborted compare-and-write:
    // another tab may already have queued data into it. IndexedDB offers no
    // atomic compare-and-delete. Keep the empty database shell/any competing edit.
    if (opened.createdFresh) {
      error = new Error(error.message + '；本次新建的特效数据库未自动删除，以避免删除其他窗口可能写入的数据。');
    }
    error.committed = outcome.committed === true;
    error.leftover = false;
    error.databaseCreated = opened.createdFresh;
    throw error;
  }

  function applySettings(storage, settings, writtenKeys) {
    for (const item of settings) {
      if (item.present) storage.setItem(item.key, item.value);
      else storage.removeItem(item.key);
      if (writtenKeys) uniquePush(writtenKeys, item.key);
    }
  }

  function refreshEffects(rows) {
    try {
      globalThis.__effectsCustomListCache = rows.map(row => structuredClone(row));
      if (typeof globalThis.renderEffectsGrid === 'function') globalThis.renderEffectsGrid();
      if (typeof globalThis.renderHiddenBinList === 'function') globalThis.renderHiddenBinList();
      return null;
    } catch (error) {
      return messageOf(error);
    }
  }

  async function assertLiveMatchesStage(stageData, storage, baselineSchema) {
    const live = await readCurrentEffects(storage);
    if (live.databasePresent !== stageData.hasEffectsDb) {
      fail('保护备份后特效数据库状态发生变化，可能有其他窗口正在编辑；已取消恢复。');
    }
    if (live.databasePresent && baselineSchema && stable(live.schema) !== stable(baselineSchema)) {
      fail('保护备份后特效数据库结构发生变化，可能有其他窗口正在编辑；已取消恢复。');
    }
    if (stable(live.rows) !== stable(stageData.effects)) {
      fail('保护备份后特效记录发生变化，可能有其他窗口正在编辑；已取消恢复。');
    }
    if (stable(live.settings) !== stable(stageData.settings)) {
      fail('保护备份后特效设置发生变化，可能有其他窗口正在编辑；已取消恢复。');
    }
    return live;
  }

  async function rollbackDatabase(storage, protectionData, plan) {
    const live = await readCurrentEffects(storage);
    const protectionRows = normalizeRows(protectionData.effects);
    const liveRows = normalizeRows(live.rows);
    if (protectionData.hasEffectsDb) {
      if (live.databasePresent && stable(liveRows) === stable(protectionRows)) return;
      if (!live.databasePresent) fail('回滚前特效数据库意外缺失。');
      if (stable(liveRows) !== stable(plan.mergedRows)) {
        fail('检测到其他窗口并发修改特效记录，已停止自动回滚。');
      }
      await writeEffectsRows(protectionData.effects, live);
      const check = await readCurrentEffects(storage);
      if (!check.databasePresent || stable(check.rows) !== stable(protectionRows)) {
        fail('回滚后特效库回读与保护点不一致。');
      }
      return;
    }
    if (!live.databasePresent) return;
    if (stable(liveRows) !== stable(plan.mergedRows)) {
      fail('检测到其他窗口并发修改特效记录，已停止自动回滚。');
    }
    // IndexedDB has no atomic compare-and-delete operation. A read transaction
    // followed by deleteDatabase() would reopen the TOCTOU window and could erase
    // a tab's intervening edit. Preserve the database and fail closed instead.
    fail('保护点原本不存在特效数据库，但恢复期间已创建数据库；浏览器不提供原子比较并删除，已停止自动回滚并保留现场，避免覆盖其他窗口的数据。');
  }

  function rollbackSettings(storage, protectionSettings, writtenKeys, restoredSettings) {
    const current = readSettings(storage);
    const protectionByKey = new Map(protectionSettings.map(item => [item.key, item]));
    const restoredByKey = new Map((Array.isArray(restoredSettings) ? restoredSettings : [])
      .map(item => [item.key, item]));
    const written = new Set(Array.isArray(writtenKeys) ? writtenKeys : []);
    for (const item of current) {
      if (written.has(item.key)) {
        const expected = restoredByKey.get(item.key);
        if (!expected || item.present !== expected.present || item.value !== expected.value) {
          fail('检测到其他窗口并发修改已恢复的特效设置，已停止自动回滚并保留该编辑。');
        }
        continue;
      }
      const expected = protectionByKey.get(item.key);
      if (!expected || item.present !== expected.present || item.value !== expected.value) {
        fail('检测到其他窗口并发修改特效设置，已停止自动回滚。');
      }
    }
    // Restore only keys this operation actually wrote. Unchanged keys are not
    // rewritten, reducing the surface for overwriting a concurrent tab edit.
    applySettings(storage, protectionSettings.filter(item => written.has(item.key)));
    if (stable(readSettings(storage)) !== stable(protectionSettings)) {
      fail('特效设置回滚后回读与保护点不一致，可能存在并发编辑。');
    }
  }

  function stageNamesOf(stage, tracked) {
    if (stage && Array.isArray(stage.databases)) {
      for (const item of stage.databases) {
        if (item && [DB_NAME, SETTINGS_DB].includes(item.sourceName) &&
            BackdropPhase0Quarantine.isManagedName(item.name)) uniquePush(tracked, item.name);
      }
    }
    return tracked.slice();
  }

  async function finishRestoredFlow(storage, journal, base) {
    const rollbackCompleted = journal.rollbackCompleted === true;
    const restoreNotApplied = journal.restoreNotApplied === true;
    const dataPhaseFinalized = rollbackCompleted || restoreNotApplied;
    // Persist the completed live-data fingerprint and the FULL stage ownership
    // list before deleting even one quarantine database. If the page stops during
    // cleanup, restart can distinguish later user edits from an unfinished apply.
    const next = {
      ...journal,
      phase: 'applying',
      restoreCompleted: dataPhaseFinalized ? false : true,
      rollbackCompleted,
      restoreNotApplied,
      stageDatabaseNames: (Array.isArray(journal.stageDatabaseNames) ? journal.stageDatabaseNames : []).slice(),
      stageOwnership: (Array.isArray(journal.stageOwnership) ? journal.stageOwnership : []).map(item => ({ ...item })),
      cleanupAttempts: (journal.cleanupAttempts || 0) + 1
    };
    const result = {
      ...base,
      restored: !dataPhaseFinalized,
      rolledBack: rollbackCompleted,
      restoreNotApplied,
      operationId: journal.operationId,
      cleanupWarnings: [],
      journalWarning: null
    };
    try {
      writeOwnedJournal(storage, next);
    } catch (error) {
      // Without a durable completion marker, deleting stage evidence would make
      // a later live-data mismatch indistinguishable from an interrupted apply.
      return { ...result, completed: false, pendingCleanup: true, pendingFinalize: false,
        cleanupWarnings: [],
        journalWarning: messageOf(error) };
    }

    let cleanup;
    try {
      cleanup = await cleanupStageNames(next.stageOwnership, next.operationId);
    } catch (error) {
      cleanup = {
        deleted: [],
        failures: next.stageOwnership.map(item => ({
          name: item && item.name,
          message: '隔离库清理异常，现场保留：' + messageOf(error)
        }))
      };
    }
    const remaining = cleanup.failures.map(item => item.name).filter(Boolean);
    const warnings = cleanupWarningText(cleanup.failures);
    const remainingSet = new Set(remaining);
    const nextOwnership = next.stageOwnership.filter(item => item && remainingSet.has(item.name));
    const afterCleanup = {
      ...next,
      stageDatabaseNames: remaining,
      stageOwnership: nextOwnership,
      lastCleanupError: warnings.length ? warnings.join('；') : null
    };
    result.cleanupWarnings = warnings;

    // If this write fails, the pre-cleanup journal remains authoritative. Its
    // full ownership list is safe: already-removed stages are handled idempotently.
    try {
      writeOwnedJournal(storage, afterCleanup);
    } catch (error) {
      return { ...result, completed: false, pendingCleanup: true, pendingFinalize: false,
        journalWarning: messageOf(error) };
    }
    if (remaining.length) {
      return { ...result, completed: false, pendingCleanup: true, pendingFinalize: false };
    }
    const terminalWarning = writeJournalTerminal(storage, afterCleanup, dataPhaseFinalized ? 'rolled-back' : 'completed');
    if (terminalWarning) {
      const pending = { ...afterCleanup, pendingFinalize: true, lastError: terminalWarning };
      try { writeOwnedJournal(storage, pending); }
      catch (error) { result.journalWarning = messageOf(error); }
      return { ...result, completed: false, pendingCleanup: false, pendingFinalize: true,
        journalWarning: result.journalWarning || terminalWarning };
    }
    const clearWarning = clearJournalOwned(storage, afterCleanup);
    return { ...result, completed: clearWarning === null, pendingCleanup: false,
      pendingFinalize: false, journalWarning: clearWarning };
  }

  async function finalizeCompletedRestore(storage, journal, base) {
    return finishRestoredFlow(storage, journal, base);
  }

  async function finishPendingCleanupGuarded(options = {}) {
    assertDependencies();
    if (typeof options.expectedOperationId !== 'string' || !UUID_RE.test(options.expectedOperationId)) {
      fail('续清理必须提供有效且属于本次恢复的 operationId，未执行清理。');
    }
    const storage = options.storage || localStorage;
    const state = readPendingJournal(storage);
    if (state.state !== 'effects') fail('没有可继续处理的特效恢复清理记录。');
    const journal = state.journal;
    if (journal.operationId !== options.expectedOperationId) {
      fail('恢复操作记录已被其他操作更新，未执行清理。');
    }
    // F2/R4: prefer an exact live snapshot match. If restoreCompleted was
    // durably persisted, a later mismatch is treated as a subsequent user edit:
    // cleanup only, never reapply the older protection snapshot.
    let dataStage;
    try { dataStage = await resolveDataStage(journal, storage); }
    catch (error) { fail('无法确认实时数据阶段，已停止清理：' + messageOf(error)); }
    if (!['restored', 'restored-edited'].includes(dataStage)) {
      fail('实时数据不处于“已恢复、仅待清理”阶段，未执行清理；请勿重复恢复。');
    }
    const rollbackCompleted = journal.rollbackCompleted === true;
    const restoreNotApplied = journal.restoreNotApplied === true;
    return finishRestoredFlow(storage, journal, {
      restored: !rollbackCompleted && !restoreNotApplied,
      rolledBack: rollbackCompleted,
      restoreNotApplied,
      cleanupOnly: true
    });
  }

  async function recoverEffectsProtection(file, headerMeta, pendingJournal, storage, guard) {
    if (guard) guard.assert();
    const tracked = Array.isArray(pendingJournal.stageDatabaseNames)
      ? pendingJournal.stageDatabaseNames.slice() : [];
    const ownership = Array.isArray(pendingJournal.stageOwnership)
      ? pendingJournal.stageOwnership.map(item => ({ ...item })) : [];
    let recoveryJournal = null;
    let recoveryLiveWriteStarted = false;
    try {
      const presentOwnership = await retainPresentStageEntries(ownership);
      ownership.splice(0, ownership.length, ...presentOwnership);
      tracked.splice(0, tracked.length, ...presentOwnership.map(item => item.name));
      const recoveryStage = await restoreStage(file, {
        backupId: pendingJournal.protectionBackupId,
        description: pendingJournal.protectionDescription,
        fileName: pendingJournal.protectionFileName,
        isProtection: true
      }, '保护版本', tracked, ownership);
      const recoveryData = await readStageArchive(recoveryStage, '保护版本');
      if (guard) guard.assert();
      if (recoveryData.effects.length !== headerEffectsCount(recoveryStage.header) ||
          recoveryData.settings.length !== SETTINGS_KEYS.length) {
        fail('保护版本未包含完整的特效记录和设置，无法恢复。');
      }
      await assignOwnershipFingerprints(ownership, pendingJournal.operationId);
      recoveryJournal = {
        ...pendingJournal,
        // A successful protection recovery starts a new apply phase. Do not
        // carry the prior rollback-required phase into its completed cleanup state.
        phase: 'applying',
        stageDatabaseNames: stageNamesOf(recoveryStage, tracked),
        stageOwnership: ownership,
        recoveryAttemptedAt: new Date().toISOString(),
        recoveryFingerprintsPrepared: false
      };
      writeOwnedJournal(storage, recoveryJournal);
      const liveBefore = await readCurrentEffects(storage);
      // F2 has already proved that the live snapshot is exactly the failed
      // restore's pre-write/target/legal intermediate state. Rows introduced by
      // that failed target restore are not user-created "current-only" effects.
      // Protection recovery must therefore restore the protection archive exactly,
      // rather than applying the ordinary restore policy that preserves current-only
      // rows as hidden effects.
      const plan = makeRestorePlan(
        { effects: recoveryData.effects, settings: recoveryData.settings },
        { rows: recoveryData.effects, settings: recoveryData.settings }
      );
      // Protection recovery is a new write attempt. Replace the previous
      // operation's F2 fingerprints with this attempt's exact pre-write snapshot
      // and legal IndexedDB/localStorage intermediate states before touching live data.
      const expectedRecoveryData = expectedRestoredSnapshot(liveBefore, recoveryData, plan);
      recoveryJournal = {
        ...recoveryJournal,
        dataFingerprintVersion: 2,
        dataFingerprint: await dataFingerprint(expectedRecoveryData, 2),
        preRestoreDataFingerprint: await dataFingerprint(liveBefore, 2),
        intermediateDataFingerprints: await expectedApplyIntermediateFingerprints(
          liveBefore, expectedRecoveryData, plan.nextSettings
        ),
        recoveryFingerprintsPrepared: true
      };
      writeOwnedJournal(storage, recoveryJournal);
      if (guard) guard.assert();
      // From this point onward, the live write transaction may commit or fail
      // after a partial cross-store change. Keep the prepared fingerprint set
      // authoritative in the failure journal once this boundary is crossed.
      recoveryLiveWriteStarted = true;
      if (liveBefore.databasePresent || recoveryData.effects.length > 0) {
        await writeEffectsRows(plan.mergedRows, liveBefore);
      }
      // Protection recovery has the same cross-tab window as the initial restore:
      // IndexedDB commits asynchronously, while localStorage remains independently
      // mutable. Re-check the complete settings snapshot before applying protection.
      // This is detection, not atomic CAS; localStorage has no compare-and-set API.
      if (stable(readSettings(storage)) !== stable(liveBefore.settings)) {
        fail('检测到其他窗口在保护版本设置写入前修改了设置；已拒绝覆盖并保留并发编辑。');
      }
      applySettings(storage, plan.nextSettings);
      if (guard) guard.assert();
      const readback = await readCurrentEffects(storage);
      if (stable(readback.rows) !== stable(plan.mergedRows) ||
          stable(readback.settings) !== stable(plan.nextSettings)) {
        fail('保护版本恢复后的逐项回读与目标版本不一致。');
      }
      const uiWarning = refreshEffects(plan.mergedRows);
      if (guard) guard.assert();
      // After protection recovery the live state is the protection version, not the
      // original target. Persist that fingerprint before cleanup so a later restart
      // never applies protection a second time.
      recoveryJournal = {
        ...recoveryJournal,
        dataFingerprintVersion: 2,
        dataFingerprint: await dataFingerprint(readback, 2)
      };
      writeOwnedJournal(storage, recoveryJournal);
      return await finalizeCompletedRestore(storage, recoveryJournal, {
        recovery: true, category: 'effects',
        restoredEffectCount: recoveryData.effects.length,
        retainedHiddenEffectCount: plan.currentOnlyCount,
        protection: { fileName: pendingJournal.protectionFileName },
        backupId: headerMeta.backupId,
        description: headerMeta.description,
        uiWarning
      });
    } catch (error) {
      const names = stageNamesOf(null, tracked);
      // A staging/ownership failure can happen before recoveryJournal is built.
      // Only journal entries whose ownership fingerprint was actually established;
      // keep any unowned staging databases as visible orphan evidence, never delete
      // them or write a structurally invalid journal that blocks future recovery.
      const ownedEntries = ownership.filter(entry => entry &&
        names.includes(entry.name) && typeof entry.fingerprint === 'string' &&
        FINGERPRINT_RE.test(entry.fingerprint)).map(entry => ({ ...entry }));
      const ownedNames = ownedEntries.map(entry => entry.name);
      const failureJournal = {
        ...(recoveryJournal || pendingJournal),
        phase: 'rollback-required',
        stageDatabaseNames: ownedNames,
        stageOwnership: ownedEntries,
        lastError: messageOf(error),
        failedAt: new Date().toISOString()
      };
      // Before the first live write, a failed preparation attempt is safe to
      // retry using the unchanged snapshot. Do not persist an in-memory true
      // whose journal write failed. After the write boundary, retain true so
      // recovery is classified against this attempt's fingerprints.
      if (recoveryJournal && !recoveryLiveWriteStarted) {
        failureJournal.recoveryFingerprintsPrepared = false;
      }
      try { writeOwnedJournal(storage, failureJournal); } catch (_) {}
      throw new Error('特效保护版本恢复尚未完成，请不要编辑特效，可再次选择同一保护点重试。原因：' +
        messageOf(error) + (names.length ? '；隔离暂存库：' + names.join('、') : ''));
    }
  }

  async function restoreEffectsFrom(file, options = {}) {
    return withRestoreLock(async () => {
      assertDependencies();
      const guard = createStorageGuard();
      try {
        return await restoreEffectsFromGuarded(file, options, guard);
      } finally {
        guard.dispose();
      }
    });
  }

  async function finishPendingCleanup(options = {}) {
    return withRestoreLock(() => finishPendingCleanupGuarded(options));
  }

  async function withRestoreLock(task) {
    const locks = globalThis.navigator && globalThis.navigator.locks;
    if (!locks || typeof locks.request !== 'function') {
      fail('当前浏览器不支持跨标签页特效恢复互斥锁，已停止恢复与续清理。请使用支持 Web Locks 的 Chromium 浏览器。');
    }
    return locks.request(RESTORE_LOCK_NAME, {
      mode: 'exclusive',
      ifAvailable: true
    }, async lock => {
      if (!lock) {
        fail('另一个窗口正在执行备份恢复或续清理，请等待完成后重试。');
      }
      return task();
    });
  }

  // Fail before creating any quarantine databases if localStorage cannot safely
  // accept the small, durable restore journal. This probe is intentionally bounded
  // and is removed and read back before the restore proceeds. It does not guarantee
  // against another tab consuming quota later; the real journal write remains authoritative.
  function assertRestoreJournalStorageCapacity(storage) {
    const probeKey = '__local_backup_center_restore_journal_capacity_probe__' + crypto.randomUUID();
    const probeValue = '0'.repeat(16 * 1024);
    let written = false;
    try {
      storage.setItem(probeKey, probeValue);
      written = true;
      if (storage.getItem(probeKey) !== probeValue) {
        fail('恢复日志容量预检写入后读回不一致，已停止；尚未创建隔离暂存库。');
      }
    } catch (error) {
      fail('浏览器本地存储空间不足，恢复日志容量预检失败；尚未创建隔离暂存库，也未修改实时数据。请勿清空项目数据或反复重试。原因：' + messageOf(error));
    } finally {
      if (written) {
        try {
          storage.removeItem(probeKey);
          if (storage.getItem(probeKey) !== null) {
            fail('恢复日志容量预检临时记录未能清除，已停止恢复。');
          }
        } catch (error) {
          fail('恢复日志容量预检临时记录清理失败，已停止恢复；请勿继续操作。原因：' + messageOf(error));
        }
      }
    }
  }

  async function restoreEffectsFromGuarded(file, options = {}, guard) {
    const storage = options.storage || localStorage;
    if (guard) guard.assert();
    const pendingState = readPendingJournal(storage);
    if (pendingState.state === 'invalid') {
      fail('发现无法读取或格式异常的恢复操作记录；为保护数据，已停止特效恢复操作。');
    }
    if (pendingState.state === 'other') {
      fail('发现' + journalCategoryLabel(pendingState.journal.category) +
        '恢复尚未完成，请先恢复对应保护版本。');
    }
    const pendingJournal = pendingState.state === 'effects' ? pendingState.journal : null;
    let pendingDataStage = null;
    if (pendingJournal) {
      try { pendingDataStage = await resolveDataStage(pendingJournal, storage); }
      catch (error) { fail('无法确认上次恢复的实时数据阶段，已停止：' + messageOf(error)); }
    }

    const verifiedResult = await verifyEffectsArchive(file);
    if (guard) guard.assert();
    const headerMeta = verifiedResult.meta;
    if (options.expectedBackupId && headerMeta.backupId !== options.expectedBackupId) {
      fail('所选历史记录与备份文件ID不一致，拒绝恢复。');
    }
    if (options.expectedDescription !== undefined &&
        headerMeta.description !== options.expectedDescription) {
      fail('所选历史记录说明与备份文件不一致，拒绝恢复。');
    }

    const isJournalRecovery = options.isJournalRecovery === true &&
      pendingJournal && pendingJournal.category === 'effects' &&
      pendingJournal.protectionBackupId === headerMeta.backupId &&
      pendingJournal.protectionFileName === (options.expectedFileName || pendingJournal.protectionFileName) &&
      file.name === pendingJournal.protectionFileName &&
      pendingJournal.protectionDescription === headerMeta.description &&
      headerMeta.isProtection === true;
    if (options.isJournalRecovery && !isJournalRecovery) {
      fail('所选文件不是上次未完成特效恢复对应的保护版本。');
    }
    if (pendingJournal && !isJournalRecovery) {
      if (pendingDataStage === 'ambiguous') {
        fail('上次恢复的实时数据既不匹配恢复前快照，也不匹配本次恢复的合法中间状态；可能存在后续编辑或异常写入。为避免覆盖，已停止自动恢复并保留隔离现场。');
      }
      fail(pendingDataStage === 'restored'
        ? '上次特效恢复的数据部分已完成，但临时数据尚未清理。请选择同一保护点继续清理，数据不会被重复修改。'
        : '发现上次未完成的特效恢复。请先从历史记录中恢复对应的保护版本。');
    }
    if (isJournalRecovery) {
      // F2: completed snapshots and later edits are cleanup-only. Ambiguous
      // snapshots must never be overwritten by an automatic protection replay.
      if (pendingDataStage === 'restored' || pendingDataStage === 'restored-edited') {
        return finishPendingCleanupGuarded({ storage, expectedOperationId: pendingJournal.operationId });
      }
      if (pendingDataStage === 'ambiguous') {
        fail('实时数据不匹配恢复前、恢复中间态或目标快照，无法安全判断是否存在用户编辑；已拒绝自动覆盖，保护备份和隔离现场均保留。');
      }
      return recoverEffectsProtection(file, headerMeta, pendingJournal, storage, guard);
    }
    if (typeof options.createProtection !== 'function') {
      fail('恢复前必须先创建并验证当前特效保护备份。');
    }

    const current = await readCurrentEffects(storage);
    // Check quota before protection export and, critically, before restoreStage()
    // creates any isolated IndexedDB databases. A full localStorage must not leave
    // unjournaled quarantine databases behind.
    assertRestoreJournalStorageCapacity(storage);
    const protection = await options.createProtection({
      description: '恢复前保护点 · 特效',
      currentRecordCount: current.rows.length
    });
    await verifyProtection(protection, options);
    if (guard) guard.assert();

    const trackedStageNames = [];
    const trackedStageOwnership = [];
    let targetStage = null;
    let protectionStage = null;
    let targetData = null;
    let protectionData = null;
    let plan = null;
    let journal = null;
    const operationId = crypto.randomUUID();
    let journalWriteAttempted = false;
    let journalWritten = false;
    let liveChanged = false;
    let databaseWritten = false;
    let settingsStarted = false;
    const settingsWrittenKeys = [];

    try {
      targetStage = await restoreStage(file, {
        backupId: headerMeta.backupId,
        description: headerMeta.description,
        fileName: options.expectedFileName || file.name
      }, '目标备份', trackedStageNames, trackedStageOwnership);
      targetData = await readStageArchive(targetStage, '目标备份');

      protectionStage = await restoreStage(protection.file, {
        backupId: protection.backupId,
        description: protection.description,
        fileName: protection.fileName,
        isProtection: true
      }, '保护备份', trackedStageNames, trackedStageOwnership);
      protectionData = await readStageArchive(protectionStage, '保护备份');
      if (protectionData.effects.length !== headerEffectsCount(protectionStage.header) ||
          protectionData.settings.length !== SETTINGS_KEYS.length) {
        fail('保护备份未包含完整的特效记录和设置，已取消恢复。');
      }

      plan = makeRestorePlan(
        { effects: targetData.effects, settings: targetData.settings },
        { rows: protectionData.effects, settings: protectionData.settings }
      );
      await assertLiveMatchesStage(protectionData, storage, current.schema);

      const conflict = readPendingJournal(storage);
      if (guard) guard.assert();
      if (conflict.state !== 'none') {
        fail('检测到其他恢复操作记录，已停止本次特效恢复。');
      }
      const expectedData = expectedRestoredSnapshot(current, targetData, plan);
      const stageOwnership = await assignOwnershipFingerprints(trackedStageOwnership, operationId);
      journal = {
        version: 1,
        fingerprintAlgorithm: 'sha256:v1',
        category: 'effects',
        operationId,
        phase: 'applying',
        targetBackupId: headerMeta.backupId,
        targetFileName: options.expectedFileName || file.name || '',
        protectionBackupId: protection.backupId,
        protectionFileName: protection.fileName,
        protectionDescription: protection.description,
        stageDatabaseNames: trackedStageNames.slice(),
        stageOwnership,
        dataFingerprintVersion: 2,
        dataFingerprint: await dataFingerprint(expectedData, 2),
        preRestoreDataFingerprint: await dataFingerprint(current, 2),
        intermediateDataFingerprints: await expectedApplyIntermediateFingerprints(
          current, expectedData, plan.nextSettings
        ),
        startedAt: new Date().toISOString()
      };
      journalWriteAttempted = true;
      writePendingJournal(storage, journal);
      journalWritten = true;
      if (guard) guard.assert();

      const beforeWrite = await assertLiveMatchesStage(protectionData, storage, current.schema);
      if (currentOwnedJournal(storage, journal) === null) {
        fail('恢复操作记录在写入前被清除，已停止恢复。');
      }

      if (beforeWrite.databasePresent || targetData.effects.length > 0) {
        try {
          await writeEffectsRows(plan.mergedRows, beforeWrite);
          databaseWritten = true;
          liveChanged = true;
        } catch (writeError) {
          if (writeError && (writeError.committed === true || writeError.leftover === true)) {
            databaseWritten = true;
            liveChanged = true;
          }
          throw writeError;
        }
      }
      // IndexedDB is asynchronous, so re-check the settings snapshot after its
      // transaction has committed and immediately before the first localStorage
      // write. This catches edits made by another tab while the DB write was queued.
      // localStorage still has no atomic compare-and-set; the check only narrows
      // the remaining read/write race and must never be described as a full CAS.
      if (stable(readSettings(storage)) !== stable(beforeWrite.settings)) {
        const conflict = new Error('检测到其他窗口在特效设置写入前修改了设置；已拒绝覆盖并保留并发编辑。');
        conflict.concurrentSettingsEdit = true;
        throw conflict;
      }
      // Settings are outside IndexedDB. Mark the live phase immediately before
      // the first localStorage mutation, after the guarded database transaction.
      liveChanged = true;
      settingsStarted = true;
      applySettings(storage, plan.nextSettings, settingsWrittenKeys);
      if (guard) guard.assert();

      const readback = await readCurrentEffects(storage);
      if (stable(readback.rows) !== stable(plan.mergedRows) ||
          stable(readback.settings) !== stable(plan.nextSettings) ||
          await dataFingerprint(readback, journal.dataFingerprintVersion || 1) !== journal.dataFingerprint) {
        fail('特效恢复后的逐项回读与目标版本不一致。');
      }

      const uiWarning = refreshEffects(plan.mergedRows);
      if (guard) guard.assert();
      return await finalizeCompletedRestore(storage, journal, {
        category: 'effects',
        restoredEffectCount: targetData.effects.length,
        retainedHiddenEffectCount: plan.currentOnlyCount,
        protection,
        backupId: headerMeta.backupId,
        description: headerMeta.description,
        uiWarning
      });
    } catch (error) {
      const reason = messageOf(error);
      const rollbackErrors = [];
      if (error && error.concurrentSettingsEdit === true) {
        // Preserve the other tab's settings. Even if the database compensation
        // succeeds, the overall restore is not a completed rollback: retain the
        // journal and staged protection evidence for explicit recovery.
        rollbackErrors.push('检测到设置写入前的并发编辑，已停止自动完成回滚并保留该编辑。');
      }
      if (liveChanged) {
        if (databaseWritten) {
          try { await rollbackDatabase(storage, protectionData, plan); }
          catch (rollbackError) { rollbackErrors.push('特效库回滚失败：' + messageOf(rollbackError)); }
        }
        if (settingsStarted) {
          try { rollbackSettings(storage, protectionData.settings, settingsWrittenKeys, plan && plan.nextSettings); }
          catch (rollbackError) { rollbackErrors.push('特效设置回滚失败：' + messageOf(rollbackError)); }
        }
      }
      if (rollbackErrors.length) {
        if (journal) {
          const failureJournal = {
            ...journal,
            phase: 'rollback-required',
            stageDatabaseNames: stageNamesOf(null, trackedStageNames),
            lastError: reason,
            rollbackErrors: rollbackErrors.slice(),
            failedAt: new Date().toISOString()
          };
          try { writeOwnedJournal(storage, failureJournal); } catch (_) {}
        }
        throw new Error('特效恢复失败，自动回滚也未完成。请保留恢复前保护备份，不要继续编辑。' +
          '恢复错误：' + reason + '；回滚错误：' + rollbackErrors.join('；') +
          (trackedStageNames.length ? '；隔离暂存库：' + trackedStageNames.join('、') : ''));
      }

      let journalWarning = null;
      let cleanupWarnings = [];
      if (journalWriteAttempted && !journalWritten) {
        // A failed journal write/readback is an integrity signal. Do not retry
        // through the same storage and then delete stages; retain the original
        // journal/ownership evidence for an explicit later recovery attempt.
        cleanupWarnings = trackedStageNames.map(name =>
          name + '：初始恢复操作记录写入或读回未确认，隔离现场保留');
        journalWarning = '初始恢复操作记录写入/读回校验失败，未执行隔离库清理。';
      } else if (journalWritten || trackedStageOwnership.length || trackedStageNames.length) {
        try {
          // A successful rollback is itself a durable data phase. Persist that
          // state before deleting any stage, including failures before the first
          // journal write. Missing stages are filtered only after a successful
          // namespace enumeration; enumeration errors fail closed.
          const availableStageNames = await BackdropPhase0Quarantine.list();
          const presentOwnership = await retainPresentStageEntries(trackedStageOwnership, availableStageNames);
          const unownedPresentNames = [];
          for (const name of trackedStageNames) {
            if (presentOwnership.some(item => item.name === name)) continue;
            if (availableStageNames.includes(name) || await stageDatabaseExists(name)) {
              unownedPresentNames.push(name);
            }
          }
          if (unownedPresentNames.length) {
            fail('发现尚未建立内部归属的隔离库，保留现场：' + unownedPresentNames.join('、'));
          }
          trackedStageOwnership.splice(0, trackedStageOwnership.length, ...presentOwnership);
          trackedStageNames.splice(0, trackedStageNames.length, ...presentOwnership.map(item => item.name));
          await assignOwnershipFingerprints(trackedStageOwnership, operationId);
          if (!protectionData || !protection || !headerMeta) {
            fail('恢复前保护数据或归档身份无法确认，保留全部隔离现场。');
          }
          if (liveChanged) {
            await assertLiveMatchesStage(protectionData, storage, current.schema);
          }
          // If no live write began, preserve any external edit as-is. If a write
          // began, the rollback must first prove an exact return to protection.
          const rollbackSnapshot = await readCurrentEffects(storage);
          const baseJournal = journal || {
            version: 1,
            category: 'effects',
            operationId,
            targetBackupId: headerMeta.backupId,
            targetFileName: file.name,
            protectionBackupId: protection.backupId,
            protectionFileName: protection.fileName,
            protectionDescription: protection.description,
            startedAt: new Date().toISOString(),
            fingerprintAlgorithm: 'sha256:v1'
          };
          const cleanupJournal = {
            ...baseJournal,
            phase: 'applying',
            restoreCompleted: false,
            rollbackCompleted: liveChanged,
            restoreNotApplied: !liveChanged,
            dataFingerprintVersion: 2,
            dataFingerprint: await dataFingerprint(rollbackSnapshot, 2),
            stageDatabaseNames: trackedStageOwnership.map(item => item.name),
            stageOwnership: trackedStageOwnership.map(item => ({ ...item })),
            rollbackCompletedAt: new Date().toISOString(),
            lastError: reason
          };
          // Do not delete a single stage until this cleanup-only journal is durable.
          writeOwnedJournal(storage, cleanupJournal);
          const cleanupOutcome = await finishRestoredFlow(storage, cleanupJournal, {
            restored: false,
            rolledBack: liveChanged,
            restoreNotApplied: !liveChanged,
            cleanupOnly: true
          });
          cleanupWarnings = cleanupOutcome.cleanupWarnings || [];
          journalWarning = cleanupOutcome.journalWarning || null;
        } catch (cleanupError) {
          cleanupWarnings = trackedStageOwnership.map(item =>
            (item && item.name ? item.name + '：' : '') + '无法建立可续办的归属清理记录，未删除：' + messageOf(cleanupError));
          journalWarning = messageOf(cleanupError);
        }
      }
      refreshEffects(liveChanged && protectionData ? protectionData.effects : current.rows);
      throw new Error((liveChanged ? '特效恢复失败，当前数据已回滚；' : '特效恢复失败，当前数据未发生修改；') +
        '恢复前保护备份仍保留。原因：' + reason +
        (cleanupWarnings.length ? '；另有隔离暂存库未清理：' + cleanupWarnings.join('；') : '') +
        (journalWarning ? '；恢复操作记录提示：' + journalWarning : ''));
    }
  }

  globalThis.LocalBackupCenterEffectsRestore = Object.freeze({
    readEffectsArchive,
    restoreEffectsFrom,
    finishPendingCleanup
  });
})();
