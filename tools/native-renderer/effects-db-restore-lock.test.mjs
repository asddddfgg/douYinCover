import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('EffectsDB blocks ordinary writes while an effects restore is pending', { timeout: 60000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'effects-db-restore-lock-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>effects db restore lock</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/db.js') });

    const result = await page.evaluate(async () => {
      await EffectsDB.putEffect({ id: 'existing', name: 'Existing', template: 'color:red;' });
      const pending = {
        version: 1, category: 'effects', phase: 'applying',
        protectionBackupId: 'protection-id', protectionFileName: 'protection.dycbak'
      };
      localStorage.setItem('douyin_local_backup_center_pending_restore_v1', JSON.stringify(pending));

      const failures = [];
      for (const operation of [
        () => EffectsDB.putEffect({ id: 'new', name: 'New', template: 'color:blue;' }),
        () => EffectsDB.deleteEffect('existing'),
        () => EffectsDB.clearAll()
      ]) {
        try { await operation(); failures.push('unexpected-success'); }
        catch (error) { failures.push(error.message); }
      }
      const whilePending = await EffectsDB.getAllEffects();

      localStorage.setItem('douyin_local_backup_center_pending_restore_v1', '{broken');
      let malformedRejected = false;
      try { await EffectsDB.putEffect({ id: 'malformed', name: 'Malformed' }); }
      catch (_) { malformedRejected = true; }

      const originalGetItem = Storage.prototype.getItem;
      Storage.prototype.getItem = function () { throw new Error('synthetic storage unavailable'); };
      let storageFailureRejected = false;
      try { await EffectsDB.putEffect({ id: 'storage-error', name: 'Storage error' }); }
      catch (_) { storageFailureRejected = true; }
      Storage.prototype.getItem = originalGetItem;

      localStorage.setItem('douyin_local_backup_center_pending_restore_v1', JSON.stringify({
        version: 1, category: 'backdrops', phase: 'applying'
      }));
      let unrelatedCategoryAllowed = true;
      try { await EffectsDB.putEffect({ id: 'backdrop-restore-safe', name: 'Independent effect' }); }
      catch (_) { unrelatedCategoryAllowed = false; }

      localStorage.setItem('douyin_local_backup_center_pending_restore_v1', JSON.stringify({
        version: 1, category: 'effects', phase: 'completed'
      }));
      let terminalJournalAllowed = true;
      try { await EffectsDB.putEffect({ id: 'after-restore', name: 'After restore' }); }
      catch (_) { terminalJournalAllowed = false; }

      return {
        failures,
        whilePending: whilePending.map(item => item.id).sort(),
        malformedRejected,
        storageFailureRejected,
        unrelatedCategoryAllowed,
        terminalJournalAllowed,
        finalIds: (await EffectsDB.getAllEffects()).map(item => item.id).sort()
      };
    });

    assert.equal(result.failures.length, 3);
    assert.ok(result.failures.every(message => /特效恢复尚未完成/.test(message)));
    assert.deepEqual(result.whilePending, ['existing'], 'pending restore must not change live effect rows');
    assert.equal(result.malformedRejected, true, 'corrupt journal must fail closed');
    assert.equal(result.storageFailureRejected, true, 'unreadable storage must fail closed');
    assert.equal(result.unrelatedCategoryAllowed, true, 'backdrop restore must not block independent effect edits');
    assert.equal(result.terminalJournalAllowed, true, 'a terminal effects journal must not block later edits');
    assert.deepEqual(result.finalIds, ['after-restore', 'backdrop-restore-safe', 'existing']);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
