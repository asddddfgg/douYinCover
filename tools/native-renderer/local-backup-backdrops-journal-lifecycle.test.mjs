import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const UI_PATH = path.resolve(process.cwd(), '../../js/local-backup-center-ui.js');

// BD-RISK-178 stage 1: completed journal lifecycle fault-injection tests for the
// backdrops restore category. Each scenario builds a real protection archive and
// real staged databases, hand-crafts a durable finalized journal at a specific
// crash point, and re-enters the real restore entry point (isJournalRecovery) to
// verify resume behavior. No real user data or backup files are used.

async function withPage(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'backdrops-journal-lifecycle-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>backdrops journal lifecycle</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    for (const file of [
      'backdrop-phase0-record-codec.js',
      'backdrop-phase0-chunk-builder.js',
      'backdrop-phase0-archive-frames.js',
      'backdrop-phase0-cursor-reader.js',
      'backdrop-phase0-archive-restore.js',
      'backdrop-phase0-quarantine.js',
      'db.js',
      'local-backup-center.js',
      'local-backup-center-backdrops-restore.js'
    ]) {
      await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/' + file) });
    }
    await run(page);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}

const SETUP = `
(async () => {
  const KEY = 'douyin_local_backup_center_pending_restore_v1';
  const seed = async (name, storeName, keyPath, autoIncrement, rows) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(storeName, { keyPath, autoIncrement });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      rows.forEach(row => tx.objectStore(storeName).put(row));
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
    });
    db.close();
  };
  const makeArchive = async (description, isProtection = false) => {
    const parts = [];
    const sink = { async write(b) { parts.push(b.slice()); }, async close() {}, async abort() {} };
    const meta = await LocalBackupCenterCore.exportBackdropsTo(sink, { storage: localStorage, description, isProtection });
    const bytes = new Uint8Array(parts.reduce((s, b) => s + b.byteLength, 0));
    let o = 0; for (const b of parts) { bytes.set(b, o); o += b.byteLength; }
    const fileName = '20261219-110000-backdrops-' + meta.backupId + '.dycbak';
    return { ...meta, fileName, file: new File([bytes], fileName, { type: 'application/octet-stream' }) };
  };
  await seed('douyin_backdrops_db', 'backdrops', 'id', true, [{ id: 1, name: 'st1底衬', dataUrl: 'data:st1', isMask: false }]);
  await seed('douyin_custom_backdrop_styles_db', 'styles', 'id', false, []);
  localStorage.setItem('douyin_backdrop_asset_map', '{}');
  const protection = await makeArchive('BD-RISK-178-st1-保护点', true);
  const stage = await BackdropPhase0ArchiveRestore.restore(protection.file, {
    confirm: header => header.categoryBackup?.category === 'backdrops' && header.categoryBackup?.backupId === protection.backupId
  });
  window.__st1File = protection.file;
  const stagedNames = stage.databases.map(item => item.name);
  const finalizedBase = {
    version: 1, category: 'backdrops', operationId: stage.operationId,
    phase: 'completed', dataFinalized: true, finalOutcome: 'completed',
    restoreCompleted: true, rollbackCompleted: false, restoreNotApplied: false,
    finalizedAt: new Date().toISOString(),
    targetBackupId: protection.backupId, targetFileName: protection.file.name,
    protectionBackupId: protection.backupId, protectionFileName: protection.file.name,
    protectionDescription: protection.description,
    stageDatabaseNames: stagedNames.slice(),
    stageOwnership: stage.databases.map(item => item.ownership),
    assetRepair: { version: 1, creates: [] },
    startedAt: new Date().toISOString()
  };
  return {
    protection: { backupId: protection.backupId, fileName: protection.file.name, description: protection.description },
    stagedNames, finalizedBase
  };
})()
`;

