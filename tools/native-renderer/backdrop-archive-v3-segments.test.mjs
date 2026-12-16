import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('archive v3 writes and reads compact records plus ordered bounded segments', { timeout: 60000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'backdrop-archive-v3-'));
  const html = path.join(root, 'v3.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8">');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    for (const file of ['backdrop-phase0-chunk-builder.js', 'backdrop-phase0-archive-frames.js']) {
      await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/' + file) });
    }
    const result = await page.evaluate(async () => {
      const dbName = 'synthetic-segment-db';
      const header = {
        format: 'douyin-backdrop-archive', formatVersion: 3, encodingVersion: 1,
        exporterVersion: 'v3-segment-test', createdAt: '2026-12-16T00:00:00.000Z',
        databases: [{ name: dbName, version: 1, stores: [{ name: 'assets', count: 2 }] }],
        limits: {
          chunkTargetBytes: 1048576, maxRecordBytes: 16777216, oversizeSingleRecord: true,
          segmentedRecordMaxBytes: 67108864, recordSegmentBytes: 262144,
          recordSegmentVersion: 1, restoreWorkingSetBytes: 268435456
        },
        consistency: 'operational-freeze-non-atomic-cross-database'
      };
      const builder = BackdropPhase0ChunkBuilder.create({
        databaseName: dbName, storeName: 'assets', maxChunkBytes: 1048576,
        maxRecordBytes: 67108864, maxSegmentBytes: 262144
      });
      await builder.push(1, new Uint8Array([9, 8, 7]));
      async function* source() {
        let left = 600000, marker = 1;
        while (left) {
          const size = Math.min(50000, left);
          yield new Uint8Array(size).fill(marker++ % 251);
          left -= size;
        }
      }
      const chunks = [];
      for await (const chunk of builder.pushStream(2, source())) chunks.push(chunk);
      const tail = await builder.finish();
      if (tail) chunks.push(tail);

      const writes = [];
      const sink = { async write(bytes) { writes.push(bytes.slice()); }, async close() {}, async abort() {} };
      const writer = BackdropPhase0ArchiveFrames.createWriter(sink, header);
      await writer.start();
      for (const chunk of chunks) await writer.writeChunk(chunk);
      const finalChain = chunks.at(-1).header.chainSha256;
      await writer.finish({
        complete: true, chunkCount: chunks.length, totalRecords: 2, finalChain,
        endCounts: [{ databaseName: dbName, storeName: 'assets', count: 2 }]
      });
      const totalBytes = writes.reduce((n, x) => n + x.length, 0);
      const archive = new Uint8Array(totalBytes);
      let offset = 0;
      for (const part of writes) { archive.set(part, offset); offset += part.length; }
      const stream = bytes => new ReadableStream({
        start(controller) { for (let i = 0; i < bytes.length; i += 77777) controller.enqueue(bytes.slice(i, i + 77777)); controller.close(); }
      });
      const observed = [];
      const joinParts = parts => {
        const length = parts.reduce((sum, part) => sum + part.length, 0);
        const bytes = new Uint8Array(length);
        let at = 0;
        for (const part of parts) { bytes.set(part, at); at += part.length; }
        return bytes;
      };
      const headerParts = writes.slice(0, 3);
      const footerParts = writes.slice(3 + chunks.length * 4);
      const chunkParts = chunks.map((_, index) => writes.slice(3 + index * 4, 3 + (index + 1) * 4));
      const rejects = async parts => {
        try { await BackdropPhase0ArchiveFrames.createReader(stream(joinParts(parts))).read(); return false; }
        catch (_) { return true; }
      };
      const missingRejected = await rejects([
        ...headerParts, ...chunkParts[0], ...chunkParts[1],
        ...chunkParts.slice(3).flat(), ...footerParts
      ]);
      const duplicateRejected = await rejects([
        ...headerParts, ...chunkParts[0], ...chunkParts[1], ...chunkParts[1],
        ...chunkParts.slice(2).flat(), ...footerParts
      ]);
      const reorderedRejected = await rejects([
        ...headerParts, ...chunkParts[0], ...chunkParts[2], ...chunkParts[1],
        ...chunkParts.slice(3).flat(), ...footerParts
      ]);
      const parsed = await BackdropPhase0ArchiveFrames.createReader(stream(archive)).read(chunk => {
        observed.push({
          count: chunk.header.recordCount,
          segment: chunk.header.recordSegment || null,
          bytes: chunk.payload.length
        });
      });
      let badFinalRejected = false;
      const final = chunks.at(-1);
      const invalidFinal = {
        header: { ...final.header, sequence: 0, previousChain: '0'.repeat(64), recordSegment: { ...final.header.recordSegment, partCount: final.header.recordSegment.partCount + 1 } },
        payload: final.payload
      };
      try {
        const badWriter = BackdropPhase0ArchiveFrames.createWriter({ async write() {}, async close() {}, async abort() {} }, header);
        await badWriter.writeChunk(invalidFinal);
      } catch (error) { badFinalRejected = /最终分段/.test(error.message); }
      let invalidHeaderRejected = false;
      try {
        BackdropPhase0ArchiveFrames.createWriter({ async write() {}, async close() {}, async abort() {} }, {
          ...header, limits: { ...header.limits, recordSegmentBytes: 524288 }
        });
      } catch (error) { invalidHeaderRejected = /v3分段记录容量/.test(error.message); }
      let tamperedRejected = false;
      try {
        const bad = archive.slice();
        bad[bad.length - 10] ^= 1;
        await BackdropPhase0ArchiveFrames.createReader(stream(bad)).read();
      } catch (_) { tamperedRejected = true; }
      return {
        parsed: { version: parsed.header.formatVersion, chunks: parsed.chunkCount, records: parsed.totalRecords },
        observed, badFinalRejected, invalidHeaderRejected, tamperedRejected, missingRejected, duplicateRejected, reorderedRejected,
        partCount: final.header.recordSegment.partCount,
        totalBytes: final.header.recordSegment.totalBytes
      };
    });
    assert.deepEqual(result.parsed, { version: 3, chunks: 4, records: 2 });
    assert.deepEqual(result.observed.map(x => x.count), [1, 0, 0, 1]);
    assert.equal(result.observed.filter(x => x.segment).length, 3);
    assert.ok(result.observed.filter(x => x.segment).every(x => x.bytes <= 262144));
    assert.equal(result.partCount, 3);
    assert.equal(result.totalBytes, 600000);
    assert.equal(result.badFinalRejected, true);
    assert.equal(result.invalidHeaderRejected, true);
    assert.equal(result.tamperedRejected, true);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
