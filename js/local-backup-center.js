/* Local Backup Center — first category: custom effects only.
 * Uses phase-zero streaming codec/framing. Never reads or writes unrelated stores.
 */
(() => {
  'use strict';

  const DB_NAME = 'douyin_effects_db';
  const STORE_NAME = 'effects';
  const SETTINGS_DB = '__local_backup_center_settings__';
  const SETTINGS_STORE = 'settings';
  const CHUNK_BYTES = 1024 * 1024;
  const MAX_RECORD_BYTES = 16 * 1024 * 1024;
  const EFFECT_SETTING_KEYS = Object.freeze([
    'douyin_effects_states_v3',
    'douyin_effects_pinned_order_text',
    'douyin_effects_pinned_order_whole',
    'douyin_effects_normal_order_text',
    'douyin_effects_normal_order_whole',
    'douyin_effects_category_overrides',
    'douyin_effect_no_stroke',
    'douyin_effects_pinned_order',
    'douyin_custom_effects_v3'
  ]);

  const fail = message => { throw new Error(message); };
  const stable = value => JSON.stringify(value);

  function assertDependencies() {
    const required = [
      ['BackdropPhase0ArchiveFrames', globalThis.BackdropPhase0ArchiveFrames],
      ['BackdropPhase0ChunkBuilder', globalThis.BackdropPhase0ChunkBuilder],
      ['BackdropPhase0CursorReader', globalThis.BackdropPhase0CursorReader],
      ['BackdropPhase0RecordCodec', globalThis.BackdropPhase0RecordCodec]
    ];
    for (const [name, value] of required) if (!value) fail('本地备份中心缺少安全组件：' + name);
    if (typeof indexedDB.databases !== 'function') fail('当前浏览器无法完整枚举本地数据库，已停止备份。');
  }

  async function existingDatabaseNames() {
    const list = await indexedDB.databases();
    return new Set((list || []).filter(item => item && typeof item.name === 'string').map(item => item.name));
  }

  async function inspectDatabaseStores(databaseName) {
    const names = await existingDatabaseNames();
    if (!names.has(databaseName)) return null;
    return new Promise((resolve, reject) => {
      let upgrade = false;
      const request = indexedDB.open(databaseName);
      request.onupgradeneeded = () => {
        upgrade = true;
        try { request.transaction.abort(); } catch (_) {}
      };
      request.onsuccess = () => {
        const db = request.result;
        if (upgrade) { db.close(); reject(new Error('只读检查数据库结构时意外触发升级：' + databaseName)); return; }
        const stores = Array.from(db.objectStoreNames).sort();
        db.close();
        resolve(stores);
      };
      request.onerror = () => reject(request.error || new Error('检查数据库对象仓库失败：' + databaseName));
      request.onblocked = () => reject(new Error('检查数据库结构时被其他页面阻塞：' + databaseName));
    });
  }

  function readEffectSettings(storage) {
    return EFFECT_SETTING_KEYS.map(key => {
      const value = storage.getItem(key);
      return { key, present: value !== null, value };
    }).sort((a, b) => a.key < b.key ? -1 : (a.key > b.key ? 1 : 0));
  }

  function settingsDatabaseSpec() {
    return {
      name: SETTINGS_DB,
      version: 1,
      stores: [{
        name: SETTINGS_STORE,
        count: EFFECT_SETTING_KEYS.length,
        keyPath: 'key',
        autoIncrement: false,
        indexes: []
      }]
    };
  }

  function sourceDatabaseSpec(schema) {
    return {
      name: schema.databaseName,
      version: schema.databaseVersion,
      stores: [{
        name: schema.storeName,
        count: schema.count,
        keyPath: schema.keyPath,
        autoIncrement: schema.autoIncrement,
        indexes: schema.indexes
      }]
    };
  }

  async function writeRows(builder, writer, rows, onProgress, total) {
    for (const row of rows) {
      const encoded = await BackdropPhase0RecordCodec.encodeRecord(row.value, row.key, {
        maxRecordBytes: MAX_RECORD_BYTES
      });
      const chunks = await builder.push(row.key, encoded);
      for (const chunk of chunks) await writer.writeChunk(chunk);
      total.records++;
      if (onProgress) onProgress({ category: 'effects', records: total.records, expected: total.expected });
    }
  }

  async function exportEffectsTo(writable, options = {}) {
    assertDependencies();
    if (!writable || typeof writable.write !== 'function' ||
        typeof writable.close !== 'function' || typeof writable.abort !== 'function') {
      throw new TypeError('需要支持write/close/abort的本机文件写入流。');
    }

    const storage = options.storage || localStorage;
    const description = String(options.description || '').trim().slice(0, 500);
    const createdAt = new Date().toISOString();
    const backupId = crypto.randomUUID();
    const names = await existingDatabaseNames();
    const hasEffectsDb = names.has(DB_NAME);
    let schema = null;
    if (hasEffectsDb) {
      schema = await BackdropPhase0CursorReader.inspectStore(DB_NAME, STORE_NAME);
      if (schema.databaseName !== DB_NAME || schema.storeName !== STORE_NAME) {
        fail('特效数据库结构与预期不一致，已停止备份。');
      }
    }

    const settingsAtStart = readEffectSettings(storage);
    const databases = [];
    if (schema) databases.push(sourceDatabaseSpec(schema));
    databases.push(settingsDatabaseSpec());

    const header = {
      format: 'douyin-backdrop-archive',
      formatVersion: 2,
      encodingVersion: 1,
      exporterVersion: 'local-backup-center-1',
      createdAt,
      consistency: 'operational-freeze-non-atomic-cross-database',
      limits: {
        chunkTargetBytes: CHUNK_BYTES,
        maxRecordBytes: MAX_RECORD_BYTES,
        oversizeSingleRecord: true
      },
      databases,
      categoryBackup: {
        version: 1,
        category: 'effects',
        backupId,
        createdAt,
        description,
        isProtection: Boolean(options.isProtection),
        settingsKeys: EFFECT_SETTING_KEYS.slice(),
        includesBuiltInDefinitions: false
      }
    };

    const writer = BackdropPhase0ArchiveFrames.createWriter(writable, header);
    const total = {
      records: 0,
      expected: (schema ? schema.count : 0) + EFFECT_SETTING_KEYS.length
    };
    const endCounts = [];
    try {
      await writer.start();

      if (schema) {
        let afterKey;
        let actual = 0;
        const builder = BackdropPhase0ChunkBuilder.create({
          databaseName: DB_NAME,
          storeName: STORE_NAME,
          maxChunkBytes: CHUNK_BYTES,
          maxRecordBytes: MAX_RECORD_BYTES,
          firstSequence: writer.getState().sequence,
          previousChain: writer.getState().finalChain
        });
        while (true) {
          const batch = await BackdropPhase0CursorReader.readBatch({
            databaseName: DB_NAME,
            storeName: STORE_NAME,
            afterKey,
            maxRecords: 256,
            maxBatchBytes: CHUNK_BYTES,
            maxRecordBytes: MAX_RECORD_BYTES
          });
          if (!batch.rows.length && batch.hasMore) fail('特效备份游标批次无进展，已停止。');
          await writeRows(builder, writer, batch.rows, options.onProgress, total);
          actual += batch.rows.length;
          afterKey = batch.nextAfterKey;
          if (!batch.hasMore) break;
        }
        const finalChunk = await builder.finish();
        if (finalChunk) await writer.writeChunk(finalChunk);
        if (actual !== schema.count) fail('特效记录数在备份期间发生变化，拒绝完成备份。');
        const ended = await BackdropPhase0CursorReader.inspectStore(DB_NAME, STORE_NAME);
        if (ended.count !== schema.count ||
            ended.databaseVersion !== schema.databaseVersion ||
            stable(ended.keyPath) !== stable(schema.keyPath) ||
            ended.autoIncrement !== schema.autoIncrement ||
            stable(ended.indexes) !== stable(schema.indexes)) {
          fail('特效数据库结构或记录数在备份期间发生变化，拒绝完成备份。');
        }
        endCounts.push({ databaseName: DB_NAME, storeName: STORE_NAME, count: actual });
      }

      const settingsBuilder = BackdropPhase0ChunkBuilder.create({
        databaseName: SETTINGS_DB,
        storeName: SETTINGS_STORE,
        maxChunkBytes: CHUNK_BYTES,
        maxRecordBytes: MAX_RECORD_BYTES,
        firstSequence: writer.getState().sequence,
        previousChain: writer.getState().finalChain
      });
      for (const setting of settingsAtStart) {
        const encoded = await BackdropPhase0RecordCodec.encodeRecord(setting, setting.key, {
          maxRecordBytes: MAX_RECORD_BYTES
        });
        const chunks = await settingsBuilder.push(setting.key, encoded);
        for (const chunk of chunks) await writer.writeChunk(chunk);
        total.records++;
      }
      const settingsChunk = await settingsBuilder.finish();
      if (settingsChunk) await writer.writeChunk(settingsChunk);
      endCounts.push({
        databaseName: SETTINGS_DB,
        storeName: SETTINGS_STORE,
        count: settingsAtStart.length
      });

      const settingsAtEnd = readEffectSettings(storage);
      if (stable(settingsAtEnd) !== stable(settingsAtStart)) {
        fail('特效设置在备份期间发生变化，拒绝完成备份。');
      }
      const namesAtEnd = await existingDatabaseNames();
      if (namesAtEnd.has(DB_NAME) !== hasEffectsDb) {
        fail('特效数据库在备份期间被创建或删除，拒绝完成备份。');
      }
      if (total.records !== total.expected) fail('特效备份记录总数与盘点值不一致。');

      const state = writer.getState();
      const result = await writer.finish({
        complete: true,
        chunkCount: state.chunkCount,
        totalRecords: state.totalRecords,
        finalChain: state.finalChain,
        endCounts
      });
      return Object.freeze({
        written: true,
        category: 'effects',
        backupId,
        createdAt,
        description,
        recordCount: result.totalRecords,
        chunkCount: result.chunkCount,
        header
      });
    } catch (error) {
      try { await writer.abort(error); } catch (_) {}
      throw error;
    }
  }


  const BACKDROP_DB = 'douyin_backdrops_db';
  const BACKDROP_STORE = 'backdrops';
  const BACKDROP_STYLE_DB = 'douyin_custom_backdrop_styles_db';
  const BACKDROP_STYLE_STORE = 'styles';
  const BACKDROP_SETTINGS_DB = '__local_backup_center_backdrop_settings__';
  const BACKDROP_SETTINGS_STORE = 'settings';
  const BACKDROP_SETTINGS_KEYS = Object.freeze(['douyin_backdrop_asset_map']);
  const STYLE_PACK_DB = 'douyin_style_packs_db';
  const STYLE_PACK_STORE = 'packs';
  const STYLE_PACK_SETTINGS_DB = '__local_backup_center_style_pack_settings__';
  const STYLE_PACK_SETTINGS_STORE = 'settings';
  const STYLE_PACK_DEPENDENCY_DB = '__local_backup_center_style_pack_dependencies__';
  const STYLE_PACK_DEPENDENCY_MANIFEST_STORE = 'manifest';
  const STYLE_PACK_DEPENDENCY_RECORDS_STORE = 'dependencies';
  const STYLE_PACK_SETTINGS_KEYS = Object.freeze([
    'douyin_style_pack_categories_v1',
    'douyin_style_pack_evolve_settings_v1',
    'douyin_style_pack_policy_baseline_v1'
  ]);
  const SEGMENTED_RECORD_BYTES = 64 * 1024 * 1024;
  const RECORD_SEGMENT_BYTES = 256 * 1024;
  const RESTORE_WORKING_SET_BYTES = 256 * 1024 * 1024;

  function emptyDatabaseSpec(name, storeName, keyPath, autoIncrement) {
    return {
      name,
      version: 1,
      stores: [{ name: storeName, count: 0, keyPath, autoIncrement, indexes: [] }]
    };
  }

  function validateBackdropSchema(schema, databaseName, storeName, keyPath, autoIncrement) {
    if (!schema || schema.databaseName !== databaseName || schema.storeName !== storeName ||
        schema.databaseVersion !== 1 || schema.keyPath !== keyPath ||
        schema.autoIncrement !== autoIncrement || !Array.isArray(schema.indexes) || schema.indexes.length !== 0) {
      fail('底衬数据结构与当前备份契约不一致，已停止备份：' + databaseName + '/' + storeName);
    }
  }

  function readStylePackSettings(storage) {
    return STYLE_PACK_SETTINGS_KEYS.map(key => {
      const value = storage.getItem(key);
      return { key, present: value !== null, value };
    });
  }

  function validateStylePackSchema(schema) {
    const expectedIndexes = [{ name: 'createdAt', keyPath: 'createdAt', unique: false, multiEntry: false }];
    if (!schema || schema.databaseName !== STYLE_PACK_DB || schema.storeName !== STYLE_PACK_STORE ||
        schema.databaseVersion !== 1 || schema.keyPath !== 'id' || schema.autoIncrement !== false ||
        stable(schema.indexes) !== stable(expectedIndexes)) {
      fail('样式包数据结构与当前备份契约不一致，已停止备份。');
    }
  }

  function readBackdropSettings(storage) {
    return BACKDROP_SETTINGS_KEYS.map(key => {
      const value = storage.getItem(key);
      return { key, present: value !== null, value };
    });
  }

  async function writeSegmentedStore(writer, databaseName, storeName, schema, total, onProgress, categoryName, onRecord) {
    const builder = BackdropPhase0ChunkBuilder.create({
      databaseName,
      storeName,
      maxChunkBytes: CHUNK_BYTES,
      maxRecordBytes: SEGMENTED_RECORD_BYTES,
      maxSegmentBytes: RECORD_SEGMENT_BYTES,
      firstSequence: writer.getState().sequence,
      previousChain: writer.getState().finalChain
    });
    let afterKey;
    let actual = 0;
    if (schema) {
      while (true) {
        const batch = await BackdropPhase0CursorReader.readBatch({
          databaseName,
          storeName,
          afterKey,
          maxRecords: 64,
          maxBatchBytes: CHUNK_BYTES,
          maxRecordBytes: SEGMENTED_RECORD_BYTES
        });
        if (!batch.rows.length && batch.hasMore) fail('底衬备份游标批次无进展，已停止。');
        for (const row of batch.rows) {
          const stream = BackdropPhase0RecordCodec.encodeRecordStream(row.value, row.key, {
            maxRecordBytes: SEGMENTED_RECORD_BYTES,
            sliceCodeUnits: 16384
          });
          for await (const chunk of builder.pushStream(row.key, stream)) await writer.writeChunk(chunk);
          if (onRecord) await onRecord(row.value, row.key, actual);
          actual++;
          total.records++;
          if (onProgress) onProgress({ category: categoryName || 'backdrops', databaseName, storeName, records: total.records, expected: total.expected });
        }
        afterKey = batch.nextAfterKey;
        if (!batch.hasMore) break;
      }
    }
    const finalChunk = await builder.finish();
    if (finalChunk) await writer.writeChunk(finalChunk);
    if (actual !== (schema ? schema.count : 0)) fail('底衬记录数在备份期间发生变化：' + databaseName + '/' + storeName);
    return actual;
  }

  function stylePackDependencyKey(item) {
    return item.type + ':' + typeof item.id + ':' + String(item.id);
  }

  function rebaseStylePackDependency(item, packIndex) {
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

  async function readStylePackRecordByKey(key) {
    const request = indexedDB.open(STYLE_PACK_DB);
    let upgrade = false;
    const db = await new Promise((resolve, reject) => {
      request.onupgradeneeded = () => {
        upgrade = true;
        try { request.transaction.abort(); } catch (_) {}
      };
      request.onsuccess = () => {
        if (upgrade) { request.result.close(); reject(new Error('读取样式包时意外触发数据库升级。')); return; }
        resolve(request.result);
      };
      request.onerror = () => reject(request.error || new Error('读取样式包失败。'));
      request.onblocked = () => reject(new Error('读取样式包时数据库被其他页面阻塞。'));
    });
    try {
      if (!db.objectStoreNames.contains(STYLE_PACK_STORE)) fail('样式包数据库缺少packs仓库。');
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STYLE_PACK_STORE, 'readonly');
        const get = tx.objectStore(STYLE_PACK_STORE).get(key);
        get.onsuccess = () => resolve(get.result || null);
        get.onerror = () => reject(get.error || new Error('读取样式包记录失败。'));
        tx.onabort = () => reject(tx.error || new Error('读取样式包事务中止。'));
      });
    } finally { db.close(); }
  }

  async function scanStylePackRecords(schema, onRecord) {
    if (!schema) return 0;
    let afterKey;
    let count = 0;
    while (true) {
      const batch = await BackdropPhase0CursorReader.readBatch({
        databaseName: STYLE_PACK_DB,
        storeName: STYLE_PACK_STORE,
        afterKey,
        maxRecords: 16,
        maxBatchBytes: CHUNK_BYTES,
        maxRecordBytes: SEGMENTED_RECORD_BYTES
      });
      if (!batch.rows.length && batch.hasMore) fail('样式包依赖盘点游标批次无进展，已停止备份。');
      for (const row of batch.rows) {
        await onRecord(row.value, row.key, count);
        count++;
      }
      afterKey = batch.nextAfterKey;
      if (!batch.hasMore) break;
    }
    if (count !== schema.count) fail('样式包依赖盘点期间记录数发生变化。');
    return count;
  }

  async function scanStylePackReferences(schema) {
    const references = new Map();
    await scanStylePackRecords(schema, async (pack, _key, packIndex) => {
      const refs = StylePackDependencyClosure.extractPackReferences(pack, packIndex);
      for (const ref of refs) {
        const key = stylePackDependencyKey(ref);
        let current = references.get(key);
        if (!current) {
          current = { type: ref.type, id: ref.id, paths: new Set() };
          references.set(key, current);
        }
        for (const path of ref.paths) current.paths.add(path);
      }
    });
    return Array.from(references.values()).map(item => ({
      type: item.type,
      id: item.id,
      paths: Array.from(item.paths).sort()
    })).sort((a, b) => {
      const left = stylePackDependencyKey(a), right = stylePackDependencyKey(b);
      return left < right ? -1 : (left > right ? 1 : 0);
    });
  }

  function mergeStylePackDependencyMetadata(metadataByKey, item) {
    const key = stylePackDependencyKey(item);
    let metadata = metadataByKey.get(key);
    if (!metadata) {
      metadata = {
        type: item.type,
        id: item.id,
        kind: item.kind,
        formatVersion: item.formatVersion,
        contentHash: item.contentHash,
        paths: [],
        ...(item.sourceId !== undefined ? { sourceId: item.sourceId } : {})
      };
      metadataByKey.set(key, metadata);
    } else if (metadata.kind !== item.kind ||
        metadata.formatVersion !== item.formatVersion ||
        metadata.contentHash !== item.contentHash ||
        metadata.sourceId !== item.sourceId) {
      fail('同一依赖在备份期间内容或身份发生变化：' + key);
    }
    metadata.paths = Array.from(new Set(metadata.paths.concat(item.paths))).sort();
    return key;
  }

  async function writeStylePackDependencyRecords(writer, schema, expectedReferences, packHashes, total, onProgress, dependencyFallback) {
    if (!globalThis.StylePackDependencyClosure ||
        typeof StylePackDependencyClosure.validateManifestAgainstReferences !== 'function' ||
        !globalThis.StylePackLocalDependencyResolver ||
        typeof StylePackLocalDependencyResolver.create !== 'function') {
      fail('样式包依赖闭包组件未完整加载，拒绝备份。');
    }
    if (!globalThis.StylePackStreamingHash || typeof StylePackStreamingHash.hashRecord !== 'function') {
      fail('缺少有界内存流式哈希组件，拒绝生成样式包依赖清单。');
    }

    const packKeys = [];
    await scanStylePackRecords(schema, async (pack, key, packIndex) => {
      const packHash = await StylePackStreamingHash.hashRecord(pack);
      if (packHashes[packIndex] !== packHash) fail('样式包记录在归档写入与依赖解析之间发生变化：' + packIndex);
      packKeys[packIndex] = key;
    });

    const builder = BackdropPhase0ChunkBuilder.create({
      databaseName: STYLE_PACK_DEPENDENCY_DB,
      storeName: STYLE_PACK_DEPENDENCY_RECORDS_STORE,
      maxChunkBytes: CHUNK_BYTES,
      maxRecordBytes: SEGMENTED_RECORD_BYTES,
      maxSegmentBytes: RECORD_SEGMENT_BYTES,
      firstSequence: writer.getState().sequence,
      previousChain: writer.getState().finalChain
    });
    const manifestItems = [];
    const writtenKeys = new Set();
    const fallbackKeys = new Set();

    // References are globally sorted by the same key used by the phase-0 chunk builder.
    // Resolve and stream one payload at a time; never buffer all image dependencies in memory.
    for (const reference of expectedReferences) {
      const key = stylePackDependencyKey(reference);
      if (writtenKeys.has(key)) fail('样式包依赖出现重复主键：' + key);
      let resolved;
      let usedFallback = false;
      if (reference.type === 'embeddedImage') {
        const match = /^packs\[(\d+)\]\./.exec(reference.id);
        if (!match) fail('内嵌图片依赖路径无法定位样式包记录：' + reference.id);
        const packIndex = Number(match[1]);
        const packKey = packKeys[packIndex];
        if (packKey === undefined) fail('内嵌图片依赖指向不存在的样式包：' + reference.id);
        const pack = await readStylePackRecordByKey(packKey);
        if (!pack) fail('内嵌图片依赖对应的样式包记录已消失：' + reference.id);
        const localId = reference.id.replace(/^packs\[\d+\]/, 'packs[0]');
        const localPaths = reference.paths.map(path => path.replace(/^packs\[\d+\]/, 'packs[0]'));
        const resolver = StylePackLocalDependencyResolver.create({ packs: [pack] });
        resolved = await resolver.resolve({
          type: reference.type, id: localId, paths: localPaths
        });
      } else {
        const resolver = StylePackLocalDependencyResolver.create({ packs: [] });
        try {
          resolved = await resolver.resolve(reference);
        } catch (error) {
          if (!dependencyFallback) throw error;
          resolved = await dependencyFallback.resolve(reference, error);
          usedFallback = true;
        }
      }
      if (usedFallback) fallbackKeys.add(key);

      if (!resolved || !['builtin', 'custom', 'embedded'].includes(resolved.kind) ||
          !Number.isSafeInteger(resolved.formatVersion) || resolved.formatVersion < 1 ||
          typeof resolved.contentHash !== 'string' || !/^[a-f0-9]{64}$/.test(resolved.contentHash)) {
        fail('样式包依赖解析结果无效：' + key);
      }
      if ((reference.type === 'embeddedImage') !== (resolved.kind === 'embedded')) {
        fail('样式包依赖类型与解析结果不一致：' + key);
      }

      const manifestItem = {
        type: reference.type,
        id: reference.id,
        kind: resolved.kind,
        formatVersion: resolved.formatVersion,
        contentHash: resolved.contentHash,
        paths: reference.paths.slice().sort()
      };
      if (resolved.kind === 'custom' && resolved.sourceId !== undefined) {
        manifestItem.sourceId = resolved.sourceId;
      }
      manifestItems.push(manifestItem);

      const payload = {
        key,
        type: reference.type,
        id: reference.id,
        kind: resolved.kind,
        formatVersion: resolved.formatVersion,
        contentHash: resolved.contentHash,
        ...(resolved.sourceId !== undefined ? { sourceId: resolved.sourceId } : {}),
        ...(resolved.kind === 'custom' ? { record: resolved.record } : {})
      };
      const stream = BackdropPhase0RecordCodec.encodeRecordStream(payload, key, {
        maxRecordBytes: SEGMENTED_RECORD_BYTES,
        sliceCodeUnits: 16384
      });
      for await (const chunk of builder.pushStream(key, stream)) await writer.writeChunk(chunk);
      writtenKeys.add(key);
      total.records++;
      if (onProgress) onProgress({
        category: 'style_packs',
        databaseName: STYLE_PACK_DEPENDENCY_DB,
        storeName: STYLE_PACK_DEPENDENCY_RECORDS_STORE,
        records: total.records,
        expected: total.expected
      });
    }

    const finalChunk = await builder.finish();
    if (finalChunk) await writer.writeChunk(finalChunk);
    if (writtenKeys.size !== expectedReferences.length || manifestItems.length !== expectedReferences.length) {
      fail('样式包依赖在备份期间缺失或重复，依赖闭包不完整。');
    }

    const manifest = {
      version: StylePackDependencyClosure.VERSION,
      dependencies: manifestItems
    };
    StylePackDependencyClosure.validateManifestAgainstReferences(manifest, expectedReferences, {
      externalPayloads: true
    });

    const manifestBuilder = BackdropPhase0ChunkBuilder.create({
      databaseName: STYLE_PACK_DEPENDENCY_DB,
      storeName: STYLE_PACK_DEPENDENCY_MANIFEST_STORE,
      maxChunkBytes: CHUNK_BYTES,
      maxRecordBytes: SEGMENTED_RECORD_BYTES,
      maxSegmentBytes: RECORD_SEGMENT_BYTES,
      firstSequence: writer.getState().sequence,
      previousChain: writer.getState().finalChain
    });
    const manifestRecord = { id: 'manifest', manifest };
    const manifestStream = BackdropPhase0RecordCodec.encodeRecordStream(manifestRecord, 'manifest', {
      maxRecordBytes: SEGMENTED_RECORD_BYTES,
      sliceCodeUnits: 16384
    });
    for await (const chunk of manifestBuilder.pushStream('manifest', manifestStream)) await writer.writeChunk(chunk);
    const manifestChunk = await manifestBuilder.finish();
    if (manifestChunk) await writer.writeChunk(manifestChunk);
    total.records++;

    return Object.freeze({
      dependencyCount: writtenKeys.size,
      manifestVersion: manifest.version,
      manifestHash: await StylePackStreamingHash.hashRecord(manifest),
      manifest,
      fallbackKeys: Object.freeze(Array.from(fallbackKeys).sort())
    });
  }

  // Re-read every pack and dependency after the archive payloads have been written.
  // This catches edits that occur after an individual resource was first resolved.
  // IndexedDB has no cross-database snapshot transaction, so this remains an
  // operational-freeze check rather than a claim of atomic snapshot isolation.
  async function verifyStylePackBackupSnapshot(schema, references, packHashes, packKeys, manifest, options = {}) {
    let verifiedPackCount = 0;
    await scanStylePackRecords(schema, async (pack, key, packIndex) => {
      if (packKeys[packIndex] !== key) {
        fail('样式包记录主键在依赖归档完成前发生变化，拒绝完成备份：' + packIndex);
      }
      const currentHash = await StylePackStreamingHash.hashRecord(pack);
      if (packHashes[packIndex] !== currentHash) {
        fail('样式包记录在依赖归档完成前发生变化，拒绝完成备份：' + packIndex);
      }
      verifiedPackCount++;
    });
    if (verifiedPackCount !== packHashes.length) fail('样式包备份最终核验数量不一致。');

    const fallbackKeys = options.fallbackKeys instanceof Set
      ? options.fallbackKeys
      : new Set(Array.isArray(options.fallbackKeys) ? options.fallbackKeys : []);
    const metadataByKey = new Map(manifest.dependencies.map(item => [stylePackDependencyKey(item), item]));
    if (metadataByKey.size !== references.length) fail('样式包依赖最终核验清单数量不一致。');
    for (const reference of references) {
      const key = stylePackDependencyKey(reference);
      const expected = metadataByKey.get(key);
      if (!expected) fail('样式包依赖最终核验缺少manifest条目：' + key);

      let resolved;
      if (reference.type === 'embeddedImage') {
        const match = /^packs\[(\d+)\]\./.exec(reference.id);
        if (!match) fail('内嵌图片依赖路径无法定位样式包记录：' + reference.id);
        const packKey = packKeys[Number(match[1])];
        if (packKey === undefined) fail('内嵌图片依赖指向不存在的样式包：' + reference.id);
        const pack = await readStylePackRecordByKey(packKey);
        if (!pack) fail('内嵌图片依赖对应的样式包记录已消失：' + reference.id);
        const localId = reference.id.replace(/^packs\[\d+\]/, 'packs[0]');
        const localPaths = reference.paths.map(path => path.replace(/^packs\[\d+\]/, 'packs[0]'));
        const resolver = StylePackLocalDependencyResolver.create({ packs: [pack] });
        resolved = await resolver.resolve({ type: reference.type, id: localId, paths: localPaths });
      } else {
        const resolver = StylePackLocalDependencyResolver.create({ packs: [] });
        if (fallbackKeys.has(key) && options.dependencyFallback &&
            typeof options.dependencyFallback.resolve === 'function') {
          try {
            resolved = await resolver.resolve(reference);
          } catch (error) {
            resolved = await options.dependencyFallback.resolve(reference, error);
          }
        } else {
          // A dependency originally resolved from live data must resolve from live data again.
          // Reusing the protection fallback here would hide deletions or mutations during backup.
          resolved = await resolver.resolve(reference);
        }
      }

      if (!resolved || resolved.kind !== expected.kind ||
          resolved.formatVersion !== expected.formatVersion ||
          resolved.contentHash !== expected.contentHash ||
          resolved.sourceId !== expected.sourceId) {
        fail('样式包依赖在备份期间发生变化，拒绝完成备份：' + key);
      }
    }
    return true;
  }


  async function exportBackdropsTo(writable, options = {}) {
    assertDependencies();
    if (!writable || typeof writable.write !== 'function' ||
        typeof writable.close !== 'function' || typeof writable.abort !== 'function') {
      throw new TypeError('需要支持write/close/abort的本机文件写入流。');
    }
    const storage = options.storage || localStorage;
    const description = String(options.description || '').trim().slice(0, 500);
    const createdAt = new Date().toISOString();
    const backupId = crypto.randomUUID();
    const names = await existingDatabaseNames();
    const hasBackdropDb = names.has(BACKDROP_DB);
    const hasStyleDb = names.has(BACKDROP_STYLE_DB);
    const backdropSchema = hasBackdropDb
      ? await BackdropPhase0CursorReader.inspectStore(BACKDROP_DB, BACKDROP_STORE)
      : null;
    const styleSchema = hasStyleDb
      ? await BackdropPhase0CursorReader.inspectStore(BACKDROP_STYLE_DB, BACKDROP_STYLE_STORE)
      : null;
    if (backdropSchema) validateBackdropSchema(backdropSchema, BACKDROP_DB, BACKDROP_STORE, 'id', true);
    if (styleSchema) validateBackdropSchema(styleSchema, BACKDROP_STYLE_DB, BACKDROP_STYLE_STORE, 'id', false);

    const settingsAtStart = readBackdropSettings(storage);
    const databases = [
      backdropSchema ? sourceDatabaseSpec(backdropSchema) : emptyDatabaseSpec(BACKDROP_DB, BACKDROP_STORE, 'id', true),
      styleSchema ? sourceDatabaseSpec(styleSchema) : emptyDatabaseSpec(BACKDROP_STYLE_DB, BACKDROP_STYLE_STORE, 'id', false),
      {
        name: BACKDROP_SETTINGS_DB,
        version: 1,
        stores: [{ name: BACKDROP_SETTINGS_STORE, count: settingsAtStart.length, keyPath: 'key', autoIncrement: false, indexes: [] }]
      }
    ];
    const header = {
      format: 'douyin-backdrop-archive',
      formatVersion: 3,
      encodingVersion: 1,
      exporterVersion: 'local-backup-center-1',
      createdAt,
      consistency: 'operational-freeze-non-atomic-cross-database',
      limits: {
        chunkTargetBytes: CHUNK_BYTES,
        maxRecordBytes: MAX_RECORD_BYTES,
        oversizeSingleRecord: true,
        segmentedRecordMaxBytes: SEGMENTED_RECORD_BYTES,
        recordSegmentBytes: RECORD_SEGMENT_BYTES,
        recordSegmentVersion: 1,
        restoreWorkingSetBytes: RESTORE_WORKING_SET_BYTES
      },
      databases,
      categoryBackup: {
        version: 1,
        category: 'backdrops',
        backupId,
        createdAt,
        description,
        isProtection: Boolean(options.isProtection),
        settingsKeys: BACKDROP_SETTINGS_KEYS.slice(),
        includesBuiltInDefinitions: false
      }
    };
    const writer = BackdropPhase0ArchiveFrames.createWriter(writable, header);
    const total = {
      records: 0,
      expected: (backdropSchema ? backdropSchema.count : 0) +
        (styleSchema ? styleSchema.count : 0) + settingsAtStart.length
    };
    const endCounts = [];
    try {
      await writer.start();
      const backdropCount = await writeSegmentedStore(writer, BACKDROP_DB, BACKDROP_STORE, backdropSchema, total, options.onProgress);
      const styleCount = await writeSegmentedStore(writer, BACKDROP_STYLE_DB, BACKDROP_STYLE_STORE, styleSchema, total, options.onProgress);
      endCounts.push({ databaseName: BACKDROP_DB, storeName: BACKDROP_STORE, count: backdropCount });
      endCounts.push({ databaseName: BACKDROP_STYLE_DB, storeName: BACKDROP_STYLE_STORE, count: styleCount });

      const settingsBuilder = BackdropPhase0ChunkBuilder.create({
        databaseName: BACKDROP_SETTINGS_DB,
        storeName: BACKDROP_SETTINGS_STORE,
        maxChunkBytes: CHUNK_BYTES,
        maxRecordBytes: MAX_RECORD_BYTES,
        firstSequence: writer.getState().sequence,
        previousChain: writer.getState().finalChain
      });
      for (const setting of settingsAtStart) {
        const encoded = await BackdropPhase0RecordCodec.encodeRecord(setting, setting.key, {
          maxRecordBytes: MAX_RECORD_BYTES
        });
        for (const chunk of await settingsBuilder.push(setting.key, encoded)) await writer.writeChunk(chunk);
        total.records++;
      }
      const settingsChunk = await settingsBuilder.finish();
      if (settingsChunk) await writer.writeChunk(settingsChunk);
      endCounts.push({
        databaseName: BACKDROP_SETTINGS_DB,
        storeName: BACKDROP_SETTINGS_STORE,
        count: settingsAtStart.length
      });

      for (const [databaseName, storeName, initialSchema, expectedKeyPath, expectedAutoIncrement] of [
        [BACKDROP_DB, BACKDROP_STORE, backdropSchema, 'id', true],
        [BACKDROP_STYLE_DB, BACKDROP_STYLE_STORE, styleSchema, 'id', false]
      ]) {
        const namesAtEnd = await existingDatabaseNames();
        if (namesAtEnd.has(databaseName) !== Boolean(initialSchema)) {
          fail('底衬数据库在备份期间被创建或删除：' + databaseName);
        }
        if (initialSchema) {
          const ended = await BackdropPhase0CursorReader.inspectStore(databaseName, storeName);
          validateBackdropSchema(ended, databaseName, storeName, expectedKeyPath, expectedAutoIncrement);
          if (ended.count !== initialSchema.count || stable(ended.indexes) !== stable(initialSchema.indexes)) {
            fail('底衬数据库结构或记录数在备份期间发生变化：' + databaseName);
          }
        }
      }
      const settingsAtEnd = readBackdropSettings(storage);
      if (stable(settingsAtEnd) !== stable(settingsAtStart)) fail('底衬设置在备份期间发生变化，拒绝完成备份。');
      if (total.records !== total.expected) fail('底衬备份记录总数与盘点值不一致。');

      const state = writer.getState();
      const result = await writer.finish({
        complete: true,
        chunkCount: state.chunkCount,
        totalRecords: state.totalRecords,
        finalChain: state.finalChain,
        endCounts
      });
      return Object.freeze({
        written: true,
        category: 'backdrops',
        backupId,
        createdAt,
        description,
        recordCount: result.totalRecords,
        chunkCount: result.chunkCount,
        header
      });
    } catch (error) {
      try { await writer.abort(error); } catch (_) {}
      throw error;
    }
  }


  async function exportStylePacksTo(writable, options = {}) {
    assertDependencies();
    if (!writable || typeof writable.write !== 'function' ||
        typeof writable.close !== 'function' || typeof writable.abort !== 'function') {
      throw new TypeError('需要支持write/close/abort的本机文件写入流。');
    }
    let dependencyFallback = null;
    if (options.dependencyFallback !== undefined && options.dependencyFallback !== null) {
      if (options.isProtection !== true ||
          typeof options.dependencyFallback.resolve !== 'function') {
        fail('仅恢复保护点备份允许使用受控缺失依赖回退。');
      }
      dependencyFallback = options.dependencyFallback;
    }
    const storage = options.storage || localStorage;
    const description = String(options.description || '').trim().slice(0, 500);
    const createdAt = new Date().toISOString();
    const backupId = crypto.randomUUID();
    const names = await existingDatabaseNames();
    const hasStylePackDb = names.has(STYLE_PACK_DB);
    const stylePackSchema = hasStylePackDb
      ? await BackdropPhase0CursorReader.inspectStore(STYLE_PACK_DB, STYLE_PACK_STORE)
      : null;
    if (stylePackSchema) {
      validateStylePackSchema(stylePackSchema);
      if (stable(await inspectDatabaseStores(STYLE_PACK_DB)) !== stable([STYLE_PACK_STORE])) fail('样式包数据库包含未纳入备份契约的其他仓库，已停止备份。');
    }

    const settingsAtStart = readStylePackSettings(storage);
    let dependencyReferences;
    try {
      dependencyReferences = stylePackSchema
        ? await scanStylePackReferences(stylePackSchema)
        : [];
    } catch (error) {
      try { await writable.abort(error); } catch (_) {}
      throw error;
    }
    const dependencyDatabaseSpec = {
      name: STYLE_PACK_DEPENDENCY_DB,
      version: 1,
      stores: [
        {
          name: STYLE_PACK_DEPENDENCY_MANIFEST_STORE,
          count: 1,
          keyPath: 'id',
          autoIncrement: false,
          indexes: []
        },
        {
          name: STYLE_PACK_DEPENDENCY_RECORDS_STORE,
          count: dependencyReferences.length,
          keyPath: 'key',
          autoIncrement: false,
          indexes: []
        }
      ]
    };
    const databases = [
      stylePackSchema ? sourceDatabaseSpec(stylePackSchema) : {
        name: STYLE_PACK_DB,
        version: 1,
        stores: [{
          name: STYLE_PACK_STORE,
          count: 0,
          keyPath: 'id',
          autoIncrement: false,
          indexes: [{ name: 'createdAt', keyPath: 'createdAt', unique: false, multiEntry: false }]
        }]
      },
      {
        name: STYLE_PACK_SETTINGS_DB,
        version: 1,
        stores: [{
          name: STYLE_PACK_SETTINGS_STORE,
          count: settingsAtStart.length,
          keyPath: 'key',
          autoIncrement: false,
          indexes: []
        }]
      },
      dependencyDatabaseSpec
    ];
    const header = {
      format: 'douyin-backdrop-archive',
      formatVersion: 3,
      encodingVersion: 1,
      exporterVersion: 'local-backup-center-1',
      createdAt,
      consistency: 'operational-freeze-non-atomic-cross-database',
      limits: {
        chunkTargetBytes: CHUNK_BYTES,
        maxRecordBytes: MAX_RECORD_BYTES,
        oversizeSingleRecord: true,
        segmentedRecordMaxBytes: SEGMENTED_RECORD_BYTES,
        recordSegmentBytes: RECORD_SEGMENT_BYTES,
        recordSegmentVersion: 1,
        restoreWorkingSetBytes: RESTORE_WORKING_SET_BYTES
      },
      databases,
      categoryBackup: {
        version: 1,
        category: 'style_packs',
        backupId,
        createdAt,
        description,
        isProtection: Boolean(options.isProtection),
        settingsKeys: STYLE_PACK_SETTINGS_KEYS.slice(),
        restoreMode: 'merge-preserve-current-only',
        dependencies: {
          version: 1,
          mode: 'closed-manifest-with-detached-payloads',
          databaseName: STYLE_PACK_DEPENDENCY_DB,
          manifestStoreName: STYLE_PACK_DEPENDENCY_MANIFEST_STORE,
          recordsStoreName: STYLE_PACK_DEPENDENCY_RECORDS_STORE,
          dependencyCount: dependencyReferences.length
        }
      }
    };
    const writer = BackdropPhase0ArchiveFrames.createWriter(writable, header);
    const total = {
      records: 0,
      expected: (stylePackSchema ? stylePackSchema.count : 0) +
        settingsAtStart.length + dependencyReferences.length + 1
    };
    const endCounts = [];
    try {
      await writer.start();
      const packHashes = [];
      const packKeys = [];
      const packCount = await writeSegmentedStore(
        writer, STYLE_PACK_DB, STYLE_PACK_STORE, stylePackSchema, total, options.onProgress, 'style_packs',
        async (pack, key) => {
          packHashes.push(await StylePackStreamingHash.hashRecord(pack));
          packKeys.push(key);
        }
      );
      endCounts.push({ databaseName: STYLE_PACK_DB, storeName: STYLE_PACK_STORE, count: packCount });

      const settingsBuilder = BackdropPhase0ChunkBuilder.create({
        databaseName: STYLE_PACK_SETTINGS_DB,
        storeName: STYLE_PACK_SETTINGS_STORE,
        maxChunkBytes: CHUNK_BYTES,
        maxRecordBytes: MAX_RECORD_BYTES,
        firstSequence: writer.getState().sequence,
        previousChain: writer.getState().finalChain
      });
      for (const setting of settingsAtStart) {
        const encoded = await BackdropPhase0RecordCodec.encodeRecord(setting, setting.key, {
          maxRecordBytes: MAX_RECORD_BYTES
        });
        for (const chunk of await settingsBuilder.push(setting.key, encoded)) await writer.writeChunk(chunk);
        total.records++;
      }
      const settingsChunk = await settingsBuilder.finish();
      if (settingsChunk) await writer.writeChunk(settingsChunk);
      endCounts.push({
        databaseName: STYLE_PACK_SETTINGS_DB,
        storeName: STYLE_PACK_SETTINGS_STORE,
        count: settingsAtStart.length
      });

      const dependencyResult = await writeStylePackDependencyRecords(
        writer, stylePackSchema, dependencyReferences, packHashes, total, options.onProgress,
        dependencyFallback
      );
      await verifyStylePackBackupSnapshot(
        stylePackSchema, dependencyReferences, packHashes, packKeys, dependencyResult.manifest,
        { dependencyFallback, fallbackKeys: dependencyResult.fallbackKeys }
      );
      endCounts.push({
        databaseName: STYLE_PACK_DEPENDENCY_DB,
        storeName: STYLE_PACK_DEPENDENCY_RECORDS_STORE,
        count: dependencyResult.dependencyCount
      });
      endCounts.push({
        databaseName: STYLE_PACK_DEPENDENCY_DB,
        storeName: STYLE_PACK_DEPENDENCY_MANIFEST_STORE,
        count: 1
      });

      const namesAtEnd = await existingDatabaseNames();
      if (namesAtEnd.has(STYLE_PACK_DB) !== Boolean(stylePackSchema)) {
        fail('样式包数据库在备份期间被创建或删除。');
      }
      if (stylePackSchema) {
        if (stable(await inspectDatabaseStores(STYLE_PACK_DB)) !== stable([STYLE_PACK_STORE])) fail('样式包数据库仓库结构在备份期间发生变化。');
        const ended = await BackdropPhase0CursorReader.inspectStore(STYLE_PACK_DB, STYLE_PACK_STORE);
        validateStylePackSchema(ended);
        if (ended.count !== stylePackSchema.count || stable(ended.indexes) !== stable(stylePackSchema.indexes)) {
          fail('样式包数据库结构或记录数在备份期间发生变化。');
        }
      }
      const settingsAtEnd = readStylePackSettings(storage);
      if (stable(settingsAtEnd) !== stable(settingsAtStart)) fail('样式包分类或配置在备份期间发生变化，拒绝完成备份。');
      if (total.records !== total.expected) fail('样式包备份记录总数与盘点值不一致。');

      const state = writer.getState();
      const result = await writer.finish({
        complete: true,
        chunkCount: state.chunkCount,
        totalRecords: state.totalRecords,
        finalChain: state.finalChain,
        endCounts
      });
      return Object.freeze({
        written: true,
        category: 'style_packs',
        backupId,
        createdAt,
        description,
        recordCount: result.totalRecords,
        chunkCount: result.chunkCount,
        header
      });
    } catch (error) {
      try { await writer.abort(error); } catch (_) {}
      throw error;
    }
  }

  globalThis.LocalBackupCenterCore = Object.freeze({
    exportEffectsTo,
    exportBackdropsTo,
    exportStylePacksTo,
    categories: Object.freeze(['effects', 'backdrops', 'style_packs']),
    effectSettingKeys: EFFECT_SETTING_KEYS
  });
})();
