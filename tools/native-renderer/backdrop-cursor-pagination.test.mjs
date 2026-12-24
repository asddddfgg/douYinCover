import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('IndexedDB cursor pagination resumes correctly across Date, string, binary, and array keys', { timeout: 30000 }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'backdrop-cursor-pagination-'));
  const htmlPath = path.join(tempRoot, 'cursor-pagination.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(htmlPath, '<!doctype html><meta charset="utf-8"><title>IndexedDB cursor pagination</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(htmlPath).href);
    const result = await page.evaluate(async () => {
      const dbName = 'phase0-cursor-pagination-' + crypto.randomUUID();
      const request = indexedDB.open(dbName, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('records');
      const db = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const keys = [
        7,
        new Date('2024-01-02T03:04:05.000Z'),
        'cursor-key',
        new Uint8Array([1, 2, 3, 4]).buffer,
        [1, 'nested', new Date('2025-02-03T00:00:00.000Z')],
        [2, new Uint8Array([9, 8]).buffer]
      ];
      const write = db.transaction('records', 'readwrite');
      const store = write.objectStore('records');
      keys.forEach((key, index) => store.put({ index }, key));
      await new Promise((resolve, reject) => {
        write.oncomplete = resolve;
        write.onerror = () => reject(write.error);
        write.onabort = () => reject(write.error || new Error('fixture write aborted'));
      });

      const pages = [];
      let lastKey;
      while (true) {
        const tx = db.transaction('records', 'readonly');
        const objectStore = tx.objectStore('records');
        const range = lastKey === undefined ? undefined : IDBKeyRange.lowerBound(lastKey, true);
        const rows = [];
        const cursorRequest = objectStore.openCursor(range);
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (!cursor || rows.length >= 2) return;
          rows.push({ key: cursor.key, value: cursor.value });
          if (rows.length < 2) cursor.continue();
        };
        await new Promise((resolve, reject) => {
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('cursor page transaction aborted'));
        });
        if (!rows.length) break;
        pages.push(rows);
        lastKey = structuredClone(rows[rows.length - 1].key);
      }
      const all = pages.flat();
      const keyTypes = all.map(row => {
        if (typeof row.key === 'number') return 'number';
        if (row.key instanceof Date) return 'date';
        if (typeof row.key === 'string') return 'string';
        if (row.key instanceof ArrayBuffer) return 'binary';
        if (Array.isArray(row.key)) return 'array';
        return typeof row.key;
      });
      db.close();
      indexedDB.deleteDatabase(dbName);
      return { pageSizes: pages.map(pageRows => pageRows.length), indexes: all.map(row => row.value.index), keyTypes };
    });
    assert.deepEqual(result.pageSizes, [2, 2, 2]);
    assert.deepEqual(result.indexes, [0, 1, 2, 3, 4, 5]);
    assert.deepEqual(result.keyTypes, ['number', 'date', 'string', 'binary', 'array', 'array']);
  } finally {
    await browser.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});
