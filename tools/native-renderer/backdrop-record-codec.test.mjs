import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('record codec round-trips structured-clone values and rejects encoded oversize records', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'backdrop-record-codec-'));
  const html = path.join(root, 'codec.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>record codec</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/backdrop-phase0-record-codec.js') });
    const result = await page.evaluate(async () => {
      const shared = { marker: 'shared-reference' };
      const cyclic = { name: 'cycle', shared, alsoShared: shared };
      cyclic.self = cyclic;
      const sparse = new Array(4);
      sparse[1] = undefined;
      sparse[3] = -0;
      sparse.extra = 'kept';
      const source = {
        undefinedValue: undefined, nan: NaN, positiveInfinity: Infinity,
        negativeInfinity: -Infinity, negativeZero: -0, bigint: 12345678901234567890n,
        validDate: new Date('2024-01-02T03:04:05.006Z'), invalidDate: new Date(NaN),
        bytes: new Uint16Array([1, 256, 65535]), view: new DataView(new Uint8Array([4, 5, 6]).buffer),
        blob: new Blob([new Uint8Array([0, 1, 2, 255])], { type: 'application/octet-stream' }),
        file: new File(['file-body'], 'sample.bin', { type: 'application/x-test', lastModified: 123456 }),
        map: new Map([[shared, new Set([1, 'two'])]]),
        sparse, cyclic, nullObject: Object.assign(Object.create(null), { safe: true }),
        special: Object.assign(Object.create(null), { ['__proto__']: 'ordinary-data', constructor: 'not-a-constructor' })
      };
      const encoded = await BackdropPhase0RecordCodec.encodeRecord(source, ['key', new Date('2025-01-01T00:00:00Z')]);
      const decoded = BackdropPhase0RecordCodec.decodeRecord(encoded);
      const v = decoded.value;
      return {
        encodedBytes: encoded.byteLength,
        key: decoded.primaryKey[0],
        keyDate: decoded.primaryKey[1] instanceof Date,
        undefinedValue: Object.hasOwn(v, 'undefinedValue') && v.undefinedValue === undefined,
        nan: Number.isNaN(v.nan), positiveInfinity: v.positiveInfinity === Infinity,
        negativeInfinity: v.negativeInfinity === -Infinity, negativeZero: Object.is(v.negativeZero, -0),
        bigint: v.bigint.toString(), validDate: v.validDate.toISOString(),
        invalidDate: Number.isNaN(v.invalidDate.getTime()),
        typed: Array.from(v.bytes), dataView: Array.from(new Uint8Array(v.view.buffer)),
        blob: { size: v.blob.size, type: v.blob.type },
        file: { name: v.file.name, type: v.file.type, lastModified: v.file.lastModified, body: await v.file.text() },
        map: v.map instanceof Map && v.map.get(v.cyclic.shared) instanceof Set,
        sparse: { length: v.sparse.length, has0: Object.hasOwn(v.sparse, 0), has1: Object.hasOwn(v.sparse, 1), has2: Object.hasOwn(v.sparse, 2), negativeZero: Object.is(v.sparse[3], -0), extra: v.sparse.extra },
        cycle: v.cyclic.self === v.cyclic && v.cyclic.shared === v.cyclic.alsoShared,
        nullPrototype: Object.getPrototypeOf(v.nullObject) === null,
        special: v.special.constructor, protoKey: Object.hasOwn(v.special, '__proto__') && v.special.__proto__
      };
    });
    assert.equal(result.key, 'key');
    assert.equal(result.keyDate, true);
    assert.equal(result.undefinedValue, true);
    assert.equal(result.nan, true);
    assert.equal(result.positiveInfinity, true);
    assert.equal(result.negativeInfinity, true);
    assert.equal(result.negativeZero, true);
    assert.equal(result.bigint, '12345678901234567890');
    assert.equal(result.validDate, '2024-01-02T03:04:05.006Z');
    assert.equal(result.invalidDate, true);
    assert.deepEqual(result.typed, [1, 256, 65535]);
    assert.deepEqual(result.dataView, [4, 5, 6]);
    assert.deepEqual(result.blob, { size: 4, type: 'application/octet-stream' });
    assert.deepEqual(result.file, { name: 'sample.bin', type: 'application/x-test', lastModified: 123456, body: 'file-body' });
    assert.equal(result.map, true);
    assert.deepEqual(result.sparse, { length: 4, has0: false, has1: true, has2: false, negativeZero: true, extra: 'kept' });
    assert.equal(result.cycle, true);
    assert.equal(result.nullPrototype, true);
    assert.equal(result.special, 'not-a-constructor');
    assert.equal(result.protoKey, 'ordinary-data');

    const oversize = await page.evaluate(async () => {
      try {
        await BackdropPhase0RecordCodec.encodeRecord({ text: 'x'.repeat(4096) }, 1, { maxRecordBytes: 1024 });
        return 'accepted';
      } catch (error) { return error.message; }
    });
    assert.match(oversize, /编码后超过配置的字节上限/);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});


