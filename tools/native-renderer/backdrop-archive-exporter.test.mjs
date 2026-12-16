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
        tx.objectStore('assets').put({ blob: new Blob([new Uint8Array(17 * 1024 * 1024)]), secret: 'must-not-be-returned' }, 'asset-key');
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
      });
      db.close();
      const diagnostic = await BackdropPhase0CursorReader.inspectLargestRecords({ databaseName: name, storeName: 'assets', maxRecordBytes: 16 * 1024 * 1024 });
      const batchError = await BackdropPhase0CursorReader.readBatch({
        databaseName: name, storeName: 'assets', maxBatchBytes: 1024 * 1024, maxRecordBytes: 16 * 1024 * 1024
      }).then(() => '', error => error.message);
      return { diagnostic, batchError };
    }, dbName);
    const diagnosticResult = outcome.diagnostic;
    assert.equal(diagnosticResult.scanned, 1);
    assert.equal(diagnosticResult.oversizedCount, 1);
    assert.equal(diagnosticResult.largest[0].keyType, 'string');
    assert.ok(diagnosticResult.largest[0].estimatedBytes > 16 * 1024 * 1024);
    assert.equal(JSON.stringify(diagnosticResult).includes('must-not-be-returned'), false);
    assert.match(outcome.batchError, /数据库=.*对象仓库=assets；估算大小=.*字节；上限=16777216字节；主键类型=string/);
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
