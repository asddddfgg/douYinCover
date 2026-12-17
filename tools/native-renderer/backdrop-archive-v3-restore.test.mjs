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
      'backdrop-phase0-archive-restore.js',
      'backdrop-phase0-quarantine.js'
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
      const archiveBytes = new Uint8Array(output.reduce((sum, part) => sum + part.byteLength, 0));
      let archiveOffset = 0;
      for (const part of output) { archiveBytes.set(part, archiveOffset); archiveOffset += part.byteLength; }
      const damagedBytes = archiveBytes.slice();
      const headerLength = new DataView(damagedBytes.buffer).getUint32(9, false);
      const firstChunkOffset = 13 + headerLength;
      const firstMetaLength = new DataView(damagedBytes.buffer).getUint32(firstChunkOffset + 5, false);
      const firstPayloadOffset = firstChunkOffset + 9 + firstMetaLength;
      damagedBytes[firstPayloadOffset] ^= 1;
      let damageError = null;
      try {
        await BackdropPhase0ArchiveRestore.restore({
          stream() { return new ReadableStream({ start(controller) { for (let offset = 0; offset < damagedBytes.length; offset += 65536) controller.enqueue(damagedBytes.slice(offset, offset + 65536)); controller.close(); } }); }
        }, { confirm: async () => true });
      } catch (error) { damageError = error; }
      const incomplete = damageError?.restoreDatabases?.[0];
      let incompleteCount = -1;
      if (incomplete) {
        const incompleteDb = await new Promise((resolve, reject) => {
          const request = indexedDB.open(incomplete.name);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        incompleteCount = await new Promise((resolve, reject) => {
          const tx = incompleteDb.transaction('assets', 'readonly');
          const request = tx.objectStore('assets').count();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        incompleteDb.close();
        await new Promise(resolve => {
          const request = indexedDB.deleteDatabase(incomplete.name);
          request.onsuccess = request.onerror = request.onblocked = () => resolve();
        });
      }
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
      const managerListed = await BackdropPhase0Quarantine.list();
      const managerSeesRestored = managerListed.includes(restoredDbName);
      let managerMismatchRejected = false;
      try { await BackdropPhase0Quarantine.deleteOne(restoredDbName, 'wrong-name'); }
      catch (error) { managerMismatchRejected = /确认名称不匹配/.test(error.message); }
      const remainsAfterMismatch = (await BackdropPhase0Quarantine.list()).includes(restoredDbName);
      const managedDeletion = await BackdropPhase0Quarantine.deleteOne(restoredDbName, restoredDbName);
      const absentAfterManagedDeletion = !(await BackdropPhase0Quarantine.list()).includes(restoredDbName);
      const deleteDb = name => new Promise(resolve => {
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = request.onerror = request.onblocked = () => resolve();
      });
      await deleteDb(sourceName);
      return {
        sourceLength: dataUrl.length,
        restoredLength: restoredValue?.data?.length || 0,
        prefix: restoredValue?.data?.slice(0, 22) || '',
        suffix: restoredValue?.data?.slice(-16) || '',
        export: { records: exported.totalRecords, chunks: exported.chunkCount, consistency: exported.consistency },
        verified: { valid: verified.valid, records: verified.recordCount, chunks: verified.chunkCount, version: verified.header.formatVersion },
        damagedRestore: { rejected: Boolean(damageError), error: damageError?.message || '', restoreDatabaseCount: damageError?.restoreDatabases?.length ?? -1, incomplete: incomplete?.complete === false, incompleteCount },
        restored: { records: restored.recordCount, complete: restored.databases[0].complete },
        manager: { listed: managerSeesRestored, mismatchRejected: managerMismatchRejected, remainsAfterMismatch, deleted: managedDeletion.deleted, absentAfterDeletion: absentAfterManagedDeletion }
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
    assert.equal(result.damagedRestore.rejected, true);
    assert.equal(result.damagedRestore.incomplete, true, JSON.stringify(result.damagedRestore));
    assert.equal(result.damagedRestore.incompleteCount, 0, 'corrupt segment must never be written into the quarantine database');
    assert.equal(result.restored.records, 1);
    assert.equal(result.restored.complete, true);
    assert.equal(result.manager.listed, true, 'manager must discover a database created by the real restore path');
    assert.equal(result.manager.mismatchRejected, true);
    assert.equal(result.manager.remainsAfterMismatch, true);
    assert.equal(result.manager.deleted, true);
    assert.equal(result.manager.absentAfterDeletion, true);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
