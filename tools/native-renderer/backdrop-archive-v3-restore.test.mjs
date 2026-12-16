import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('official exporter streams a synthetic 30MiB IndexedDB asset through v3 archive and isolated restore', { timeout: 180000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'backdrop-archive-v3-official-'));
  const html = path.join(root, 'official.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>official segmented export integration</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    for (const file of [
      'backdrop-phase0-record-codec.js',
      'backdrop-phase0-cursor-reader.js',
      'backdrop-phase0-chunk-builder.js',
      'backdrop-phase0-archive-frames.js',
      'backdrop-phase0-archive-exporter.js',
      'backdrop-phase0-archive-restore.js'
    ]) await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/' + file) });

    const result = await page.evaluate(async () => {
      const sourceName = 'synthetic-official-large-asset';
      const primaryKey = 'synthetic-asset-0001';
      const dataUrl = 'data:image/png;base64,' + 'A'.repeat(30 * 1024 * 1024);
      const value = { id: primaryKey, type: 'sticker', name: 'synthetic-only', data: dataUrl, tags: [], source: 'test', colorable: false, createdAt: 1765843200000 };
      const sourceDb = await new Promise((resolve, reject) => {
        const request = indexedDB.open(sourceName, 1);
        request.onupgradeneeded = () => request.result.createObjectStore('assets');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = sourceDb.transaction('assets', 'readwrite');
        tx.objectStore('assets').put(value, primaryKey);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
      sourceDb.close();

      const output = [];
      const sink = { async write(bytes) { output.push(bytes.slice()); }, async close() {}, async abort() {} };
      const exported = await BackdropPhase0ArchiveExporter.exportTo(sink, {
        storage: localStorage,
        onProgress: () => {}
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
      const deleteDb = name => new Promise(resolve => {
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = request.onerror = request.onblocked = () => resolve();
      });
      await deleteDb(restoredDbName);
      await deleteDb(sourceName);
      return {
        sourceLength: dataUrl.length,
        restoredLength: restoredValue?.data?.length || 0,
        prefix: restoredValue?.data?.slice(0, 22) || '',
        suffix: restoredValue?.data?.slice(-16) || '',
        export: { records: exported.totalRecords, chunks: exported.chunkCount, consistency: exported.consistency },
        verified: { valid: verified.valid, records: verified.recordCount, chunks: verified.chunkCount, version: verified.header.formatVersion },
        restored: { records: restored.recordCount, complete: restored.databases[0].complete }
      };
    });
    assert.equal(result.sourceLength, 30 * 1024 * 1024 + 'data:image/png;base64,'.length);
    assert.equal(result.restoredLength, result.sourceLength);
    assert.equal(result.prefix, 'data:image/png;base64,');
    assert.equal(result.suffix, 'A'.repeat(16));
    assert.equal(result.export.records, 1);
    assert.ok(result.export.chunks > 100);
    assert.equal(result.verified.valid, true);
    assert.equal(result.verified.version, 3);
    assert.equal(result.verified.records, 1);
    assert.equal(result.verified.chunks, result.export.chunks);
    assert.equal(result.restored.records, 1);
    assert.equal(result.restored.complete, true);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
