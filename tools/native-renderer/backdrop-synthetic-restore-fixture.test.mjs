import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('packaged synthetic fixture verifies, restores to quarantine, and is safely removable', { timeout: 60000 }, async () => {
  const fixture = await readFile(path.join(process.cwd(), 'fixtures', 'phase0-synthetic-restore.dycbak'));
  const root = await mkdtemp(path.join(os.tmpdir(), 'phase0-synthetic-fixture-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>synthetic restore fixture</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    for (const file of ['backdrop-phase0-record-codec.js','backdrop-phase0-archive-frames.js','backdrop-phase0-archive-restore.js','backdrop-phase0-quarantine.js']) {
      await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/' + file) });
    }
    const result = await page.evaluate(async bytes => {
      const file = new File([Uint8Array.from(bytes)], 'phase0-synthetic-restore.dycbak', { type: 'application/octet-stream' });
      const verified = await BackdropPhase0ArchiveRestore.verify(file);
      const restored = await BackdropPhase0ArchiveRestore.restore(file, { confirm: async () => true });
      const name = restored.databases[0].name;
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(name);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const record = await new Promise((resolve, reject) => {
        const tx = db.transaction('records', 'readonly');
        const request = tx.objectStore('records').get('synthetic-record-001');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      db.close();
      const listed = (await BackdropPhase0Quarantine.list()).includes(name);
      let wrongNameRejected = false;
      try { await BackdropPhase0Quarantine.deleteOne(name, 'wrong-confirmation'); }
      catch (error) { wrongNameRejected = /确认名称不匹配/.test(error.message); }
      const remainsAfterWrongName = (await BackdropPhase0Quarantine.list()).includes(name);
      const deleted = await BackdropPhase0Quarantine.deleteOne(name, name);
      const absentAfterDelete = !(await BackdropPhase0Quarantine.list()).includes(name);
      return { valid: verified.valid, version: verified.header.formatVersion, verifiedRecords: verified.recordCount,
        restoredRecords: restored.recordCount, complete: restored.databases[0].complete,
        label: record?.label, kind: record?.kind, sequence: record?.sequence,
        listed, wrongNameRejected, remainsAfterWrongName, deleted: deleted.deleted, absentAfterDelete };
    }, Array.from(fixture));
    assert.equal(result.valid, true);
    assert.equal(result.version, 3);
    assert.equal(result.verifiedRecords, 1);
    assert.equal(result.restoredRecords, 1);
    assert.equal(result.complete, true);
    assert.equal(result.label, '阶段0合成恢复测试');
    assert.equal(result.kind, 'synthetic-only');
    assert.equal(result.sequence, 1);
    assert.equal(result.listed, true);
    assert.equal(result.wrongNameRejected, true);
    assert.equal(result.remainsAfterWrongName, true);
    assert.equal(result.deleted, true);
    assert.equal(result.absentAfterDelete, true);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
