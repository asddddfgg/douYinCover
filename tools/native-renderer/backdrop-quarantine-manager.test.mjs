import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('quarantine manager lists only reserved restore databases and requires exact-name confirmation', { timeout: 60000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'backdrop-quarantine-manager-'));
  const html = path.join(root, 'quarantine-manager.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>quarantine manager</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/backdrop-phase0-quarantine.js') });
    const result = await page.evaluate(async () => {
      const create = name => new Promise((resolve, reject) => {
        const request = indexedDB.open(name, 1);
        request.onupgradeneeded = () => request.result.createObjectStore('records');
        request.onsuccess = () => { request.result.close(); resolve(); };
        request.onerror = () => reject(request.error);
      });
      const remove = name => new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name); request.onsuccess = resolve; request.onerror = () => reject(request.error);
      });
      const validA = '__phase0_restore__source_db__11111111-1111-4111-8111-111111111111';
      const validB = '__phase0_restore__source_db__22222222-2222-4222-8222-222222222222';
      const ordinary = 'douyin_assets_db', malformed = '__phase0_restore__not-a-uuid';
      for (const name of [validA, validB, ordinary, malformed]) await create(name);
      const listed = await BackdropPhase0Quarantine.list();
      let mismatchRejected = false;
      try { await BackdropPhase0Quarantine.deleteOne(validA, 'wrong-name'); } catch (error) { mismatchRejected = /确认名称不匹配/.test(error.message); }
      const stillPresentAfterMismatch = (await BackdropPhase0Quarantine.list()).includes(validA);
      const deletion = await BackdropPhase0Quarantine.deleteOne(validA, validA);
      const after = await BackdropPhase0Quarantine.list();
      const dbs = await indexedDB.databases();
      const ordinaryStillExists = dbs.some(item => item.name === ordinary), malformedStillExists = dbs.some(item => item.name === malformed);
      await remove(validB); await remove(ordinary); await remove(malformed);
      return { listed, validA, validB, mismatchRejected, stillPresentAfterMismatch, deletion, after, ordinaryStillExists, malformedStillExists };
    });
    assert.deepEqual(result.listed, [result.validA, result.validB]);
    assert.equal(result.mismatchRejected, true);
    assert.equal(result.stillPresentAfterMismatch, true);
    assert.equal(result.deletion.deleted, true);
    assert.equal(result.deletion.name, result.validA);
    assert.deepEqual(result.after, [result.validB]);
    assert.equal(result.ordinaryStillExists, true);
    assert.equal(result.malformedStillExists, true);
    await page.reload();
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/backdrop-phase0-quarantine.js') });
    assert.equal(await page.locator('#backdrop-phase0-quarantine-launcher').count(), 1);
    await page.locator('#backdrop-phase0-quarantine-launcher').click();
    await page.getByText('未发现符合严格命名规则的隔离数据库。').waitFor();
  } finally { await browser.close(); await rm(root, { recursive: true, force: true }); }
});