async function resume(page, setup, opts = {}) {
  return page.evaluate(async ({ setup, opts }) => {
    const KEY = 'douyin_local_backup_center_pending_restore_v1';
    localStorage.setItem(KEY, JSON.stringify(setup.finalizedBase));
    if (opts.userEdit) {
      const db = await new Promise((resolve, reject) => {
        const r = indexedDB.open('douyin_backdrops_db', 1);
        r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('backdrops', 'readwrite');
        tx.objectStore('backdrops').put({ id: 99, name: '用户后续编辑', dataUrl: 'data:edit', isMask: false });
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
      });
      db.close();
    }
    const storage = opts.removeFails ? {
      getItem: k => localStorage.getItem(k),
      setItem: (k, v) => localStorage.setItem(k, v),
      removeItem(k) { if (k === KEY) throw new Error('synthetic journal removal failure'); localStorage.removeItem(k); }
    } : localStorage;
    const originalDelete = IDBFactory.prototype.deleteDatabase;
    const originalDatabases = IDBFactory.prototype.databases;
    let hiddenEnumerationCalls = 0;
    let deleteCalls = 0;
    if (opts.hideStageEnumerationAndRemoveRegistry) {
      const registry = await new Promise((resolve, reject) => {
        const request = indexedDB.open('__phase0_restore_ownership_registry_v1', 1);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = registry.transaction('owners', 'readwrite');
        const store = tx.objectStore('owners');
        for (const name of setup.stagedNames) store.delete(name);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('remove synthetic ownership records failed'));
      });
      registry.close();
      IDBFactory.prototype.databases = async function () {
        hiddenEnumerationCalls++;
        return (await originalDatabases.call(this)).filter(item => !setup.stagedNames.includes(item.name));
      };
    }
    if (opts.failDeleteAtIndex !== undefined) {
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) {
          if (deleteCalls === opts.failDeleteAtIndex) { deleteCalls++; throw new Error('synthetic staged delete failure'); }
          deleteCalls++;
        }
        return originalDelete.call(this, name);
      };
    }
    let result = null, message = '';
    try {
      result = await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(window.__st1File, {
        storage,
        expectedBackupId: setup.protection.backupId,
        expectedDescription: setup.protection.description,
        isJournalRecovery: true
      });
    } catch (error) { message = error.message || String(error); }
    finally {
      IDBFactory.prototype.deleteDatabase = originalDelete;
      IDBFactory.prototype.databases = originalDatabases;
    }
    const journalRaw = localStorage.getItem(KEY);
    const stageDbs = (await indexedDB.databases()).map(i => i.name).filter(n => n.startsWith('__phase0_restore__')).sort();
    const db = await new Promise((resolve, reject) => {
      const r = indexedDB.open('douyin_backdrops_db', 1);
      r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error);
    });
    const rows = await new Promise((resolve, reject) => {
      const req = db.transaction('backdrops', 'readonly').objectStore('backdrops').getAll();
      req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
    });
    db.close();
    return {
      message,
      result: result ? { resumedCleanup: result.resumedCleanup, pendingCleanup: result.pendingCleanup, journalWarning: result.journalWarning, cleanupWarnings: result.cleanupWarnings } : null,
      journal: journalRaw ? JSON.parse(journalRaw) : null,
      stageDbs,
      hiddenEnumerationCalls,
      exactStageExists: await Promise.all(setup.stagedNames.map(name => BackdropPhase0Quarantine.existsExact(name))),
      userEditPresent: rows.some(item => item.id === 99)
    };
  }, { setup, opts });
}

