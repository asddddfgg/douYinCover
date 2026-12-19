/* Phase-zero streaming archive verification and isolated restore.
 * Source databases/localStorage are never overwritten. Incomplete isolated DBs are retained.
 */
(() => {
  'use strict';
  const MAX_RECORD = 16 * 1024 * 1024;
  const fail = message => { throw new Error(message); };
  const stable = value => JSON.stringify(value);
  const bytesEqual = (a, b) => {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
  };
  const fromB64 = value => {
    if (typeof value !== 'string' || value.length > Math.ceil(MAX_RECORD * 4 / 3) + 8) fail('主键二进制描述超过安全上限。');
    const binary = atob(value), out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out.buffer;
  };
  function keyFromDescriptor(d) {
    if (!d || typeof d !== 'object') fail('Chunk主键描述无效。');
    switch (d.type) {
      case 'number': if (typeof d.value !== 'number' || !Number.isFinite(d.value)) break; return d.value;
      case 'string': if (typeof d.value !== 'string') break; return d.value;
      case 'date': { const v = new Date(d.value); if (!Number.isNaN(v.getTime())) return v; break; }
      case 'binary': return fromB64(d.value);
      case 'array': if (Array.isArray(d.value)) return d.value.map(keyFromDescriptor); break;
    }
    fail('归档包含无效的IndexedDB主键描述。');
  }
  function keyDescriptor(key) {
    if (typeof key === 'number' && Number.isFinite(key)) return { type: 'number', value: Object.is(key, -0) ? 0 : key };
    if (typeof key === 'string') return { type: 'string', value: key };
    if (key instanceof Date && !Number.isNaN(key.getTime())) return { type: 'date', value: key.toISOString() };
    if (key instanceof ArrayBuffer) {
      const bytes = new Uint8Array(key); let s = '';
      for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return { type: 'binary', value: btoa(s) };
    }
    if (ArrayBuffer.isView(key)) return keyDescriptor(key.buffer.slice(key.byteOffset, key.byteOffset + key.byteLength));
    if (Array.isArray(key)) return { type: 'array', value: key.map(keyDescriptor) };
    fail('记录包含无效IndexedDB主键。');
  }
  function equalKey(a, b) { try { return indexedDB.cmp(a, b) === 0; } catch (_) { return false; } }
  function parseChunk(chunk, previousKeys) {
    if (chunk.header.recordSegment) fail('分段逻辑记录必须通过分段状态机处理。');
    const payload = chunk.payload, view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const rows = [];
    let offset = 0, lastKey;
    while (offset < payload.length) {
      if (payload.length - offset < 4) fail('Chunk记录长度前缀被截断。');
      const length = view.getUint32(offset, false); offset += 4;
      if (length < 1 || length > MAX_RECORD || length > payload.length - offset) fail('Chunk记录长度越界或被截断。');
      const encoded = payload.slice(offset, offset + length); offset += length;
      const record = globalThis.BackdropPhase0RecordCodec.decodeRecord(encoded, { maxRecordBytes: MAX_RECORD });
      const key = record.primaryKey;
      try { indexedDB.cmp(key, key); } catch (_) { fail('归档记录主键无效。'); }
      if (lastKey !== undefined && indexedDB.cmp(lastKey, key) >= 0) fail('Chunk内记录主键重复或乱序。');
      const storeId = chunk.header.databaseName + '\u0000' + chunk.header.storeName;
      if (previousKeys.has(storeId) && indexedDB.cmp(previousKeys.get(storeId), key) >= 0) fail('跨Chunk记录主键重复或乱序。');
      previousKeys.set(storeId, key);
      lastKey = key;
      rows.push({ key, value: record.value, encoded });
    }
    if (rows.length !== chunk.header.recordCount) fail('Chunk记录数与载荷内容不一致。');
    if (!rows.length || !equalKey(rows[0].key, keyFromDescriptor(chunk.header.firstKey)) ||
        !equalKey(rows[rows.length - 1].key, keyFromDescriptor(chunk.header.lastKey))) fail('Chunk首末主键与实际记录不一致。');
    return rows;
  }

  async function sha256(bytes) {
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function createChunkProcessor(previousKeys) {
    let archiveHeader = null, pending = null;
    const encoder = new TextEncoder();
    return Object.freeze({
      setHeader(header) { archiveHeader = header; },
      async parse(chunk) {
        const seg = chunk.header.recordSegment;
        if (!seg) {
          if (pending) fail('分段逻辑记录尚未结束，禁止插入普通记录Chunk。');
          return parseChunk(chunk, previousKeys);
        }
        if (!archiveHeader || archiveHeader.formatVersion !== 3) fail('非v3归档包含分段记录。');
        const storeId = chunk.header.databaseName + '\u0000' + chunk.header.storeName;
        const keyValue = chunk.header.firstKey;
        if (!pending) {
          if (seg.partIndex !== 0) fail('分段逻辑记录缺少首段或段序号乱序。');
          pending = {
            storeId, databaseName: chunk.header.databaseName, storeName: chunk.header.storeName,
            keyDescriptor: keyValue,
            buffer: new Uint8Array(Math.min(archiveHeader.limits.segmentedRecordMaxBytes, Math.max(seg.partBytes, archiveHeader.limits.recordSegmentBytes * 2))),
            totalBytes: 0, nextPartIndex: 0,
            manifestChain: '0'.repeat(64)
          };
        } else if (pending.storeId !== storeId || pending.databaseName !== chunk.header.databaseName ||
                   pending.storeName !== chunk.header.storeName || stable(pending.keyDescriptor) !== stable(keyValue)) {
          fail('分段逻辑记录中途切换了数据库、仓库或主键。');
        }
        if (seg.partIndex !== pending.nextPartIndex) fail('分段逻辑记录缺片、重复或乱序。');
        if (seg.partBytes !== chunk.payload.byteLength) fail('分段长度与实际载荷不一致。');
        const actualPartHash = await sha256(chunk.payload);
        if (actualPartHash !== seg.partSha256) fail('分段载荷摘要不匹配。');
        const nextManifest = await sha256(encoder.encode(JSON.stringify({
          previous: pending.manifestChain, partIndex: seg.partIndex,
          partBytes: seg.partBytes, partSha256: actualPartHash
        })));
        if (nextManifest !== seg.manifestChain) fail('分段清单链摘要或顺序不匹配。');
        const nextTotal = pending.totalBytes + chunk.payload.byteLength;
        const recordLimit = archiveHeader.limits.segmentedRecordMaxBytes;
        const worksetLimit = archiveHeader.limits.restoreWorkingSetBytes;
        if (nextTotal > recordLimit || nextTotal * 4 > worksetLimit) fail('分段逻辑记录超过恢复工作集安全预算。');
        if (nextTotal > pending.buffer.byteLength) {
          const capacity = Math.min(recordLimit, Math.max(nextTotal, pending.buffer.byteLength * 2));
          const expanded = new Uint8Array(capacity);
          expanded.set(pending.buffer.subarray(0, pending.totalBytes));
          pending.buffer = expanded;
        }
        pending.buffer.set(chunk.payload, pending.totalBytes);
        pending.totalBytes = nextTotal;
        pending.nextPartIndex += 1;
        pending.manifestChain = nextManifest;
        if (!seg.final) return [];

        if (seg.partCount !== pending.nextPartIndex || seg.totalBytes !== pending.totalBytes ||
            seg.manifestSha256 !== pending.manifestChain) fail('分段最终总长、段数或整条清单摘要不匹配。');
        if (pending.totalBytes > pending.buffer.byteLength) fail('分段重组缓冲区长度不匹配。');
        const encoded = pending.buffer.subarray(0, pending.totalBytes);
        const key = keyFromDescriptor(pending.keyDescriptor);
        const completedStoreId = pending.storeId;
        pending.buffer = null;
        pending = null;

        const record = globalThis.BackdropPhase0RecordCodec.decodeRecord(encoded, {
          maxRecordBytes: archiveHeader.limits.segmentedRecordMaxBytes
        });
        if (!equalKey(record.primaryKey, key)) fail('分段记录解码后的主键与分段元数据不一致。');
        try { indexedDB.cmp(key, key); } catch (_) { fail('分段记录主键无效。'); }
        if (previousKeys.has(completedStoreId) && indexedDB.cmp(previousKeys.get(completedStoreId), key) >= 0) {
          fail('分段记录与前一条记录主键重复或乱序。');
        }
        previousKeys.set(completedStoreId, key);
        return [{ key, value: record.value, encoded }];
      },
      assertComplete() {
        if (pending) fail('归档结束时仍有未完成的分段逻辑记录。');
      }
    });
  }
  function validateHeader(header) {
    if (!Array.isArray(header.databases)) fail('归档数据库清单无效。');
    if (header.nonPortableValuePolicy !== undefined && (!header.nonPortableValuePolicy || header.nonPortableValuePolicy.version !== 1 || header.nonPortableValuePolicy.fileSystemHandles !== 'restore-as-reselection-marker')) fail('归档不可移植对象策略无效或不受支持。');
    const dbs = new Set();
    for (const db of header.databases) {
      if (!db || typeof db.name !== 'string' || !db.name || dbs.has(db.name) ||
          !Number.isSafeInteger(db.version) || db.version < 1 || !Array.isArray(db.stores)) fail('数据库定义无效或重复。');
      dbs.add(db.name);
      const stores = new Set();
      for (const store of db.stores) {
        if (!store || typeof store.name !== 'string' || !store.name || stores.has(store.name) ||
            !Number.isSafeInteger(store.count) || store.count < 0 ||
            (store.keyPath !== null && typeof store.keyPath !== 'string' && !Array.isArray(store.keyPath)) ||
            typeof store.autoIncrement !== 'boolean' || !Array.isArray(store.indexes)) fail('对象仓库定义无效或重复：' + db.name);
        stores.add(store.name);
      }
    }
    return header;
  }
  function streamReader(file) {
    if (!file || typeof file.stream !== 'function') fail('当前浏览器不支持文件流式读取，拒绝整文件载入内存。');
    return globalThis.BackdropPhase0ArchiveFrames.createReader(file.stream());
  }
  async function readArchive(reader, onChunk, onHeader) {
    try {
      const result = await reader.read(onChunk, onHeader);
      await reader.cancel();
      return result;
    } catch (error) {
      try { await reader.cancel(error); } catch (_) {}
      throw error;
    }
  }
  async function verify(file, options = {}) {
    const reader = streamReader(file), previousKeys = new Map();
    const processor = createChunkProcessor(previousKeys);
    let records = 0, databases = 0, stores = 0;
    const result = await readArchive(reader, async chunk => {
      const rows = await processor.parse(chunk);
      records += rows.length;
      if (rows.length && options.onProgress) options.onProgress({ databaseName: chunk.header.databaseName, storeName: chunk.header.storeName, records });
    }, async header => {
      validateHeader(header);
      processor.setHeader(header);
      databases = header.databases.length;
      stores = header.databases.reduce((n, db) => n + db.stores.length, 0);
    });
    processor.assertComplete();
    if (records !== result.totalRecords) fail('归档总记录数与实际解码记录数不一致。');
    return Object.freeze({ valid: true, databaseCount: databases, storeCount: stores, recordCount: records, chunkCount: result.chunkCount, headerIntegrity: result.headerIntegrity, header: result.header, footer: result.footer, nonPortableValuePolicy: result.header.nonPortableValuePolicy || null });
  }
  function transactionDone(tx, label) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error(label + '事务失败。'));
      tx.onabort = () => reject(tx.error || new Error(label + '事务中止。'));
    });
  }
  function uniqueName(sourceName, existing) {
    if (!globalThis.crypto || typeof crypto.randomUUID !== 'function') fail('当前浏览器缺少安全随机UUID，拒绝创建隔离库。');
    const safe = sourceName.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 36) || 'database';
    for (let i = 0; i < 8; i++) {
      const name = '__phase0_restore__' + safe + '__' + crypto.randomUUID();
      if (!existing.has(name)) { existing.add(name); return name; }
    }
    fail('无法生成唯一隔离数据库名称。');
  }
  function createIsolatedDatabase(name, source) {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(name, source.version);
      let createdFresh = false;
      request.onupgradeneeded = event => {
        if (event.oldVersion !== 0) { try { request.transaction.abort(); } catch (_) {} return; }
        createdFresh = true;
        try {
          const db = request.result;
          for (const spec of source.stores) {
            const opts = { autoIncrement: spec.autoIncrement };
            if (spec.keyPath !== null) opts.keyPath = spec.keyPath;
            const store = db.createObjectStore(spec.name, opts);
            for (const idx of spec.indexes) store.createIndex(idx.name, idx.keyPath, { unique: idx.unique, multiEntry: idx.multiEntry });
          }
        } catch (error) { try { request.transaction.abort(); } catch (_) {} reject(error); }
      };
      request.onsuccess = () => {
        const db = request.result;
        if (!createdFresh) { db.close(); reject(new Error('隔离数据库名称已存在，拒绝覆盖任何已有数据库：' + name)); return; }
        db.onversionchange = () => db.close();
        resolve(db);
      };
      request.onerror = () => reject(request.error || new Error('无法创建隔离数据库：' + name));
      request.onblocked = () => reject(new Error('隔离数据库创建被阻塞：' + name));
    });
  }
  async function assertSchema(db, source) {
    if (db.version !== source.version) fail('隔离数据库版本不一致：' + db.name);
    const actualNames = Array.from(db.objectStoreNames).sort();
    const expectedNames = source.stores.map(s => s.name).sort();
    if (stable(actualNames) !== stable(expectedNames)) fail('隔离数据库对象仓库清单不一致：' + db.name);
    for (const spec of source.stores) {
      const tx = db.transaction(spec.name, 'readonly'), store = tx.objectStore(spec.name);
      const done = transactionDone(tx, '隔离schema核验');
      if (stable(store.keyPath) !== stable(spec.keyPath) || store.autoIncrement !== spec.autoIncrement) fail('隔离仓库主键定义不一致：' + db.name + '/' + spec.name);
      const names = Array.from(store.indexNames).sort();
      if (stable(names) !== stable(spec.indexes.map(i => i.name).sort())) fail('隔离仓库索引清单不一致：' + db.name + '/' + spec.name);
      for (const idx of spec.indexes) {
        const actual = store.index(idx.name);
        if (stable(actual.keyPath) !== stable(idx.keyPath) || actual.unique !== idx.unique || actual.multiEntry !== idx.multiEntry) fail('隔离索引定义不一致：' + db.name + '/' + spec.name + '/' + idx.name);
      }
      await done;
    }
  }
  async function encodedStreamEquals(value, key, expected, maxRecordBytes) {
    let offset = 0;
    for await (const bytes of globalThis.BackdropPhase0RecordCodec.encodeRecordStream(value, key, { maxRecordBytes })) {
      if (offset + bytes.byteLength > expected.byteLength) return false;
      for (let i = 0; i < bytes.byteLength; i++) if (bytes[i] !== expected[offset + i]) return false;
      offset += bytes.byteLength;
    }
    return offset === expected.byteLength;
  }
  async function writeAndCheckChunk(db, chunk, rows) {
    const tx = db.transaction(chunk.header.storeName, 'readwrite'), store = tx.objectStore(chunk.header.storeName);
    for (const row of rows) {
      if (store.keyPath === null) store.put(row.value, row.key);
      else store.put(row.value);
    }
    await transactionDone(tx, '隔离写入');
    const readTx = db.transaction(chunk.header.storeName, 'readonly'), readStore = readTx.objectStore(chunk.header.storeName);
    const readDone = transactionDone(readTx, '隔离回读');
    const requests = rows.map(row => ({ value: readStore.get(row.key), key: readStore.getKey(row.key) }));
    const values = await Promise.all(requests.map(pair => Promise.all([
      new Promise((resolve, reject) => { pair.value.onsuccess = () => resolve(pair.value.result); pair.value.onerror = () => reject(pair.value.error || new Error('隔离记录回读失败。')); }),
      new Promise((resolve, reject) => { pair.key.onsuccess = () => resolve(pair.key.result); pair.key.onerror = () => reject(pair.key.error || new Error('隔离主键回读失败。')); })
    ])));
    await readDone;
    for (let i = 0; i < rows.length; i++) {
      if (values[i][1] === undefined || !equalKey(values[i][1], rows[i].key)) fail('隔离记录缺失或主键不一致：' + chunk.header.databaseName + '/' + chunk.header.storeName);
      const matches = chunk.header.recordSegment
        ? await encodedStreamEquals(values[i][0], rows[i].key, rows[i].encoded, rows[i].encoded.byteLength)
        : bytesEqual(await globalThis.BackdropPhase0RecordCodec.encodeRecord(values[i][0], rows[i].key, { maxRecordBytes: MAX_RECORD }), rows[i].encoded);
      if (!matches) fail('隔离记录回读后内容不一致：' + chunk.header.databaseName + '/' + chunk.header.storeName);
    }
  }
  async function restore(file, options = {}) {
    const reader = streamReader(file), previousKeys = new Map(), processor = createChunkProcessor(previousKeys);
    const created = [], dbHandles = new Map(), existing = new Set();
    const operationId = options.operationId === undefined ? crypto.randomUUID() : options.operationId;
    if (typeof operationId !== 'string' || !operationId || operationId.length > 128) fail('隔离恢复操作ID无效。');
    let records = 0, confirmed = false;
    try {
      const result = await readArchive(reader, async chunk => {
        const rows = await processor.parse(chunk);
        if (!rows.length) return;
        const db = dbHandles.get(chunk.header.databaseName);
        if (!db) fail('Chunk引用的隔离数据库不存在。');
        await writeAndCheckChunk(db, chunk, rows);
        records += rows.length;
        if (options.onProgress) options.onProgress({ databaseName: chunk.header.databaseName, storeName: chunk.header.storeName, records });
      }, async header => {
        validateHeader(header);
        processor.setHeader(header);
        if (options.confirm && !(await options.confirm(header))) {
          const error = new Error('用户取消隔离恢复。'); error.name = 'AbortError'; throw error;
        }
        confirmed = true;
        if (typeof indexedDB.databases !== 'function') fail('无法检查隔离数据库名称冲突，拒绝恢复。');
        const list = await indexedDB.databases();
        for (const item of list) if (item && item.name) existing.add(item.name);
        for (const source of header.databases) {
          const name = uniqueName(source.name, existing);
          const db = await createIsolatedDatabase(name, source);
          const createdEntry = { name, sourceName: source.name, source, complete: false, ownership: null };
          created.push(createdEntry);
          dbHandles.set(source.name, db);
          await assertSchema(db, source);
          // Register only after the real IndexedDB schema has passed the same
          // strict archive-schema assertion; never mutate the staged DB schema.
          createdEntry.ownership = await BackdropPhase0Quarantine.registerOwnership(name, {
            operationId,
            sourceName: source.name,
            schema: {
              version: source.version,
              stores: source.stores.map(store => ({
                name: store.name, keyPath: store.keyPath,
                autoIncrement: store.autoIncrement, indexes: store.indexes
              }))
            }
          });
        }
      });
      processor.assertComplete();
      if (!confirmed) fail('归档Header未完成确认。');
      if (records !== result.totalRecords) fail('恢复记录总数与归档Footer不一致。');
      for (const item of created) {
        const db = dbHandles.get(item.sourceName);
        for (const spec of item.source.stores) {
          const tx = db.transaction(spec.name, 'readonly'), store = tx.objectStore(spec.name);
          const done = transactionDone(tx, '最终记录数核验');
          const count = await new Promise((resolve, reject) => {
            const req = store.count(); req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
          });
          await done;
          if (count !== spec.count) fail('隔离仓库最终记录数不一致：' + item.name + '/' + spec.name);
        }
        item.complete = true;
      }
      for (const db of dbHandles.values()) db.close();
      return Object.freeze({ valid: true, operationId, recordCount: records, chunkCount: result.chunkCount, headerIntegrity: result.headerIntegrity, databases: created.map(x => ({ name: x.name, sourceName: x.sourceName, complete: x.complete, ownership: x.ownership })), header: result.header, nonPortableValuePolicy: result.header.nonPortableValuePolicy || null });
    } catch (error) {
      for (const db of dbHandles.values()) try { db.close(); } catch (_) {}
      const failure = new Error(error && error.message ? error.message : String(error));
      failure.name = error && error.name ? error.name : 'Error';
      failure.cause = error;
      failure.restoreDatabases = created.map(x => ({ name: x.name, sourceName: x.sourceName, complete: false, ownership: x.ownership }));
      throw failure;
    }
  }
  globalThis.BackdropPhase0ArchiveRestore = Object.freeze({ verify, restore });
})();