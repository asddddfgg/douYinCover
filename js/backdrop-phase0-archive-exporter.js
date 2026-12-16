/* Phase-zero bounded archive exporter. All IDB transactions finish before
 * record encoding, hashing, or file writes. Source databases are never mutated.
 */
(() => {
  'use strict';
  const CONSISTENCY = 'operational-freeze-non-atomic-cross-database';
  const LOCAL_KEYS = ['douyin_backdrop_asset_map', 'douyin_bgimage_asset_map', 'douyin_autosave_project_id'];
  const CHUNK_BYTES = 1024 * 1024, RECORD_BYTES = 16 * 1024 * 1024, SEGMENTED_RECORD_BYTES = 64 * 1024 * 1024, SEGMENT_BYTES = 256 * 1024, RESTORE_WORKING_SET_BYTES = 256 * 1024 * 1024, BATCH_BYTES = 1024 * 1024;
  const fail = message => { throw new Error(message); };
  const stable = value => JSON.stringify(value);

  function openExisting(name) {
    return new Promise((resolve, reject) => {
      let upgrade = false;
      const request = indexedDB.open(name);
      request.onupgradeneeded = event => { upgrade = true; try { event.target.transaction.abort(); } catch (_) {} };
      request.onsuccess = () => {
        const db = request.result;
        if (upgrade) { db.close(); reject(new Error('数据库在备份期间不存在或发生版本变化，拒绝创建/升级：' + name)); return; }
        db.onversionchange = () => db.close();
        resolve(db);
      };
      request.onerror = () => reject(request.error || new Error('无法只读打开数据库：' + name));
      request.onblocked = () => reject(new Error('数据库被其他页面阻塞：' + name));
    });
  }

  async function enumerate() {
    if (!indexedDB || typeof indexedDB.databases !== 'function') fail('当前浏览器无法完整枚举IndexedDB数据库，已停止备份。');
    const listed = await indexedDB.databases();
    if (!Array.isArray(listed) || listed.some(item => !item || typeof item.name !== 'string' || !Number.isSafeInteger(item.version))) fail('数据库枚举结果缺少名称或版本，拒绝漏库备份。');
    const entries = listed.slice().sort((a, b) => a.name.localeCompare(b.name));
    const names = entries.map(item => item.name);
    if (new Set(names).size !== names.length) fail('数据库枚举结果存在重复名称。');
    const result = [];
    for (const entry of entries) {
      const name = entry.name;
      const db = await openExisting(name);
      try {
        if (db.version !== entry.version) fail('数据库枚举后版本发生变化：' + name);
        const stores = Array.from(db.objectStoreNames).sort();
        result.push({ name: db.name, version: db.version, storeNames: stores });
      } finally { db.close(); }
    }
    return result;
  }

  async function snapshot() {
    const databases = await enumerate();
    const declared = [];
    for (const db of databases) {
      const stores = [];
      for (const name of db.storeNames) {
        const schema = await globalThis.BackdropPhase0CursorReader.inspectStore(db.name, name);
        if (schema.databaseVersion !== db.version) fail('读取期间数据库版本变化：' + db.name);
        stores.push({
          name, count: schema.count, keyPath: schema.keyPath,
          autoIncrement: schema.autoIncrement, indexes: schema.indexes
        });
      }
      declared.push({ name: db.name, version: db.version, stores });
    }
    return declared;
  }

  function localStorageSnapshot(storage) {
    const items = [];
    let bytes = 0;
    for (const key of LOCAL_KEYS) {
      const value = storage.getItem(key);
      if (value !== null) {
        bytes += new TextEncoder().encode(key).byteLength + new TextEncoder().encode(value).byteLength;
        if (bytes > 1024 * 1024) fail('白名单localStorage数据超过1MiB安全上限，已停止备份。');
        items.push({ key, value });
      }
    }
    return items;
  }

  async function exportTo(writable, options = {}) {
    if (!writable || typeof writable.write !== 'function' || typeof writable.close !== 'function') {
      throw new TypeError('需要原生FileSystemWritableFileStream或兼容可写流。');
    }
    const storage = options.storage || localStorage;
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
    let writer = null;
    let phase = '盘点数据库与对象仓库';
    const reportStage = async (next, details = {}) => {
      phase = next;
      await onProgress({ stage: phase, ...details });
    };
    try {
      await reportStage(phase);
      const started = await snapshot();
      await reportStage('读取白名单localStorage');
      const localStorageValues = localStorageSnapshot(storage);
      const header = {
        format: 'douyin-backdrop-archive', formatVersion: 3, encodingVersion: 1,
        exporterVersion: 'phase0-exporter-1', createdAt: new Date().toISOString(),
        databases: started, localStorage: localStorageValues,
        limits: { chunkTargetBytes: CHUNK_BYTES, maxRecordBytes: RECORD_BYTES, oversizeSingleRecord: true, segmentedRecordMaxBytes: SEGMENTED_RECORD_BYTES, recordSegmentBytes: SEGMENT_BYTES, recordSegmentVersion: 1, restoreWorkingSetBytes: RESTORE_WORKING_SET_BYTES },
        nonPortableValuePolicy: { version: 1, fileSystemHandles: 'restore-as-reselection-marker' },
        consistency: CONSISTENCY
      };
      writer = globalThis.BackdropPhase0ArchiveFrames.createWriter(writable, header);
      await reportStage('写入归档头');
      await writer.start();
      let sequence = 0, chain = globalThis.BackdropPhase0ChunkBuilder.zeroChain;
      let totalRecords = 0, totalChunks = 0;
      const endCounts = [];

      for (const database of started) {
        for (const store of database.stores) {
          const builder = globalThis.BackdropPhase0ChunkBuilder.create({
            databaseName: database.name, storeName: store.name,
            maxChunkBytes: CHUNK_BYTES, maxRecordBytes: SEGMENTED_RECORD_BYTES, maxSegmentBytes: SEGMENT_BYTES,
            firstSequence: sequence, previousChain: chain
          });
          let afterKey, more = true, actual = 0;
          while (more) {
            await reportStage('读取记录批次', { databaseName: database.name, storeName: store.name, storeRecords: actual, expected: store.count, totalRecords, totalChunks });
            const batch = await globalThis.BackdropPhase0CursorReader.readBatch({
              databaseName: database.name, storeName: store.name, afterKey,
              maxRecords: 64, maxBatchBytes: BATCH_BYTES, maxRecordBytes: SEGMENTED_RECORD_BYTES
            });
            if (!batch.rows.length && batch.hasMore) fail('游标批次没有记录却报告仍有后续数据：' + database.name + '/' + store.name);
            for (const row of batch.rows) {
              await reportStage('编码记录', { databaseName: database.name, storeName: store.name, storeRecords: actual, expected: store.count, totalRecords, totalChunks });
              const encodedStream = globalThis.BackdropPhase0RecordCodec.encodeRecordStream(
                row.value, row.key, { maxRecordBytes: SEGMENTED_RECORD_BYTES }
              );
              for await (const chunk of builder.pushStream(row.key, encodedStream)) {
                await reportStage('写入数据块', { databaseName: database.name, storeName: store.name, storeRecords: actual, expected: store.count, totalRecords, totalChunks });
                await writer.writeChunk(chunk);
                sequence = chunk.header.sequence + 1;
                chain = chunk.header.chainSha256;
                totalChunks++;
              }
              actual++;
              totalRecords++;
            }
            afterKey = batch.nextAfterKey;
            more = batch.hasMore;
            await reportStage('批次完成', { databaseName: database.name, storeName: store.name, storeRecords: actual, expected: store.count, totalRecords, totalChunks });
          }
          const tail = await builder.finish();
          if (tail) {
            await reportStage('写入末尾数据块', { databaseName: database.name, storeName: store.name, storeRecords: actual, expected: store.count, totalRecords, totalChunks });
            await writer.writeChunk(tail);
            sequence = tail.header.sequence + 1;
            chain = tail.header.chainSha256;
            totalChunks++;
          }
          if (actual !== store.count) fail('仓库记录数与备份开始时不一致：' + database.name + '/' + store.name + '（开始 ' + store.count + '，读取 ' + actual + '）');
          endCounts.push({ databaseName: database.name, storeName: store.name, count: actual });
        }
      }

      await reportStage('复核数据库结构与记录数');
      const ended = await snapshot();
      if (stable(ended) !== stable(started)) fail('备份期间数据库/仓库结构或记录数发生变化，拒绝完成归档。');
      await reportStage('复核白名单localStorage');
      const localStorageEnded = localStorageSnapshot(storage);
      if (stable(localStorageEnded) !== stable(localStorageValues)) fail('备份期间白名单localStorage发生变化，拒绝完成归档。');

      await reportStage('写入Footer、EOF并关闭文件');
      const result = await writer.finish({
        complete: true, chunkCount: totalChunks, totalRecords,
        finalChain: chain, endCounts
      });
      return Object.freeze({
        ...result, databaseCount: started.length,
        storeCount: endCounts.length,
        localStorageKeys: localStorageValues.map(item => item.key),
        consistency: CONSISTENCY
      });
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      if (!failure.phase) failure.phase = phase;
      if (writer) {
        // Always abort on failure: FileSystemWritableFileStream commits only on close.
        // Closing a partial archive could overwrite a user's previously valid backup.
        try { await writer.abort(failure); } catch (_) {}
      } else if (writable && typeof writable.abort === 'function') {
        try { await writable.abort(failure); } catch (_) {}
      }
      throw failure;
    }
  }

  globalThis.BackdropPhase0ArchiveExporter = Object.freeze({
    exportTo, consistency: CONSISTENCY,
    limits: Object.freeze({ chunkTargetBytes: CHUNK_BYTES, maxRecordBytes: RECORD_BYTES, segmentedRecordMaxBytes: SEGMENTED_RECORD_BYTES, recordSegmentBytes: SEGMENT_BYTES, restoreWorkingSetBytes: RESTORE_WORKING_SET_BYTES, maxBatchBytes: BATCH_BYTES })
  });
})();
