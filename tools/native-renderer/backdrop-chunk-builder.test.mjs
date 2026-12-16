import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('chunk builder bounds payloads, preserves order, supports exclusive oversize records and hash chaining', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'backdrop-chunk-builder-'));
  const html = path.join(root, 'chunk.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>chunk builder</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/backdrop-phase0-chunk-builder.js') });
    const result = await page.evaluate(async () => {
      const builder = BackdropPhase0ChunkBuilder.create({
        databaseName: 'test-db', storeName: 'records',
        maxChunkBytes: 16, maxRecordBytes: 64
      });
      const chunks = [];
      for (let i = 0; i < 3; i++) {
        const emitted = await builder.push(i, new TextEncoder().encode('record' + i));
        chunks.push(...emitted);
      }
      chunks.push(await builder.finish());
      const oversizedBuilder = BackdropPhase0ChunkBuilder.create({
        databaseName: 'test-db', storeName: 'large',
        maxChunkBytes: 8, maxRecordBytes: 64, firstSequence: 3,
        previousChain: chunks[2].header.chainSha256
      });
      const oversized = await oversizedBuilder.push('big', new Uint8Array(20).fill(7));
      const oversizedTail = await oversizedBuilder.finish();
      const all = [...chunks, ...oversized, oversizedTail].filter(Boolean);
      const decoded = await Promise.all(all.map(async chunk => {
        const rows = [];
        let offset = 0;
        const view = new DataView(chunk.payload.buffer, chunk.payload.byteOffset, chunk.payload.byteLength);
        while (offset < chunk.payload.byteLength) {
          const size = view.getUint32(offset, false); offset += 4;
          rows.push(Array.from(chunk.payload.subarray(offset, offset + size)));
          offset += size;
        }
        const hex = bytes => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
        const payloadHash = hex(await crypto.subtle.digest('SHA-256', chunk.payload));
        const { chainSha256, ...metadata } = chunk.header;
        const chainHash = hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(metadata))));
        return { header: chunk.header, rows, integrity: payloadHash === chunk.header.payloadSha256 && chainHash === chainSha256 };
      }));

      const orderBuilder = BackdropPhase0ChunkBuilder.create({
        databaseName: 'test-db', storeName: 'key-order', maxChunkBytes: 64
      });
      await orderBuilder.push([1, 'a'], new TextEncoder().encode('a'));
      await orderBuilder.push([1, 'b'], new TextEncoder().encode('b'));
      let duplicateRejected = false;
      try { await orderBuilder.push([1, 'b'], new TextEncoder().encode('dup')); }
      catch (error) { duplicateRejected = /严格递增/.test(error.message); }
      let descendingRejected = false;
      try { await orderBuilder.push([1, 'aa'], new TextEncoder().encode('back')); }
      catch (error) { descendingRejected = /严格递增/.test(error.message); }
      const orderTail = await orderBuilder.finish();
      const mixedBuilder = BackdropPhase0ChunkBuilder.create({
        databaseName: 'test-db', storeName: 'mixed-key-order', maxChunkBytes: 64
      });
      await mixedBuilder.push(1, new TextEncoder().encode('n'));
      await mixedBuilder.push(new Date('2024-01-01T00:00:00.000Z'), new TextEncoder().encode('d'));
      await mixedBuilder.push('a', new TextEncoder().encode('s'));
      await mixedBuilder.push(new Uint8Array([1]).buffer, new TextEncoder().encode('b'));
      await mixedBuilder.push([1], new TextEncoder().encode('a'));
      await mixedBuilder.finish();

      return {
        duplicateRejected, descendingRejected, orderTailCount: orderTail.header.recordCount,
        chunks: decoded.map(x => ({
          sequence: x.header.sequence, count: x.header.recordCount,
          payloadLength: x.header.payloadLength, first: x.header.firstKey,
          last: x.header.lastKey, previous: x.header.previousChain,
          chain: x.header.chainSha256, rows: x.rows, integrity: x.integrity
        })),
        buffered: builder.getState().bufferedRecords
      };
    });
    assert.deepEqual(result.chunks.map(x => x.sequence), [0, 1, 2, 3]);
    assert.deepEqual(result.chunks.map(x => x.count), [1, 1, 1, 1]);
    assert.deepEqual(result.chunks.map(x => x.rows[0]), [
      Array.from(new TextEncoder().encode('record0')),
      Array.from(new TextEncoder().encode('record1')),
      Array.from(new TextEncoder().encode('record2')),
      Array(20).fill(7)
    ]);
    assert.ok(result.chunks.slice(0, 3).every(x => x.payloadLength <= 16));
    assert.equal(result.chunks[3].payloadLength, 24);
    assert.deepEqual(result.chunks.map(x => x.previous), [
      '0'.repeat(64), result.chunks[0].chain, result.chunks[1].chain, result.chunks[2].chain
    ]);
    assert.equal(result.chunks[0].first.type, 'number');
    assert.equal(result.chunks[2].last.value, 2);
    assert.equal(result.chunks[3].first.value, 'big');
    assert.equal(result.buffered, 0);
    assert.equal(result.duplicateRejected, true);
    assert.equal(result.descendingRejected, true);
    assert.equal(result.orderTailCount, 2);
    assert.ok(result.chunks.every(x => /^[0-9a-f]{64}$/.test(x.chain) && x.integrity));
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
