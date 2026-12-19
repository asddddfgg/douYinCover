test('read-only size diagnostic identifies oversized IndexedDB records without exposing record contents', { timeout: 60000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'backdrop-record-size-'));
  const html = path.join(root, 'size.html');
  const browser = await chromium.launch({ headless: true });
  const dbName = 'phase0-size-' + Date.now();
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8">');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/backdrop-phase0-cursor-reader.js') });
    const result = await page.evaluate(async name => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('assets');
      const db = await new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('assets', 'readwrite');
        tx.objectStore('assets').put({ blob: new Blob([new Uint8Array(17 * 1024 * 1024)]), secret: 'must-not-be-returned' }, 'a-blob-key');
      tx.objectStore('assets').put({ data: 'x'.repeat(18 * 1024 * 1024), secret: 'also-must-not-be-returned' }, 'b-string-key');
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
      });
      db.close();
      const diagnostic = await BackdropPhase0CursorReader.inspectLargestRecords({ databaseName: name, storeName: 'assets', maxRecordBytes: 16 * 1024 * 1024 });
      const batchError = await BackdropPhase0CursorReader.readBatch({
        databaseName: name, storeName: 'assets', maxBatchBytes: 1024 * 1024, maxRecordBytes: 16 * 1024 * 1024
      }).then(() => '', error => error.message);
      return { diagnostic, batchError };
    }, dbName);
    const diagnosticResult = result.diagnostic;
    assert.equal(diagnosticResult.scanned, 2);
    assert.equal(diagnosticResult.oversizedCount, 2);
    assert.equal(diagnosticResult.largest[0].keyType, 'string');
    assert.ok(diagnosticResult.largest[0].estimatedBytes > 16 * 1024 * 1024);
    assert.equal(diagnosticResult.largest[0].valueShape.rootKind, 'Object');
    assert.ok(diagnosticResult.largest[0].valueShape.components.some(item => item.kind === 'string' && item.estimatedBytes >= 18 * 1024 * 1024));
    assert.ok(diagnosticResult.largest[1].valueShape.components.some(item => item.kind === 'Blob' && item.estimatedBytes === 17 * 1024 * 1024));
    assert.equal(JSON.stringify(diagnosticResult).includes('also-must-not-be-returned'), false);
    assert.equal(JSON.stringify(diagnosticResult).includes('must-not-be-returned'), false);
    const unchanged = await page.evaluate(async name => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(name);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const count = await new Promise((resolve, reject) => {
        const tx = db.transaction('assets', 'readonly');
        const request = tx.objectStore('assets').count();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      db.close();
      return count;
    }, dbName);
    assert.equal(unchanged, 2, 'read-only diagnostic must not mutate the source store');
    assert.match(result.batchError, /数据库=.*对象仓库=assets；估算大小=.*字节；上限=16777216字节；主键类型=string/);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, open, readFile, stat, rename, unlink } from 'node:fs/promises';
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


