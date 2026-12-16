/* Lossless, bounded, per-record codec for phase-zero archives.
 * Encode/decode is deliberately separate from IndexedDB transactions.
 */
(() => {
  'use strict';
  const VERSION = 1;
  const typedArrays = new Map([
    ['Int8Array', Int8Array], ['Uint8Array', Uint8Array], ['Uint8ClampedArray', Uint8ClampedArray],
    ['Int16Array', Int16Array], ['Uint16Array', Uint16Array], ['Int32Array', Int32Array],
    ['Uint32Array', Uint32Array], ['Float32Array', Float32Array], ['Float64Array', Float64Array],
    ['BigInt64Array', typeof BigInt64Array === 'undefined' ? null : BigInt64Array],
    ['BigUint64Array', typeof BigUint64Array === 'undefined' ? null : BigUint64Array]
  ]);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });

  function bytesToBase64(bytes) {
    let binary = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + step, bytes.length)));
    }
    return btoa(binary);
  }
  function base64ToBytes(value) {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  const HANDLE_MARKER = '__douyinBackdropArchiveNonPortableHandleV1__';
  function handleInfo(value) {
    if (!value || typeof value !== 'object') return null;
    if (value[HANDLE_MARKER] === true && ['directory', 'file'].includes(value.kind) && typeof value.name === 'string') return { kind: value.kind, name: value.name };
    if (['directory', 'file'].includes(value.kind) && typeof value.name === 'string' && typeof value.queryPermission === 'function' && typeof value.requestPermission === 'function') return { kind: value.kind, name: value.name };
    return null;
  }
  function isArrayIndex(key, length) {
    if (!/^(0|[1-9]\d*)$/.test(key)) return false;
    const n = Number(key);
    return Number.isSafeInteger(n) && n >= 0 && n < length && String(n) === key;
  }

  async function buildRecordGraph(value, primaryKey) {
    const seen = new Map();
    const nodes = [];
    async function visit(input) {
      if (input === null) return ['null'];
      const type = typeof input;
      if (type === 'undefined') return ['undefined'];
      if (type === 'string' || type === 'boolean') return [type, input];
      if (type === 'number') {
        if (Number.isNaN(input)) return ['number', 'NaN'];
        if (input === Infinity) return ['number', 'Infinity'];
        if (input === -Infinity) return ['number', '-Infinity'];
        if (Object.is(input, -0)) return ['number', '-0'];
        return ['number', input];
      }
      if (type === 'bigint') return ['bigint', input.toString()];
      if (type !== 'object') throw new Error('归档编码不支持值类型：' + type);
      if (seen.has(input)) return ['ref', seen.get(input)];
      const id = nodes.length;
      seen.set(input, id);
      const node = { id, type: '', data: null };
      nodes.push(node);
      const fileSystemHandle = handleInfo(input);
      if (fileSystemHandle) {
        node.type = 'FileSystemHandlePlaceholder'; node.data = fileSystemHandle;
      } else if (input instanceof Date) {
        node.type = 'Date'; node.data = Number.isNaN(input.getTime()) ? null : input.toISOString();
      } else if (input instanceof File) {
        node.type = 'File';
        const bytes = new Uint8Array(await input.arrayBuffer());
        node.data = { name: input.name, lastModified: input.lastModified, mime: input.type, bytes: bytesToBase64(bytes) };
      } else if (input instanceof Blob) {
        node.type = 'Blob';
        node.data = { mime: input.type, bytes: bytesToBase64(new Uint8Array(await input.arrayBuffer())) };
      } else if (input instanceof ArrayBuffer) {
        node.type = 'ArrayBuffer'; node.data = bytesToBase64(new Uint8Array(input));
      } else if (ArrayBuffer.isView(input)) {
        const name = input instanceof DataView ? 'DataView' : input.constructor.name;
        if (name !== 'DataView' && !typedArrays.has(name)) throw new Error('不支持的TypedArray：' + name);
        const viewBytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
        node.type = name;
        node.data = { bytes: bytesToBase64(viewBytes), byteLength: input.byteLength };
      } else if (input instanceof Map) {
        node.type = 'Map'; node.data = [];
        for (const [key, item] of input) node.data.push([await visit(key), await visit(item)]);
      } else if (input instanceof Set) {
        node.type = 'Set'; node.data = [];
        for (const item of input) node.data.push(await visit(item));
      } else if (Array.isArray(input)) {
        node.type = 'Array';
        const values = [];
        for (let i = 0; i < input.length; i++) values.push(Object.hasOwn(input, i) ? await visit(input[i]) : ['hole']);
        const props = [];
        for (const key of Object.keys(input)) if (!isArrayIndex(key, input.length)) props.push([key, await visit(input[key])]);
        node.data = { length: input.length, values, props };
      } else {
        const proto = Object.getPrototypeOf(input);
        if (proto !== Object.prototype && proto !== null) {
          throw new Error('不支持的对象类型：' + (input.constructor?.name || 'unknown'));
        }
        node.type = proto === null ? 'NullObject' : 'Object';
        node.data = [];
        for (const key of Object.keys(input)) node.data.push([key, await visit(input[key])]);
      }
      return ['ref', id];
    }
    const root = await visit({ primaryKey, value });
    return { format: 'douyin-backdrop-record', version: VERSION, root, nodes };
  }

  async function encodeRecord(value, primaryKey, options = {}) {
    const maxRecordBytes = options.maxRecordBytes ?? 16 * 1024 * 1024;
    if (!Number.isSafeInteger(maxRecordBytes) || maxRecordBytes < 1) throw new RangeError('maxRecordBytes无效。');
    const graph = await buildRecordGraph(value, primaryKey);
    const bytes = encoder.encode(JSON.stringify(graph));
    if (bytes.byteLength > maxRecordBytes) {
      throw new Error('单条记录编码后超过配置的字节上限：' + bytes.byteLength + ' > ' + maxRecordBytes);
    }
    return bytes;
  }

  async function* encodeRecordStream(value, primaryKey, options = {}) {
    const maxRecordBytes = options.maxRecordBytes ?? 16 * 1024 * 1024;
    const stringChunkChars = options.stringChunkChars ?? 16384;
    if (!Number.isSafeInteger(maxRecordBytes) || maxRecordBytes < 1) throw new RangeError('maxRecordBytes无效。');
    if (!Number.isSafeInteger(stringChunkChars) || stringChunkChars < 256 || stringChunkChars > 65536) throw new RangeError('字符串编码片段大小无效。');
    const graph = await buildRecordGraph(value, primaryKey);
    let emittedBytes = 0;
    async function* writeString(input) {
      yield encoder.encode('"');
      for (let offset = 0; offset < input.length; offset += stringChunkChars) {
        // JSON.stringify each bounded slice independently. A surrogate pair split
        // between slices becomes two valid \\u escapes that JSON.parse rejoins.
        const escaped = JSON.stringify(input.slice(offset, offset + stringChunkChars));
        yield encoder.encode(escaped.slice(1, -1));
      }
      yield encoder.encode('"');
    }
    async function* writeJson(input) {
      if (typeof input === 'string') {
        yield* writeString(input);
      } else if (Array.isArray(input)) {
        yield encoder.encode('[');
        for (let i = 0; i < input.length; i++) {
          if (i) yield encoder.encode(',');
          yield* writeJson(input[i]);
        }
        yield encoder.encode(']');
      } else if (input && typeof input === 'object') {
        yield encoder.encode('{');
        const keys = Object.keys(input);
        for (let i = 0; i < keys.length; i++) {
          if (i) yield encoder.encode(',');
          yield* writeString(keys[i]);
          yield encoder.encode(':');
          yield* writeJson(input[keys[i]]);
        }
        yield encoder.encode('}');
      } else {
        const json = JSON.stringify(input);
        if (json === undefined) throw new Error('记录流式JSON包含不支持的值。');
        yield encoder.encode(json);
      }
    }
    for await (const bytes of writeJson(graph)) {
      if (!(bytes instanceof Uint8Array)) throw new TypeError('流式编码器产生了无效字节块。');
      emittedBytes += bytes.byteLength;
      if (emittedBytes > maxRecordBytes) {
        throw new Error('单条记录流式编码后超过配置的字节上限：' + emittedBytes + ' > ' + maxRecordBytes);
      }
      if (bytes.byteLength) yield bytes;
    }
  }

  function assertJsonBudget(root, maxNodes, maxDepth) {
    const stack = [{ value: root, depth: 0 }];
    let visited = 0;
    while (stack.length) {
      const current = stack.pop();
      if (current.depth > maxDepth) throw new Error('归档记录JSON嵌套深度超过安全上限。');
      if (++visited > maxNodes) throw new Error('归档记录JSON节点数量超过安全上限。');
      const value = current.value;
      if (value && typeof value === 'object') {
        for (const key of Object.keys(value)) stack.push({ value: value[key], depth: current.depth + 1 });
      }
    }
  }

  function decodeRecord(bytes, options = {}) {
    const maxRecordBytes = options.maxRecordBytes ?? 16 * 1024 * 1024;
    if (!(bytes instanceof Uint8Array)) throw new TypeError('decodeRecord需要Uint8Array。');
    if (bytes.byteLength > maxRecordBytes) throw new Error('归档记录字节数超过安全上限。');
    const parsed = JSON.parse(decoder.decode(bytes));
    const maxNodes = options.maxNodes ?? 100000;
    const maxDepth = options.maxDepth ?? 256;
    if (!Number.isSafeInteger(maxNodes) || maxNodes < 1 || !Number.isSafeInteger(maxDepth) || maxDepth < 1) throw new RangeError('归档记录解码资源限制无效。');
    assertJsonBudget(parsed, maxNodes, maxDepth);
    if (parsed.format !== 'douyin-backdrop-record' || parsed.version !== VERSION ||
        !Array.isArray(parsed.nodes) || !Array.isArray(parsed.root) || parsed.nodes.length > maxNodes) throw new Error('记录编码格式、版本或节点数量不受支持。');
    let decodedBinaryBytes = 0;
    function decodeBase64(value) {
      if (typeof value !== 'string' || value.length > Math.ceil(maxRecordBytes * 4 / 3) + 8 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw new Error('归档二进制Base64字段无效或超过上限。');
      const result = base64ToBytes(value);
      decodedBinaryBytes += result.byteLength;
      if (decodedBinaryBytes > maxRecordBytes) throw new Error('单条记录解码后的二进制总量超过安全上限。');
      return result;
    }
    const shells = new Array(parsed.nodes.length);
    for (let i = 0; i < parsed.nodes.length; i++) {
      const node = parsed.nodes[i];
      if (!node || node.id !== i) throw new Error('记录节点ID缺失、重复或乱序。');
      switch (node.type) {
        case 'FileSystemHandlePlaceholder':
          if (!node.data || !['directory', 'file'].includes(node.data.kind) || typeof node.data.name !== 'string') throw new Error('文件系统句柄占位描述无效。');
          shells[i] = { [HANDLE_MARKER]: true, kind: node.data.kind, name: node.data.name, requiresReselection: true };
          break;
        case 'Date': shells[i] = node.data === null ? new Date(NaN) : new Date(node.data); break;
        case 'File': {
          const b = decodeBase64(node.data.bytes);
          shells[i] = new File([b], node.data.name, { type: node.data.mime, lastModified: node.data.lastModified });
          break;
        }
        case 'Blob': shells[i] = new Blob([base64ToBytes(node.data.bytes)], { type: node.data.mime }); break;
        case 'ArrayBuffer': shells[i] = decodeBase64(node.data).buffer; break;
        case 'DataView': shells[i] = null; break;
        case 'Map': shells[i] = new Map(); break;
        case 'Set': shells[i] = new Set(); break;
        case 'Array':
          if (!node.data || !Number.isSafeInteger(node.data.length) || node.data.length < 0 || node.data.length > maxNodes || !Array.isArray(node.data.values) || node.data.values.length !== node.data.length || !Array.isArray(node.data.props)) throw new Error('归档数组长度或结构超过安全上限。');
          shells[i] = new Array(node.data.length); break;
        case 'Object': shells[i] = {}; break;
        case 'NullObject': shells[i] = Object.create(null); break;
        default:
          if (typedArrays.has(node.type) && typedArrays.get(node.type)) {
            const Ctor = typedArrays.get(node.type);
            const raw = base64ToBytes(node.data.bytes);
            if (raw.byteLength % Ctor.BYTES_PER_ELEMENT) throw new Error('TypedArray字节长度不合法。');
            shells[i] = new Ctor(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
          } else throw new Error('未知记录节点类型：' + node.type);
      }
      if (node.type === 'DataView') {
        const raw = base64ToBytes(node.data.bytes);
        shells[i] = new DataView(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
      }
    }
    function resolve(token) {
      if (!Array.isArray(token) || typeof token[0] !== 'string') throw new Error('记录值token无效。');
      switch (token[0]) {
        case 'null': return null;
        case 'undefined': return undefined;
        case 'hole': return HOLE;
        case 'string': case 'boolean': return token[1];
        case 'number':
          if (token[1] === 'NaN') return NaN;
          if (token[1] === 'Infinity') return Infinity;
          if (token[1] === '-Infinity') return -Infinity;
          if (token[1] === '-0') return -0;
          return token[1];
        case 'bigint': return BigInt(token[1]);
        case 'ref':
          if (!Number.isSafeInteger(token[1]) || token[1] < 0 || token[1] >= shells.length) throw new Error('记录引用越界。');
          return shells[token[1]];
        default: throw new Error('未知记录值token：' + token[0]);
      }
    }
    const HOLE = Symbol('hole');
    for (const node of parsed.nodes) {
      const target = shells[node.id];
      if (node.type === 'Map') for (const pair of node.data) target.set(resolve(pair[0]), resolve(pair[1]));
      else if (node.type === 'Set') for (const item of node.data) target.add(resolve(item));
      else if (node.type === 'Array') {
        node.data.values.forEach((item, index) => { const value = resolve(item); if (value !== HOLE) target[index] = value; });
        for (const [key, item] of node.data.props) Object.defineProperty(target, key, { value: resolve(item), enumerable: true, writable: true, configurable: true });
      } else if (node.type === 'Object' || node.type === 'NullObject') {
        for (const [key, item] of node.data) Object.defineProperty(target, key, { value: resolve(item), enumerable: true, writable: true, configurable: true });
      }
    }
    const result = resolve(parsed.root);
    if (!result || typeof result !== 'object' || !Object.hasOwn(result, 'primaryKey') || !Object.hasOwn(result, 'value')) {
      throw new Error('记录根节点缺少主键或记录值。');
    }
    return result;
  }

  globalThis.BackdropPhase0RecordCodec = Object.freeze({
    version: VERSION, encodeRecord, encodeRecordStream, decodeRecord,
    limits: Object.freeze({ maxRecordBytes: 16 * 1024 * 1024 })
  });
})();
