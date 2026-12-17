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

  globalThis.LocalBackupCenterCore = Object.freeze({
    exportEffectsTo,
    categories: Object.freeze(['effects']),
    effectSettingKeys: EFFECT_SETTING_KEYS
  });
})();
