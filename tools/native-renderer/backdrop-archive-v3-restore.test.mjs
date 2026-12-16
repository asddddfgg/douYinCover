import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('synthetic 30MiB Data-URL-shaped IndexedDB value verifies and restores through v3 segments', { timeout: 180000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'backdrop-archive-v3-large-'));
  const html = path.join(root, 'large.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>synthetic segmented restore</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    for (const file of [
      'backdrop-phase0-record-codec.js',
      'backdrop-phase0-chunk-builder.js',
      'backdrop-phase0-archive-frames.js',
      'backdrop-phase0-archive-restore.js'
    ]) await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/' + file) });

    const result = await page.evaluate(async () => {
      const sourceName = 'synthetic-large-asset-source';
      const primaryKey = 'synthetic-asset-0001';
      const dataUrl = 'data:image/png;base64,' + 'A'.repeat(30 * 1024 * 1024);
      const value = { id: primaryKey, type: 'sticker', name: 'synthetic-only', data: dataUrl, tags: [], source: 'test', colorable: false, createdAt: 1765843200000 };
      const header = {
        format: 'douyin-backdrop-archive', formatVersion: 3, encodingVersion: 1,
        exporterVersion: 'synthetic-large-record-test', createdAt: new Date().toISOString(),
        databases: [{ name: sourceName, version: 1, stores: [
          { name: 'assets', count: 1, keyPath: null, autoIncrement: false, indexes: [] }
        ] }],
        localStorage: [],
        limits: {
          chunkTargetBytes: 1048576, maxRecordBytes: 16777216, oversizeSingleRecord: true,
          segmentedRecordMaxBytes: 67108864, recordSegmentBytes: 262144,
          recordSegmentVersion: 1, restoreWorkingSetBytes: 268435456
        },
        consistency: 'operational-freeze-non-atomic-cross-database'
      };
      const builder = BackdropPhase0ChunkBuilder.create({
        databaseName: sourceName, storeName: 'assets', maxChunkBytes: 1048576,
        maxRecordBytes: 67108864, maxSegmentBytes: 262144
      });
      const output = [];
      const sink = { async write(bytes) { output.push(bytes.slice()); }, async close() {}, async abort() {} };
      const writer = BackdropPhase0ArchiveFrames.createWriter(sink, header);
      await writer.start();
      let chunkCount = 0, chain = BackdropPhase0ChunkBuilder.zeroChain;
      const stream = BackdropPhase0RecordCodec.encodeRecordStream(value, primaryKey, { maxRecordBytes: 67108864 });
      for await (const chunk of builder.pushStream(primaryKey, stream)) {
        await writer.writeChunk(chunk);
        chunkCount++;
        chain = chunk.header.chainSha256;
      }
      const tail = await builder.finish();
      if (tail) { await writer.writeChunk(tail); chunkCount++; chain = tail.header.chainSha256; }
      await writer.finish({
        complete: true, chunkCount, totalRecords: 1, finalChain: chain,
        endCounts: [{ databaseName: sourceName, storeName: 'assets', count: 1 }]
      });
      const file = {
        stream() {
          return new ReadableStream({
            start(controller) { for (const part of output) controller.enqueue(part); controller.close(); }
          });
        }
      };
      const verified = await BackdropPhase0ArchiveRestore.verify(file);
      const restored = await BackdropPhase0ArchiveRestore.restore(file, { confirm: async () => true });
      const restoredDbName = restored.databases[0].name;
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(restoredDbName);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const restoredValue = await new Promise((resolve, reject) => {
        const tx = db.transaction('assets', 'readonly');
        const request = tx.objectStore('assets').get(primaryKey);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      db.close();
      await new Promise(resolve => {
        const request = indexedDB.deleteDatabase(restoredDbName);
        request.onsuccess = request.onerror = request.onblocked = () => resolve();
      });
      return {
        sourceLength: dataUrl.length,
        restoredLength: restoredValue?.data?.length || 0,
        prefix: restoredValue?.data?.slice(0, 22) || '',
        suffix: restoredValue?.data?.slice(-16) || '',
        verified: { valid: verified.valid, records: verified.recordCount, chunks: verified.chunkCount },
        restored: { records: restored.recordCount, complete: restored.databases[0].complete },
        chunksWritten: chunkCount
      };
    });
    assert.equal(result.sourceLength, 30 * 1024 * 1024 + 'data:image/png;base64,'.length);
    assert.equal(result.restoredLength, result.sourceLength);
    assert.equal(result.prefix, 'data:image/png;base64,');
    assert.equal(result.suffix, 'A'.repeat(16));
    assert.equal(result.verified.valid, true);
    assert.equal(result.verified.records, 1);
    assert.ok(result.verified.chunks > 100);
    assert.equal(result.restored.records, 1);
    assert.equal(result.restored.complete, true);
    assert.equal(result.chunksWritten, result.verified.chunks);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
