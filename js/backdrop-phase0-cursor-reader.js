/* Phase 0 bounded IndexedDB cursor reader.
 * Oversize diagnosis intentionally reports metadata only; never exports record values.
 * Regression tests exercise both the metadata report and actionable batch error.
 * Keep diagnostics read-only and metadata-only for privacy and bounded memory.
 * Reads one bounded page per transaction. No async work is performed inside
 * an IndexedDB transaction; callers encode/hash/write only after this resolves.
 */
(() => {
  'use strict';

  const DEFAULT_MAX_RECORDS = 64;
  const DEFAULT_MAX_BATCH_BYTES = 1024 * 1024;
  const DEFAULT_MAX_RECORD_BYTES = 16 * 1024 * 1024;

  function isFileSystemHandle(value) {
    return !!value && typeof value === 'object' && ['directory', 'file'].includes(value.kind) && typeof value.name === 'string' &&
      ((typeof value.queryPermission === 'function' && typeof value.requestPermission === 'function') || value.__douyinBackdropArchiveNonPortableHandleV1__ === true);
  }
  function estimateValueBytes(value, seen = new WeakSet()) {
    if (value === null || value === undefined) return 4;
    if (typeof value === 'string') return utf8ByteLength(value) + 2;
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return 16;
    if (typeof value !== 'object') throw new Error('不支持的IndexedDB记录值类型：' + typeof value);
    if (seen.has(value)) return 0;
    seen.add(value);
    {
      if (value instanceof Blob) return value.size + 128;
      if (value instanceof ArrayBuffer) return value.byteLength + 64;
      if (ArrayBuffer.isView(value)) return value.byteLength + 64;
      if (value instanceof Date) return 32;
      if (isFileSystemHandle(value)) return 128 + estimateValueBytes(value.kind, seen) + estimateValueBytes(value.name, seen);
      if (value instanceof Map) {
        let size = 64;
        for (const [key, item] of value) size += estimateValueBytes(key, seen) + estimateValueBytes(item, seen);
        return size;
      }
      if (value instanceof Set) {
        let size = 64;
        for (const item of value) size += estimateValueBytes(item, seen);
        return size;
      }
      if (Array.isArray(value)) return 32 + value.reduce((sum, item) => sum + estimateValueBytes(item, seen), 0);
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new Error('不支持的IndexedDB记录对象：' + (value.constructor && value.constructor.name || 'unknown'));
      }
      let size = 64;
      for (const [key, item] of Object.entries(value)) {
        size += estimateValueBytes(key, seen) + estimateValueBytes(item, seen);
      }
      return size;
    }
  }

  function valueKind(value) {
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'string') return 'string';
    if (typeof value !== 'object') return typeof value;
    if (isFileSystemHandle(value)) return value.kind === 'directory' ? 'FileSystemDirectoryHandle' : 'FileSystemFileHandle';
    if (typeof File !== 'undefined' && value instanceof File) return 'File';
    if (value instanceof Blob) return 'Blob';
    if (value instanceof ArrayBuffer) return 'ArrayBuffer';
    if (ArrayBuffer.isView(value)) return value instanceof DataView ? 'DataView' : value.constructor.name;
    if (value instanceof Date) return 'Date';
    if (value instanceof Map) return 'Map';
    if (value instanceof Set) return 'Set';
    if (Array.isArray(value)) return 'Array';
    return 'Object';
  }

  function utf8ByteLength(value) {
    let bytes = 0;
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xD800 && code <= 0xDBFF && i + 1 < value.length &&
          value.charCodeAt(i + 1) >= 0xDC00 && value.charCodeAt(i + 1) <= 0xDFFF) {
        bytes += 4; i++;
      } else bytes += 3;
    }
    return bytes;
  }

  // Reports only value categories and byte estimates. Never returns property names,
  // string contents, Blob contents, filenames, or primary-key values.
  function summarizeValueShape(root, maxKinds = 8) {
    const totals = new Map(), seen = new WeakSet();
    const stack = [{ value: root, depth: 0 }];
    let visited = 0, truncated = false, stringCount = 0, totalStringUtf8Bytes = 0;
    const largestStringUtf8Bytes = [];
    const queue = (value, depth) => {
      if (visited + stack.length >= 100000) { truncated = true; return false; }
      stack.push({ value, depth });
      return true;
    };
    while (stack.length) {
      const item = stack.pop(), value = item.value;
      if (++visited > 100000 || item.depth > 32) { truncated = true; continue; }
      if (value && typeof value === 'object') {
        if (seen.has(value)) continue;
        seen.add(value);
      }
      const kind = valueKind(value);
      let bytes = 0, leaf = true;
      if (typeof value === 'string') {
        bytes = utf8ByteLength(value);
        stringCount++;
        totalStringUtf8Bytes += bytes;
        if (largestStringUtf8Bytes.length < 8 || bytes > largestStringUtf8Bytes[largestStringUtf8Bytes.length - 1]) {
          largestStringUtf8Bytes.push(bytes);
          largestStringUtf8Bytes.sort((a, b) => b - a);
          if (largestStringUtf8Bytes.length > 8) largestStringUtf8Bytes.length = 8;
        }
      }
      else if (value instanceof Blob) bytes = value.size;
      else if (value instanceof ArrayBuffer) bytes = value.byteLength;
      else if (ArrayBuffer.isView(value)) bytes = value.byteLength;
      else if (value instanceof Date || isFileSystemHandle(value) || value === null || typeof value !== 'object') bytes = 0;
      else {
        leaf = false;
        if (value instanceof Map) {
          for (const [key, entry] of value) {
            if (!queue(key, item.depth + 1) || !queue(entry, item.depth + 1)) break;
          }
        } else if (value instanceof Set || Array.isArray(value)) {
          for (const entry of value) if (!queue(entry, item.depth + 1)) break;
        } else {
          const prototype = Object.getPrototypeOf(value);
          if (prototype === Object.prototype || prototype === null) {
            for (const key of Object.keys(value)) if (!queue(value[key], item.depth + 1)) break;
          } else {
            leaf = true;
          }
        }
      }
      if (leaf) {
        const current = totals.get(kind) || { kind, count: 0, estimatedBytes: 0 };
        current.count++;
        current.estimatedBytes += bytes;
        totals.set(kind, current);
      }
    }
    return {
      rootKind: valueKind(root),
      components: Array.from(totals.values()).sort((a, b) => b.estimatedBytes - a.estimatedBytes).slice(0, maxKinds),
      truncated,
      stringSizes: { count: stringCount, totalUtf8Bytes: totalStringUtf8Bytes, largestUtf8Bytes: largestStringUtf8Bytes }
    };
  }

  function keyKind(key) {
    if (Array.isArray(key)) return 'array';
    if (key instanceof Date) return 'date';
    if (key instanceof ArrayBuffer || ArrayBuffer.isView(key)) return 'binary';
    return typeof key;
  }

  async function inspectLargestRecords(options) {
    const { databaseName, storeName, maxRecordBytes = DEFAULT_MAX_RECORD_BYTES, maxResults = 10 } = options || {};
    if (!databaseName || !storeName) throw new TypeError('databaseName和storeName不能为空。');
    if (!Number.isSafeInteger(maxRecordBytes) || maxRecordBytes < 1 ||
        !Number.isSafeInteger(maxResults) || maxResults < 1 || maxResults > 100) {
      throw new RangeError('只读尺寸诊断参数无效。');
    }
    const db = await openExisting(databaseName);
    try {
      if (!db.objectStoreNames.contains(storeName)) throw new Error('对象仓库不存在：' + databaseName + '/' + storeName);
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const largest = [];
      let scanned = 0, oversizedCount = 0, cursorFailure = null;
      const request = store.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        try {
          const estimatedBytes = estimateValueBytes(cursor.value) + estimateValueBytes(cursor.primaryKey);
          scanned++;
          if (estimatedBytes > maxRecordBytes) oversizedCount++;
          largest.push({ estimatedBytes, keyType: keyKind(cursor.primaryKey), valueShape: summarizeValueShape(cursor.value) });
          largest.sort((a, b) => b.estimatedBytes - a.estimatedBytes);
          if (largest.length > maxResults) largest.length = maxResults;
          cursor.continue();
        } catch (error) {
          cursorFailure = new Error('只读尺寸诊断无法估算记录：' + databaseName + '/' + storeName +
            '；主键类型=' + keyKind(cursor.primaryKey) + '；原因=' + (error && error.message || String(error)));
          try { tx.abort(); } catch (_) {}
        }
      };
      try { await transactionDone(tx); }
      catch (error) { if (cursorFailure) throw cursorFailure; throw error; }
      return { databaseName, storeName, scanned, oversizedCount, largest, maxRecordBytes };
    } finally { db.close(); }
  }

  function openExisting(name) {
    return new Promise((resolve, reject) => {
      let upgradeAttempted = false;
      const request = indexedDB.open(name);
      request.onupgradeneeded = event => {
        upgradeAttempted = true;
        try { event.target.transaction.abort(); } catch (_) {}
      };
      request.onsuccess = () => {
        const db = request.result;
        if (upgradeAttempted) {
          db.close();
          reject(new Error('数据库不存在或版本状态发生变化，拒绝创建/升级：' + name));
          return;
        }
        db.onversionchange = () => db.close();
        resolve(db);
      };
      request.onerror = () => reject(request.error || new Error('无法打开数据库：' + name));
      request.onblocked = () => reject(new Error('数据库被其他页面阻塞：' + name));
    });
  }

  function transactionDone(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error('IndexedDB只读事务失败'));
      tx.onabort = () => reject(tx.error || new Error('IndexedDB只读事务中止'));
    });
  }

  async function inspectStore(databaseName, storeName) {
    if (!databaseName || !storeName) throw new TypeError('databaseName和storeName不能为空。');
    const db = await openExisting(databaseName);
    try {
      if (!db.objectStoreNames.contains(storeName)) throw new Error('对象仓库不存在：' + databaseName + '/' + storeName);
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const schema = {
        databaseName: db.name,
        databaseVersion: db.version,
        storeName: store.name,
        keyPath: store.keyPath,
        autoIncrement: store.autoIncrement,
        indexes: Array.from(store.indexNames, name => {
          const index = store.index(name);
          return { name: index.name, keyPath: index.keyPath, unique: index.unique, multiEntry: index.multiEntry };
        })
      };
      const countRequest = store.count();
      const count = await new Promise((resolve, reject) => {
        countRequest.onsuccess = () => resolve(countRequest.result);
        countRequest.onerror = () => reject(countRequest.error || new Error('读取仓库count失败'));
      });
      await transactionDone(tx);
      return { ...schema, count };
    } finally {
      db.close();
    }
  }

  async function readBatch(options) {
    const {
      databaseName, storeName, afterKey,
      maxRecords = DEFAULT_MAX_RECORDS,
      maxBatchBytes = DEFAULT_MAX_BATCH_BYTES,
      maxRecordBytes = DEFAULT_MAX_RECORD_BYTES
    } = options || {};
    if (!databaseName || !storeName) throw new TypeError('databaseName和storeName不能为空。');
    if (!Number.isSafeInteger(maxRecords) || maxRecords < 1 || maxRecords > 4096) {
      throw new RangeError('maxRecords必须是1至4096之间的安全整数。');
    }
    if (!Number.isSafeInteger(maxBatchBytes) || maxBatchBytes < 1 ||
        !Number.isSafeInteger(maxRecordBytes) || maxRecordBytes < 1 || maxRecordBytes < maxBatchBytes) {
      throw new RangeError('批次和单条记录字节上限无效。');
    }

    const db = await openExisting(databaseName);
    try {
      if (!db.objectStoreNames.contains(storeName)) throw new Error('对象仓库不存在：' + databaseName + '/' + storeName);
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const rows = [];
      let estimatedBytes = 0;
      let hasMore = false;
      let oversizedSingleRecord = false;
      let cursorFailure = null;
      const range = afterKey === undefined ? undefined : IDBKeyRange.lowerBound(afterKey, true);
      const cursorRequest = store.openCursor(range);
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) return;
        if (rows.length >= maxRecords) {
          hasMore = true;
          return;
        }
        let recordBytes;
        try {
          recordBytes = estimateValueBytes(cursor.value) + estimateValueBytes(cursor.primaryKey);
        } catch (error) {
          cursorFailure = error;
          try { tx.abort(); } catch (_) {}
          return;
        }
        if (recordBytes > maxRecordBytes) {
          cursorFailure = new Error('单条记录超过配置的单条安全上限，拒绝截断或跳过。数据库=' + databaseName + '；对象仓库=' + storeName + '；估算大小=' + recordBytes + '字节；上限=' + maxRecordBytes + '字节；主键类型=' + keyKind(cursor.primaryKey) + '。');
          try { tx.abort(); } catch (_) {}
          return;
        }
        if (rows.length && estimatedBytes + recordBytes > maxBatchBytes) {
          hasMore = true;
          return;
        }
        if (!rows.length && recordBytes > maxBatchBytes) oversizedSingleRecord = true;
        rows.push({
          key: structuredClone(cursor.primaryKey),
          value: cursor.value,
          estimatedBytes: recordBytes
        });
        estimatedBytes += recordBytes;
        cursor.continue();
      };
      try {
        await transactionDone(tx);
      } catch (error) {
        if (cursorFailure) throw cursorFailure;
        throw error;
      }
      return {
        databaseName, storeName,
        rows,
        estimatedBytes,
        hasMore,
        nextAfterKey: rows.length ? structuredClone(rows[rows.length - 1].key) : afterKey,
        oversizedSingleRecord
      };
    } finally {
      db.close();
    }
  }

  globalThis.BackdropPhase0CursorReader = Object.freeze({
    inspectStore,
    inspectLargestRecords,
    readBatch,
    limits: Object.freeze({
      maxRecords: DEFAULT_MAX_RECORDS,
      maxBatchBytes: DEFAULT_MAX_BATCH_BYTES,
      maxRecordBytes: DEFAULT_MAX_RECORD_BYTES
    })
  });
})();
