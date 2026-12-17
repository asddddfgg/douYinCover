import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('bounded cursor reader pages mixed native IndexedDB keys without loss or duplication', { timeout: 30000 }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'backdrop-bounded-reader-'));
  const htmlPath = path.join(tempRoot, 'reader.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(htmlPath, '<!doctype html><meta charset="utf-8"><title>bounded reader</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(htmlPath).href);
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/backdrop-phase0-cursor-reader.js') });
    const result = await page.evaluate(async () => {
      const dbName = 'phase0-bounded-reader-' + crypto.randomUUID();
      const open = indexedDB.open(dbName, 1);
      open.onupgradeneeded = () => {
        open.result.createObjectStore('records');
        open.result.createObjectStore('oversized');
        open.result.createObjectStore('cyclic');
      };
      const db = await new Promise((resolve, reject) => {
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      const keys = [
        7,
        new Date('2024-01-02T03:04:05.000Z'),
        'cursor-key',
        new Uint8Array([1, 2, 3, 4]).buffer,
        [1, 'nested', new Date('2025-02-03T00:00:00.000Z')],
        [2, new Uint8Array([9, 8]).buffer]
      ];
      const tx = db.transaction(['records', 'oversized', 'cyclic'], 'readwrite');
      keys.forEach((key, index) => tx.objectStore('records').put({ index, payload: 'x'.repeat(8) }, key));
      tx.objectStore('oversized').put({ payload: 'x'.repeat(2048) }, 'too-large');
      const cycle = { label: 'cycle' }; cycle.self = cycle;
      tx.objectStore('cyclic').put(cycle, 'cycle');
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('fixture write aborted'));
      });
      db.close();

      const metadata = await BackdropPhase0CursorReader.inspectStore(dbName, 'records');
      const pages = [];
      let afterKey;
      while (true) {
        const batch = await BackdropPhase0CursorReader.readBatch({
          databaseName: dbName, storeName: 'records', afterKey, maxRecords: 2
        });
        pages.push(batch);
        if (!batch.hasMore) break;
        afterKey = batch.nextAfterKey;
      }
      const cyclicBatch = await BackdropPhase0CursorReader.readBatch({ databaseName: dbName, storeName: 'cyclic' });
      const cyclicPreserved = cyclicBatch.rows[0].value.self === cyclicBatch.rows[0].value;
      let oversizedError = '';
      try {
        await BackdropPhase0CursorReader.readBatch({
          databaseName: dbName, storeName: 'oversized',
          maxRecords: 2, maxBatchBytes: 1024, maxRecordBytes: 1024
        });
      } catch (error) { oversizedError = error.message; }
      const all = pages.flatMap(batch => batch.rows);
      const types = all.map(row => {
        if (typeof row.key === 'number') return 'number';
        if (row.key instanceof Date) return 'date';
        if (typeof row.key === 'string') return 'string';
        if (row.key instanceof ArrayBuffer) return 'binary';
        if (Array.isArray(row.key)) return 'array';
        return typeof row.key;
      });
      indexedDB.deleteDatabase(dbName);
      return {
        counts: metadata.count,
        pageSizes: pages.map(batch => batch.rows.length),
        hasMore: pages.map(batch => batch.hasMore),
        indexes: all.map(row => row.value.index),
        types,
        oversizedError,
        cyclicPreserved
      };
    });
    assert.equal(result.counts, 6);
    assert.deepEqual(result.pageSizes, [2, 2, 2]);
    assert.deepEqual(result.hasMore, [true, true, false]);
    assert.deepEqual(result.indexes, [0, 1, 2, 3, 4, 5]);
    assert.deepEqual(result.types, ['number', 'date', 'string', 'binary', 'array', 'array']);
    assert.match(result.oversizedError, /超过配置的单条安全上限/);
    assert.equal(result.cyclicPreserved, true);
  } finally {
    await browser.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});
