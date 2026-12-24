import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('large-record diagnosis UI displays safe type composition and never exposes record contents', { timeout: 60000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'backdrop-diagnostic-ui-'));
  const html = path.join(root, 'diagnostic.html');
  const browser = await chromium.launch({ headless: true });
  const dbName = 'phase0-diagnostic-ui-' + Date.now();
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><body></body>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    await page.evaluate(async name => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('assets');
      const db = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('assets', 'readwrite');
        tx.objectStore('assets').put({
          payload: 'private-payload-sentinel-' + 'x'.repeat(17 * 1024 * 1024),
          note: 'private-field-value-sentinel'
        }, 'private-primary-key-sentinel');
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    }, dbName);
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/backdrop-phase0-cursor-reader.js') });
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/backdrop-phase0-audit.js') });
    await page.evaluate(() => document.dispatchEvent(new Event('DOMContentLoaded')));
    await page.getByRole('button', { name: '底衬安全备份' }).click();
    await page.getByRole('button', { name: '只读盘点' }).click();
    await page.getByRole('button', { name: '只读大记录诊断' }).click();
    // Diagnosis scans IndexedDB asynchronously; wait for the completed result, not the transient progress message.
    await page.waitForFunction(() => {
      const dialog = document.querySelector('[role="dialog"]');
      return Boolean(dialog && dialog.innerText.includes('内容组成'));
    }, null, { timeout: 30000 });
    const text = await page.locator('[role="dialog"]').innerText();
    assert.match(text, /内容组成/);
    assert.match(text, /Object/);
    assert.match(text, /string/);
    assert.match(text, /约 .* 字节/);
    assert.doesNotMatch(text, /private-payload-sentinel|private-field-value-sentinel|private-primary-key-sentinel/);
    const count = await page.evaluate(async name => {
      const request = indexedDB.open(name);
      const db = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const count = await new Promise((resolve, reject) => {
        const tx = db.transaction('assets', 'readonly');
        const req = tx.objectStore('assets').count();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      db.close();
      return count;
    }, dbName);
    assert.equal(count, 1, 'diagnostic must not mutate the source record');
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
