import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('late segment and footer corruption retain explicitly incomplete isolated databases', { timeout: 180000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'backdrop-archive-v3-quarantine-'));
  const html = path.join(root, 'quarantine.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>quarantine fault injection</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    for (const file of [
      'backdrop-phase0-record-codec.js',
      'backdrop-phase0-cursor-reader.js',
      'backdrop-phase0-chunk-builder.js',
      'backdrop-phase0-archive-frames.js',
      'backdrop-phase0-archive-exporter.js',
      'backdrop-phase0-quarantine.js',
      'backdrop-phase0-archive-restore.js'
    ]) await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/' + file) });

    const result = await page.evaluate(async () => {
      const sourceName = 'synthetic-late-corruption-source';
      const smallKey = '0000-small';
      const largeKey = 'synthetic-large';
      const sourceDb = await new Promise((resolve, reject) => {
        const request = indexedDB.open(sourceName, 1);
        request.onupgradeneeded = () => request.result.createObjectStore('assets');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = sourceDb.transaction('assets', 'readwrite');
        const store = tx.objectStore('assets');
        store.put({ id: smallKey, marker: 'small-record-survives-only-in-quarantine' }, smallKey);
        store.put({
          id: largeKey,
          data: 'data:image/png;base64,' + 'B'.repeat(30 * 1024 * 1024)
        }, largeKey);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
      sourceDb.close();

      const writes = [];
      const sink = { async write(bytes) { writes.push(bytes.slice()); }, async close() {}, async abort() {} };
      await BackdropPhase0ArchiveExporter.exportTo(sink, { storage: localStorage, onProgress: () => {} });
      const total = writes.reduce((sum, part) => sum + part.byteLength, 0);
      const archive = new Uint8Array(total);
      let at = 0;
      for (const part of writes) { archive.set(part, at); at += part.byteLength; }

      const headerLength = new DataView(archive.buffer).getUint32(9, false);
      let cursor = 13 + headerLength;
      let lastSegmentPayloadOffset = -1;
      let footerPayloadOffset = -1;
      while (cursor + 5 <= archive.length) {
        const type = archive[cursor];
        const length = new DataView(archive.buffer, cursor + 1, 4).getUint32(0, false);
        if (type === 2) {
          const metaLength = new DataView(archive.buffer, cursor + 5, 4).getUint32(0, false);
          const metaStart = cursor + 9;
          const meta = JSON.parse(new TextDecoder().decode(archive.subarray(metaStart, metaStart + metaLength)));
          const payloadOffset = metaStart + metaLength;
          if (meta.recordSegment?.final) lastSegmentPayloadOffset = payloadOffset;
          cursor += 5 + length;
        } else if (type === 3) {
          footerPayloadOffset = cursor + 5;
          break;
        } else {
          break;
        }
      }
      if (lastSegmentPayloadOffset < 0 || footerPayloadOffset < 0) throw new Error('synthetic archive frame scan failed');

      const makeFile = bytes => ({
        stream() {
          return new ReadableStream({
            start(controller) {
              for (let offset = 0; offset < bytes.length; offset += 65536) controller.enqueue(bytes.slice(offset, offset + 65536));
              controller.close();
            }
          });
        }
      });
      const inspectFailure = async bytes => {
        let failure = null;
        try { await BackdropPhase0ArchiveRestore.restore(makeFile(bytes), { confirm: async () => true }); }
        catch (error) { failure = error; }
        if (!failure) throw new Error('corrupted archive unexpectedly restored successfully');
        const quarantine = failure.restoreDatabases?.[0];
        if (!quarantine || quarantine.complete !== false) throw new Error('failed restore did not report an incomplete quarantine database');
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(quarantine.name);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const snapshot = await new Promise((resolve, reject) => {
          const tx = db.transaction('assets', 'readonly');
          const store = tx.objectStore('assets');
          const count = store.count();
          const small = store.get(smallKey);
          const large = store.get(largeKey);
          tx.oncomplete = () => resolve({ count: count.result, small: small.result, large: large.result });
          tx.onerror = () => reject(tx.error);
        });
        db.close();
        await new Promise(resolve => {
          const request = indexedDB.deleteDatabase(quarantine.name);
          request.onsuccess = request.onerror = request.onblocked = () => resolve();
        });
        return {
          rejected: true,
          markedIncomplete: quarantine.complete === false,
          count: snapshot.count,
          smallRecordPresent: Boolean(snapshot.small),
          largeRecordPresent: Boolean(snapshot.large),
          message: failure.message
        };
      };

      const damagedSegment = archive.slice();
      damagedSegment[lastSegmentPayloadOffset] ^= 1;
      const segmentFailure = await inspectFailure(damagedSegment);

      const damagedFooter = archive.slice();
      damagedFooter[footerPayloadOffset] ^= 1;
      const footerFailure = await inspectFailure(damagedFooter);

      await new Promise(resolve => {
        const request = indexedDB.deleteDatabase(sourceName);
        request.onsuccess = request.onerror = request.onblocked = () => resolve();
      });
      return { segmentFailure, footerFailure };
    });

    assert.equal(result.segmentFailure.rejected, true);
    assert.equal(result.segmentFailure.markedIncomplete, true);
    assert.equal(result.segmentFailure.count, 1, 'the earlier small record may remain only in the incomplete quarantine database');
    assert.equal(result.segmentFailure.smallRecordPresent, true);
    assert.equal(result.segmentFailure.largeRecordPresent, false, 'the large logical record must not be written before its final segment validates');
    assert.equal(result.footerFailure.rejected, true);
    assert.equal(result.footerFailure.markedIncomplete, true);
    assert.equal(result.footerFailure.count, 2, 'Footer corruption after record writes must still leave the database marked incomplete');
    assert.equal(result.footerFailure.smallRecordPresent, true);
    assert.equal(result.footerFailure.largeRecordPresent, true);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
