/* Local Backup Center — selective effects restore with pre-restore protection. */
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

  const fail = message => { throw new Error(message); };
  const stable = value => JSON.stringify(value);
  const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

  function assertDependencies() {
    if (!globalThis.BackdropPhase0ArchiveFrames ||
        !globalThis.BackdropPhase0RecordCodec ||
        !globalThis.BackdropPhase0CursorReader ||
        !globalThis.LocalBackupCenterCore) {
      fail('本地备份中心恢复组件未完整加载。');
    }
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
        fail('归档中的特效状态字段无效：' + field);
      }
    }
    return value;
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
      const meta = value && value.categoryBackup;
      if (!meta || meta.version !== 1 || meta.category !== 'effects' ||
          typeof meta.backupId !== 'string' || typeof meta.createdAt !== 'string' ||
          typeof meta.description !== 'string' || meta.description.length > 500 ||
          !Array.isArray(meta.settingsKeys) || stable(meta.settingsKeys) !== stable(SETTINGS_KEYS)) {
        fail('归档不是受支持的特效分类备份，拒绝恢复。');
      }
      const names = value.databases.map(database => database.name);
      if (names.some(name => name !== DB_NAME && name !== SETTINGS_DB) ||
          new Set(names).size !== names.length) {
        fail('特效备份Header包含未授权数据库。');
      }
      const settingsDb = value.databases.find(database => database.name === SETTINGS_DB);
      if (!settingsDb || settingsDb.stores.length !== 1 ||
          settingsDb.stores[0].name !== SETTINGS_STORE || settingsDb.stores[0].keyPath !== 'key' ||
          settingsDb.stores[0].autoIncrement !== false) {
        fail('特效备份设置仓库结构不符合契约。');
      }
      const effectsDb = value.databases.find(database => database.name === DB_NAME);
      if (effectsDb && (effectsDb.stores.length !== 1 || effectsDb.stores[0].name !== STORE_NAME ||
          effectsDb.stores[0].keyPath !== 'id' || effectsDb.stores[0].autoIncrement !== false)) {
        fail('特效备份数据仓库结构不符合契约。');
      }
      });
    } finally {
      try { await reader.cancel(); } catch (_) {}
    }

    if (result.headerIntegrity !== 'sha256') fail('特效备份Header缺少完整性锚定。');
    if (!header || settings.size !== SETTINGS_KEYS.length) fail('特效备份缺少完整设置清单。');
    const expectedEffects = header.databases.find(database => database.name === DB_NAME)
      ?.stores.find(store => store.name === STORE_NAME)?.count ?? 0;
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

  async function readCurrentEffects(storage) {
    const names = new Set((await indexedDB.databases()).map(item => item.name));
    const rows = [];
    let schema = null;
    if (names.has(DB_NAME)) {
      schema = await BackdropPhase0CursorReader.inspectStore(DB_NAME, STORE_NAME);
      let afterKey;
      while (true) {
        const batch = await BackdropPhase0CursorReader.readBatch({
          databaseName: DB_NAME,
          storeName: STORE_NAME,
          afterKey,
          maxRecords: 256,
          maxBatchBytes: CHUNK_BYTES,
          maxRecordBytes: MAX_RECORD_BYTES
        });
        rows.push(...batch.rows.map(row => row.value));
        if (rows.length > MAX_RECORDS) fail('当前特效库超过恢复安全上限。');
        if (!batch.hasMore) break;
        if (!batch.rows.length) fail('当前特效库读取无进展，已停止恢复。');
        afterKey = batch.nextAfterKey;
      }
      if (rows.length !== schema.count) fail('当前特效库盘点数量不一致。');
    }
    const settings = SETTINGS_KEYS.map(key => {
      const value = storage.getItem(key);
      return { key, present: value !== null, value };
    }).sort((a, b) => a.key < b.key ? -1 : (a.key > b.key ? 1 : 0));
    return { rows, settings, schema, databasePresent: names.has(DB_NAME) };
  }

  function normalizeRows(rows) {
    return rows.slice().sort((a, b) => a.id < b.id ? -1 : (a.id > b.id ? 1 : 0));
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
      // Keep current-only definitions available to existing projects, but hide
      // them from the active library instead of deleting referenced resources.
      mergedRows.push({ ...structuredClone(effect), hidden: true });
    }

    const backupSettings = new Map(archive.settings.map(item => [item.key, item]));
    const currentSettings = new Map(current.settings.map(item => [item.key, item]));
    const nextSettings = new Map();
    for (const key of SETTINGS_KEYS) {
      const item = backupSettings.get(key);
      nextSettings.set(key, { ...item });
    }

    const stateKey = 'douyin_effects_states_v3';
    const backupState = backupSettings.get(stateKey);
    const backupStateObject = parseStateObject(backupState && backupState.present ? backupState.value : null);
    const currentState = currentSettings.get(stateKey);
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
      nextSettings.set(stateKey, {
        key: stateKey,
        present: true,
        value: JSON.stringify(mergedState)
      });
    }

    const builtInIds = new Set(
      typeof globalThis.getAllEffectsMaster === 'function'
        ? globalThis.getAllEffectsMaster().filter(effect => effect && !effect.isCustom).map(effect => effect.id)
        : []
    );
    const validOrderIds = new Set([...targetIds, ...builtInIds]);
    const orderKeys = [
      'douyin_effects_pinned_order_text',
      'douyin_effects_pinned_order_whole',
      'douyin_effects_normal_order_text',
      'douyin_effects_normal_order_whole',
      'douyin_effects_pinned_order'
    ];
    for (const key of orderKeys) {
      const item = nextSettings.get(key);
      if (!item || !item.present) continue;
      try {
        const order = JSON.parse(item.value);
        if (Array.isArray(order)) {
          item.value = JSON.stringify(order.filter(id => validOrderIds.has(id)));
        }
      } catch (_) {
        // Preserve malformed historical settings exactly; app-level readers already fail closed.
      }
    }

    return {
      mergedRows: normalizeRows(mergedRows),
      currentOnlyCount: currentOnly.length,
      nextSettings: SETTINGS_KEYS.map(key => nextSettings.get(key)).sort((a, b) => a.key < b.key ? -1 : (a.key > b.key ? 1 : 0))
    };
  }

  function openEffectsDbForWrite() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME);
      request.onupgradeneeded = () => {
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
        resolve(db);
      };
      request.onerror = () => reject(request.error || new Error('无法打开特效数据库。'));
      request.onblocked = () => reject(new Error('特效数据库被其他页面阻塞，未执行恢复。'));
    });
  }

  async function deleteEffectsDatabase() {
    await new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase(DB_NAME);
      request.onsuccess = resolve;
      request.onerror = () => reject(request.error || new Error('回滚时无法删除新建的特效数据库。'));
      request.onblocked = () => reject(new Error('回滚时特效数据库被其他页面阻塞。'));
    });
  }

  async function writeEffectsRows(rows) {
    const db = await openEffectsDbForWrite();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        store.clear();
        for (const row of rows) store.put(row);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('写入特效库失败。'));
        tx.onabort = () => reject(tx.error || new Error('特效库写入事务中止。'));
      });
    } finally {
      db.close();
    }
  }

  function applySettings(storage, settings) {
    for (const item of settings) {
      if (item.present) storage.setItem(item.key, item.value);
      else storage.removeItem(item.key);
    }
  }

  function refreshEffects(rows) {
    try {
      globalThis.__effectsCustomListCache = rows.map(row => structuredClone(row));
      if (typeof globalThis.renderEffectsGrid === 'function') globalThis.renderEffectsGrid();
      if (typeof globalThis.renderHiddenBinList === 'function') globalThis.renderHiddenBinList();
    } catch (_) {}
  }

  async function restoreEffectsFrom(file, options = {}) {
    assertDependencies();
    const storage = options.storage || localStorage;
    if (typeof options.createProtection !== 'function') {
      fail('恢复前必须先创建并验证当前特效保护备份。');
    }

    const archive = await readEffectsArchive(file);
    if (options.expectedBackupId && archive.header.categoryBackup.backupId !== options.expectedBackupId) {
      fail('所选历史记录与备份文件ID不一致，拒绝恢复。');
    }
    if (options.expectedDescription !== undefined && archive.header.categoryBackup.description !== options.expectedDescription) {
      fail('所选历史记录说明与备份文件不一致，拒绝恢复。');
    }
    const current = await readCurrentEffects(storage);
    const currentRowsBefore = normalizeRows(current.rows);
    const currentSettingsBefore = current.settings.map(item => ({ ...item }));

    const protection = await options.createProtection({
      description: '恢复前保护点 · 特效',
      currentRecordCount: currentRowsBefore.length
    });
    if (!protection || protection.verified !== true || protection.category !== 'effects') {
      fail('恢复前保护备份未通过验证，已取消恢复。');
    }

    const latest = await readCurrentEffects(storage);
    if (stable(normalizeRows(latest.rows)) !== stable(currentRowsBefore) ||
        stable(latest.settings) !== stable(currentSettingsBefore) ||
        stable(latest.schema) !== stable(current.schema) ||
        latest.databasePresent !== current.databasePresent) {
      fail('创建保护备份期间特效数据发生变化，已取消恢复。');
    }

    const plan = makeRestorePlan(archive, current);
    let databaseWritten = false;
    let settingsStarted = false;
    try {
      if (current.databasePresent || archive.effects.length > 0) {
        await writeEffectsRows(plan.mergedRows);
        databaseWritten = true;
      }
      settingsStarted = true;
      applySettings(storage, plan.nextSettings);

      const readback = await readCurrentEffects(storage);
      if (stable(normalizeRows(readback.rows)) !== stable(plan.mergedRows) ||
          stable(readback.settings) !== stable(plan.nextSettings)) {
        fail('特效恢复后的逐项回读与目标版本不一致。');
      }

      refreshEffects(plan.mergedRows);
      return Object.freeze({
        restored: true,
        category: 'effects',
        restoredEffectCount: archive.effects.length,
        retainedHiddenEffectCount: plan.currentOnlyCount,
        protection,
        backupId: archive.header.categoryBackup.backupId,
        description: archive.header.categoryBackup.description
      });
    } catch (error) {
      const rollbackErrors = [];
      if (databaseWritten) {
        try {
          if (current.databasePresent) await writeEffectsRows(currentRowsBefore);
          else await deleteEffectsDatabase();
        } catch (rollbackError) { rollbackErrors.push('特效库回滚失败：' + rollbackError.message); }
      }
      if (settingsStarted) {
        try { applySettings(storage, currentSettingsBefore); }
        catch (rollbackError) { rollbackErrors.push('特效设置回滚失败：' + rollbackError.message); }
      }
      if (!rollbackErrors.length) {
        refreshEffects(currentRowsBefore);
        throw new Error('特效恢复失败，当前数据已回滚；恢复前保护备份仍保留。原因：' + error.message);
      }
      throw new Error('特效恢复失败，且自动回滚未能全部完成。请保留恢复前保护备份，不要继续编辑。' +
        rollbackErrors.join('；') + '；原始原因：' + error.message);
    }
  }

  globalThis.LocalBackupCenterEffectsRestore = Object.freeze({
    readEffectsArchive,
    restoreEffectsFrom
  });
})();
