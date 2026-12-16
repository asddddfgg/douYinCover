/* Bounded, ordered Chunk assembler for phase-zero archives.
 * Accepts one already-encoded record at a time. It never retains a whole store.
 */
(() => {
  'use strict';

  const DEFAULT_CHUNK_BYTES = 1024 * 1024;
  const DEFAULT_RECORD_BYTES = 16 * 1024 * 1024;
  const ZERO_CHAIN = '0'.repeat(64);
  const encoder = new TextEncoder();

  function toBase64(bytes) {
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length)));
    }
    return btoa(binary);
  }

  function keyDescriptor(key) {
    if (typeof key === 'number') {
      if (!Number.isFinite(key)) throw new TypeError('IndexedDB数值主键必须是有限数。');
      return { type: 'number', value: Object.is(key, -0) ? 0 : key };
    }
    if (typeof key === 'string') return { type: 'string', value: key };
    if (key instanceof Date) {
      if (Number.isNaN(key.getTime())) throw new TypeError('IndexedDB日期主键无效。');
      return { type: 'date', value: key.toISOString() };
    }
    if (key instanceof ArrayBuffer) return { type: 'binary', value: toBase64(new Uint8Array(key)) };
    if (ArrayBuffer.isView(key)) {
      return { type: 'binary', value: toBase64(new Uint8Array(key.buffer, key.byteOffset, key.byteLength)) };
    }
    if (Array.isArray(key)) return { type: 'array', value: key.map(keyDescriptor) };
    throw new TypeError('不支持的IndexedDB主键类型。');
  }


  // IndexedDB key order: number < date < string < binary < array.
  // Arrays compare lexicographically and shorter prefixes sort first.
  function compareKeys(a, b) {
    function rank(value) {
      if (typeof value === 'number' && Number.isFinite(value)) return 1;
      if (value instanceof Date && !Number.isNaN(value.getTime())) return 2;
      if (typeof value === 'string') return 3;
      if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return 4;
      if (Array.isArray(value)) return 5;
      throw new TypeError('Chunk主键不是有效的IndexedDB键。');
    }
    const ra = rank(a), rb = rank(b);
    if (ra !== rb) return ra - rb;
    if (ra === 1) return a === b ? 0 : (a < b ? -1 : 1);
    if (ra === 2) {
      const av = a.getTime(), bv = b.getTime();
      return av === bv ? 0 : (av < bv ? -1 : 1);
    }
    if (ra === 3) return a === b ? 0 : (a < b ? -1 : 1);
    if (ra === 4) {
      const av = a instanceof ArrayBuffer ? new Uint8Array(a) : new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
      const bv = b instanceof ArrayBuffer ? new Uint8Array(b) : new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
      const length = Math.min(av.length, bv.length);
      for (let i = 0; i < length; i++) if (av[i] !== bv[i]) return av[i] < bv[i] ? -1 : 1;
      return av.length === bv.length ? 0 : (av.length < bv.length ? -1 : 1);
    }
    const length = Math.min(a.length, b.length);
    for (let i = 0; i < length; i++) {
      const result = compareKeys(a[i], b[i]);
      if (result) return result;
    }
    return a.length === b.length ? 0 : (a.length < b.length ? -1 : 1);
  }

  function concatRecords(records, totalBytes) {
    const payload = new Uint8Array(totalBytes);
    let offset = 0;
    for (const record of records) {
      const size = record.bytes.byteLength;
      new DataView(payload.buffer).setUint32(offset, size, false);
      offset += 4;
      payload.set(record.bytes, offset);
      offset += size;
    }
    return payload;
  }

  async function sha256(bytes) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function create(options = {}) {
    const {
      databaseName, storeName,
      maxChunkBytes = DEFAULT_CHUNK_BYTES,
      maxRecordBytes = DEFAULT_RECORD_BYTES,
      firstSequence = 0,
      previousChain = ZERO_CHAIN
    } = options;
    if (typeof databaseName !== 'string' || !databaseName || typeof storeName !== 'string' || !storeName) {
      throw new TypeError('Chunk必须指定databaseName和storeName。');
    }
    if (!Number.isSafeInteger(maxChunkBytes) || maxChunkBytes < 1 ||
        !Number.isSafeInteger(maxRecordBytes) || maxRecordBytes < maxChunkBytes ||
        !Number.isSafeInteger(firstSequence) || firstSequence < 0 ||
        !/^[0-9a-f]{64}$/.test(previousChain)) {
      throw new RangeError('Chunk容量、序号或前序链值无效。');
    }

    let records = [];
    let payloadBytes = 0;
    let sequence = firstSequence;
    let chain = previousChain;
    let lastKey;
    let hasLastKey = false;
    let closed = false;

    async function emit() {
      if (!records.length) return null;
      const current = records;
      const payload = concatRecords(current, payloadBytes);
      const metadata = {
        sequence,
        databaseName,
        storeName,
        recordCount: current.length,
        firstKey: keyDescriptor(current[0].key),
        lastKey: keyDescriptor(current[current.length - 1].key),
        payloadLength: payload.byteLength,
        payloadSha256: await sha256(payload),
        previousChain: chain
      };
      const chainMaterial = encoder.encode(JSON.stringify(metadata));
      const nextChain = await sha256(chainMaterial);
      const chunk = Object.freeze({ header: Object.freeze({ ...metadata, chainSha256: nextChain }), payload });
      sequence += 1;
      chain = nextChain;
      records = [];
      payloadBytes = 0;
      return chunk;
    }

    return Object.freeze({
      async push(key, encodedRecord) {
        if (closed) throw new Error('ChunkBuilder已结束。');
        if (!(encodedRecord instanceof Uint8Array) || encodedRecord.byteLength < 1) {
          throw new TypeError('编码记录必须是非空Uint8Array。');
        }
        if (encodedRecord.byteLength > maxRecordBytes) throw new Error('单条记录超过16MiB安全上限，拒绝写入。');
        keyDescriptor(key);
        if (hasLastKey && compareKeys(lastKey, key) >= 0) {
          throw new Error('Chunk主键必须严格递增；检测到重复或乱序记录。');
        }
        const framedBytes = encodedRecord.byteLength + 4;
        const emitted = [];
        if (records.length && payloadBytes + framedBytes > maxChunkBytes) emitted.push(await emit());
        const oversized = framedBytes > maxChunkBytes;
        if (oversized && records.length) throw new Error('超大记录必须独占Chunk。');
        records.push({ key: structuredClone(key), bytes: encodedRecord });
        lastKey = structuredClone(key);
        hasLastKey = true;
        payloadBytes += framedBytes;
        if (oversized) emitted.push(await emit());
        return emitted;
      },
      async finish() {
        if (closed) throw new Error('ChunkBuilder已结束。');
        closed = true;
        return emit();
      },
      getState() {
        return Object.freeze({ sequence, previousChain: chain, bufferedRecords: records.length, bufferedBytes: payloadBytes });
      }
    });
  }

  globalThis.BackdropPhase0ChunkBuilder = Object.freeze({
    create,
    limits: Object.freeze({ maxChunkBytes: DEFAULT_CHUNK_BYTES, maxRecordBytes: DEFAULT_RECORD_BYTES }),
    zeroChain: ZERO_CHAIN
  });
})();