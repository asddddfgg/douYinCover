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
        const framedBytes = encodedRecord.byteLength + 4;
        const emitted = [];
        if (records.length && payloadBytes + framedBytes > maxChunkBytes) emitted.push(await emit());
        const oversized = framedBytes > maxChunkBytes;
        if (oversized && records.length) throw new Error('超大记录必须独占Chunk。');
        records.push({ key: structuredClone(key), bytes: encodedRecord });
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