test('archive exporter writes, closes, reopens and verifies bytes on a real disk file', { timeout: 60000 }, async () => {
  const { open, readFile, stat, rm, rename, unlink } = await import('node:fs/promises');
  const root = await mkdtemp(path.join(os.tmpdir(), 'backdrop-archive-disk-'));
  const html = path.join(root, 'disk-roundtrip.html');
  const archivePath = path.join(root, 'roundtrip.dycbak');
  const pendingPath = archivePath + '.pending';
  const browser = await chromium.launch({ headless: true });
  let handle;
  const dbName = 'phase0-disk-' + Date.now();
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8">');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    for (const file of [
      'backdrop-phase0-record-codec.js',
      'backdrop-phase0-chunk-builder.js',
      'backdrop-phase0-archive-frames.js',
      'backdrop-phase0-cursor-reader.js',
      'backdrop-phase0-archive-exporter.js'
    ]) await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/' + file) });

    handle = await open(pendingPath, 'w');
    await page.exposeFunction('__phase0DiskWrite', async bytes => {
      const buffer = Buffer.from(bytes); let offset = 0; while (offset < buffer.length) { const result = await handle.write(buffer, offset); if (!result.bytesWritten) throw new Error('disk write made no progress'); offset += result.bytesWritten; }
    });
    await page.exposeFunction('__phase0DiskClose', async () => {
      await handle.sync();
      await handle.close();
      handle = null;
      await rename(pendingPath, archivePath);
    });
    await page.exposeFunction('__phase0DiskAbort', async () => {
      if (handle) { await handle.close(); handle = null; }
      await unlink(pendingPath).catch(() => {});
    });

    const result = await page.evaluate(async name => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('records', { keyPath: 'id' });
      const db = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('records', 'readwrite');
        for (let id = 0; id < 149; id++) tx.objectStore('records').put({
          id, title: 'disk-record-' + id, bytes: new Uint8Array([id & 255, 17, 29])
        });
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
      });
      db.close();

      const sink = {
        async write(bytes) { await globalThis.__phase0DiskWrite(Array.from(bytes)); },
        async close() { await globalThis.__phase0DiskClose(); },
        async abort() { await globalThis.__phase0DiskAbort(); }
      };
      const exported = await BackdropPhase0ArchiveExporter.exportTo(sink);
      return exported;
    }, dbName);

    const info = await stat(archivePath);
    assert.ok(info.size > 0, 'successful archive must not be empty');
    assert.ok(info.size > 8, 'successful archive must contain framed bytes');
    const diskBytes = await readFile(archivePath);
    const verified = await page.evaluate(async bytes => {
      const input = new Uint8Array(bytes);
      const stream = new ReadableStream({
        start(controller) { controller.enqueue(input); controller.close(); }
      });
      let decoded = 0;
      const result = await BackdropPhase0ArchiveFrames.createReader(stream).read(async chunk => {
        let offset = 0;
        const view = new DataView(chunk.payload.buffer, chunk.payload.byteOffset, chunk.payload.byteLength);
        while (offset < chunk.payload.byteLength) {
          const length = view.getUint32(offset, false); offset += 4;
          BackdropPhase0RecordCodec.decodeRecord(chunk.payload.subarray(offset, offset + length));
          offset += length;
          decoded++;
        }
      });
      return { records: result.totalRecords, chunks: result.chunkCount, decoded };
    }, Array.from(diskBytes));

    assert.equal(result.totalRecords, 149);
    assert.equal(verified.records, 149);
    assert.equal(verified.decoded, 149);
    assert.ok(verified.chunks > 0);
  } finally {
    if (handle) await handle.close();
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('archive exporter writes the archive header before the first cursor batch and aborts without overwriting an existing backup', { timeout: 60000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'backdrop-archive-failure-'));
  const html = path.join(root, 'failure.html');
  const archivePath = path.join(root, 'existing-backup.dycbak');
  const pendingPath = archivePath + '.pending';
  const browser = await chromium.launch({ headless: true });
  let handle;
  const dbName = 'phase0-failure-' + Date.now();
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8">');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    for (const file of [
      'backdrop-phase0-record-codec.js',
      'backdrop-phase0-chunk-builder.js',
      'backdrop-phase0-archive-frames.js',
      'backdrop-phase0-cursor-reader.js',
      'backdrop-phase0-archive-exporter.js'
    ]) await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/' + file) });
    const originalBytes = Buffer.from('previous-valid-backup-must-survive');
    await writeFile(archivePath, originalBytes);
    handle = await open(pendingPath, 'w');
    await page.exposeFunction('__phase0FailureWrite', async bytes => { const buffer = Buffer.from(bytes); let offset = 0; while (offset < buffer.length) { const result = await handle.write(buffer, offset); if (!result.bytesWritten) throw new Error('disk write made no progress'); offset += result.bytesWritten; } });
    await page.exposeFunction('__phase0FailureClose', async () => { await handle.sync(); await handle.close(); handle = null; await rename(pendingPath, archivePath); });
    await page.exposeFunction('__phase0FailureAbort', async () => { if (handle) { await handle.close(); handle = null; } await unlink(pendingPath).catch(() => {}); });
    const outcome = await page.evaluate(async name => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('records', { keyPath: 'id' });
      const db = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('records', 'readwrite');
        tx.objectStore('records').put({ id: 1, value: 'force failure after archive header' });
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
      });
      db.close();
      let bytesWritten = 0;
      const sink = {
        async write(bytes) { bytesWritten += bytes.byteLength; await globalThis.__phase0FailureWrite(Array.from(bytes)); },
        async close() { await globalThis.__phase0FailureClose(); },
        async abort() { await globalThis.__phase0FailureAbort(); }
      };
      try {
        await BackdropPhase0ArchiveExporter.exportTo(sink, {
          onProgress(progress) {
            if (progress.stage === '读取记录批次') throw new Error('injected first-batch failure');
          }
        });
        return { succeeded: true, bytesWritten };
      } catch (error) {
        return { succeeded: false, phase: error.phase, message: error.message, bytesWritten };
      }
    }, dbName);
    assert.equal(outcome.succeeded, false);
    assert.equal(outcome.phase, '读取记录批次');
    assert.match(outcome.message, /injected first-batch failure/);
    assert.ok(outcome.bytesWritten > 0, 'Magic and Header must already have been written before the first cursor read');
    const retainedBytes = await readFile(archivePath);
    assert.deepEqual(retainedBytes, originalBytes, 'failure must not overwrite the existing backup');
    await assert.rejects(stat(pendingPath), { code: 'ENOENT' });
  } finally {
    if (handle) await handle.close();
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});


