import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('archive exporter streams bounded IndexedDB batches into framed archive and rejects count changes', { timeout: 60000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'backdrop-archive-exporter-'));
  const html = path.join(root, 'exporter.html');
  const browser = await chromium.launch({ headless: true });
  let page;
  const dbName = 'phase0-exporter-' + Date.now();
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>archive exporter</title>');
    page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    for (const file of [
      'backdrop-phase0-record-codec.js',
      'backdrop-phase0-chunk-builder.js',
      'backdrop-phase0-archive-frames.js',
      'backdrop-phase0-cursor-reader.js',
      'backdrop-phase0-archive-exporter.js'
    ]) await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/' + file) });

    const result = await page.evaluate(async name => {
      const open = () => new Promise((resolve, reject) => {
        const request = indexedDB.open(name, 1);
        request.onupgradeneeded = () => request.result.createObjectStore('records', { keyPath: 'id' });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const db = await open();
      await new Promise((resolve, reject) => {
        const tx = db.transaction('records', 'readwrite');
        for (let id = 0; id < 70; id++) tx.objectStore('records').put({ id, label: 'record-' + id, binary: new Uint8Array([id, 7, 9]) });
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
      });
      db.close();
      localStorage.setItem('douyin_autosave_project_id', 'project-local-test');

      const parts = [];
      let closed = false, aborted = false;
      const sink = {
        async write(bytes) { parts.push(bytes.slice()); },
        async close() { closed = true; },
        async abort() { aborted = true; }
      };
      const summary = await BackdropPhase0ArchiveExporter.exportTo(sink, { onProgress() {} });
      const size = parts.reduce((sum, part) => sum + part.byteLength, 0);
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
      let decodedRecords = 0, decodedIds = [];
      const stream = new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } });
      const verified = await BackdropPhase0ArchiveFrames.createReader(stream).read(async chunk => {
        let at = 0;
        const view = new DataView(chunk.payload.buffer, chunk.payload.byteOffset, chunk.payload.byteLength);
        while (at < chunk.payload.byteLength) {
          const length = view.getUint32(at, false); at += 4;
          const row = BackdropPhase0RecordCodec.decodeRecord(chunk.payload.subarray(at, at + length));
          decodedIds.push(row.primaryKey);
          decodedRecords++;
          at += length;
        }
      });
      const header = verified.header;
      const dbHeader = header.databases.find(item => item.name === name);
      return {
        summary, closed, verifiedRecords: verified.totalRecords, decodedRecords,
        minId: Math.min(...decodedIds), maxId: Math.max(...decodedIds),
        declaredCount: dbHeader.stores[0].count,
        localStorage: header.localStorage,
        chunks: verified.chunkCount,
        consistency: header.consistency
      };
    }, dbName);

    assert.equal(result.closed, true);
    assert.equal(result.verifiedRecords, 70);
    assert.equal(result.decodedRecords, 70);
    assert.equal(result.minId, 0);
    assert.equal(result.maxId, 69);
    assert.equal(result.declaredCount, 70);
    assert.equal(result.localStorage[0].value, 'project-local-test');
    assert.equal(result.chunks, result.summary.chunkCount);
    assert.equal(result.consistency, 'operational-freeze-non-atomic-cross-database');

    const changed = await page.evaluate(async name => {
      const parts = [];
      let aborted = false, closed = false;
      const sink = {
        async write(bytes) { parts.push(bytes.slice()); },
        async close() { closed = true; },
        async abort() { aborted = true; }
      };
      let inserted = false;
      let message = '';
      try {
        await BackdropPhase0ArchiveExporter.exportTo(sink, {
          async onProgress(progress) {
            if (!inserted && progress.storeRecords >= 64) {
              inserted = true;
              const db = await new Promise((resolve, reject) => {
                const request = indexedDB.open(name);
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
              });
              await new Promise((resolve, reject) => {
                const tx = db.transaction('records', 'readwrite');
                tx.objectStore('records').put({ id: 1000, label: 'concurrent-add' });
                tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
              });
              db.close();
            }
          }
        });
      } catch (error) { message = error.message; }
      return { aborted, closed, inserted, message };
    }, dbName);
    assert.equal(changed.inserted, true);
    assert.equal(changed.aborted, true);
    assert.equal(changed.closed, false);
    assert.match(changed.message, /记录数|变化/);
  } finally {
    try {
      await page?.evaluate(name => new Promise(resolve => {
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = request.onerror = request.onblocked = () => resolve();
      }), dbName);
    } catch (_) {}
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
