import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('custom image and CSS backdrop writes share the restore lock and fail closed', { timeout: 60000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'backdrop-db-restore-lock-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>backdrop database restore lock</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/db.js') });

    const result = await page.evaluate(async () => {
      const key = 'douyin_local_backup_center_pending_restore_v1';
      const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
      const originalGetItem = Storage.prototype.getItem;
      let mode = 'available';
      let lockCalls = 0;
      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        value: { async request(name, options, callback) {
          lockCalls++;
          if (name !== 'local-backup-center-restore-v1' ||
              options.mode !== 'exclusive' || options.ifAvailable !== true) {
            throw new Error('unexpected restore lock contract');
          }
          return callback(mode === 'busy' ? null : {});
        }}
      });

      const operations = [
        () => BackdropDB.addBackdrop('blocked-image', 'data:image/png;base64,AA=='),
        () => BackdropDB.upsertBackdropByName('blocked-image-version', 'data:image/png;base64,AA=='),
        () => BackdropDB.markBackdropDeleted(1),
        () => CustomBackdropStyleDB.put({id:'bcs-blocked',name:'blocked CSS',css:'color:red;'}),
        () => CustomBackdropStyleDB.markDeleted('bcs-blocked')
      ];
      const rejected = async () => {
        const results = await Promise.allSettled(operations.map(operation => operation()));
        return results.every(item => item.status === 'rejected');
      };

      localStorage.setItem(key, JSON.stringify({version:1,category:'backdrops',phase:'applying'}));
      const blockedByJournal = await rejected();
      localStorage.setItem(key, '{broken');
      const blockedByMalformedJournal = await rejected();
      localStorage.removeItem(key);
      mode = 'busy';
      const blockedByBusyLock = await rejected();

      mode = 'available';
      Storage.prototype.getItem = function () { throw new Error('simulated storage unavailable'); };
      const blockedByUnreadableStorage = await rejected();
      Storage.prototype.getItem = originalGetItem;
      localStorage.setItem(key, JSON.stringify({version:1,category:'effects',phase:'applying'}));
      const unrelatedStyleId = await CustomBackdropStyleDB.put({
        id:'bcs-effects-journal',name:'independent of effects restore',css:'color:blue;'
      });
      localStorage.removeItem(key);
      localStorage.setItem(key, JSON.stringify({version:1,category:'style_packs',phase:'applying'}));
      const blockedByLegacyRecoveryJournal = await rejected();
      localStorage.removeItem(key);
      if (originalLocks) Object.defineProperty(navigator, 'locks', originalLocks);
      else delete navigator.locks;

      let releaseRealLock;
      let acquiredRealLock;
      const realLockAcquired = new Promise(resolve => { acquiredRealLock = resolve; });
      const realLock = navigator.locks.request('local-backup-center-restore-v1', {mode:'exclusive'}, async () => {
        acquiredRealLock();
        await new Promise(resolve => { releaseRealLock = resolve; });
      });
      await realLockAcquired;
      const realLockResults = await Promise.allSettled(operations.map(operation => operation()));
      releaseRealLock();
      await realLock;
      const blockedByRealLock = realLockResults.every(item => item.status === 'rejected');

      const imageId = await BackdropDB.addBackdrop('image-a', 'data:image/png;base64,AA==');
      const imageVersionId = await BackdropDB.upsertBackdropByName('image-b', 'data:image/png;base64,AA==');
      const imageDeleted = await BackdropDB.markBackdropDeleted(imageId);
      const styleId = await CustomBackdropStyleDB.put({id:'bcs-test-1',name:'CSS A',css:'color:red;'});
      const styleDeleted = await CustomBackdropStyleDB.markDeleted(styleId);
      const visibleImages = await BackdropDB.getAllBackdrops();
      const archivedImage = await BackdropDB.getBackdropById(imageId);
      const styles = await CustomBackdropStyleDB.getAll();

      return {
        blockedByJournal, blockedByMalformedJournal, blockedByBusyLock,
        blockedByUnreadableStorage, blockedByRealLock, blockedByLegacyRecoveryJournal, lockCalls, unrelatedStyleId,
        imageId, imageVersionId, imageDeleted, styleId, styleDeleted,
        visibleImages, archivedImage, styles
      };
    });

    assert.equal(result.blockedByJournal, true, 'applying backdrop restore journal must block every backdrop write');
    assert.equal(result.blockedByMalformedJournal, true, 'malformed journal must fail closed');
    assert.equal(result.blockedByBusyLock, true, 'unavailable shared lock must block every backdrop write');
    assert.equal(result.blockedByUnreadableStorage, true, 'unreadable localStorage must fail closed');
    assert.equal(result.blockedByRealLock, true, 'a real Web Lock held by another task must block backdrop writes');
    assert.equal(result.unrelatedStyleId, 'bcs-effects-journal', 'an effects journal must not block unrelated backdrop writes');
    assert.equal(result.blockedByLegacyRecoveryJournal, true, 'legacy dependency recovery must freeze backdrop writes');
    assert.equal(result.imageId, 1);
    assert.equal(result.imageVersionId, 2);
    assert.equal(result.imageDeleted, true);
    assert.equal(result.styleId, 'bcs-test-1');
    assert.equal(result.styleDeleted, true);
    assert.deepEqual(result.visibleImages.map(item => item.name), ['image-b']);
    assert.equal(result.archivedImage.deletedAt > 0, true);
    assert.deepEqual(result.styles.map(item => item.id), ['bcs-effects-journal', 'bcs-test-1']);
    assert.equal(result.styles.find(item => item.id === 'bcs-test-1').deletedAt > 0, true);
    assert.ok(result.lockCalls >= 20, 'all five write APIs must acquire the shared lock in every simulated failure case');
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