test('archive exporter never reports success when the real sink close fails', { timeout: 60000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'backdrop-archive-close-failure-'));
  const html = path.join(root, 'close-failure.html');
  const browser = await chromium.launch({ headless: true });
  const dbName = 'phase0-close-failure-' + Date.now();
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8">');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    for (const file of [
      'backdrop-phase0-record-codec.js',
      'backdrop-phase0-chunk-builder.js',
      'backdrop-phase0-archive-frames.js',
      'backdrop-phase0-cursor-reader.js',
      'backdrop-phase0-archive-exporter.js'
    ]) await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/' + file) });
    const outcome = await page.evaluate(async name => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('records', { keyPath: 'id' });
      const db = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('records', 'readwrite');
        tx.objectStore('records').put({ id: 1, value: 'close must succeed' });
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
      });
      db.close();
      let closeCalls = 0, abortCalls = 0, bytesWritten = 0;
      const sink = {
        async write(bytes) { bytesWritten += bytes.byteLength; },
        async close() { closeCalls++; throw new Error('injected disk close failure'); },
        async abort() { abortCalls++; }
      };
      try {
        await BackdropPhase0ArchiveExporter.exportTo(sink);
        return { succeeded: true, closeCalls, abortCalls, bytesWritten };
      } catch (error) {
        return { succeeded: false, phase: error.phase, message: error.message, closeCalls, abortCalls, bytesWritten };
      }
    }, dbName);
    assert.equal(outcome.succeeded, false);
    assert.equal(outcome.phase, '写入Footer、EOF并关闭文件');
    assert.match(outcome.message, /injected disk close failure/);
    assert.equal(outcome.closeCalls, 1);
    assert.equal(outcome.abortCalls, 1);
    assert.ok(outcome.bytesWritten > 0);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});