async function resumeThroughUi(page, setup, opts = {}) {
  await page.evaluate(async ({ setup, opts }) => {
    const KEY = 'douyin_local_backup_center_pending_restore_v1';
    localStorage.setItem(KEY, JSON.stringify(setup.finalizedBase));
    if (opts.userEdit) {
      const db = await new Promise((resolve, reject) => {
        const r = indexedDB.open('douyin_backdrops_db', 1);
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('backdrops', 'readwrite');
        tx.objectStore('backdrops').put({ id: 99, name: '用户后续编辑', dataUrl: 'data:edit', isMask: false });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    }
    const bytes = new Uint8Array(await window.__st1File.arrayBuffer());
    const sidecar = new TextEncoder().encode(JSON.stringify({
      version: 1,
      category: 'backdrops',
      backupId: setup.protection.backupId,
      createdAt: new Date().toISOString(),
      description: setup.protection.description,
      fileName: setup.protection.fileName,
      byteLength: bytes.byteLength,
      recordCount: 1,
      chunkCount: 1,
      verified: true,
      verifiedAt: new Date().toISOString(),
      isProtection: true
    }));
    const files = new Map([
      [setup.protection.fileName, bytes],
      [setup.protection.fileName + '.meta.json', sidecar]
    ]);
    class FakeFileHandle {
      constructor(directory, name) { this.kind = 'file'; this.name = name; this.dir = directory; }
      async getFile() {
        if (this.name === setup.protection.fileName) return window.__st1File;
        const data = this.dir.files.get(this.name);
        if (!data) throw new DOMException('not found', 'NotFoundError');
        return new File([data], this.name, { type: 'application/octet-stream' });
      }
    }
    class FakeDirectoryHandle {
      constructor(filesMap) { this.kind = 'directory'; this.name = 'Synthetic backup folder'; this.files = filesMap; }
      async requestPermission() { return 'granted'; }
      async *entries() {
        for (const name of Array.from(this.files.keys()).sort()) yield [name, new FakeFileHandle(this, name)];
      }
      async getFileHandle(name) {
        if (!this.files.has(name)) throw new DOMException('not found', 'NotFoundError');
        return new FakeFileHandle(this, name);
      }
    }
    window.showDirectoryPicker = async () => new FakeDirectoryHandle(files);
    window.__confirmMessages = [];
    window.__confirmResult = true;
    window.confirm = message => { window.__confirmMessages.push(message); return window.__confirmResult; };
    window.LocalBackupCenterEffectsRestore = {};
    const realRestore = window.LocalBackupCenterBackdropsRestore.restoreBackdropsFrom;
    window.__uiDone = false;
    window.LocalBackupCenterBackdropsRestore = {
      restoreBackdropsFrom(file, options) {
        window.__uiOptions = options;
        return realRestore(file, options).then(result => {
          window.__uiResult = result;
          window.__uiDone = true;
          return result;
        }, error => {
          window.__uiError = error && error.message || String(error);
          window.__uiDone = true;
          throw error;
        });
      }
    };
    const originals = {};
    if (opts.failDeleteAtIndex !== undefined) {
      originals.deleteDatabase = IDBFactory.prototype.deleteDatabase;
      let deleteCalls = 0;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) {
          if (deleteCalls === opts.failDeleteAtIndex) { deleteCalls++; throw new Error('synthetic staged delete failure'); }
          deleteCalls++;
        }
        return originals.deleteDatabase.call(this, name);
      };
    }
    if (opts.removeFails) {
      originals.removeItem = Storage.prototype.removeItem;
      Storage.prototype.removeItem = function (key) {
        if (key === KEY) throw new Error('synthetic journal removal failure');
        return originals.removeItem.call(this, key);
      };
    }
    window.__stage1Originals = originals;
  }, { setup, opts });

  // Use the same reliable script injection as the other UI tests. Loading the
  // production UI via a file:// <script src> can execute in a different timing
  // order and lose the directory-picker mock prepared above.
  await page.addScriptTag({ path: UI_PATH });

  await page.getByRole('button', { name: '本地备份中心' }).click();
  const panel = page.getByRole('dialog', { name: '本地备份中心' });
  // Current UI is a single-category (backdrops) workflow: there is no longer a
  // "底衬" category button. Choosing the folder auto-refreshes the backdrop
  // history, which exposes the protection point row directly.
  await panel.getByRole('button', { name: '选择备份文件夹' }).click();
  // chooseFolder() is async: it awaits the picker, permission, and an automatic
  // history refresh. Wait for the protection row to appear before asserting.
  await panel.locator('div[data-file-name]').first().waitFor({ timeout: 20000 });
  const panelText = await panel.innerText();
  if (!panelText.includes(setup.protection.description)) {
    throw new Error('UI history did not expose backdrops protection row. Panel text: ' + panelText.slice(0, 2000));
  }
  await panel.getByRole('button', { name: '恢复保护点' }).click();
  await page.waitForFunction(() => window.__uiDone === true, null, { timeout: 60000 });

  return page.evaluate(async KEY => {
    const originals = window.__stage1Originals || {};
    if (originals.deleteDatabase) IDBFactory.prototype.deleteDatabase = originals.deleteDatabase;
    if (originals.removeItem) Storage.prototype.removeItem = originals.removeItem;
    const db = await new Promise((resolve, reject) => {
      const r = indexedDB.open('douyin_backdrops_db', 1);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    const rows = await new Promise((resolve, reject) => {
      const req = db.transaction('backdrops', 'readonly').objectStore('backdrops').getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    db.close();
    const result = window.__uiResult;
    const journalRaw = localStorage.getItem(KEY);
    return {
      message: window.__uiError || '',
      uiOptions: window.__uiOptions || null,
      confirmMessages: window.__confirmMessages || [],
      result: result ? {
        resumedCleanup: result.resumedCleanup,
        pendingCleanup: result.pendingCleanup,
        journalWarning: result.journalWarning,
        cleanupWarnings: result.cleanupWarnings
      } : null,
      journal: journalRaw ? JSON.parse(journalRaw) : null,
      stageDbs: (await indexedDB.databases()).map(i => i.name).filter(n => n.startsWith('__phase0_restore__')).sort(),
      userEditPresent: rows.some(item => item.id === 99)
    };
  }, 'douyin_local_backup_center_pending_restore_v1');
}

test('BD-RISK-178 stage1 backdrops: finalized journal before cleanup resumes and cleans all stages', { timeout: 120000 }, async () => {
  await withPage(async page => {
    const setup = await page.evaluate(SETUP);
    const result = await resumeThroughUi(page, setup, { userEdit: true });
    assert.equal(result.uiOptions && result.uiOptions.isJournalRecovery, true, 'real UI entry must pass journal-recovery mode');
    assert.ok(result.result && result.result.resumedCleanup === true, 'must take resume-cleanup path');
    assert.equal(result.result.pendingCleanup, false, 'all stages cleaned');
    assert.equal(result.userEditPresent, true, 'user edit after finalize must NOT be overwritten');
    assert.deepEqual(result.stageDbs, [], 'no staged DB may remain');
    assert.equal(result.journal, null, 'journal deleted after successful cleanup');
  });
});

test('BD-RISK-178 stage1 backdrops: partial staged deletion failure keeps resumable finalized journal', { timeout: 120000 }, async () => {
  await withPage(async page => {
    const setup = await page.evaluate(SETUP);
    assert.ok(setup.stagedNames.length >= 2, 'need at least two staged DBs');
    const result = await resumeThroughUi(page, setup, { failDeleteAtIndex: 0 });
    assert.equal(result.result.pendingCleanup, true);
    assert.ok(result.journal && result.journal.dataFinalized === true);
    assert.equal(result.journal.phase, 'completed', 'retained journal keeps terminal phase');
    assert.ok(result.stageDbs.length >= 1, 'failed staged DB remains');
  });
});

test('BD-RISK-178 backdrops: omitted enumeration plus missing registry keeps live stage names in finalized journal', { timeout: 120000 }, async () => {
  await withPage(async page => {
    const setup = await page.evaluate(SETUP);
    const result = await resume(page, setup, { hideStageEnumerationAndRemoveRegistry: true });
    assert.equal(result.message, '');
    assert.ok(result.result && result.result.pendingCleanup === true, 'cleanup must remain pending');
    assert.ok(result.journal && result.journal.dataFinalized === true, 'finalized journal must be retained');
    assert.deepEqual(result.journal.stageDatabaseNames, setup.stagedNames, 'all uncertain names remain in the journal');
    assert.deepEqual(result.exactStageExists, setup.stagedNames.map(() => true), 'exact open sees the databases hidden from enumeration');
    assert.ok(result.hiddenEnumerationCalls > 0, 'cleanup ran while namespace enumeration was hiding the stages');
    assert.deepEqual(result.stageDbs, setup.stagedNames.slice().sort(), 'the real databases remain after the probe and become visible again when the fixture is restored');
  });
});

test('BD-RISK-178 stage1 backdrops: all stages cleaned then journal removal succeeds leaves no residue', { timeout: 120000 }, async () => {
  await withPage(async page => {
    const setup = await page.evaluate(SETUP);
    const result = await resumeThroughUi(page, setup, {});
    assert.equal(result.result.pendingCleanup, false);
    assert.equal(result.result.journalWarning, null);
    assert.deepEqual(result.stageDbs, []);
    assert.equal(result.journal, null);
  });
});

test('BD-RISK-178 stage1 backdrops: journal removal failure keeps finalized journal without reporting restore failure', { timeout: 120000 }, async () => {
  await withPage(async page => {
    const setup = await page.evaluate(SETUP);
    const result = await resumeThroughUi(page, setup, { removeFails: true, userEdit: true });
    assert.ok(result.result, 'restore must resolve, not throw');
    assert.equal(result.result.pendingCleanup, false, 'cleanup completed');
    assert.match(result.result.journalWarning, /synthetic journal removal failure/);
    assert.ok(result.journal && result.journal.dataFinalized === true);
    assert.deepEqual(result.stageDbs, []);
    assert.equal(result.userEditPresent, true, 'user edit preserved');
  });
});


test('BD-RISK-178 finalized backdrop journal rejects invalid stage lists before any cleanup', { timeout: 120000 }, async () => {
  const cases = [
    ['invalid-string', setup => ['not-a-managed-stage']],
    ['non-string', setup => [7]],
    ['null-entry', setup => [null]],
    ['mixed-valid-invalid', setup => [setup.stagedNames[0], 'not-a-managed-stage']]
  ];
  for (const [label, makeNames] of cases) {
    await withPage(async page => {
      const setup = await page.evaluate(SETUP);
      const malformed = { ...setup.finalizedBase, stageDatabaseNames: makeNames(setup) };
      const outcome = await page.evaluate(async ({ malformed, setup }) => {
        const key = 'douyin_local_backup_center_pending_restore_v1';
        localStorage.setItem(key, JSON.stringify(malformed));
        const before = localStorage.getItem(key);
        let error = '';
        let result = null;
        try {
          result = await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(window.__st1File, {
            storage: localStorage, expectedBackupId: setup.protection.backupId,
            expectedDescription: setup.protection.description, expectedFileName: setup.protection.fileName,
            isJournalRecovery: true
          });
        } catch (e) { error = e.message || String(e); }
        return { error, result: result ? {
            pendingCleanup: result.pendingCleanup,
            cleanupWarnings: result.cleanupWarnings,
            journalWarning: result.journalWarning
          } : null,
          before, after: localStorage.getItem(key),
          names: (await indexedDB.databases()).map(x => x.name).filter(n => n.startsWith('__phase0_restore__')).sort() };
      }, { malformed, setup });
      assert.match(outcome.error, /非法暂存库名称/, label);
      assert.equal(outcome.after, outcome.before, label);
      assert.deepEqual(outcome.names, setup.stagedNames.slice().sort(), label);
    });
  }
});

test('BD-RISK-178 backdrops: any missing or mismatched ownership proof blocks the entire cleanup', { timeout: 120000 }, async () => {
  const mutations = [
    ['missing-proof', journal => ({ ...journal, stageOwnership: [] })],
    ['wrong-operation', journal => ({ ...journal, stageOwnership: journal.stageOwnership.map(item => ({ ...item, operationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })) })],
    ['wrong-token', journal => ({ ...journal, stageOwnership: journal.stageOwnership.map(item => ({ ...item, ownerToken: '00000000-0000-4000-8000-000000000000' })) })],
    ['malformed-token', journal => ({ ...journal, stageOwnership: journal.stageOwnership.map(item => ({ ...item, ownerToken: 'not-a-uuid' })) })],
    ['wrong-hash', journal => ({ ...journal, stageOwnership: journal.stageOwnership.map(item => ({ ...item, schemaSha256: 'bad' })) })],
    ['wrong-name', journal => ({ ...journal, stageOwnership: journal.stageOwnership.map(item => ({ ...item, name: item.name + '-other' })) })],
    ['duplicate-name', journal => ({ ...journal,
      stageDatabaseNames: [journal.stageDatabaseNames[0], journal.stageDatabaseNames[0]],
      stageOwnership: [journal.stageOwnership[0], journal.stageOwnership[0]]
    })]
  ];
  for (const [label, mutate] of mutations) {
    await withPage(async page => {
      const setup = await page.evaluate(SETUP);
      const malformed = mutate(setup.finalizedBase);
      const outcome = await page.evaluate(async ({ malformed, setup }) => {
        const key = 'douyin_local_backup_center_pending_restore_v1';
        localStorage.setItem(key, JSON.stringify(malformed));
        const before = localStorage.getItem(key);
        let error = '';
        let result = null;
        try {
          result = await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(window.__st1File, {
            storage: localStorage, expectedBackupId: setup.protection.backupId,
            expectedDescription: setup.protection.description, expectedFileName: setup.protection.fileName,
            isJournalRecovery: true
          });
        } catch (e) { error = e.message || String(e); }
        return { error, result: result ? {
            pendingCleanup: result.pendingCleanup,
            cleanupWarnings: result.cleanupWarnings,
            journalWarning: result.journalWarning
          } : null,
          before, after: localStorage.getItem(key),
          names: (await indexedDB.databases()).map(x => x.name).filter(n => n.startsWith('__phase0_restore__')).sort() };
      }, { malformed, setup });
      if (label === 'wrong-token') {
        assert.equal(outcome.error, '', label + ': finalized data remains successful while unsafe cleanup stays pending');
        assert.ok(outcome.result && outcome.result.pendingCleanup, label + ': cleanup must remain pending');
        assert.ok(outcome.result.cleanupWarnings && outcome.result.cleanupWarnings.length > 0, label + ': explain why cleanup is blocked');
      } else {
        assert.match(outcome.error, /所有权凭证|operationId/, label);
        assert.equal(outcome.result, null, label + ': malformed proof must stop before cleanup');
      }
      assert.equal(outcome.after, outcome.before, label);
      assert.deepEqual(outcome.names, setup.stagedNames.slice().sort(), label);
    });
  }
});
