/* Bounded-memory canonical JSON SHA-256 for style-pack dependency records.
 * This file is intentionally dependency-free and safe for file:// script loading.
 */
(function (root) {
  'use strict';

  const K = new Uint32Array([
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
  ]);

  const INITIAL = new Uint32Array([
    0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,
    0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19
  ]);

  const rotateRight = (value, amount) => (value >>> amount) | (value << (32 - amount));

  class Sha256 {
    constructor() {
      this.state = new Uint32Array(INITIAL);
      this.buffer = new Uint8Array(64);
      this.words = new Uint32Array(64);
      this.bufferLength = 0;
      this.totalBytes = 0;
      this.finished = false;
    }

    update(bytes) {
      if (this.finished) throw new Error('SHA-256已结束，不能继续写入。');
      if (!(bytes instanceof Uint8Array)) throw new TypeError('SHA-256输入必须是Uint8Array。');
      if (this.totalBytes + bytes.length > Number.MAX_SAFE_INTEGER / 8) {
        throw new Error('SHA-256输入超过安全长度上限。');
      }
      this.totalBytes += bytes.length;
      let offset = 0;
      if (this.bufferLength) {
        const take = Math.min(64 - this.bufferLength, bytes.length);
        this.buffer.set(bytes.subarray(0, take), this.bufferLength);
        this.bufferLength += take;
        offset += take;
        if (this.bufferLength === 64) {
          this.processBlock(this.buffer);
          this.bufferLength = 0;
        }
      }
      while (offset + 64 <= bytes.length) {
        this.processBlock(bytes.subarray(offset, offset + 64));
        offset += 64;
      }
      if (offset < bytes.length) {
        this.buffer.set(bytes.subarray(offset), 0);
        this.bufferLength = bytes.length - offset;
      }
      return this;
    }

    processBlock(block) {
      const w = this.words;
      for (let i = 0; i < 16; i++) {
        const p = i * 4;
        w[i] = ((block[p] << 24) | (block[p + 1] << 16) | (block[p + 2] << 8) | block[p + 3]) >>> 0;
      }
      for (let i = 16; i < 64; i++) {
        const x = w[i - 15], y = w[i - 2];
        const s0 = rotateRight(x, 7) ^ rotateRight(x, 18) ^ (x >>> 3);
        const s1 = rotateRight(y, 17) ^ rotateRight(y, 19) ^ (y >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      let a = this.state[0], b = this.state[1], c = this.state[2], d = this.state[3];
      let e = this.state[4], f = this.state[5], g = this.state[6], h = this.state[7];
      for (let i = 0; i < 64; i++) {
        const sum1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
        const choice = (e & f) ^ (~e & g);
        const t1 = (h + sum1 + choice + K[i] + w[i]) >>> 0;
        const sum0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
        const majority = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (sum0 + majority) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0;
        d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      this.state[0] = (this.state[0] + a) >>> 0;
      this.state[1] = (this.state[1] + b) >>> 0;
      this.state[2] = (this.state[2] + c) >>> 0;
      this.state[3] = (this.state[3] + d) >>> 0;
      this.state[4] = (this.state[4] + e) >>> 0;
      this.state[5] = (this.state[5] + f) >>> 0;
      this.state[6] = (this.state[6] + g) >>> 0;
      this.state[7] = (this.state[7] + h) >>> 0;
    }

    digestHex() {
      if (this.finished) throw new Error('SHA-256摘要只能读取一次。');
      this.finished = true;
      const bitHigh = Math.floor(this.totalBytes / 0x20000000) >>> 0;
      const bitLow = (this.totalBytes * 8) >>> 0;
      let p = this.bufferLength;
      this.buffer[p++] = 0x80;
      if (p > 56) {
        this.buffer.fill(0, p);
        this.processBlock(this.buffer);
        p = 0;
      }
      this.buffer.fill(0, p, 56);
      this.buffer[56] = bitHigh >>> 24;
      this.buffer[57] = bitHigh >>> 16;
      this.buffer[58] = bitHigh >>> 8;
      this.buffer[59] = bitHigh;
      this.buffer[60] = bitLow >>> 24;
      this.buffer[61] = bitLow >>> 16;
      this.buffer[62] = bitLow >>> 8;
      this.buffer[63] = bitLow;
      this.processBlock(this.buffer);
      return Array.from(this.state, word => word.toString(16).padStart(8, '0')).join('');
    }
  }

  function createSha256() {
    const hash = new Sha256();
    return Object.freeze({
      update(bytes) { hash.update(bytes); return this; },
      digestHex() { return hash.digestHex(); }
    });
  }

  function hashRecordSync(value, options) {
    options = options || {};
    const maxBytes = options.maxBytes === undefined ? 512 * 1024 * 1024 : options.maxBytes;
    const maxNodes = options.maxNodes === undefined ? 100000 : options.maxNodes;
    const maxDepth = options.maxDepth === undefined ? 256 : options.maxDepth;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 ||
        !Number.isSafeInteger(maxNodes) || maxNodes < 1 ||
        !Number.isSafeInteger(maxDepth) || maxDepth < 1) {
      throw new Error('流式哈希边界参数无效。');
    }
    if (typeof root.TextEncoder !== 'function') throw new Error('当前环境不支持TextEncoder，拒绝生成内容哈希。');

    const hash = new Sha256();
    const encoder = new root.TextEncoder();
    let textBuffer = '';
    let emittedBytes = 0;
    let nodes = 0;
    const active = new WeakSet();

    function flush() {
      if (!textBuffer) return;
      const bytes = encoder.encode(textBuffer);
      emittedBytes += bytes.length;
      if (emittedBytes > maxBytes) throw new Error('规范化记录超过流式哈希字节上限。');
      hash.update(bytes);
      textBuffer = '';
    }

    function emit(text) {
      textBuffer += text;
      if (textBuffer.length >= 8192) flush();
    }

    function emitString(value) {
      emit('"');
      let offset = 0;
      while (offset < value.length) {
        let end = Math.min(value.length, offset + 4096);
        if (end < value.length) {
          const last = value.charCodeAt(end - 1);
          const next = value.charCodeAt(end);
          if (last >= 0xD800 && last <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) end--;
        }
        const escaped = JSON.stringify(value.slice(offset, end));
        emit(escaped.slice(1, -1));
        offset = end;
      }
      emit('"');
    }

    function write(item, depth) {
      nodes++;
      if (nodes > maxNodes) throw new Error('规范化记录节点数超过上限。');
      if (depth > maxDepth) throw new Error('规范化记录嵌套深度超过上限。');
      if (item === null) { emit('null'); return; }
      const type = typeof item;
      if (type === 'string') { emitString(item); return; }
      if (type === 'boolean') { emit(item ? 'true' : 'false'); return; }
      if (type === 'number') {
        if (!Number.isFinite(item)) throw new Error('规范化记录不允许非有限数字。');
        emit(Object.is(item, -0) ? '0' : JSON.stringify(item));
        return;
      }
      if (type !== 'object') throw new Error('规范化记录包含不支持的值类型：' + type);
      if (active.has(item)) throw new Error('规范化记录存在循环引用。');
      active.add(item);
      try {
        if (Array.isArray(item)) {
          const keys = Object.keys(item);
          if (keys.length !== item.length) throw new Error('规范化数组包含空位或额外属性。');
          if (Object.getOwnPropertySymbols(item).length) throw new Error('规范化数组不允许Symbol属性。');
          emit('[');
          for (let i = 0; i < item.length; i++) {
            const descriptor = Object.getOwnPropertyDescriptor(item, String(i));
            if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
              throw new Error('规范化数组不允许空位或getter/setter属性。');
            }
            if (i) emit(',');
            write(descriptor.value, depth + 1);
          }
          emit(']');
          return;
        }
        const prototype = Object.getPrototypeOf(item);
        if (prototype !== Object.prototype && prototype !== null) {
          throw new Error('规范化记录只接受普通对象。');
        }
        if (Object.getOwnPropertySymbols(item).length) throw new Error('规范化记录不允许Symbol属性。');
        const keys = Object.keys(item).sort();
        emit('{');
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i];
          const descriptor = Object.getOwnPropertyDescriptor(item, key);
          if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
            throw new Error('规范化记录不允许getter/setter属性。');
          }
          if (i) emit(',');
          emitString(key);
          emit(':');
          write(descriptor.value, depth + 1);
        }
        emit('}');
      } finally {
        active.delete(item);
      }
    }

    write(value, 0);
    flush();
    return hash.digestHex();
  }

  async function hashRecord(value, options) { return hashRecordSync(value, options); }

  root.StylePackStreamingHash = Object.freeze({ createSha256, hashRecord, hashRecordSync });
})(window);