test('filesystem directory handles are diagnosed and restored as explicit reselection markers', { timeout: 60000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'backdrop-fs-handle-'));
  const html = path.join(root, 'fs-handle.html');
  const browser = await chromium.launch({ headless: true });
  const dbName = 'phase0-fs-handle-' + Date.now();
  const { createServer } = await import('node:http');
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><meta charset="utf-8">');
  });
  let page;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    page = await browser.newPage();
    await page.goto('http://127.0.0.1:' + server.address().port + '/');
    for (const file of [
      'backdrop-phase0-record-codec.js',
      'backdrop-phase0-chunk-builder.js',
      'backdrop-phase0-archive-frames.js',
      'backdrop-phase0-cursor-reader.js',
      'backdrop-phase0-archive-exporter.js',
      'backdrop-phase0-quarantine.js',
      'backdrop-phase0-archive-restore.js'
    ]) await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/' + file) });

    const outcome = await page.evaluate(async name => {
      if (typeof navigator.storage?.getDirectory !== 'function') throw new Error('Chromium must expose OPFS for a real FileSystemDirectoryHandle test');
      const opfsRoot = await navigator.storage.getDirectory();
      const mockNativeHandle = await opfsRoot.getDirectoryHandle('private-export-folder', { create: true });
      if (mockNativeHandle.constructor.name !== 'FileSystemDirectoryHandle') throw new Error('OPFS did not return a real FileSystemDirectoryHandle');
      const encodedNative = await BackdropPhase0RecordCodec.encodeRecord({
        id: 'exportDirectoryHandle', handle: mockNativeHandle, name: 'private-export-folder', savedAt: 123
      }, 'exportDirectoryHandle');
      const decodedNative = BackdropPhase0RecordCodec.decodeRecord(encodedNative);
      const marker = decodedNative.value.handle;
      const markerReencoded = await BackdropPhase0RecordCodec.encodeRecord(decodedNative.value, 'exportDirectoryHandle');

      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('prefs', { keyPath: 'id' });
      const db = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('prefs', 'readwrite');
        tx.objectStore('prefs').put(decodedNative.value);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();

      const diagnostic = await BackdropPhase0CursorReader.inspectLargestRecords({
        databaseName: name, storeName: 'prefs', maxRecordBytes: 16 * 1024 * 1024
      });
      const batch = await BackdropPhase0CursorReader.readBatch({
        databaseName: name, storeName: 'prefs', maxBatchBytes: 1024 * 1024, maxRecordBytes: 16 * 1024 * 1024
      });
      const parts = [];
      const sink = {
        async write(bytes) { parts.push(bytes.slice()); },
        async close() {},
        async abort() {}
      };
      const exported = await BackdropPhase0ArchiveExporter.exportTo(sink);
      const totalBytes = parts.reduce((n, part) => n + part.byteLength, 0);
      const archiveBytes = new Uint8Array(totalBytes);
      let offset = 0;
      for (const part of parts) { archiveBytes.set(part, offset); offset += part.byteLength; }
      const archive = new File([archiveBytes], 'fs-handle.dycbak', { type: 'application/octet-stream' });
      const verified = await BackdropPhase0ArchiveRestore.verify(archive);
      const restored = await BackdropPhase0ArchiveRestore.restore(archive, { confirm: async () => true });
      const restoredDbName = restored.databases.find(item => item.sourceName === name).name;
      const restoredDb = await new Promise((resolve, reject) => {
        const req = indexedDB.open(restoredDbName);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const restoredValue = await new Promise((resolve, reject) => {
        const tx = restoredDb.transaction('prefs', 'readonly');
        const req = tx.objectStore('prefs').get('exportDirectoryHandle');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      restoredDb.close();
      return {
        markerKind: marker.kind,
        markerName: marker.name,
        requiresReselection: marker.requiresReselection,
        markerHasPermissionMethod: typeof marker.requestPermission === 'function',
        codecRoundTripStable: Array.from(encodedNative).join(',') === Array.from(markerReencoded).join(','),
        diagnosticScanned: diagnostic.scanned,
        diagnosticOversized: diagnostic.oversizedCount,
        diagnosticKeyType: diagnostic.largest[0].keyType,
        batchRows: batch.rows.length,
        archivePolicy: verified.nonPortableValuePolicy,
        restorePolicy: restored.nonPortableValuePolicy,
        restoredHandleKind: restoredValue.handle.kind,
        restoredHandleName: restoredValue.handle.name,
        restoredRequiresReselection: restoredValue.handle.requiresReselection,
        restoredHandleHasPermissionMethod: typeof restoredValue.handle.requestPermission === 'function',
        totalRecords: exported.totalRecords,
        restoredDbName
      };
    }, dbName);

    assert.equal(outcome.markerKind, 'directory');
    assert.equal(outcome.markerName, 'private-export-folder');
    assert.equal(outcome.requiresReselection, true);
    assert.equal(outcome.markerHasPermissionMethod, false);
    assert.equal(outcome.codecRoundTripStable, true);
    assert.equal(outcome.diagnosticScanned, 1);
    assert.equal(outcome.diagnosticOversized, 0);
    assert.equal(outcome.diagnosticKeyType, 'string');
    assert.equal(outcome.batchRows, 1);
    assert.equal(outcome.archivePolicy.fileSystemHandles, 'restore-as-reselection-marker');
    assert.equal(outcome.restorePolicy.fileSystemHandles, 'restore-as-reselection-marker');
    assert.equal(outcome.restoredHandleKind, 'directory');
    assert.equal(outcome.restoredHandleName, 'private-export-folder');
    assert.equal(outcome.restoredRequiresReselection, true);
    assert.equal(outcome.restoredHandleHasPermissionMethod, false);
    assert.equal(outcome.totalRecords, 1);
  } finally {
    try {
      await page?.evaluate(async name => {
        const all = await indexedDB.databases();
        const targets = all.filter(item => item.name === name || item.name?.startsWith('__phase0_restore__'));
        for (const item of targets) await new Promise(resolve => {
          const req = indexedDB.deleteDatabase(item.name);
          req.onsuccess = req.onerror = req.onblocked = () => resolve();
        });
      }, dbName);
    } catch (_) {}
    await browser.close();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