test('incremental record JSON encoder preserves values and emits bounded chunks for a record larger than 16 MiB', { timeout: 60000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'backdrop-record-stream-'));
  const html = path.join(root, 'stream.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>record stream</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/backdrop-phase0-record-codec.js') });
    const result = await page.evaluate(async () => {
      const small = { text: 'prefix-' + '😀'.repeat(200) + '-suffix', nested: { quote: '"\\\\', control: '\\u0000\\n', values: [1, true, null] } };
      const legacy = await BackdropPhase0RecordCodec.encodeRecord(small, 'small-key');
      const pieces = [];
      let totalBytes = 0, maxChunkBytes = 0;
      for await (const part of BackdropPhase0RecordCodec.encodeRecordStream(small, 'small-key', { maxRecordBytes: 1024 * 1024, stringChunkChars: 257 })) {
        pieces.push(part);
        totalBytes += part.byteLength;
        maxChunkBytes = Math.max(maxChunkBytes, part.byteLength);
      }
      const streamedSmall = new Uint8Array(totalBytes);
      let offset = 0;
      for (const part of pieces) { streamedSmall.set(part, offset); offset += part.byteLength; }
      const smallDecoded = BackdropPhase0RecordCodec.decodeRecord(streamedSmall, { maxRecordBytes: 1024 * 1024 });

      const largeText = 'L'.repeat(18 * 1024 * 1024 - 37) + '😀' + 'R'.repeat(36);
      const largeParts = [];
      let largeBytes = 0, largestChunk = 0;
      for await (const part of BackdropPhase0RecordCodec.encodeRecordStream({ data: largeText, marker: 'synthetic-only' }, 'large-key', {
        maxRecordBytes: 24 * 1024 * 1024, stringChunkChars: 8192
      })) {
        largeParts.push(part);
        largeBytes += part.byteLength;
        largestChunk = Math.max(largestChunk, part.byteLength);
      }
      const encoded = new Uint8Array(largeBytes);
      offset = 0;
      for (const part of largeParts) { encoded.set(part, offset); offset += part.byteLength; }
      const decoded = BackdropPhase0RecordCodec.decodeRecord(encoded, { maxRecordBytes: 24 * 1024 * 1024 });
      let limitRejected = false;
      try {
        for await (const _ of BackdropPhase0RecordCodec.encodeRecordStream({ data: 'x'.repeat(4096) }, 'limit', {
          maxRecordBytes: 1024, stringChunkChars: 256
        })) {}
      } catch (error) { limitRejected = /流式编码后超过配置的字节上限/.test(error.message); }
      return {
        smallEqual: JSON.stringify(smallDecoded.value) === JSON.stringify(small),
        legacySmallBytes: legacy.byteLength, streamedSmallBytes: streamedSmall.byteLength,
        smallMaxChunkBytes: maxChunkBytes, largeBytes, largestChunk,
        largeLength: decoded.value.data.length,
        largeSuffix: decoded.value.data.slice(-36),
        limitRejected
      };
    });
    assert.equal(result.smallEqual, true);
    assert.equal(result.legacySmallBytes, result.streamedSmallBytes);
    assert.ok(result.smallMaxChunkBytes <= 1024);
    assert.ok(result.largeBytes > 16 * 1024 * 1024);
    assert.ok(result.largestChunk <= 8192 * 6);
    assert.equal(result.largeLength, 18 * 1024 * 1024 - 37 + 2 + 36);
    assert.equal(result.largeSuffix, 'R'.repeat(36));
    assert.equal(result.limitRejected, true);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});


test('incremental JSON escaping round-trips controls, quotes, slashes, BMP, non-BMP and isolated surrogates', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'backdrop-codec-escaping-'));
  const html = path.join(root, 'escaping.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8">');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/backdrop-phase0-record-codec.js') });
    const result = await page.evaluate(async () => {
      const text = 'quote:" slash:\\ control:\u0000\n\t\r BMP:汉字 nonBMP:😀 isolated-high:\uD800 isolated-low:\uDC00 end';
      const parts = [];
      let bytes = 0, largest = 0;
      for await (const part of BackdropPhase0RecordCodec.encodeRecordStream(
        { text }, 'escaping-key', { maxRecordBytes: 1024 * 1024, stringChunkChars: 257 }
      )) {
        parts.push(part);
        bytes += part.byteLength;
        largest = Math.max(largest, part.byteLength);
      }
      const encoded = new Uint8Array(bytes);
      let offset = 0;
      for (const part of parts) { encoded.set(part, offset); offset += part.byteLength; }
      const decoded = BackdropPhase0RecordCodec.decodeRecord(encoded, { maxRecordBytes: 1024 * 1024 });
      const legacy = await BackdropPhase0RecordCodec.encodeRecord({ text }, 'escaping-key');
      return {
        equal: decoded.value.text === text,
        encodedLength: encoded.byteLength,
        legacyLength: legacy.byteLength,
        largestChunk: largest,
        hasLoneHigh: decoded.value.text.charCodeAt(decoded.value.text.indexOf('isolated-high:') + 14) === 0xD800,
        hasLoneLow: decoded.value.text.charCodeAt(decoded.value.text.indexOf('isolated-low:') + 13) === 0xDC00
      };
    });
    assert.equal(result.equal, true);
    assert.equal(result.encodedLength, result.legacyLength);
    assert.ok(result.largestChunk <= 257 * 6);
    assert.equal(result.hasLoneHigh, true);
    assert.equal(result.hasLoneLow, true);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
