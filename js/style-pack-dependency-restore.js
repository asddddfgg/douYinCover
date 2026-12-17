/* Restore dependency planner for style packs.
 * The planner never overwrites a live dependency. It reuses exact/semantic matches,
 * otherwise allocates a new identity and rewrites only the staged style-pack references.
 */
(() => {
  'use strict';

  const DEP_DB = '__local_backup_center_style_pack_dependencies__';
  const DEP_STORE = 'dependencies';
  const PACK_DB = 'douyin_style_packs_db';
  const PACK_STORE = 'packs';
  const BATCH_BYTES = 1024 * 1024;
  const MAX_RECORD_BYTES = 64 * 1024 * 1024;
  const DB = Object.freeze({
    effect: { name: 'douyin_effects_db', store: 'effects', keyPath: 'id' },
    backdrop: { name: 'douyin_backdrops_db', store: 'backdrops', keyPath: 'id', autoIncrement: true },
    cssBackdrop: { name: 'douyin_custom_backdrop_styles_db', store: 'styles', keyPath: 'id' },
    backgroundImage: { name: 'douyin_assets_db', store: 'assets', keyPath: 'id', indexes: [
      { name: 'type', keyPath: 'type' },
      { name: 'tags', keyPath: 'tags', multiEntry: true },
      { name: 'source', keyPath: 'source' }
    ] }
  });
  const fail = message => { throw new Error(message); };
  const keyOf = item => item.type + ':' + typeof item.id + ':' + String(item.id);
  const hashApi = () => {
    if (!globalThis.StylePackStreamingHash || typeof StylePackStreamingHash.hashRecord !== 'function') {
      fail('缺少流式哈希组件，无法安全规划依赖恢复。');
    }
    return StylePackStreamingHash.hashRecord;
  };
  const hashApiSync = () => {
    if (!globalThis.StylePackStreamingHash || typeof globalThis.StylePackStreamingHash.hashRecordSync !== 'function') {
      fail('缺少同步流式哈希组件，无法在同一数据库事务内安全核验回滚目标。');
    }
    return globalThis.StylePackStreamingHash.hashRecordSync;
  };

  function sourceDbName(stage, sourceName) {
    const item = stage && Array.isArray(stage.databases)
      ? stage.databases.find(db => db && db.sourceName === sourceName)
      : null;
    if (!item || typeof item.name !== 'string') fail('归档暂存库缺少来源数据库：' + sourceName);
    return item.name;
  }

  async function databaseExists(name) {
    if (!indexedDB || typeof indexedDB.databases !== 'function') fail('当前浏览器无法安全枚举数据库，拒绝规划依赖恢复。');
    const list = await indexedDB.databases();
    return Array.isArray(list) && list.some(item => item && item.name === name);
  }

  async function readRecord(databaseName, storeName, key) {
    if (!await databaseExists(databaseName)) return null;
    const db = await openExisting(databaseName);
    try {
      if (!db.objectStoreNames.contains(storeName)) fail('依赖数据库缺少对象仓库：' + databaseName + '/' + storeName);
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const request = tx.objectStore(storeName).get(key);
        request.onsuccess = () => resolve(request.result === undefined ? null : request.result);
        request.onerror = () => reject(request.error || new Error('读取依赖记录失败：' + databaseName));
        tx.onabort = () => reject(tx.error || new Error('读取依赖事务中止：' + databaseName));
      });
    } finally { db.close(); }
  }

  function openExisting(name) {
    return new Promise((resolve, reject) => {
      let upgrade = false;
      const request = indexedDB.open(name);
      request.onupgradeneeded = () => {
        upgrade = true;
        try { request.transaction.abort(); } catch (_) {}
      };
      request.onsuccess = () => {
        const db = request.result;
        if (upgrade) { db.close(); reject(new Error('只读打开时意外触发数据库升级：' + name)); return; }
        db.onversionchange = () => db.close();
        resolve(db);
      };
      request.onerror = () => reject(request.error || new Error('打开数据库失败：' + name));
      request.onblocked = () => reject(new Error('数据库被其他页面阻塞：' + name));
    });
  }

  async function readStagePayload(stage, key) {
    const name = sourceDbName(stage, DEP_DB);
    const row = await readRecord(name, DEP_STORE, key);
    if (!row || row.key !== key || !row.record || typeof row.record !== 'object') {
      fail('样式包依赖载荷缺失或格式无效：' + key);
    }
    return row.record;
  }

  function semanticRecord(type, record) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) fail('依赖记录结构无效：' + type);
    if (type === 'backdrop') {
      return { dataUrl: record.dataUrl, isMask: record.isMask };
    }
    if (type === 'cssBackdrop') {
      return {
        format: record.format, version: record.version,
        css: record.css, before: record.before || '', after: record.after || ''
      };
    }
    if (type === 'backgroundImage') {
      return { type: record.type, data: record.data };
    }
    const copy = { ...record };
    delete copy.id;
    delete copy.name;
    delete copy.createdAt;
    delete copy.updatedAt;
    delete copy.lastUsedAt;
    return copy;
  }

  async function scanLiveIndex(type) {
    const descriptor = DB[type];
    if (!descriptor) fail('不支持的依赖类型：' + type);
    const byId = new Map();
    const bySemanticHash = new Map();
    const builtinEffectIds = type === 'effect'
      ? new Set(globalThis.VisualRegistry && typeof VisualRegistry.getSnapshot === 'function'
        ? (VisualRegistry.getSnapshot().presets || []).filter(item => item && item.custom === false).map(item => item.id)
        : [])
      : null;
    if (type === 'effect' && (!globalThis.VisualRegistry || typeof VisualRegistry.getPreset !== 'function')) {
      fail('缺少特效注册表，无法安全判断自定义特效ID冲突。');
    }
    let maxNumericId = 0;
    if (!await databaseExists(descriptor.name)) return { byId, bySemanticHash, maxNumericId };
    let afterKey;
    while (true) {
      const batch = await BackdropPhase0CursorReader.readBatch({
        databaseName: descriptor.name,
        storeName: descriptor.store,
        afterKey,
        maxRecords: 16,
        maxBatchBytes: BATCH_BYTES,
        maxRecordBytes: MAX_RECORD_BYTES
      });
      if (!batch.rows.length && batch.hasMore) fail('依赖索引扫描游标无进展：' + type);
      for (const row of batch.rows) {
        const record = row.value;
        if (!record || typeof record !== 'object') fail('本地依赖记录结构无效：' + type);
        if (builtinEffectIds && builtinEffectIds.has(record.id)) continue;
        const id = record.id;
        const hidden = (type === 'backdrop' || type === 'cssBackdrop') && record.backupArchived === true;
        const typeMatches = type !== 'backgroundImage' || record.type === 'bgImage';
        const reusable = !hidden && typeMatches;
        const semanticHash = reusable ? await hashApi()(semanticRecord(type, record)) : null;
        // Every stored primary key remains occupied even when the record is hidden
        // or belongs to another AssetRegistry type. Only eligible live resources
        // participate in semantic reuse.
        byId.set(id, { semanticHash, reusable });
        if (reusable && !bySemanticHash.has(semanticHash)) bySemanticHash.set(semanticHash, id);
        // Hidden auto-increment backdrop IDs still advance the safe allocation bound.
        if (type === 'backdrop' && Number.isSafeInteger(id) && id > maxNumericId) maxNumericId = id;
      }
      afterKey = batch.nextAfterKey;
      if (!batch.hasMore) break;
    }
    return { byId, bySemanticHash, maxNumericId };
  }

  function newId(type, index) {
    const uuid = crypto.randomUUID().toLowerCase();
    if (type === 'effect') return 'effect-restore-' + uuid;
    if (type === 'cssBackdrop') return 'bcs-restore-' + uuid;
    if (type === 'backgroundImage') return 'bgImage-' + uuid;
    if (type === 'backdrop') return index.maxNumericId + 1;
    fail('无法为依赖分配安全的新ID：' + type);
  }

  async function createPlan(stage, manifest) {
    if (!globalThis.BackdropPhase0CursorReader ||
        !globalThis.StylePackDependencyClosure ||
        !globalThis.StylePackLocalDependencyResolver) {
      fail('依赖恢复规划组件未完整加载。');
    }
    if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.dependencies)) {
      fail('样式包依赖manifest无效。');
    }
    const indexes = {};
    const neededTypes = new Set(manifest.dependencies
      .filter(item => item && item.kind === 'custom' && DB[item.type])
      .map(item => item.type));
    for (const type of neededTypes) indexes[type] = await scanLiveIndex(type);

    const mappings = [];
    const writes = [];
    const mappingKeys = new Set();
    for (const item of manifest.dependencies) {
      if (item.kind === 'builtin') {
        const preset = globalThis.VisualRegistry && VisualRegistry.getPreset
          ? VisualRegistry.getPreset(item.id) : null;
        if (!preset || preset.custom !== false) fail('归档引用的内置特效当前不存在或身份已变化：' + String(item.id));
        continue;
      }
      if (item.kind === 'embedded') continue;
      if (item.kind !== 'custom' || !DB[item.type]) fail('不支持的自定义依赖类型：' + item.type);
      const payloadKey = keyOf(item);
      const archivedRecord = await readStagePayload(stage, payloadKey);
      if (String(archivedRecord.id) !== String(item.sourceId !== undefined ? item.sourceId : item.id)) {
        fail('归档依赖记录ID与manifest不一致：' + payloadKey);
      }
      const index = indexes[item.type];
      const semanticHash = await hashApi()(semanticRecord(item.type, archivedRecord));
      const archiveId = item.type === 'backgroundImage'
        ? (item.sourceId !== undefined ? item.sourceId : item.id)
        : item.id;
      const existing = index.byId.get(archiveId);
      let targetId = archiveId;
      let reused = false;

      if (existing && existing.reusable === true && existing.semanticHash === semanticHash) {
        reused = true;
      } else {
        const equivalentId = index.bySemanticHash.get(semanticHash);
        if (equivalentId !== undefined) {
          targetId = equivalentId;
          reused = true;
        } else if (existing) {
          targetId = newId(item.type, index);
        } else if (item.type === 'effect' && globalThis.VisualRegistry && VisualRegistry.getPreset) {
          const preset = VisualRegistry.getPreset(archiveId);
          if (preset && preset.custom === false) targetId = newId(item.type, index);
        }
      }

      if (item.type === 'backgroundImage') {
        // Normalize legacy numeric references to the stable AssetRegistry ID.
        targetId = String(targetId);
      }
      const fromId = item.id;
      const toId = targetId;
      const mapKey = item.type + ':' + typeof fromId + ':' + String(fromId);
      if (mappingKeys.has(mapKey)) fail('样式包依赖出现重复映射身份：' + mapKey);
      mappingKeys.add(mapKey);
      mappings.push({
        type: item.type, fromId, toId, paths: item.paths.slice().sort(),
        reused,
        expectedSemanticHash: reused ? semanticHash : null
      });

      if (!reused) {
        const targetRecord = { ...archivedRecord, id: targetId };
        writes.push({
          type: item.type,
          id: targetId,
          payloadKey,
          expectedHash: await hashApi()(targetRecord)
        });
        index.byId.set(targetId, {
          fullHash: await hashApi()(targetRecord),
          semanticHash
        });
        index.bySemanticHash.set(semanticHash, targetId);
        if (item.type === 'backdrop' && Number.isSafeInteger(targetId) && targetId > index.maxNumericId) {
          index.maxNumericId = targetId;
        }
      }
    }

    return Object.freeze({
      version: 1,
      mappings: Object.freeze(mappings),
      writes: Object.freeze(writes),
      dependencyCount: manifest.dependencies.length
    });
  }

  function setPathValue(root, path, value) {
    if (typeof path !== 'string' || !path) fail('样式包依赖引用路径无效。');
    const tokens = [];
    let i = 0;
    while (i < path.length) {
      if (path[i] === '.') { i++; continue; }
      if (path[i] === '[') {
        const end = path.indexOf(']', i + 1);
        if (end < 0 || !/^\d+$/.test(path.slice(i + 1, end))) fail('样式包依赖数组路径无效。');
        tokens.push(Number(path.slice(i + 1, end)));
        i = end + 1;
        continue;
      }
      const start = i;
      while (i < path.length && path[i] !== '.' && path[i] !== '[' && path[i] !== ']') i++;
      if (start === i) fail('样式包依赖属性路径无效。');
      tokens.push(path.slice(start, i));
    }
    if (!tokens.length) fail('样式包依赖路径为空。');
    let target = root;
    for (let n = 0; n < tokens.length - 1; n++) {
      target = target && target[tokens[n]];
      if (target === null || target === undefined) fail('样式包依赖路径不存在：' + path);
    }
    const last = tokens[tokens.length - 1];
    if (!target || !Object.prototype.hasOwnProperty.call(target, last)) fail('样式包依赖目标字段不存在：' + path);
    target[last] = value;
  }

  async function rewriteStagePacks(stage, plan) {
    const stageName = sourceDbName(stage, PACK_DB);
    const mappings = plan.mappings.filter(item => item.toId !== item.fromId);
    if (!mappings.length) return 0;
    let afterKey;
    let packIndex = 0;
    let changed = 0;
    while (true) {
      const batch = await BackdropPhase0CursorReader.readBatch({
        databaseName: stageName,
        storeName: PACK_STORE,
        afterKey,
        maxRecords: 16,
        maxBatchBytes: BATCH_BYTES,
        maxRecordBytes: MAX_RECORD_BYTES
      });
      if (!batch.rows.length && batch.hasMore) fail('样式包引用改写游标无进展。');
      const updates = [];
      for (const row of batch.rows) {
        const pack = structuredClone(row.value);
        const prefix = 'packs[' + packIndex + '].';
        let modified = false;
        for (const mapping of mappings) {
          for (const path of mapping.paths) {
            if (!path.startsWith(prefix)) continue;
            setPathValue(pack, path.slice(prefix.length), mapping.toId);
            modified = true;
          }
        }
        if (modified) updates.push(pack);
        if (modified) changed++;
        packIndex++;
      }
      if (updates.length) await putStagePacks(stageName, updates);
      afterKey = batch.nextAfterKey;
      if (!batch.hasMore) break;
    }
    return changed;
  }

  async function putStagePacks(databaseName, packs) {
    const db = await openExisting(databaseName);
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(PACK_STORE, 'readwrite');
        const store = tx.objectStore(PACK_STORE);
        packs.forEach(pack => store.put(pack));
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('暂存样式包引用写入失败。'));
        tx.onabort = () => reject(tx.error || new Error('暂存样式包引用写入中止。'));
      });
    } finally { db.close(); }
  }

  async function openWritable(descriptor) {
    const exists = await databaseExists(descriptor.name);
    return new Promise((resolve, reject) => {
      const request = exists
        ? indexedDB.open(descriptor.name)
        : indexedDB.open(descriptor.name, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (db.objectStoreNames.contains(descriptor.store)) return;
        const store = db.createObjectStore(descriptor.store, {
          keyPath: descriptor.keyPath,
          autoIncrement: descriptor.autoIncrement === true
        });
        (descriptor.indexes || []).forEach(index => {
          store.createIndex(index.name, index.keyPath, {
            unique: false, multiEntry: index.multiEntry === true
          });
        });
      };
      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(descriptor.store)) {
          db.close(); reject(new Error('目标依赖数据库缺少对象仓库：' + descriptor.name)); return;
        }
        const schemaTx = db.transaction(descriptor.store, 'readonly');
        const store = schemaTx.objectStore(descriptor.store);
        if (store.keyPath !== descriptor.keyPath ||
            store.autoIncrement !== (descriptor.autoIncrement === true)) {
          db.close();
          reject(new Error('目标依赖数据库主键结构与恢复协议不一致：' + descriptor.name + '/' + descriptor.store));
          return;
        }
        for (const expected of descriptor.indexes || []) {
          if (!store.indexNames.contains(expected.name)) {
            db.close();
            reject(new Error('目标依赖数据库缺少必需索引：' + descriptor.name + '/' + descriptor.store + '/' + expected.name));
            return;
          }
          const actual = store.index(expected.name);
          if (actual.keyPath !== expected.keyPath ||
              actual.unique !== (expected.unique === true) ||
              actual.multiEntry !== (expected.multiEntry === true)) {
            db.close();
            reject(new Error('目标依赖数据库索引结构与恢复协议不一致：' + descriptor.name + '/' + descriptor.store + '/' + expected.name));
            return;
          }
        }
        resolve(db);
      };
      request.onerror = () => reject(request.error || new Error('打开目标依赖数据库失败：' + descriptor.name));
      request.onblocked = () => reject(new Error('目标依赖数据库被其他页面阻塞：' + descriptor.name));
    });
  }

  async function assertPlanStillValid(plan) {
    for (const mapping of plan.mappings) {
      const descriptor = DB[mapping.type];
      if (!descriptor) continue;
      const current = await readRecord(descriptor.name, descriptor.store, mapping.toId);
      if (mapping.reused) {
        if (!current || await hashApi()(semanticRecord(mapping.type, current)) !== mapping.expectedSemanticHash) {
          fail('依赖在恢复预检后发生变化，已停止写入：' + mapping.type + '/' + String(mapping.toId));
        }
      } else if (current) {
        fail('依赖新ID在恢复预检后被占用，已停止写入：' + mapping.type + '/' + String(mapping.toId));
      }
    }
    return true;
  }

  async function applyPlan(stage, plan, options = {}) {
    const written = [];
    const onWriteState = typeof options.onWriteState === 'function' ? options.onWriteState : null;
    for (const item of plan.writes) {
      const record = await readStagePayload(stage, item.payloadKey);
      const targetRecord = { ...record, id: item.id };
      if (await hashApi()(targetRecord) !== item.expectedHash) fail('依赖载荷在计划与写入之间发生变化：' + item.payloadKey);
      const descriptor = DB[item.type];
      const db = await openWritable(descriptor);
      let transactionCommitted = false;
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction(descriptor.store, 'readwrite');
          tx.objectStore(descriptor.store).add(targetRecord);
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error || new Error('写入依赖失败：' + item.type + '/' + String(item.id)));
          tx.onabort = () => reject(tx.error || new Error('依赖写入事务中止：' + item.type + '/' + String(item.id)));
        });
        transactionCommitted = true;
      } catch (error) {
        // The add transaction did not commit. Persist this fact before proceeding to rollback.
        if (onWriteState) await onWriteState(item, 'not-written');
        throw error;
      } finally { db.close(); }
      if (transactionCommitted && onWriteState) {
        // A crash before this acknowledgement leaves the journal in "pending" state.
        // Recovery must then preserve any matching live record rather than guess ownership.
        await onWriteState(item, 'committed');
      }
      const verify = await readRecord(descriptor.name, descriptor.store, item.id);
      if (!verify || await hashApi()(verify) !== item.expectedHash) fail('依赖写入后回读校验失败：' + item.type + '/' + String(item.id));
      written.push({ type: item.type, id: item.id, expectedHash: item.expectedHash });
    }
    await refreshCaches();
    return written;
  }

  async function verifyAppliedPlan(plan) {
    for (const mapping of plan.mappings) {
      const descriptor = DB[mapping.type];
      if (!descriptor || !mapping.reused) continue;
      const current = await readRecord(descriptor.name, descriptor.store, mapping.toId);
      if (!current || await hashApi()(semanticRecord(mapping.type, current)) !== mapping.expectedSemanticHash) {
        fail('恢复期间被复用的依赖发生变化：' + mapping.type + '/' + String(mapping.toId));
      }
    }
    for (const item of plan.writes) {
      const descriptor = DB[item.type];
      const current = await readRecord(descriptor.name, descriptor.store, item.id);
      if (!current || await hashApi()(current) !== item.expectedHash) {
        fail('恢复期间新增的依赖发生变化：' + item.type + '/' + String(item.id));
      }
    }
    return true;
  }

  async function rollbackWrites(writes, options = {}) {
    const failures = [];
    const preserved = [];
    const preserveAll = options.preserveAll === true;
    const items = Array.isArray(writes) ? writes.slice().reverse() : [];
    const needsDigest = !preserveAll && items.some(item => item && item.state === 'committed');
    const digest = needsDigest ? hashApiSync() : null;
    for (const item of items) {
      const descriptor = DB[item.type];
      if (!descriptor) { failures.push('未知依赖类型：' + item.type); continue; }
      if (item.state === 'not-written') continue;
      try {
        if (preserveAll || item.state !== 'committed') {
          // No write is permitted for crash-recovery or ambiguous entries. Use a
          // read-only lookup so recovery never creates an empty dependency database.
          const current = await readRecord(descriptor.name, descriptor.store, item.id);
          if (current) preserved.push(item.type + '/' + String(item.id));
          continue;
        }
        let db;
        try {
          db = await openWritable(descriptor);
          await new Promise((resolve, reject) => {
            const tx = db.transaction(descriptor.store, 'readwrite');
            const store = tx.objectStore(descriptor.store);
            const request = store.get(item.id);
            request.onsuccess = () => {
              const current = request.result;
              if (!current) return;
              try {
                // Hash and conditional delete run inside the same readwrite transaction.
                // No other tab can replace this primary key between the check and delete.
                if (digest(current) !== item.expectedHash) {
                  failures.push('依赖内容已变化，拒绝自动删除：' + item.type + '/' + String(item.id));
                  return;
                }
                store.delete(item.id);
              } catch (error) {
                failures.push(item.type + '/' + String(item.id) + '：' + error.message);
              }
            };
            request.onerror = () => reject(request.error || new Error('读取回滚目标依赖失败。'));
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error || new Error('依赖补偿回滚事务失败。'));
            tx.onabort = () => reject(tx.error || new Error('依赖补偿回滚事务中止。'));
          });
        } finally {
          if (db) db.close();
        }
      } catch (error) {
        failures.push(item.type + '/' + String(item.id) + '：' + error.message);
      }
    }
    let cacheWarning = null;
    try { await refreshCaches(); }
    catch (error) { cacheWarning = error && error.message ? error.message : String(error); }
    if (failures.length) {
      fail('新增依赖补偿回滚未完成：' + failures.join('；') +
        (cacheWarning ? '；资源缓存刷新也未完成：' + cacheWarning : ''));
    }
    return Object.freeze({ rolledBack: true, cacheWarning, preserved: Object.freeze(preserved) });
  }

  async function refreshCaches() {
    try {
      if (globalThis.EffectsDB && typeof globalThis.EffectsDB.getAllEffects === 'function') {
        globalThis.__effectsCustomListCache = await globalThis.EffectsDB.getAllEffects();
        if (typeof globalThis.renderEffectsGrid === 'function') globalThis.renderEffectsGrid();
      }
      if (typeof globalThis.refreshCustomBackdropCache === 'function') await refreshCustomBackdropCache();
      if (globalThis.CustomBackdropWorkshop && typeof CustomBackdropWorkshop.load === 'function') {
        await CustomBackdropWorkshop.load();
        if (typeof CustomBackdropWorkshop.renderCards === 'function') CustomBackdropWorkshop.renderCards();
      }
      if (globalThis.AssetRegistry && typeof AssetRegistry.refresh === 'function') await AssetRegistry.refresh();
    } catch (error) {
      fail('依赖已写入，但应用内存缓存刷新失败：' + error.message);
    }
  }

  globalThis.StylePackDependencyRestore = Object.freeze({
    createPlan,
    assertPlanStillValid,
    rewriteStagePacks,
    applyPlan,
    verifyAppliedPlan,
    rollbackWrites,
    refreshCaches
  });
})();