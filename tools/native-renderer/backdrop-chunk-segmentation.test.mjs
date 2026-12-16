import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('chunk builder streams bounded segments and counts one logical record only at final segment', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'backdrop-chunk-segments-'));
  const html = path.join(root, 'segments.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8">');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/backdrop-phase0-chunk-builder.js') });
    const result = await page.evaluate(async () => {
      const builder = BackdropPhase0ChunkBuilder.create({
        databaseName: 'synthetic-db', storeName: 'assets',
        maxChunkBytes: 64, maxRecordBytes: 128, maxSegmentBytes: 8
      });
      await builder.push(1, new TextEncoder().encode('small'));
      const source = async function* () {
        yield new Uint8Array([0,1,2,3,4,5,6]);
        yield new Uint8Array([7,8,9,10,11,12,13,14,15,16]);
        yield new Uint8Array([17,18,19,20,21,22,23,24]);
      };
      const chunks = [];
      for await (const chunk of builder.pushStream(2, source())) chunks.push(chunk);
      const tail = await builder.finish();
      if (tail) chunks.push(tail);
      const hex = bytes => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
      let manifest = '0'.repeat(64);
      const segments = [];
      for (const chunk of chunks.filter(x => x.header.recordSegment)) {
        const seg = chunk.header.recordSegment;
        const partHash = hex(await crypto.subtle.digest('SHA-256', chunk.payload));
        const next = hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify({
          previous: manifest, partIndex: seg.partIndex, partBytes: seg.partBytes, partSha256: partHash
        }))));
        segments.push({
          index: seg.partIndex, bytes: chunk.payload.length, recordCount: chunk.header.recordCount,
          partValid: partHash === seg.partSha256, final: seg.final,
          totalBytes: seg.totalBytes, partCount: seg.partCount,
          manifestValid: seg.final ? seg.manifestSha256 === next : true
        });
        manifest = next;
      }
      const small = chunks.find(x => !x.header.recordSegment);
      return {
        sequence: chunks.map(x => x.header.sequence),
        counts: chunks.map(x => x.header.recordCount),
        smallPayload: Array.from(small.payload),
        segments,
        segmentLengths: chunks.filter(x => x.header.recordSegment).map(x => x.payload.length),
        state: builder.getState()
      };
    });
    assert.deepEqual(result.sequence, [0, 1, 2, 3, 4]);
    assert.deepEqual(result.counts, [1, 0, 0, 0, 1]);
    assert.deepEqual(result.smallPayload.slice(4), Array.from(new TextEncoder().encode('small')));
    assert.deepEqual(result.segmentLengths, [8, 8, 8, 1]);
    assert.deepEqual(result.segments.map(x => x.index), [0, 1, 2, 3]);
    assert.ok(result.segments.every(x => x.partValid && x.manifestValid));
    assert.deepEqual(result.segments.map(x => x.recordCount), [0, 0, 0, 1]);
    assert.equal(result.segments.at(-1).final, true);
    assert.equal(result.segments.at(-1).totalBytes, 25);
    assert.equal(result.segments.at(-1).partCount, 4);
    assert.equal(result.state.bufferedRecords, 0);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('chunk builder rejects streamed records beyond the configured logical-record cap', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'backdrop-chunk-segment-cap-'));
  const html = path.join(root, 'cap.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8">');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/backdrop-phase0-chunk-builder.js') });
    const rejected = await page.evaluate(async () => {
      const builder = BackdropPhase0ChunkBuilder.create({
        databaseName: 'synthetic-db', storeName: 'assets',
        maxChunkBytes: 16, maxRecordBytes: 32, maxSegmentBytes: 8
      });
      async function* tooLarge() { yield new Uint8Array(20); yield new Uint8Array(13); }
      try { for await (const _ of builder.pushStream(1, tooLarge())) {} }
      catch (error) { return /超过配置的安全上限/.test(error.message); }
      return false;
    });
    assert.equal(rejected, true);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
