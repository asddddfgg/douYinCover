import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';


test('R6: journal quota is preflighted before protection export or quarantine staging', async () => {
  const source = await readFile(new URL('../../js/local-backup-center-effects-restore.js', import.meta.url), 'utf8');
  assert.match(source, /function assertRestoreJournalStorageCapacity\(storage\)/);
  assert.match(source, /16 \* 1024/);
  assert.match(source, /storage\.removeItem\(probeKey\)/);
  const restoreStart = source.indexOf('async function restoreEffectsFromGuarded');
  const preflight = source.indexOf('assertRestoreJournalStorageCapacity(storage);', restoreStart);
  const protection = source.indexOf('options.createProtection({', restoreStart);
  const staging = source.indexOf('restoreStage(file,', restoreStart);
  assert.ok(restoreStart >= 0 && preflight > restoreStart);
  assert.ok(protection > preflight, 'quota preflight must precede protection export');
  assert.ok(staging > preflight, 'quota preflight must precede quarantine database creation');
});

test('R6: quota failure stops before protection export and leaves no quarantine databases', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const backup = await __harness.seedBackupAndCurrent();
      const beforeRows = await __harness.readAll(__harness.EFFECTS_DB, 'effects');
      const beforeStages = await __harness.stageNames();
      const beforeSettings = __harness.readSettings(localStorage);
      let protectionCalled = false;
      const prefix = '__local_backup_center_restore_journal_capacity_probe__';
      const storage = {
        getItem: key => localStorage.getItem(key),
        removeItem: key => localStorage.removeItem(key),
        setItem(key, value) {
          if (key.startsWith(prefix)) throw new DOMException('synthetic quota exceeded', 'QuotaExceededError');
          localStorage.setItem(key, value);
        }
      };
      let error = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage,
          async createProtection() {
            protectionCalled = true;
            throw new Error('createProtection must not run after quota preflight failure');
          }
        });
      } catch (caught) { error = caught && caught.message || String(caught); }
      return {
        error,
        protectionCalled,
        beforeStages,
        afterStages: await __harness.stageNames(),
        beforeRows,
        afterRows: await __harness.readAll(__harness.EFFECTS_DB, 'effects'),
        beforeSettings,
        afterSettings: __harness.readSettings(localStorage)
      };
    });
    assert.match(result.error, /恢复日志容量预检失败/);
    assert.equal(result.protectionCalled, false);
    assert.deepEqual(result.afterStages, result.beforeStages);
    assert.deepEqual(result.afterRows, result.beforeRows);
    assert.deepEqual(result.afterSettings, result.beforeSettings);
  });
});

test('R2: cleanup has no ownership-verification opt-out', async () => {
  const source = await readFile(new URL('../../js/local-backup-center-effects-restore.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /verifyFingerprint/);
  assert.match(source, /async function cleanupStageNames\(entries, operationId\)/);
  assert.match(source, /await verifyOwnedStage\(entry, operationId\);/);
});

const SCRIPT_FILES = [
  'backdrop-phase0-record-codec.js',
  'backdrop-phase0-chunk-builder.js',
  'backdrop-phase0-archive-frames.js',
  'backdrop-phase0-cursor-reader.js',
  'backdrop-phase0-archive-restore.js',
  'backdrop-phase0-quarantine.js',
  'local-backup-center.js',
  'local-backup-center-effects-restore.js'
];

const HARNESS_SOURCE = `
window.__harness = (() => {
  const JOURNAL_KEY = 'douyin_local_backup_center_pending_restore_v1';
  const EFFECTS_DB = 'douyin_effects_db';
  const SETTINGS_DB = '__local_backup_center_settings__';
  const KEYS = () => (globalThis.LocalBackupCenterCore?.effectSettingKeys || []).slice();
  const stable = value => JSON.stringify(value);

  function openDb(name, storeName, keyPath, version) {
    return new Promise((resolve, reject) => {
      const request = version ? indexedDB.open(name, version) : indexedDB.open(name);
      if (version) request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(storeName)) {
          request.result.createObjectStore(storeName, { keyPath });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('open blocked: ' + name));
    });
  }

  async function seed(name, storeName, keyPath, rows) {
    const db = await openDb(name, storeName, keyPath, 1);
    await new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      for (const row of rows) tx.objectStore(storeName).put(row);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('seed aborted'));
    });
    db.close();
  }

  async function readAll(name, storeName) {
    const names = (await indexedDB.databases()).map(item => item.name);
    if (!names.includes(name)) return null;
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(storeName)) {
          db.close();
          resolve(null);
          return;
        }
        const tx = db.transaction(storeName, 'readonly');
        const all = tx.objectStore(storeName).getAll();
        all.onsuccess = () => { db.close(); resolve(all.result); };
        all.onerror = () => { db.close(); reject(all.error); };
      };
      request.onerror = () => reject(request.error);
    });
  }

  function deleteDatabases(names) {
    return Promise.all(names.map(name => new Promise(resolve => {
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = request.onerror = request.onblocked = () => resolve();
    })));
  }

  async function databaseNames() {
    return (await indexedDB.databases()).map(item => item.name).filter(Boolean);
  }

  async function stageNames() {
    return (await databaseNames()).filter(name => BackdropPhase0Quarantine.isManagedName(name));
  }

  async function makeFile(writes, fileName) {
    const length = writes.reduce((sum, part) => sum + part.byteLength, 0);
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const part of writes) { bytes.set(part, offset); offset += part.byteLength; }
    return new File([bytes], fileName, { type: 'application/octet-stream' });
  }

  async function exportEffects(storage, options, fileName) {
    const writes = [];
    const sink = {
      async write(bytes) { writes.push(bytes.slice()); },
      async close() {},
      async abort() {}
    };
    const meta = await LocalBackupCenterCore.exportEffectsTo(sink, { ...options, storage });
    return { meta, file: await makeFile(writes, fileName || 'effects-synthetic.dycbak'), writes };
  }

  async function makeProtection(storage, fileName, description) {
    fileName = fileName || 'effects-protection.dycbak';
    description = description || '恢复前保护点 · 特效';
    const exported = await exportEffects(storage, {
      description,
      isProtection: true
    }, fileName);
    const verified = await BackdropPhase0ArchiveRestore.verify(exported.file);
    const headerProtection = exported.meta.header && exported.meta.header.categoryBackup;
    const ok = verified.valid === true && verified.headerIntegrity === 'sha256' &&
      headerProtection && headerProtection.isProtection === true &&
      headerProtection.backupId === exported.meta.backupId &&
      headerProtection.description === description;
    return {
      verified: ok,
      backupId: exported.meta.backupId,
      fileName,
      description,
      isProtection: true,
      category: 'effects',
      file: exported.file,
      meta: exported.meta
    };
  }

  function readSettings(storage) {
    return KEYS().map(key => ({ key, present: storage.getItem(key) !== null, value: storage.getItem(key) }))
      .sort((a, b) => a.key < b.key ? -1 : (a.key > b.key ? 1 : 0));
  }

  function journal() {
    const raw = localStorage.getItem(JOURNAL_KEY);
    if (raw === null) return null;
    try { return JSON.parse(raw); } catch (_) { return 'INVALID'; }
  }

  function makeJournal(overrides) {
    const base = {
      version: 1,
      fingerprintAlgorithm: 'sha256:v1',
      category: 'effects',
      operationId: crypto.randomUUID(),
      phase: 'applying',
      targetBackupId: crypto.randomUUID(),
      targetFileName: 'effects-target.dycbak',
      protectionBackupId: crypto.randomUUID(),
      protectionFileName: 'effects-protection.dycbak',
      protectionDescription: '恢复前保护点 · 特效',
      stageDatabaseNames: [],
      stageOwnership: [],
      dataFingerprint: 'sha256:' + '0'.repeat(64),
      startedAt: new Date().toISOString()
    };
    return Object.assign(base, overrides || {});
  }

  function setJournal(value) {
    localStorage.setItem(JOURNAL_KEY, typeof value === 'string' ? value : JSON.stringify(value));
  }

  async function seedBackupAndCurrent() {
    await deleteDatabases([EFFECTS_DB, SETTINGS_DB, 'douyin_backdrops_db', 'douyin_assets_db',
      'douyin_cover_projects_db', 'douyin_style_packs_db']);
    localStorage.clear();
    window.__effectsCustomListCache = null;

    await seed(EFFECTS_DB, 'effects', 'id', [
      { id: 'effect-existing', name: '旧版特效', template: 'color:#111111;', params: {} },
      { id: 'effect-backup-only', name: '备份中的特效', template: 'color:#222222;', params: {} }
    ]);
    await seed('douyin_backdrops_db', 'backdrops', 'id', [
      { id: 9, name: 'BACKDROP_SENTINEL', dataUrl: 'synthetic' }
    ]);
    await seed('douyin_assets_db', 'assets', 'id', [
      { id: 'asset-sentinel', type: 'sticker', name: 'ASSET_SENTINEL', data: 'synthetic' }
    ]);
    await seed('douyin_cover_projects_db', 'projects', 'id', [
      { id: 'project-sentinel', title: 'PROJECT_SENTINEL', layers: [{ effectId: 'effect-existing' }] }
    ]);
    await seed('douyin_style_packs_db', 'packs', 'id', [
      { id: 'style-sentinel', name: 'STYLE_SENTINEL' }
    ]);
    localStorage.setItem('douyin_effects_states_v3', JSON.stringify({
      'effect-existing': { hidden: false, pinned: true },
      'builtin-a': { hidden: false, pinned: true }
    }));
    localStorage.setItem('douyin_effects_pinned_order_text', JSON.stringify(['effect-existing', 'builtin-a']));
    localStorage.setItem('douyin_effect_no_stroke', '1');
    localStorage.setItem('douyin_autosave_project_id', 'UNRELATED_SETTING_SENTINEL');
    window.getAllEffectsMaster = () => [
      { id: 'builtin-a', isCustom: false },
      { id: 'effect-existing', isCustom: true },
      { id: 'effect-current-only', isCustom: true }
    ];

    const backup = await exportEffects(localStorage, { description: '恢复测试的旧版本' }, 'effects-old-version.dycbak');
    const db = await openDb(EFFECTS_DB, 'effects', 'id');
    await new Promise((resolve, reject) => {
      const tx = db.transaction('effects', 'readwrite');
      const store = tx.objectStore('effects');
      store.clear();
      store.put({ id: 'effect-existing', name: '当前新版特效', template: 'color:#ff0000;', params: {} });
      store.put({ id: 'effect-current-only', name: '后来新增特效', template: 'color:#00ff00;', params: {} });
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    localStorage.setItem('douyin_effects_states_v3', JSON.stringify({
      'effect-existing': { hidden: false, pinned: false },
      'effect-current-only': { hidden: false, pinned: true },
      'builtin-a': { hidden: true, pinned: false }
    }));
    localStorage.setItem('douyin_effects_pinned_order_text', JSON.stringify(['effect-current-only', 'builtin-a']));
    localStorage.setItem('douyin_effect_no_stroke', '0');
    return backup;
  }

  return {
    JOURNAL_KEY, EFFECTS_DB, SETTINGS_DB, KEYS, stable,
    openDb, seed, readAll, deleteDatabases, databaseNames, stageNames,
    makeFile, exportEffects, makeProtection, readSettings,
    journal, makeJournal, setJournal, seedBackupAndCurrent
  };
})();
`;

async function installScripts(page) {
  for (const file of SCRIPT_FILES) {
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/' + file) });
  }
  await page.addScriptTag({ content: HARNESS_SOURCE });
}

async function prepareFixture(root, html) {
  await writeFile(html, '<!doctype html><meta charset="utf-8"><title>local backup effects restore</title>');
}

async function withPage(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-effects-restore-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await prepareFixture(root, html);
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    await installScripts(page);
    await run(page, { reload: async () => {
      await page.reload();
      await installScripts(page);
    } });
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function withContext(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-effects-restore-context-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  try {
    await prepareFixture(root, html);
    const url = pathToFileURL(html).href;
    const openPage = async () => {
      const page = await context.newPage();
      await page.goto(url);
      await installScripts(page);
      return page;
    };
    await run({ openPage, context });
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('effects restore restores selected version, preserves current-only effects hidden, and leaves other categories unchanged', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const openDb = (name, storeName, keyPath) => new Promise((resolve, reject) => {
        const request = indexedDB.open(name, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(storeName, { keyPath });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const seed = async (name, storeName, keyPath, rows) => {
        const db = await openDb(name, storeName, keyPath);
        await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite');
          for (const row of rows) tx.objectStore(storeName).put(row);
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      };
      const replaceEffects = async rows => {
        const db = await openDb('douyin_effects_db', 'effects', 'id');
        await new Promise((resolve, reject) => {
          const tx = db.transaction('effects', 'readwrite');
          const store = tx.objectStore('effects');
          store.clear();
          rows.forEach(row => store.put(row));
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      };
      const readAll = async (name, storeName) => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(name);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const rows = await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readonly');
          const request = tx.objectStore(storeName).getAll();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        db.close();
        return rows;
      };

      const original = [
        { id: 'effect-existing', name: '现有特效', template: 'color:#111111;', params: {} },
        { id: 'effect-backup-only', name: '备份中的特效', template: 'color:#222222;', params: {} }
      ];
      await seed('douyin_effects_db', 'effects', 'id', original);
      await seed('douyin_backdrops_db', 'backdrops', 'id', [
        { id: 9, name: 'BACKDROP_SENTINEL', dataUrl: 'synthetic' }
      ]);
      await seed('douyin_assets_db', 'assets', 'id', [
        { id: 'sticker-sentinel', type: 'sticker', name: 'ASSET_SENTINEL', data: 'synthetic' }
      ]);
      await seed('douyin_cover_projects_db', 'projects', 'id', [
        { id: 'project-sentinel', title: 'PROJECT_SENTINEL', layers: [{ effectId: 'effect-existing' }] }
      ]);
      await seed('douyin_style_packs_db', 'packs', 'id', [
        { id: 'style-sentinel', name: 'STYLE_SENTINEL' }
      ]);

      localStorage.setItem('douyin_effects_states_v3', JSON.stringify({
        'effect-existing': { hidden: false, pinned: true },
        'builtin-a': { hidden: false, pinned: true }
      }));
      localStorage.setItem('douyin_effects_pinned_order_text', JSON.stringify(['effect-existing', 'builtin-a']));
      localStorage.setItem('douyin_effect_no_stroke', '1');
      localStorage.setItem('douyin_autosave_project_id', 'UNRELATED_SETTING_SENTINEL');

      const backupWrites = [];
      const backupSink = {
        async write(bytes) { backupWrites.push(bytes.slice()); },
        async close() {},
        async abort() {}
      };
      const backup = await LocalBackupCenterCore.exportEffectsTo(backupSink, {
        storage: localStorage,
        description: '恢复测试的旧版本'
      });
      const backupLength = backupWrites.reduce((sum, part) => sum + part.byteLength, 0);
      const backupBytes = new Uint8Array(backupLength);
      let at = 0;
      for (const part of backupWrites) { backupBytes.set(part, at); at += part.byteLength; }
      const backupFile = new File([backupBytes], 'effects-old-version.dycbak', { type: 'application/octet-stream' });

      await replaceEffects([
        { id: 'effect-existing', name: '现有特效新版', template: 'color:#ff0000;', params: {} },
        { id: 'effect-current-only', name: '后来新增特效', template: 'color:#00ff00;', params: {} }
      ]);
      localStorage.setItem('douyin_effects_states_v3', JSON.stringify({
        'effect-existing': { hidden: false, pinned: false },
        'effect-current-only': { hidden: false, pinned: true },
        'builtin-a': { hidden: true, pinned: false }
      }));
      localStorage.setItem('douyin_effects_pinned_order_text', JSON.stringify(['effect-current-only', 'builtin-a']));
      localStorage.setItem('douyin_effect_no_stroke', '0');

      window.getAllEffectsMaster = () => [
        { id: 'builtin-a', isCustom: false },
        { id: 'effect-existing', isCustom: true },
        { id: 'effect-current-only', isCustom: true }
      ];

      let protectionVerified = false;
      const restored = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backupFile, {
        storage: localStorage,
        async createProtection() {
          const writes = [];
          const sink = {
            async write(bytes) { writes.push(bytes.slice()); },
            async close() {},
            async abort() {}
          };
          const meta = await LocalBackupCenterCore.exportEffectsTo(sink, {
            storage: localStorage,
            description: '恢复前保护点 · 特效',
            isProtection: true
          });
          const length = writes.reduce((sum, part) => sum + part.byteLength, 0);
          const bytes = new Uint8Array(length);
          let offset = 0;
          for (const part of writes) { bytes.set(part, offset); offset += part.byteLength; }
          const file = new File([bytes], 'effects-protection.dycbak', { type: 'application/octet-stream' });
          const verify = await BackdropPhase0ArchiveRestore.verify(file);
          const headerProtection = meta.header && meta.header.categoryBackup;
          protectionVerified = verify.valid === true && verify.headerIntegrity === 'sha256' &&
            meta.category === 'effects' && headerProtection &&
            headerProtection.backupId === meta.backupId &&
            headerProtection.description === meta.description &&
            headerProtection.isProtection === true;
          return {
            verified: protectionVerified,
            backupId: meta.backupId,
            fileName: file.name,
            description: '恢复前保护点 · 特效',
            isProtection: true,
            category: 'effects',
            file
          };
        }
      });

      const effects = await readAll('douyin_effects_db', 'effects');
      const byId = Object.fromEntries(effects.map(item => [item.id, item]));
      const states = JSON.parse(localStorage.getItem('douyin_effects_states_v3'));
      const order = JSON.parse(localStorage.getItem('douyin_effects_pinned_order_text'));
      const backdrops = await readAll('douyin_backdrops_db', 'backdrops');
      const assets = await readAll('douyin_assets_db', 'assets');
      const projects = await readAll('douyin_cover_projects_db', 'projects');
      const styles = await readAll('douyin_style_packs_db', 'packs');

      const output = {
        restored: restored.restored,
        restoredEffectCount: restored.restoredEffectCount,
        retainedHiddenEffectCount: restored.retainedHiddenEffectCount,
        protectionVerified,
        restoredExistingTemplate: byId['effect-existing']?.template,
        restoredBackupOnlyPresent: Boolean(byId['effect-backup-only']),
        currentOnlyRetained: Boolean(byId['effect-current-only']),
        currentOnlyHidden: byId['effect-current-only']?.hidden,
        currentOnlyState: states['effect-current-only'],
        builtInStateRestored: states['builtin-a'],
        order,
        noStroke: localStorage.getItem('douyin_effect_no_stroke'),
        unrelatedSetting: localStorage.getItem('douyin_autosave_project_id'),
        backdropSentinel: backdrops[0]?.name,
        assetSentinel: assets[0]?.name,
        projectSentinel: projects[0]?.title,
        projectEffectReference: projects[0]?.layers[0]?.effectId,
        styleSentinel: styles[0]?.name
      };

      await new Promise(resolve => {
        const names = ['douyin_effects_db','douyin_backdrops_db','douyin_assets_db','douyin_cover_projects_db','douyin_style_packs_db'];
        let pending = names.length;
        for (const name of names) {
          const request = indexedDB.deleteDatabase(name);
          request.onsuccess = request.onerror = request.onblocked = () => { if (--pending === 0) resolve(); };
        }
      });
      return output;
    });

    assert.equal(result.restored, true);
    assert.equal(result.restoredEffectCount, 2);
    assert.equal(result.retainedHiddenEffectCount, 1);
    assert.equal(result.protectionVerified, true);
    assert.equal(result.restoredExistingTemplate, 'color:#111111;');
    assert.equal(result.restoredBackupOnlyPresent, true);
    assert.equal(result.currentOnlyRetained, true);
    assert.equal(result.currentOnlyHidden, true);
    assert.equal(result.currentOnlyState.hidden, true);
    assert.equal(result.currentOnlyState.deleted, false);
    assert.equal(result.currentOnlyState.pinned, false);
    assert.deepEqual(result.builtInStateRestored, { hidden: false, pinned: true });
    assert.deepEqual(result.order, ['effect-existing', 'builtin-a']);
    assert.equal(result.noStroke, '1');
    assert.equal(result.unrelatedSetting, 'UNRELATED_SETTING_SENTINEL');
    assert.equal(result.backdropSentinel, 'BACKDROP_SENTINEL');
    assert.equal(result.assetSentinel, 'ASSET_SENTINEL');
    assert.equal(result.projectSentinel, 'PROJECT_SENTINEL');
    assert.equal(result.projectEffectReference, 'effect-existing');
    assert.equal(result.styleSentinel, 'STYLE_SENTINEL');
  });
});

test('effects restore rolls back database and settings if localStorage write fails', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_effects_db', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('effects', { keyPath: 'id' });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('effects', 'readwrite');
        tx.objectStore('effects').put({ id: 'effect-one', name: '旧特效', template: 'color:#111111;' });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      localStorage.setItem('douyin_effects_states_v3', 'snapshot-state');
      const writes = [];
      const sink = {
        async write(bytes) { writes.push(bytes.slice()); },
        async close() {},
        async abort() {}
      };
      await LocalBackupCenterCore.exportEffectsTo(sink, { storage: localStorage, description: 'rollback target' });
      const length = writes.reduce((sum, part) => sum + part.byteLength, 0);
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const part of writes) { bytes.set(part, offset); offset += part.byteLength; }
      const file = new File([bytes], 'rollback-target.dycbak', { type: 'application/octet-stream' });

      const liveDb = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_effects_db');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = liveDb.transaction('effects', 'readwrite');
        tx.objectStore('effects').put({ id: 'effect-one', name: '当前特效', template: 'color:#ff0000;' });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      liveDb.close();
      localStorage.setItem('douyin_effects_states_v3', 'current-state');

      let failOnce = true;
      const storage = {
        getItem(key) { return localStorage.getItem(key); },
        setItem(key, value) {
          if (key === 'douyin_effects_states_v3' && failOnce) {
            failOnce = false;
            throw new Error('synthetic quota failure');
          }
          localStorage.setItem(key, value);
        },
        removeItem(key) { localStorage.removeItem(key); }
      };
      let message = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(file, {
          storage,
          async createProtection() {
            const writes = [];
            const sink = {
              async write(bytes) { writes.push(bytes.slice()); },
              async close() {},
              async abort() {}
            };
            const meta = await LocalBackupCenterCore.exportEffectsTo(sink, {
              storage,
              description: '恢复前保护点 · 特效',
              isProtection: true
            });
            const length = writes.reduce((sum, part) => sum + part.byteLength, 0);
            const bytes = new Uint8Array(length);
            let offset = 0;
            for (const part of writes) { bytes.set(part, offset); offset += part.byteLength; }
            const file = new File([bytes], 'rollback-protection.dycbak', { type: 'application/octet-stream' });
            return {
              verified: true,
              backupId: meta.backupId,
              fileName: file.name,
              description: '恢复前保护点 · 特效',
              isProtection: true,
              category: 'effects',
              file
            };
          }
        });
      } catch (error) { message = error.message; }

      const finalDb = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_effects_db');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const finalRow = await new Promise((resolve, reject) => {
        const tx = finalDb.transaction('effects', 'readonly');
        const request = tx.objectStore('effects').get('effect-one');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      finalDb.close();
      const finalState = localStorage.getItem('douyin_effects_states_v3');
      await new Promise(resolve => {
        const request = indexedDB.deleteDatabase('douyin_effects_db');
        request.onsuccess = request.onerror = request.onblocked = resolve;
      });
      return { message, template: finalRow?.template, name: finalRow?.name, finalState };
    });

    assert.match(result.message, /当前数据已回滚/);
    assert.equal(result.template, 'color:#ff0000;');
    assert.equal(result.name, '当前特效');
    assert.equal(result.finalState, 'current-state');
  });
});


test('effects restore refuses to write when the pre-restore protection point is not verified', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const openDb = () => new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_effects_db', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('effects', { keyPath: 'id' });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const writeRow = async value => {
        const db = await openDb();
        await new Promise((resolve, reject) => {
          const tx = db.transaction('effects', 'readwrite');
          tx.objectStore('effects').put(value);
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      };
      const readRow = async () => {
        const db = await openDb();
        const row = await new Promise((resolve, reject) => {
          const tx = db.transaction('effects', 'readonly');
          const request = tx.objectStore('effects').get('effect-one');
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        db.close();
        return row;
      };

      await writeRow({ id: 'effect-one', name: '备份版本', template: 'color:#111111;' });
      localStorage.setItem('douyin_effects_states_v3', 'backup-state');
      const writes = [];
      const sink = {
        async write(bytes) { writes.push(bytes.slice()); },
        async close() {},
        async abort() {}
      };
      await LocalBackupCenterCore.exportEffectsTo(sink, {
        storage: localStorage,
        description: 'protection gate'
      });
      const length = writes.reduce((sum, part) => sum + part.byteLength, 0);
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const part of writes) { bytes.set(part, offset); offset += part.byteLength; }
      const file = new File([bytes], 'protection-gate.dycbak', { type: 'application/octet-stream' });

      await writeRow({ id: 'effect-one', name: '当前版本', template: 'color:#ff0000;' });
      localStorage.setItem('douyin_effects_states_v3', 'current-state');
      let protectionCalls = 0;
      let message = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(file, {
          storage: localStorage,
          async createProtection() {
            protectionCalls++;
            return { verified: false, category: 'effects', backupId: 'unverified' };
          }
        });
      } catch (error) {
        message = error.message;
      }

      const finalRow = await readRow();
      const finalState = localStorage.getItem('douyin_effects_states_v3');
      await new Promise(resolve => {
        const request = indexedDB.deleteDatabase('douyin_effects_db');
        request.onsuccess = request.onerror = request.onblocked = resolve;
      });
      return { message, protectionCalls, name: finalRow?.name, template: finalRow?.template, finalState };
    });

    assert.match(result.message, /保护备份未通过验证/);
    assert.equal(result.protectionCalls, 1);
    assert.equal(result.name, '当前版本');
    assert.equal(result.template, 'color:#ff0000;');
    assert.equal(result.finalState, 'current-state');
  });
});

test('A: crash after IndexedDB commit blocks normal restore and only matching protection recovers', { timeout: 60000 }, async () => {
  await withPage(async (page, { reload }) => {
    const crashed = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const keys = h.KEYS();
      let firstSettingWriteTripped = false;
      let crashed = false;
      const originalPut = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        if (crashed) throw new Error('synthetic crash: database unavailable');
        return originalPut.apply(this, args);
      };
      const storage = {
        getItem(key) { return localStorage.getItem(key); },
        removeItem(key) {
          if (crashed && key === h.JOURNAL_KEY) throw new Error('synthetic crash: journal unavailable');
          localStorage.removeItem(key);
        },
        setItem(key, value) {
          if (keys.includes(key) && !firstSettingWriteTripped) {
            firstSettingWriteTripped = true;
            crashed = true;
            throw new Error('synthetic crash before first setting write');
          }
          if (crashed && key === h.JOURNAL_KEY) throw new Error('synthetic crash: journal unavailable');
          localStorage.setItem(key, value);
        }
      };

      let crashMessage = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage,
          createProtection: async () => protection
        });
      } catch (error) {
        crashMessage = error.message;
      } finally {
        IDBObjectStore.prototype.put = originalPut;
      }

      const journal = h.journal();
      const rows = await h.readAll(h.EFFECTS_DB, 'effects');
      let blockedMessage = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage,
          createProtection: async () => h.makeProtection(localStorage)
        });
      } catch (error) {
        blockedMessage = error.message;
      }

      const wrongProtection = await h.makeProtection(localStorage, 'wrong-protection.dycbak', '错误的保护点');
      let wrongMessage = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(wrongProtection.file, {
          storage: localStorage,
          isJournalRecovery: true,
          expectedBackupId: wrongProtection.backupId,
          expectedDescription: wrongProtection.description,
          expectedFileName: wrongProtection.fileName
        });
      } catch (error) {
        wrongMessage = error.message;
      }

      return {
        crashMessage,
        journal,
        rows: rows.map(row => row.id + ':' + row.template),
        backupFileBytes: Array.from(new Uint8Array(await backup.file.arrayBuffer())),
        backupFileName: backup.file.name,
        protectionBytes: Array.from(new Uint8Array(await protection.file.arrayBuffer())),
        protectionFileName: protection.fileName,
        protectionBackupId: protection.backupId,
        protectionDescription: protection.description,
        blockedMessage,
        wrongMessage
      };
    });

    assert.match(crashed.crashMessage, /synthetic crash before first setting write/);
    assert.equal(crashed.journal.version, 1);
    assert.equal(crashed.journal.category, 'effects');
    assert.equal(crashed.journal.phase, 'applying');
    assert.equal(crashed.journal.protectionBackupId, crashed.protectionBackupId);
    assert.equal(crashed.journal.protectionDescription, crashed.protectionDescription);
    assert.ok(crashed.rows.includes('effect-existing:color:#111111;'), 'DB commit must have happened before crash');
    assert.match(crashed.blockedMessage, /上次未完成的特效恢复/);
    assert.match(crashed.wrongMessage, /不是上次未完成/);

    await reload();

    const recovered = await page.evaluate(async input => {
      const h = window.__harness;
      const file = new File([new Uint8Array(input.protectionBytes)], input.protectionFileName, {
        type: 'application/octet-stream'
      });
      const result = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(file, {
        storage: localStorage,
        isJournalRecovery: true,
        expectedBackupId: input.protectionBackupId,
        expectedDescription: input.protectionDescription,
        expectedFileName: input.protectionFileName
      });
      const rows = await h.readAll(h.EFFECTS_DB, 'effects');
      const state = JSON.parse(localStorage.getItem('douyin_effects_states_v3'));
      const order = JSON.parse(localStorage.getItem('douyin_effects_pinned_order_text'));
      const stageNames = await h.stageNames();
      const backupFile = new File([new Uint8Array(input.backupFileBytes)], input.backupFileName, {
        type: 'application/octet-stream'
      });
      let followUpBlocked = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backupFile, {
          storage: localStorage,
          createProtection: async () => h.makeProtection(localStorage)
        });
      } catch (error) {
        followUpBlocked = error.message;
      }
      return {
        result: {
          restored: result.restored,
          recovery: result.recovery,
          restoredEffectCount: result.restoredEffectCount,
          cleanupWarnings: result.cleanupWarnings,
          journalWarning: result.journalWarning
        },
        rows: rows.map(row => ({ id: row.id, template: row.template })),
        state,
        order,
        stageNames,
        journal: h.journal(),
        followUpBlocked
      };
    }, crashed);

    assert.equal(recovered.result.restored, true);
    assert.equal(recovered.result.recovery, true);
    assert.equal(recovered.result.cleanupWarnings.length, 0);
    assert.equal(recovered.journal, null);
    assert.deepEqual(recovered.stageNames, []);
    assert.equal(recovered.rows.find(row => row.id === 'effect-existing').template, 'color:#ff0000;');
    assert.equal(recovered.rows.find(row => row.id === 'effect-current-only')?.hidden, undefined);
    assert.equal(recovered.state['effect-current-only'].hidden, false);
    assert.equal(recovered.state['effect-current-only'].pinned, true);
    assert.deepEqual(recovered.order, ['effect-current-only', 'builtin-a']);
    assert.equal(recovered.followUpBlocked, '');
  });
});

test('B: IndexedDB transaction faults preserve or explicitly retain the scene', { timeout: 60000 }, async () => {
  const scenarios = [
    { name: 'sync put with existing DB', faultStage: 'main', faultType: 'sync', missingDb: false, expectRollbackRequired: false },
    { name: 'async abort with existing DB', faultStage: 'main', faultType: 'async', missingDb: false, expectRollbackRequired: false },
    { name: 'sync put with missing original DB', faultStage: 'main', faultType: 'sync', missingDb: true, expectRollbackRequired: false },
    { name: 'rollback sync put', faultStage: 'rollback', faultType: 'sync', missingDb: false, expectRollbackRequired: true },
    { name: 'rollback async abort', faultStage: 'rollback', faultType: 'async', missingDb: false, expectRollbackRequired: true }
  ];

  for (const scenario of scenarios) {
    await withPage(async page => {
      const result = await page.evaluate(async input => {
        const h = window.__harness;
        const backup = await h.seedBackupAndCurrent();
        if (input.missingDb) {
          await h.deleteDatabases([h.EFFECTS_DB]);
          localStorage.setItem('douyin_effects_states_v3', JSON.stringify({
            'effect-existing': { hidden: false, pinned: false },
            'effect-current-only': { hidden: false, pinned: true },
            'builtin-a': { hidden: true, pinned: false }
          }));
        }
        const protection = await h.makeProtection(localStorage);

        const keys = h.KEYS();
        const originalPut = IDBObjectStore.prototype.put;
        let mainFaulted = false;
        let rollbackFaulted = false;
        let rollbackArmed = false;
        let settingFaulted = false;
        const phaseOf = () => {
          try {
            const value = JSON.parse(localStorage.getItem(h.JOURNAL_KEY) || 'null');
            return value && value.phase;
          } catch (_) { return null; }
        };
        IDBObjectStore.prototype.put = function (...args) {
          const phase = phaseOf();
          if (input.faultStage === 'main' && phase === 'applying' && !mainFaulted) {
            mainFaulted = true;
            if (input.faultType === 'sync') throw new Error('synthetic main sync put');
            const tx = this.transaction;
            const request = originalPut.apply(this, args);
            setTimeout(() => { try { tx.abort(); } catch (_) {} }, 0);
            return request;
          }
          if (input.faultStage === 'rollback' && rollbackArmed && !rollbackFaulted) {
            rollbackFaulted = true;
            if (input.faultType === 'sync') throw new Error('synthetic rollback sync put');
            const tx = this.transaction;
            const request = originalPut.apply(this, args);
            setTimeout(() => { try { tx.abort(); } catch (_) {} }, 0);
            return request;
          }
          return originalPut.apply(this, args);
        };
        const storage = input.faultStage === 'rollback' ? {
          getItem(key) { return localStorage.getItem(key); },
          removeItem(key) { localStorage.removeItem(key); },
          setItem(key, value) {
            if (keys.includes(key) && !settingFaulted) {
              settingFaulted = true;
              rollbackArmed = true;
              throw new Error('synthetic setting failure to force rollback');
            }
            localStorage.setItem(key, value);
          }
        } : localStorage;

        let message = '';
        try {
          await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
            storage,
            createProtection: async () => protection
          });
        } catch (error) {
          message = error.message;
        } finally {
          IDBObjectStore.prototype.put = originalPut;
        }

        const rows = await h.readAll(h.EFFECTS_DB, 'effects');
        const dbNames = await h.databaseNames();
        return {
          message,
          journal: h.journal(),
          rows: rows ? rows.map(row => ({ id: row.id, template: row.template, hidden: row.hidden })) : null,
          settings: h.readSettings(localStorage),
          stageNames: await h.stageNames(),
          hasEffectsDb: dbNames.includes(h.EFFECTS_DB),
          mainFaulted,
          rollbackFaulted,
          settingFaulted
        };
      }, scenario);

      if (!scenario.expectRollbackRequired) {
        assert.doesNotMatch(result.message, /自动回滚也未完成/, scenario.name);
        if (scenario.faultStage === 'main' && scenario.faultType === 'sync') {
          assert.match(result.message, /事务已中止，未提交任何修改/, scenario.name);
        }
        if (scenario.faultStage === 'main' && scenario.faultType === 'async') {
          assert.match(result.message, /中止/, scenario.name);
        }
        assert.equal(result.journal, null, scenario.name);
        assert.deepEqual(result.stageNames, [], scenario.name);
        if (scenario.missingDb) {
          // IndexedDB has no atomic compare-and-delete. A failed write against a
          // newly opened database must retain the empty database shell rather than
          // risk deleting another tab's concurrent write.
          assert.equal(result.hasEffectsDb, true, scenario.name);
          assert.deepEqual(result.rows, [], scenario.name);
        } else {
          assert.equal(result.hasEffectsDb, true, scenario.name);
          assert.equal(result.rows.find(row => row.id === 'effect-existing').template, 'color:#ff0000;', scenario.name);
          assert.equal(result.rows.find(row => row.id === 'effect-current-only')?.hidden, undefined, scenario.name);
        }
        assert.equal(result.settings.find(item => item.key === 'douyin_effect_no_stroke').value, '0', scenario.name);
      } else {
        assert.match(result.message, /自动回滚也未完成/, scenario.name);
        assert.equal(result.journal.phase, 'rollback-required', scenario.name);
        assert.ok(result.stageNames.length > 0, scenario.name);
        assert.equal(result.hasEffectsDb, true, scenario.name);
        assert.equal(result.rows.find(row => row.id === 'effect-existing').template, 'color:#111111;', scenario.name);
        assert.equal(result.settings.find(item => item.key === 'douyin_effect_no_stroke').value, '0', scenario.name);
        assert.equal(result.settingFaulted, true, scenario.name);
        assert.equal(result.rollbackFaulted, true, scenario.name);
      }
    });
  }
});

test('C/D: localStorage partial writes, readback failures, and compensation rules', { timeout: 60000 }, async () => {
  const scenarios = [
    { name: 'partial setting write rolls back', trigger: 'settings', failIndex: 7, rollbackFail: false, expectRollbackRequired: false },
    { name: 'setting rollback failure retains scene', trigger: 'settings', failIndex: 7, rollbackFail: true, expectRollbackRequired: true },
    { name: 'readback failure rolls back', trigger: 'readback', rollbackFail: false, expectRollbackRequired: false },
    { name: 'readback failure with rollback failure retains scene', trigger: 'readback', rollbackFail: true, expectRollbackRequired: true }
  ];

  for (const scenario of scenarios) {
    await withPage(async page => {
      const result = await page.evaluate(async input => {
        const h = window.__harness;
        const backup = await h.seedBackupAndCurrent();
        const protection = await h.makeProtection(localStorage);
        const originalSettings = h.readSettings(localStorage);
        const keys = h.KEYS();
        let settingWrites = 0;
        let settingFaulted = false;
        let readbackArmed = false;
        let rollbackArmed = false;
        let rollbackFailed = false;
        const storage = {
          getItem(key) {
            if (readbackArmed && keys.includes(key)) {
              readbackArmed = false;
              rollbackArmed = true;
              return 'CORRUPT_READBACK_' + key;
            }
            return localStorage.getItem(key);
          },
          removeItem(key) {
            if (input.rollbackFail && rollbackArmed && keys.includes(key)) {
              rollbackFailed = true;
              throw new Error('synthetic setting rollback failure');
            }
            if (keys.includes(key)) {
              settingWrites++;
              if (input.trigger === 'settings' && !settingFaulted && settingWrites === input.failIndex) {
                settingFaulted = true;
                rollbackArmed = true;
                throw new Error('synthetic partial setting write failure');
              }
              if (input.trigger === 'readback' && settingWrites === keys.length) {
                readbackArmed = true;
              }
            }
            localStorage.removeItem(key);
          },
          setItem(key, value) {
            if (input.rollbackFail && rollbackArmed && keys.includes(key)) {
              rollbackFailed = true;
              throw new Error('synthetic setting rollback failure');
            }
            if (keys.includes(key)) {
              settingWrites++;
              if (input.trigger === 'settings' && !settingFaulted && settingWrites === input.failIndex) {
                settingFaulted = true;
                rollbackArmed = true;
                throw new Error('synthetic partial setting write failure');
              }
              if (input.trigger === 'readback' && settingWrites === keys.length) {
                readbackArmed = true;
              }
            }
            localStorage.setItem(key, value);
          }
        };

        let message = '';
        try {
          await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
            storage,
            createProtection: async () => protection
          });
        } catch (error) {
          message = error.message;
        }

        const rows = await h.readAll(h.EFFECTS_DB, 'effects');
        return {
          message,
          journal: h.journal(),
          rows: rows.map(row => ({ id: row.id, template: row.template, hidden: row.hidden })),
          settings: h.readSettings(localStorage),
          originalSettings,
          stageNames: await h.stageNames(),
          settingFaulted,
          rollbackFailed,
          rollbackArmed,
          settingWrites,
          readbackArmed,
          keyCount: keys.length
        };
      }, scenario);

      const settingsEqual = result.settings.length === result.originalSettings.length &&
        result.settings.every((item, index) => hCompare(item, result.originalSettings[index]));
      if (!scenario.expectRollbackRequired) {
        assert.match(result.message, /当前数据已回滚/, scenario.name + ' | writes=' + result.settingWrites + '/' + result.keyCount + ' | armed=' + result.readbackArmed + '/' + result.rollbackArmed);
        assert.equal(result.journal, null, scenario.name);
        assert.deepEqual(result.stageNames, [], scenario.name);
        assert.equal(settingsEqual, true, scenario.name);
        assert.equal(result.rows.find(row => row.id === 'effect-existing').template, 'color:#ff0000;', scenario.name);
      } else {
        assert.match(result.message, /自动回滚也未完成/, scenario.name);
        assert.equal(result.journal.phase, 'rollback-required', scenario.name);
        assert.ok(result.stageNames.length > 0, scenario.name);
        // A deliberately failed compensation must leave settings different from
        // the protection point: for a partial-write fault, earlier keys may have
        // been restored before the injected failure; for a readback fault, the
        // restored target values remain. In both cases the journal preserves the
        // incomplete scene and the injected rollback failure must be observed.
        assert.equal(settingsEqual, false, scenario.name + ' | ' + result.message);
        assert.equal(result.rollbackFailed, true, scenario.name);
        assert.equal(result.rows.find(row => row.id === 'effect-existing').template, 'color:#ff0000;', scenario.name);
      }
    });
  }
});

test('E: journal recognition, fail-closed rules, and category gating', { timeout: 60000 }, async () => {
  const cases = [
    { name: 'corrupt journal', mode: 'corrupt', expected: /无法读取或格式异常/ },
    { name: 'unknown category', mode: 'journal', category: 'unknown', expected: /无法读取或格式异常/ },
    { name: 'protection backup id mismatch', mode: 'journal', mismatch: 'backupId', expected: /不是上次未完成/ },
    { name: 'protection file name mismatch', mode: 'journal', mismatch: 'fileName', expected: /不是上次未完成/ },
    { name: 'protection description mismatch', mode: 'journal', mismatch: 'description', expected: /不是上次未完成/ },
    { name: 'backdrops journal gate', mode: 'other', category: 'backdrops', expected: /底衬恢复尚未完成/ },
    { name: 'style_packs journal gate', mode: 'other', category: 'style_packs', expected: /样式包恢复尚未完成/ },
    { name: 'matching effects journal recovers', mode: 'matching', expected: null }
  ];

  for (const item of cases) {
    await withPage(async page => {
      const result = await page.evaluate(async input => {
        const h = window.__harness;
        const backup = await h.seedBackupAndCurrent();
        const protection = await h.makeProtection(localStorage);
        const journal = h.makeJournal({
          targetBackupId: backup.meta.backupId,
          targetFileName: backup.file.name,
          protectionBackupId: protection.backupId,
          protectionFileName: protection.fileName,
          protectionDescription: protection.description
        });
        if (input.mode === 'corrupt') {
          h.setJournal('{not-json');
        } else if (input.mode === 'journal') {
          if (input.category) journal.category = input.category;
          if (input.mismatch === 'backupId') journal.protectionBackupId = crypto.randomUUID();
          if (input.mismatch === 'fileName') journal.protectionFileName = 'different-protection.dycbak';
          if (input.mismatch === 'description') journal.protectionDescription = 'different description';
          h.setJournal(journal);
        } else if (input.mode === 'other') {
          h.setJournal({
            version: 1,
            category: input.category,
            operationId: crypto.randomUUID(),
            phase: 'applying',
            protectionBackupId: 'backdrop-protection',
            protectionFileName: 'backdrop-protection.dycbak',
            stageDatabaseNames: [],
            startedAt: new Date().toISOString()
          });
        } else {
          h.setJournal(journal);
        }

        let message = '';
        let restored = null;
        try {
          if (input.mode === 'matching' || input.mode === 'journal') {
            restored = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(protection.file, {
              storage: localStorage,
              isJournalRecovery: true,
              expectedBackupId: protection.backupId,
              expectedDescription: protection.description,
              expectedFileName: protection.fileName
            });
          } else {
            await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
              storage: localStorage,
              createProtection: async () => protection
            });
          }
        } catch (error) {
          message = error.message;
        }

        return {
          message,
          restored,
          journal: h.journal(),
          stageNames: await h.stageNames(),
          rows: (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => ({ id: row.id, template: row.template }))
        };
      }, item);

      if (item.expected) {
        assert.match(result.message, item.expected, item.name);
        assert.notEqual(result.restored, true, item.name);
        if (item.mode === 'corrupt') {
          assert.equal(result.journal, 'INVALID', item.name + ': corrupt journal must not be auto-cleared');
        } else if (item.category) {
          assert.equal(result.journal && result.journal.category, item.category, item.name + ': journal must remain');
        } else {
          assert.equal(result.journal && result.journal.phase, 'applying', item.name);
        }
      } else {
        assert.equal(result.message, '', item.name);
        assert.equal(result.restored.recovery, true, item.name);
        assert.equal(result.journal, null, item.name);
        assert.deepEqual(result.stageNames, [], item.name);
        assert.equal(result.rows.find(row => row.id === 'effect-existing').template, 'color:#ff0000;', item.name);
      }
    });
  }
});

test('F: cross-tab gating, storage events, external changes, and compatibility', { timeout: 90000 }, async () => {
  await withContext(async ({ openPage }) => {
    const pageA = await openPage();
    const crashed = await pageA.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const keys = h.KEYS();
      let firstWrite = false;
      let crashed = false;
      const originalPut = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        if (crashed) throw new Error('synthetic crash: database unavailable');
        return originalPut.apply(this, args);
      };
      const storage = {
        getItem(key) { return localStorage.getItem(key); },
        removeItem(key) {
          if (crashed && key === h.JOURNAL_KEY) throw new Error('synthetic crash: journal unavailable');
          localStorage.removeItem(key);
        },
        setItem(key, value) {
          if (keys.includes(key) && !firstWrite) {
            firstWrite = true;
            crashed = true;
            throw new Error('synthetic crash before first setting write');
          }
          if (crashed && key === h.JOURNAL_KEY) throw new Error('synthetic crash: journal unavailable');
          localStorage.setItem(key, value);
        }
      };
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage,
          createProtection: async () => protection
        });
      } catch (_) {} finally {
        IDBObjectStore.prototype.put = originalPut;
      }
      return {
        protectionBytes: Array.from(new Uint8Array(await protection.file.arrayBuffer())),
        protectionFileName: protection.fileName,
        protectionBackupId: protection.backupId,
        protectionDescription: protection.description,
        journalPhase: h.journal().phase
      };
    });
    assert.equal(crashed.journalPhase, 'applying');

    const pageB = await openPage();
    const crossTab = await pageB.evaluate(async input => {
      const h = window.__harness;
      const backup = await h.exportEffects(localStorage, { description: '另一标签页的备份' }, 'other-tab.dycbak');
      let blocked = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage,
          createProtection: async () => h.makeProtection(localStorage)
        });
      } catch (error) {
        blocked = error.message;
      }
      const protectionFile = new File([new Uint8Array(input.protectionBytes)], input.protectionFileName, {
        type: 'application/octet-stream'
      });
      const result = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(protectionFile, {
        storage: localStorage,
        isJournalRecovery: true,
        expectedBackupId: input.protectionBackupId,
        expectedDescription: input.protectionDescription,
        expectedFileName: input.protectionFileName
      });
      return { blocked, recovered: result.restored && result.recovery, journal: h.journal(), stageNames: await h.stageNames() };
    }, crashed);
    assert.match(crossTab.blocked, /上次未完成的特效恢复/);
    assert.equal(crossTab.recovered, true);
    assert.equal(crossTab.journal, null);
    assert.deepEqual(crossTab.stageNames, []);
  });

  await withPage(async page => {
    const storageEvent = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const keys = h.KEYS();
      let reads = 0;
      let dispatched = false;
      const storage = {
        getItem(key) {
          if (keys.includes(key)) {
            reads++;
            if (!dispatched && reads === 2) {
              dispatched = true;
              window.dispatchEvent(new StorageEvent('storage', { key: h.JOURNAL_KEY, newValue: 'other-operation' }));
            }
          }
          return localStorage.getItem(key);
        },
        setItem(key, value) { localStorage.setItem(key, value); },
        removeItem(key) { localStorage.removeItem(key); }
      };
      let message = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage,
          createProtection: async () => protection
        });
      } catch (error) {
        message = error.message;
      }
      return { message, journal: h.journal(), stageNames: await h.stageNames() };
    });
    assert.match(storageEvent.message, /其他标签页/);
    assert.equal(storageEvent.journal, null);
    assert.deepEqual(storageEvent.stageNames, []);
  });

  await withPage(async page => {
    const externalChange = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const keys = h.KEYS();
      let reads = 0;
      let modified = false;
      const storage = {
        getItem(key) {
          if (keys.includes(key)) {
            reads++;
            if (!modified && reads === 10) {
              modified = true;
              return 'EXTERNAL_MODIFICATION';
            }
          }
          return localStorage.getItem(key);
        },
        setItem(key, value) { localStorage.setItem(key, value); },
        removeItem(key) { localStorage.removeItem(key); }
      };
      let message = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage,
          createProtection: async () => protection
        });
      } catch (error) {
        message = error.message;
      }
      return { message, journal: h.journal(), stageNames: await h.stageNames() };
    });
    assert.match(externalChange.message, /保护备份后特效设置发生变化/);
    assert.equal(externalChange.journal, null);
    assert.deepEqual(externalChange.stageNames, []);
  });

  await withPage(async page => {
    const compatibility = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const verified = await BackdropPhase0ArchiveRestore.verify(backup.file);
      const protection = await h.makeProtection(localStorage);
      const restored = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
        storage: localStorage,
        createProtection: async () => protection
      });
      return {
        formatVersion: verified.header.formatVersion,
        category: verified.header.categoryBackup.category,
        restored: restored.restored,
        rows: (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => ({ id: row.id, hidden: row.hidden })),
        backdrops: (await h.readAll('douyin_backdrops_db', 'backdrops'))[0]?.name,
        assets: (await h.readAll('douyin_assets_db', 'assets'))[0]?.name,
        projects: (await h.readAll('douyin_cover_projects_db', 'projects'))[0]?.title,
        styles: (await h.readAll('douyin_style_packs_db', 'packs'))[0]?.name,
        unrelated: localStorage.getItem('douyin_autosave_project_id'),
        stageNames: await h.stageNames(),
        journal: h.journal()
      };
    });
    assert.equal(compatibility.formatVersion, 2);
    assert.equal(compatibility.category, 'effects');
    assert.equal(compatibility.restored, true);
    assert.equal(compatibility.rows.find(row => row.id === 'effect-current-only').hidden, true);
    assert.equal(compatibility.backdrops, 'BACKDROP_SENTINEL');
    assert.equal(compatibility.assets, 'ASSET_SENTINEL');
    assert.equal(compatibility.projects, 'PROJECT_SENTINEL');
    assert.equal(compatibility.styles, 'STYLE_SENTINEL');
    assert.equal(compatibility.unrelated, 'UNRELATED_SETTING_SENTINEL');
    assert.deepEqual(compatibility.stageNames, []);
    assert.equal(compatibility.journal, null);
  });
});

test('journal ownership refuses to overwrite another operation record', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      let journalReads = 0;
      let otherOperationId = null;
      const storage = {
        getItem(key) {
          if (key === h.JOURNAL_KEY) {
            journalReads++;
            if (journalReads === 5) {
              const current = h.journal();
              otherOperationId = crypto.randomUUID();
              const other = { ...current, operationId: otherOperationId };
              localStorage.setItem(key, JSON.stringify(other));
              return JSON.stringify(other);
            }
          }
          return localStorage.getItem(key);
        },
        setItem(key, value) { localStorage.setItem(key, value); },
        removeItem(key) { localStorage.removeItem(key); }
      };
      const restored = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
        storage,
        createProtection: async () => protection
      });
      return {
        journalWarning: restored.journalWarning,
        cleanupWarnings: restored.cleanupWarnings,
        journal: h.journal(),
        otherOperationId,
        journalReads
      };
    });
    assert.match(result.journalWarning, /其他操作/, 'ownership warning must be surfaced');
    assert.equal(result.cleanupWarnings.length, 0);
    assert.equal(result.journal.operationId, result.otherOperationId);
  });
});

test('protection identity is checked against the archive header, not only sidecar metadata', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      let message = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage,
          createProtection: async () => ({
            ...protection,
            backupId: crypto.randomUUID(),
            description: '伪造的说明'
          })
        });
      } catch (error) {
        message = error.message;
      }
      return {
        message,
        journal: h.journal(),
        rows: (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.name)
      };
    });
    assert.match(result.message, /归档头身份与返回元数据不一致/);
    assert.equal(result.journal, null);
    assert.ok(result.rows.includes('当前新版特效'));
  });
});

test('P5-1: partial settings crash leaves applying journal and matching protection recovers without data rewrite', { timeout: 60000 }, async () => {
  await withPage(async (page, { reload }) => {
    const crashed = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const keys = h.KEYS();
      let settingOps = 0;
      let crashed = false;
      const originalPut = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        if (crashed) throw new Error('synthetic crash: database unavailable');
        return originalPut.apply(this, args);
      };
      const storage = {
        getItem(key) { return localStorage.getItem(key); },
        removeItem(key) {
          if (crashed) throw new Error('synthetic crash: storage unavailable');
          if (keys.includes(key)) {
            settingOps++;
            if (settingOps === 7) {
              crashed = true;
              throw new Error('synthetic crash after partial settings');
            }
          }
          localStorage.removeItem(key);
        },
        setItem(key, value) {
          if (crashed) throw new Error('synthetic crash: storage unavailable');
          if (keys.includes(key)) {
            settingOps++;
            if (settingOps === 7) {
              crashed = true;
              throw new Error('synthetic crash after partial settings');
            }
          }
          localStorage.setItem(key, value);
        }
      };
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage,
          createProtection: async () => protection
        });
      } catch (_) {} finally {
        IDBObjectStore.prototype.put = originalPut;
      }
      const journal = h.journal();
      const rows = await h.readAll(h.EFFECTS_DB, 'effects');
      return {
        message: journal.phase,
        journal,
        settingOps,
        noStroke: localStorage.getItem('douyin_effect_no_stroke'),
        rows: rows.map(row => row.id + ':' + row.template),
        protectionBytes: Array.from(new Uint8Array(await protection.file.arrayBuffer())),
        protectionFileName: protection.fileName,
        protectionBackupId: protection.backupId,
        protectionDescription: protection.description
      };
    });
    assert.equal(crashed.journal.phase, 'applying');
    assert.equal(crashed.noStroke, '1');
    assert.ok(crashed.rows.includes('effect-existing:color:#111111;'));

    await reload();
    const recovered = await page.evaluate(async input => {
      const h = window.__harness;
      const file = new File([new Uint8Array(input.protectionBytes)], input.protectionFileName, {
        type: 'application/octet-stream'
      });
      const result = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(file, {
        storage: localStorage,
        isJournalRecovery: true,
        expectedBackupId: input.protectionBackupId,
        expectedDescription: input.protectionDescription,
        expectedFileName: input.protectionFileName
      });
      return {
        restored: result.restored,
        recovery: result.recovery,
        journal: h.journal(),
        stageNames: await h.stageNames(),
        noStroke: localStorage.getItem('douyin_effect_no_stroke'),
        states: JSON.parse(localStorage.getItem('douyin_effects_states_v3')),
        rows: (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => ({ id: row.id, template: row.template }))
      };
    }, crashed);
    assert.equal(recovered.restored, true);
    assert.equal(recovered.journal, null);
    assert.deepEqual(recovered.stageNames, []);
    assert.equal(recovered.noStroke, '0');
    assert.equal(recovered.states['effect-current-only'].pinned, true);
    assert.ok(recovered.rows.find(row => row.id === 'effect-existing').template === 'color:#ff0000;');
  });
});

test('P5-2: isolation cleanup failure keeps journal and does not report full completion', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic cleanup failure');
        return originalDelete.call(this, name);
      };
      let restored;
      try {
        restored = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage,
          createProtection: async () => protection
        });
      } finally {
        IDBFactory.prototype.deleteDatabase = originalDelete;
      }
      return {
        restored,
        journal: h.journal(),
        stageNames: await h.stageNames(),
        rows: (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template)
      };
    });
    assert.equal(result.restored.restored, true);
    assert.equal(result.restored.completed, false);
    assert.equal(result.restored.pendingCleanup, true);
    assert.ok(result.restored.cleanupWarnings.length > 0);
    assert.equal(result.journal.phase, 'applying');
    assert.equal(result.journal.restoreCompleted, true);
    assert.deepEqual(result.journal.stageDatabaseNames.sort(), result.stageNames.sort());
    assert.ok(result.stageNames.length > 0);
    assert.ok(result.rows.includes('effect-existing:color:#111111;'));
  });
});

test('P5-3: partial isolation cleanup resumes only the remaining owned databases', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      let managedDeletes = 0;
      let failedName = null;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) {
          managedDeletes++;
          if (managedDeletes === 2) {
            failedName = name;
            throw new Error('synthetic partial cleanup failure');
          }
        }
        return originalDelete.call(this, name);
      };
      let restored;
      try {
        restored = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage,
          createProtection: async () => protection
        });
      } finally {
        IDBFactory.prototype.deleteDatabase = originalDelete;
      }
      const journalAfter = h.journal();
      const stageNamesAfter = await h.stageNames();

      const originalOperationId = journalAfter.operationId;
      const foreign = { ...journalAfter, operationId: crypto.randomUUID() };
      localStorage.setItem(h.JOURNAL_KEY, JSON.stringify(foreign));
      let foreignMessage = '';
      try {
        await LocalBackupCenterEffectsRestore.finishPendingCleanup({
          storage: localStorage,
          expectedOperationId: originalOperationId
        });
      } catch (error) {
        foreignMessage = error.message;
      }
      const stageAfterForeign = await h.stageNames();
      localStorage.setItem(h.JOURNAL_KEY, JSON.stringify(journalAfter));

      const finished = await LocalBackupCenterEffectsRestore.finishPendingCleanup({
        storage: localStorage,
        expectedOperationId: originalOperationId
      });
      return {
        restored,
        journalAfter,
        stageNamesAfter,
        failedName,
        foreignMessage,
        stageAfterForeign,
        finished,
        journalFinal: h.journal(),
        stageFinal: await h.stageNames(),
        rows: (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template)
      };
    });
    assert.equal(result.restored.completed, false);
    assert.equal(result.restored.pendingCleanup, true);
    assert.deepEqual(result.journalAfter.stageDatabaseNames, [result.failedName]);
    assert.deepEqual(result.stageNamesAfter, [result.failedName]);
    assert.match(result.foreignMessage, /其他操作更新/);
    assert.deepEqual(result.stageAfterForeign, [result.failedName]);
    assert.equal(result.finished.completed, true);
    assert.equal(result.journalFinal, null);
    assert.deepEqual(result.stageFinal, []);
    assert.ok(result.rows.includes('effect-existing:color:#111111;'));
  });
});

test('P5-4: journal readback failure does not modify live data and keeps a diagnosable gate', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      let journalGets = 0;
      let journalAfter = null;
      const storage = {
        getItem(key) {
          if (key === h.JOURNAL_KEY) {
            journalGets++;
            const real = localStorage.getItem(key);
            if (journalGets === 3 && real !== null) {
              const tampered = { ...JSON.parse(real), targetFileName: 'tampered.dycbak' };
              return JSON.stringify(tampered);
            }
          }
          return localStorage.getItem(key);
        },
        setItem(key, value) {
          if (key === h.JOURNAL_KEY) journalAfter = JSON.parse(value);
          localStorage.setItem(key, value);
        },
        removeItem(key) { localStorage.removeItem(key); }
      };
      let message = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage,
          createProtection: async () => protection
        });
      } catch (error) {
        message = error.message;
      }
      const actual = h.journal();
      const rows = await h.readAll(h.EFFECTS_DB, 'effects');
      return {
        message,
        journalGets,
        journalAfter,
        actual,
        rows: rows.map(row => row.id + ':' + row.template),
        noStroke: localStorage.getItem('douyin_effect_no_stroke')
      };
    });
    assert.match(result.message, /读回校验失败/, 'gets=' + result.journalGets + ' message=' + result.message);
    assert.match(result.message, /实时数据未修改/);
    assert.equal(result.actual.phase, 'applying');
    assert.equal(result.actual.operationId, result.journalAfter.operationId);
    assert.ok(result.rows.includes('effect-existing:color:#ff0000;'));    assert.equal(result.noStroke, '0');
  });
});

test('P5-5: terminal journal write and delete failures stay pending and can be finalized', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const storage = {
        getItem(key) { return localStorage.getItem(key); },
        removeItem(key) { localStorage.removeItem(key); },
        setItem(key, value) {
          if (key === h.JOURNAL_KEY) {
            let parsed = null;
            try { parsed = JSON.parse(value); } catch (_) {}
            if (parsed && parsed.phase === 'completed') throw new Error('synthetic terminal write failure');
          }
          localStorage.setItem(key, value);
        }
      };
      const restored = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
        storage,
        createProtection: async () => protection
      });
      const journalAfter = h.journal();
      let finalResult = null;
      try {
        finalResult = await LocalBackupCenterEffectsRestore.finishPendingCleanup({
          storage: localStorage,
          expectedOperationId: restored.operationId
        });
      } catch (error) {
        finalResult = { error: error.message };
      }
      return { restored, journalAfter, finalResult, journalFinal: h.journal(), stageFinal: await h.stageNames() };
    });
    assert.equal(result.restored.restored, true);
    assert.equal(result.restored.completed, false);
    assert.equal(result.restored.pendingFinalize, true);
    assert.equal(result.journalAfter.phase, 'applying');
    assert.equal(result.finalResult.completed, true);
    assert.equal(result.journalFinal, null);
    assert.deepEqual(result.stageFinal, []);
  });

  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const storage = {
        getItem(key) { return localStorage.getItem(key); },
        removeItem(key) {
          if (key === h.JOURNAL_KEY) throw new Error('synthetic journal delete failure');
          localStorage.removeItem(key);
        },
        setItem(key, value) { localStorage.setItem(key, value); }
      };
      const restored = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
        storage,
        createProtection: async () => protection
      });
      const journalAfter = h.journal();
      const followUp = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
        storage: localStorage,
        createProtection: async () => h.makeProtection(localStorage)
      });
      return {
        restored,
        journalAfter,
        followUpRestored: followUp.restored,
        journalFinal: h.journal(),
        stageFinal: await h.stageNames()
      };
    });
    assert.equal(result.restored.restored, true);
    assert.equal(result.restored.completed, false);
    assert.ok(result.restored.journalWarning);
    assert.equal(result.journalAfter.phase, 'completed');
    assert.equal(result.followUpRestored, true);
    assert.equal(result.journalFinal, null);
    assert.deepEqual(result.stageFinal, []);
  });
});

test('P5-6: malformed completed and rolled-back effects journals are not silently cleared', { timeout: 60000 }, async () => {
  for (const phase of ['completed', 'rolled-back']) {
    await withPage(async page => {
      const result = await page.evaluate(async input => {
        const h = window.__harness;
        const backup = await h.seedBackupAndCurrent();
        const protection = await h.makeProtection(localStorage);
        const journal = h.makeJournal({ phase: input.phase });
        delete journal.operationId;
        delete journal.targetBackupId;
        h.setJournal(journal);
        let message = '';
        try {
          await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
            storage: localStorage,
            createProtection: async () => protection
          });
        } catch (error) {
          message = error.message;
        }
        return { message, journal: h.journal() };
      }, { phase });
      assert.match(result.message, /无法读取或格式异常/);
      assert.equal(result.journal.phase, phase);
    });
  }
});

test('F2: restored data with partial cleanup plus journal-update failure resumes cleanup only after restart', { timeout: 90000 }, async () => {
  await withPage(async (page, { reload }) => {
    const phase1 = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      let managedDeletes = 0;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) {
          managedDeletes++;
          if (managedDeletes === 2) throw new Error('synthetic partial cleanup failure');
        }
        return originalDelete.call(this, name);
      };
      // Fail the journal write that would mark restoreCompleted=true, leaving the
      // original applying journal (which still carries the target data fingerprint).
      const storage = {
        getItem(k) { return localStorage.getItem(k); },
        removeItem(k) { localStorage.removeItem(k); },
        setItem(k, v) {
          if (k === h.JOURNAL_KEY) {
            let parsed = null;
            try { parsed = JSON.parse(v); } catch (_) {}
            if (parsed && parsed.restoreCompleted === true) throw new Error('synthetic journal update failure');
          }
          localStorage.setItem(k, v);
        }
      };
      let result = null, thrown = null;
      try {
        result = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage, createProtection: async () => protection
        });
      } catch (error) { thrown = error.message; } finally {
        IDBFactory.prototype.deleteDatabase = originalDelete;
      }
      return {
        result, thrown, journal: h.journal(), stageNames: await h.stageNames(),
        rows: (await h.readAll(h.EFFECTS_DB, 'effects')).map(r => r.id + ':' + r.template).sort(),
        settings: h.readSettings(localStorage),
        protectionBytes: Array.from(new Uint8Array(await protection.file.arrayBuffer())),
        protectionFileName: protection.fileName,
        protectionBackupId: protection.backupId,
        protectionDescription: protection.description
      };
    });
    assert.equal(phase1.thrown, null);
    assert.equal(phase1.result.restored, true);
    assert.equal(phase1.result.completed, false);
    assert.equal(phase1.result.pendingCleanup, true);
    assert.equal(phase1.journal.phase, 'applying');
    assert.equal(phase1.journal.restoreCompleted, undefined);
    assert.ok(phase1.stageNames.length > 0);
    // Live data already restored to the target version.
    assert.ok(phase1.rows.includes('effect-existing:color:#111111;'));
    const dataSnapshot = phase1.rows;
    const settingsSnapshot = phase1.settings;

    await reload();
    const phase2 = await page.evaluate(async input => {
      const h = window.__harness;
      const file = new File([new Uint8Array(input.protectionBytes)], input.protectionFileName, {
        type: 'application/octet-stream'
      });
      let result = null, message = '';
      try {
        result = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(file, {
          storage: localStorage,
          isJournalRecovery: true,
          expectedBackupId: input.protectionBackupId,
          expectedDescription: input.protectionDescription,
          expectedFileName: input.protectionFileName
        });
      } catch (error) { message = error.message; }
      return {
        result, message, journal: h.journal(), stageNames: await h.stageNames(),
        rows: (await h.readAll(h.EFFECTS_DB, 'effects')).map(r => r.id + ':' + r.template).sort(),
        settings: h.readSettings(localStorage)
      };
    }, phase1);
    assert.equal(phase2.message, '', phase2.message);
    assert.equal(phase2.result.cleanupOnly, true, 'restart must resume cleanup only');
    assert.equal(phase2.result.completed, true);
    assert.equal(phase2.journal, null);
    assert.deepEqual(phase2.stageNames, []);
    // Live data must NOT be rewritten to the protection version (color:#ff0000).
    assert.deepEqual(phase2.rows, dataSnapshot);
    assert.deepEqual(phase2.settings, settingsSnapshot);
    assert.ok(phase2.rows.includes('effect-existing:color:#111111;'));
  });
});

test('F1: already-missing staged database is treated as cleaned idempotently', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      let managedDeletes = 0;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) {
          managedDeletes++;
          if (managedDeletes === 1) throw new Error('synthetic cleanup failure');
        }
        return originalDelete.call(this, name);
      };
      let first;
      try {
        first = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage, createProtection: async () => protection
        });
      } finally { IDBFactory.prototype.deleteDatabase = originalDelete; }
      const journalBefore = h.journal();
      const dataBefore = (await h.readAll(h.EFFECTS_DB, 'effects')).map(r => r.id + ':' + r.template).sort();
      // Simulate the remaining staged databases being removed externally.
      const staged = journalBefore.stageDatabaseNames.slice();
      for (const name of staged) await new Promise(resolve => {
        const req = indexedDB.deleteDatabase(name);
        req.onsuccess = req.onerror = req.onblocked = () => resolve();
      });
      const finished = await LocalBackupCenterEffectsRestore.finishPendingCleanup({
        storage: localStorage, expectedOperationId: journalBefore.operationId
      });
      return {
        first, journalBefore, finished, dataBefore,
        journalAfter: h.journal(), stageAfter: await h.stageNames(),
        dataAfter: (await h.readAll(h.EFFECTS_DB, 'effects')).map(r => r.id + ':' + r.template).sort()
      };
    });
    assert.equal(result.first.pendingCleanup, true);
    assert.equal(result.journalBefore.restoreCompleted, true);
    assert.equal(result.finished.completed, true, 'missing databases must be treated as cleaned');
    assert.equal(result.journalAfter, null);
    assert.deepEqual(result.stageAfter, []);
    assert.deepEqual(result.dataAfter, result.dataBefore);
  });
});

test('F1: quarantine enumeration failure keeps the journal gate', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic cleanup failure');
        return originalDelete.call(this, name);
      };
      let first;
      try {
        first = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage, createProtection: async () => protection
        });
      } finally { IDBFactory.prototype.deleteDatabase = originalDelete; }
      const journalBefore = h.journal();
      const stageBefore = await h.stageNames();
      const dataBefore = (await h.readAll(h.EFFECTS_DB, 'effects')).map(r => r.id + ':' + r.template).sort();
      // The module object is frozen, so replace the global binding itself.
      const originalQuarantine = globalThis.BackdropPhase0Quarantine;
      globalThis.BackdropPhase0Quarantine = {
        ...originalQuarantine,
        list: async () => { throw new Error('synthetic enumeration failure'); }
      };
      let finished = null, message = '';
      try {
        finished = await LocalBackupCenterEffectsRestore.finishPendingCleanup({
          storage: localStorage, expectedOperationId: journalBefore.operationId
        });
      } catch (error) { message = error.message; } finally {
        globalThis.BackdropPhase0Quarantine = originalQuarantine;
      }
      return {
        first, journalBefore, stageBefore, dataBefore, finished, message,
        journalAfter: h.journal(), stageAfter: await h.stageNames(),
        dataAfter: (await h.readAll(h.EFFECTS_DB, 'effects')).map(r => r.id + ':' + r.template).sort()
      };
    });
    assert.equal(result.first.pendingCleanup, true);
    assert.ok(result.journalAfter, 'journal must remain; message=' + result.message);
    assert.equal(result.journalAfter.phase, 'applying', 'journal gate must remain after enumeration failure');
    assert.equal(result.journalAfter.restoreCompleted, true);
    assert.deepEqual(result.stageAfter, result.stageBefore, 'staged databases must not be deleted');
    assert.deepEqual(result.dataAfter, result.dataBefore);
  });
});

test('F3: a foreign operation staged database mixed into the journal is refused deletion', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic cleanup failure');
        return originalDelete.call(this, name);
      };
      let first;
      try {
        first = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage, createProtection: async () => protection
        });
      } finally { IDBFactory.prototype.deleteDatabase = originalDelete; }
      // Create a staged database belonging to a different operation via phase0 directly.
      const foreign = await BackdropPhase0ArchiveRestore.restore(protection.file, {
        confirm: () => true
      });
      const foreignDb = foreign.databases.find(d => d.sourceName === h.EFFECTS_DB);
      const journal = h.journal();
      journal.stageDatabaseNames.push(foreignDb.name);
      journal.stageOwnership.push({
        name: foreignDb.name, sourceName: h.EFFECTS_DB, storeName: 'effects',
        fingerprint: 'sha256:' + '1'.repeat(64)
      });
      h.setJournal(journal);
      const finished = await LocalBackupCenterEffectsRestore.finishPendingCleanup({
        storage: localStorage, expectedOperationId: journal.operationId
      });
      const names = await h.databaseNames();
      return {
        first, finished, foreignName: foreignDb.name,
        foreignStillPresent: names.includes(foreignDb.name),
        journalAfter: h.journal(),
        dataAfter: (await h.readAll(h.EFFECTS_DB, 'effects')).map(r => r.id + ':' + r.template).sort()
      };
    });
    assert.equal(result.first.pendingCleanup, true);
    assert.equal(result.finished.completed, false, 'cleanup with a foreign database must stay pending');
    assert.equal(result.foreignStillPresent, true, 'foreign operation database must NOT be deleted');
    assert.ok(result.journalAfter, 'journal must be retained when a database cannot be proven');
    assert.ok(result.journalAfter.stageDatabaseNames.includes(result.foreignName));
    assert.ok(result.dataAfter.includes('effect-existing:color:#111111;'));
  });
});

test('R2: replacing both journal stage name and ownership with another operation database is refused', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic cleanup failure');
        return originalDelete.call(this, name);
      };
      let first;
      try {
        first = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage, createProtection: async () => protection
        });
      } finally { IDBFactory.prototype.deleteDatabase = originalDelete; }
      const originalJournal = h.journal();
      const foreign = await BackdropPhase0ArchiveRestore.restore(protection.file, {
        confirm: () => true
      });
      const foreignDb = foreign.databases.find(d => d.sourceName === h.EFFECTS_DB);
      const foreignOperationId = crypto.randomUUID();
      const foreignRows = (await h.readAll(foreignDb.name, 'effects')).sort((a, b) =>
        a.id < b.id ? -1 : (a.id > b.id ? 1 : 0));
      const bytes = new TextEncoder().encode(JSON.stringify({
        operationId: foreignOperationId, sourceName: h.EFFECTS_DB, rows: foreignRows
      }));
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const contentFingerprint = 'sha256:' + Array.from(new Uint8Array(digest),
        value => value.toString(16).padStart(2, '0')).join('');
      const version = await new Promise((resolve, reject) => {
        const request = indexedDB.open(foreignDb.name);
        request.onsuccess = () => { const db = request.result; const v = db.version; db.close(); resolve(v); };
        request.onerror = () => reject(request.error);
      });
      const markedDb = await new Promise((resolve, reject) => {
        const request = indexedDB.open(foreignDb.name, version + 1);
        request.onupgradeneeded = () => request.result.createObjectStore('__local_backup_center_stage_ownership_v1__', { keyPath: 'key' });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = markedDb.transaction('__local_backup_center_stage_ownership_v1__', 'readwrite');
        tx.objectStore('__local_backup_center_stage_ownership_v1__').put({
          key: 'ownership',
          format: 'local-backup-center-stage-ownership:v1',
          databaseName: foreignDb.name,
          sourceName: h.EFFECTS_DB,
          storeName: 'effects',
          operationId: foreignOperationId,
          contentFingerprint
        });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      markedDb.close();

      const tampered = {
        ...originalJournal,
        stageDatabaseNames: [foreignDb.name],
        stageOwnership: [{
          name: foreignDb.name, sourceName: h.EFFECTS_DB, storeName: 'effects',
          fingerprint: contentFingerprint
        }]
      };
      h.setJournal(tampered);
      const finished = await LocalBackupCenterEffectsRestore.finishPendingCleanup({
        storage: localStorage, expectedOperationId: originalJournal.operationId
      });
      const names = await h.databaseNames();
      return {
        first, finished, foreignName: foreignDb.name,
        foreignStillPresent: names.includes(foreignDb.name),
        journalAfter: h.journal(),
        originalOperationId: originalJournal.operationId,
        foreignOperationId,
        liveRows: (await h.readAll(h.EFFECTS_DB, 'effects')).map(r => r.id + ':' + r.template).sort()
      };
    });
    assert.equal(result.first.pendingCleanup, true);
    assert.equal(result.finished.completed, false, 'cleanup must remain pending for a foreign operation stage');
    assert.equal(result.foreignStillPresent, true, 'foreign stage database must not be deleted');
    assert.notEqual(result.originalOperationId, result.foreignOperationId);
    assert.ok(result.journalAfter, 'journal must remain when internal ownership does not match');
    assert.deepEqual(result.journalAfter.stageDatabaseNames, [result.foreignName]);
    assert.deepEqual(result.liveRows.filter(value => value.startsWith('effect-existing:')), ['effect-existing:color:#111111;']);
  });
});


test('R2: missing or tampered internal ownership markers retain staged databases', { timeout: 180000 }, async () => {
  const mutations = [
    'missing-marker',
    'databaseName',
    'sourceName',
    'storeName',
    'operationId',
    'contentFingerprint',
    'stage-content'
  ];
  for (const mutation of mutations) {
    await withPage(async page => {
      const result = await page.evaluate(async mutationName => {
        const h = window.__harness;
        const backup = await h.seedBackupAndCurrent();
        const protection = await h.makeProtection(localStorage);
        const originalDelete = IDBFactory.prototype.deleteDatabase;
        IDBFactory.prototype.deleteDatabase = function (name) {
          if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic cleanup failure');
          return originalDelete.call(this, name);
        };
        let first;
        try {
          first = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
            storage: localStorage, createProtection: async () => protection
          });
        } finally {
          IDBFactory.prototype.deleteDatabase = originalDelete;
        }

        const journal = h.journal();
        const entry = journal.stageOwnership.find(item => item.sourceName === h.EFFECTS_DB);
        if (!entry) throw new Error('test fixture did not create an effects stage');
        const beforeRows = await h.readAll(h.EFFECTS_DB, 'effects');
        const beforeSettings = h.readSettings(localStorage);
        const markerStore = '__local_backup_center_stage_ownership_v1__';

        if (mutationName === 'stage-content') {
          const db = await new Promise((resolve, reject) => {
            const request = indexedDB.open(entry.name);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          await new Promise((resolve, reject) => {
            const tx = db.transaction(entry.storeName, 'readwrite');
            const store = tx.objectStore(entry.storeName);
            const request = store.getAll();
            request.onsuccess = () => {
              const rows = request.result;
              if (!rows.length) {
                reject(new Error('test fixture stage has no rows'));
                try { tx.abort(); } catch (_) {}
                return;
              }
              rows[0].template = String(rows[0].template || '') + ':tampered';
              store.put(rows[0]);
            };
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error || new Error('stage mutation aborted'));
          });
          db.close();
        } else {
          const db = await new Promise((resolve, reject) => {
            const request = indexedDB.open(entry.name);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          await new Promise((resolve, reject) => {
            const tx = db.transaction(markerStore, 'readwrite');
            const store = tx.objectStore(markerStore);
            const request = store.get('ownership');
            request.onsuccess = () => {
              if (mutationName === 'missing-marker') {
                store.delete('ownership');
                return;
              }
              const marker = request.result;
              if (!marker) {
                reject(new Error('test fixture ownership marker is missing'));
                try { tx.abort(); } catch (_) {}
                return;
              }
              if (mutationName === 'databaseName') marker.databaseName += '-tampered';
              else if (mutationName === 'sourceName') marker.sourceName = h.SETTINGS_DB;
              else if (mutationName === 'storeName') marker.storeName = 'settings';
              else if (mutationName === 'operationId') marker.operationId = crypto.randomUUID();
              else if (mutationName === 'contentFingerprint') marker.contentFingerprint = 'sha256:' + '0'.repeat(64);
              store.put(marker);
            };
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error || new Error('marker mutation aborted'));
          });
          db.close();
        }

        const stageBefore = await h.databaseNames();
        let finished = null;
        let thrownMessage = '';
        try {
          finished = await LocalBackupCenterEffectsRestore.finishPendingCleanup({
            storage: localStorage,
            expectedOperationId: journal.operationId
          });
        } catch (error) {
          thrownMessage = error.message;
        }
        const message = [
          thrownMessage,
          ...(finished && Array.isArray(finished.cleanupWarnings) ? finished.cleanupWarnings : [])
        ].join(' ');
        return {
          first,
          mutationName,
          finished,
          message,
          journalAfter: h.journal(),
          stagePresent: (await h.databaseNames()).includes(entry.name),
          stageBeforePresent: stageBefore.includes(entry.name),
          beforeRows,
          afterRows: await h.readAll(h.EFFECTS_DB, 'effects'),
          beforeSettings,
          afterSettings: h.readSettings(localStorage)
        };
      }, mutation);

      assert.equal(result.first.pendingCleanup, true, mutation + ': fixture must leave cleanup pending');
      assert.equal(result.finished && result.finished.pendingCleanup, true, mutation + ': failed ownership verification must remain pending');
      assert.match(result.message, /内部归属标记|内容与本次操作登记|内容与 journal 归属指纹/, mutation);
      assert.ok(result.journalAfter, mutation + ': journal must remain');
      assert.equal(result.stageBeforePresent, true, mutation + ': staged database must exist before cleanup');
      assert.equal(result.stagePresent, true, mutation + ': tampered staged database must not be deleted');
      assert.deepEqual(result.afterRows, result.beforeRows, mutation + ': live IndexedDB must remain unchanged');
      assert.deepEqual(result.afterSettings, result.beforeSettings, mutation + ': live settings must remain unchanged');
    });
  }
});



test('R9: a concurrent localStorage edit during the IndexedDB write is preserved before settings apply', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const firstKey = h.readSettings(localStorage)[0].key;
      const prototype = IDBDatabase.prototype;
      const originalTransaction = prototype.transaction;
      let injected = false;
      prototype.transaction = function (storeNames, mode, options) {
        const names = typeof storeNames === 'string' ? [storeNames] : Array.from(storeNames || []);
        const tx = originalTransaction.call(this, storeNames, mode, options);
        if (!injected && this.name === h.EFFECTS_DB && mode === 'readwrite' && names.includes('effects')) {
          injected = true;
          // Run at live IndexedDB commit, before the awaiting restore flow
          // can apply its localStorage settings.
          tx.addEventListener('complete', () => {
            localStorage.setItem(firstKey, '__external_concurrent_edit__');
          }, { once: true });
        }
        return tx;
      };

      let message = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage,
          createProtection: async () => protection
        });
      } catch (error) {
        message = error && error.message || String(error);
      } finally {
        prototype.transaction = originalTransaction;
      }
      return {
        injected,
        message,
        firstKey,
        firstValue: localStorage.getItem(firstKey),
        journal: h.journal(),
        rows: (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort(),
        stageNames: await h.stageNames()
      };
    });

    assert.equal(result.injected, true, 'test must edit settings after IndexedDB commits and before settings apply');
    assert.match(result.message, /设置写入前修改了设置/);
    assert.match(result.message, /自动回滚也未完成/);
    assert.equal(result.firstValue, '__external_concurrent_edit__', 'the concurrent localStorage edit must not be overwritten');
    assert.ok(result.journal, 'journal must remain for explicit recovery');
    assert.equal(result.journal.phase, 'rollback-required');
    assert.ok(result.stageNames.length > 0, 'staging databases must remain while the conflict is unresolved');
    assert.ok(result.rows.includes('effect-existing:color:#ff0000;'), 'database compensation should return to the protection snapshot');
  });
});

test('R8: a concurrent localStorage edit to a restored key is preserved when rollback starts', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const initialSettings = h.readSettings(localStorage);
      const firstKey = initialSettings[0] && initialSettings[0].key;
      const secondKey = initialSettings[1] && initialSettings[1].key;
      if (!firstKey || !secondKey) throw new Error('test requires at least two effect settings');
      let injected = false;
      const applySettingMutation = (key, apply) => {
        if (key === h.JOURNAL_KEY) {
          apply();
          return;
        }
        if (key === firstKey) {
          apply();
          // Simulate another tab editing the just-restored key before a later
          // settings mutation fails and causes rollback to begin. The first
          // restored value may be represented by either setItem or removeItem.
          localStorage.setItem(key, '__external_concurrent_edit__');
          injected = true;
          return;
        }
        if (key === secondKey) throw new Error('synthetic later settings write failure');
        apply();
      };
      const storage = {
        getItem(key) { return localStorage.getItem(key); },
        removeItem(key) {
          applySettingMutation(key, () => localStorage.removeItem(key));
        },
        setItem(key, value) {
          applySettingMutation(key, () => localStorage.setItem(key, value));
        }
      };
      let message = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage,
          createProtection: async () => protection
        });
      } catch (error) { message = error.message; }
      return {
        injected,
        message,
        firstKey,
        firstValue: localStorage.getItem(firstKey),
        journal: h.journal(),
        stageNames: await h.stageNames(),
        rows: (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort()
      };
    });
    assert.equal(result.injected, true, 'test must inject an external edit after the restore wrote the setting');
    assert.match(result.message, /自动回滚也未完成/);
    assert.match(result.message, /并发修改已恢复的特效设置/);
    assert.equal(result.firstValue, '__external_concurrent_edit__', 'rollback must not overwrite the external setting edit');
    assert.ok(result.journal, 'journal must remain to make the incomplete rollback diagnosable');
    assert.equal(result.journal.phase, 'rollback-required');
    assert.ok(result.stageNames.length > 0, 'staging databases must remain while rollback is incomplete');
    assert.ok(result.rows.includes('effect-existing:color:#ff0000;'), 'IndexedDB rollback should still return to the protection point');
  });
});

test('R7: a concurrent IndexedDB edit queued after the final snapshot check is preserved by atomic compare-and-write', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const prototype = IDBDatabase.prototype;
      const originalTransaction = prototype.transaction;
      let injected = false;
      prototype.transaction = function (storeNames, mode, options) {
        const names = typeof storeNames === 'string' ? [storeNames] : Array.from(storeNames || []);
        if (!injected && this.name === h.EFFECTS_DB && mode === 'readwrite' && names.includes('effects')) {
          injected = true;
          // Queue the competing tab's transaction first on the same database
          // connection. The restore transaction is created immediately after it,
          // so IndexedDB must serialize the edit before the restore CAS read.
          const external = originalTransaction.call(this, 'effects', 'readwrite');
          const store = external.objectStore('effects');
          const request = store.get('effect-existing');
          request.onsuccess = () => {
            const row = request.result;
            row.template = 'color:#abcdef;';
            store.put(row);
          };
        }
        return originalTransaction.call(this, storeNames, mode, options);
      };

      let message = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage,
          createProtection: async () => protection
        });
      } catch (error) {
        message = error && error.message || String(error);
      } finally {
        prototype.transaction = originalTransaction;
      }
      return {
        injected,
        message,
        journal: h.journal(),
        rows: (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort(),
        stageNames: await h.stageNames()
      };
    });

    assert.equal(result.injected, true, 'test must inject the competing edit immediately before the restore write transaction');
    assert.match(result.message, /原子写入比较失败/);
    assert.ok(result.rows.includes('effect-existing:color:#abcdef;'), 'concurrent edit must remain intact');
    assert.equal(result.journal, null, 'a rejected compare-and-write must be recorded as no restore write and cleaned safely');
    assert.deepEqual(result.stageNames, [], 'verified staging databases should be cleaned after the no-write abort');
  });
});

test('R3: IndexedDB edits after staging are detected before the first live restore write', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const subtle = crypto.subtle;
      const originalDescriptor = Object.getOwnPropertyDescriptor(subtle, 'digest');
      const originalDigest = subtle.digest.bind(subtle);
      const originalSettings = h.readSettings(localStorage);
      let mutated = false;
      Object.defineProperty(subtle, 'digest', {
        configurable: true,
        writable: true,
        value: async function (algorithm, data) {
          const serialized = new TextDecoder().decode(data);
          if (!mutated && serialized.startsWith('{"databasePresent":')) {
            mutated = true;
            const db = await h.openDb(h.EFFECTS_DB, 'effects', 'id');
            await new Promise((resolve, reject) => {
              const tx = db.transaction('effects', 'readwrite');
              const store = tx.objectStore('effects');
              const request = store.get('effect-existing');
              request.onsuccess = () => {
                const row = request.result;
                row.template = 'color:#abcdef;';
                store.put(row);
              };
              tx.oncomplete = resolve;
              tx.onerror = () => reject(tx.error);
              tx.onabort = () => reject(tx.error || new Error('synthetic external edit aborted'));
            });
            db.close();
          }
          return originalDigest(algorithm, data);
        }
      });

      let message = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage,
          createProtection: async () => protection
        });
      } catch (error) {
        message = error.message;
      } finally {
        if (originalDescriptor) Object.defineProperty(subtle, 'digest', originalDescriptor);
        else delete subtle.digest;
      }
      return {
        mutated,
        message,
        journal: h.journal(),
        rows: (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort(),
        settings: h.readSettings(localStorage),
        originalSettings,
        stageNames: await h.stageNames()
      };
    });

    assert.equal(result.mutated, true, 'test must edit the live IndexedDB after staging');
    assert.match(result.message, /保护备份后特效记录发生变化/);
    assert.equal(result.journal, null, 'no live restore has started, so no pending journal should remain');
    assert.deepEqual(result.stageNames, [], 'all verified staging databases should be cleaned');
    assert.ok(result.rows.includes('effect-existing:color:#abcdef;'), 'external edit must not be overwritten');
    assert.deepEqual(result.settings, result.originalSettings, 'settings must remain unchanged');
  });
});

test('R3: recovery after a user edit must not reapply the old protection snapshot', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic cleanup failure');
        return originalDelete.call(this, name);
      };
      let first;
      try {
        first = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage,
          createProtection: async () => protection
        });
      } finally {
        IDBFactory.prototype.deleteDatabase = originalDelete;
      }
      const journalBefore = h.journal();
      const db = await h.openDb(h.EFFECTS_DB, 'effects', 'id');
      await new Promise((resolve, reject) => {
        const tx = db.transaction('effects', 'readwrite');
        const store = tx.objectStore('effects');
        const request = store.get('effect-existing');
        request.onsuccess = () => {
          const row = request.result;
          row.template = 'color:#222222;';
          store.put(row);
        };
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('synthetic user edit aborted'));
      });
      db.close();
      const userEditKey = h.KEYS()[0];
      localStorage.setItem(userEditKey, JSON.stringify('user-edited-after-restore'));
      const userRows = (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort();
      const userSettings = h.readSettings(localStorage);

      let recovered = null;
      let message = '';
      try {
        recovered = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(protection.file, {
          storage: localStorage,
          isJournalRecovery: true,
          expectedBackupId: protection.backupId,
          expectedDescription: protection.description,
          expectedFileName: protection.fileName
        });
      } catch (error) {
        message = error.message;
      }
      return {
        first,
        journalBefore,
        recovered,
        message,
        userRows,
        userSettings,
        rowsAfter: (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort(),
        settingsAfter: h.readSettings(localStorage),
        journalAfter: h.journal(),
        stageNamesAfter: await h.stageNames()
      };
    });

    assert.equal(result.first.pendingCleanup, true);
    assert.equal(result.journalBefore.restoreCompleted, true);
    assert.equal(result.message, '', result.message);
    assert.equal(result.recovered && result.recovered.cleanupOnly, true,
      'a completed restore with later user edits must resume cleanup, not restore the old protection snapshot');
    assert.deepEqual(result.rowsAfter, result.userRows, 'user-edited IndexedDB records must be preserved');
    assert.deepEqual(result.settingsAfter, result.userSettings, 'user-edited settings must be preserved');
    assert.equal(result.journalAfter, null);
    assert.deepEqual(result.stageNamesAfter, []);
  });
});



test('R4: versioned data fingerprint distinguishes an absent effects database from an empty one', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      await h.seedBackupAndCurrent();
      await h.deleteDatabases([h.EFFECTS_DB]);
      const backup = await h.exportEffects(localStorage, { description: '空特效数据库目标版本' }, 'empty-effects-target.dycbak');
      const protection = await h.makeProtection(localStorage);
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic cleanup failure');
        return originalDelete.call(this, name);
      };
      let first;
      try {
        first = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage,
          createProtection: async () => protection
        });
      } finally {
        IDBFactory.prototype.deleteDatabase = originalDelete;
      }

      const journalBefore = h.journal();
      localStorage.setItem(h.JOURNAL_KEY, JSON.stringify({ ...journalBefore, restoreCompleted: false }));
      const emptyDb = await h.openDb(h.EFFECTS_DB, 'effects', 'id', 1);
      emptyDb.close();

      let message = '';
      try {
        await LocalBackupCenterEffectsRestore.finishPendingCleanup({
          storage: localStorage,
          expectedOperationId: journalBefore.operationId
        });
      } catch (error) {
        message = error.message;
      }
      return {
        first,
        journalVersion: journalBefore.dataFingerprintVersion,
        message,
        journalAfter: h.journal(),
        rows: await h.readAll(h.EFFECTS_DB, 'effects'),
        stageNames: await h.stageNames()
      };
    });

    assert.equal(result.first.pendingCleanup, true);
    assert.equal(result.journalVersion, 2, 'new operations must use full snapshot fingerprints');
    assert.match(result.message, /实时数据不处于/);
    assert.ok(result.journalAfter, 'mismatched database presence must keep the journal');
    assert.deepEqual(result.rows, [], 'the empty live database must remain empty');
    assert.ok(result.stageNames.length > 0, 'staged protection data must remain available');
  });
});



test('R4: legacy SHA-256 v1 journals without snapshot version remain recoverable', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic cleanup failure');
        return originalDelete.call(this, name);
      };
      let first;
      try {
        first = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage,
          createProtection: async () => protection
        });
      } finally {
        IDBFactory.prototype.deleteDatabase = originalDelete;
      }
      const rows = (await h.readAll(h.EFFECTS_DB, 'effects')).sort((a, b) => a.id < b.id ? -1 : (a.id > b.id ? 1 : 0));
      const settings = h.readSettings(localStorage);
      const digest = new Uint8Array(await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(JSON.stringify({ rows, settings }))
      ));
      const legacyFingerprint = 'sha256:' + Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
      const journal = h.journal();
      delete journal.dataFingerprintVersion;
      journal.dataFingerprint = legacyFingerprint;
      h.setJournal(journal);

      const resumed = await LocalBackupCenterEffectsRestore.finishPendingCleanup({
        storage: localStorage,
        expectedOperationId: journal.operationId
      });
      return {
        first,
        resumed,
        journal: h.journal(),
        stageNames: await h.stageNames(),
        rowsAfter: (await h.readAll(h.EFFECTS_DB, 'effects')).sort((a, b) => a.id < b.id ? -1 : (a.id > b.id ? 1 : 0)),
        rows,
        settingsAfter: h.readSettings(localStorage),
        settings
      };
    });
    assert.equal(result.first.pendingCleanup, true);
    assert.equal(result.resumed.completed, true);
    assert.equal(result.journal, null);
    assert.deepEqual(result.stageNames, []);
    assert.deepEqual(result.rowsAfter, result.rows);
    assert.deepEqual(result.settingsAfter, result.settings);
  });
});



test('R4: completed protection recovery leaves applying state so later edits are cleanup-only', { timeout: 120000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic first cleanup failure');
        return originalDelete.call(this, name);
      };
      let first;
      try {
        first = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage,
          createProtection: async () => protection
        });
      } finally {
        IDBFactory.prototype.deleteDatabase = originalDelete;
      }

      const journal = h.journal();
      const db = await h.openDb(h.EFFECTS_DB, 'effects', 'id');
      await new Promise((resolve, reject) => {
        const tx = db.transaction('effects', 'readwrite');
        const store = tx.objectStore('effects');
        const request = store.get('effect-existing');
        request.onsuccess = () => {
          const row = request.result;
          row.template = 'color:#333333;';
          store.put(row);
        };
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('synthetic partial recovery edit aborted'));
      });
      db.close();
      h.setJournal({ ...journal, phase: 'rollback-required', restoreCompleted: false });

      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic recovery cleanup failure');
        return originalDelete.call(this, name);
      };
      let recovered;
      try {
        recovered = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(protection.file, {
          storage: localStorage,
          isJournalRecovery: true,
          expectedBackupId: protection.backupId,
          expectedDescription: protection.description,
          expectedFileName: protection.fileName
        });
      } finally {
        IDBFactory.prototype.deleteDatabase = originalDelete;
      }
      const recoveryJournal = h.journal();

      const editDb = await h.openDb(h.EFFECTS_DB, 'effects', 'id');
      await new Promise((resolve, reject) => {
        const tx = editDb.transaction('effects', 'readwrite');
        const store = tx.objectStore('effects');
        const request = store.get('effect-existing');
        request.onsuccess = () => {
          const row = request.result;
          row.template = 'color:#444444;';
          store.put(row);
        };
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('synthetic post-recovery edit aborted'));
      });
      editDb.close();
      const key = h.KEYS()[0];
      localStorage.setItem(key, JSON.stringify('user-edit-after-protection-recovery'));
      const userRows = (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort();
      const userSettings = h.readSettings(localStorage);

      const resumed = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(protection.file, {
        storage: localStorage,
        isJournalRecovery: true,
        expectedBackupId: protection.backupId,
        expectedDescription: protection.description,
        expectedFileName: protection.fileName
      });
      return {
        first,
        recovered,
        recoveryJournal,
        resumed,
        userRows,
        userSettings,
        rowsAfter: (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort(),
        settingsAfter: h.readSettings(localStorage),
        journalAfter: h.journal(),
        stageNamesAfter: await h.stageNames()
      };
    });

    assert.equal(result.first.pendingCleanup, true);
    assert.equal(result.recovered.recovery, true);
    assert.equal(result.recovered.pendingCleanup, true);
    assert.equal(result.recoveryJournal.phase, 'applying');
    assert.equal(result.recoveryJournal.restoreCompleted, true);
    assert.equal(result.resumed.cleanupOnly, true);
    assert.deepEqual(result.rowsAfter, result.userRows);
    assert.deepEqual(result.settingsAfter, result.userSettings);
    assert.equal(result.journalAfter, null);
    assert.deepEqual(result.stageNamesAfter, []);
  });
});



test('R5: a stage deleted between enumeration and marker open is not recreated as an empty database', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic initial cleanup failure');
        return originalDelete.call(this, name);
      };
      let first;
      try {
        first = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage,
          createProtection: async () => protection
        });
      } finally {
        IDBFactory.prototype.deleteDatabase = originalDelete;
      }
      const journal = h.journal();
      const vanishedName = journal.stageDatabaseNames[0];
      const factory = indexedDB;
      const originalDescriptor = Object.getOwnPropertyDescriptor(factory, 'databases');
      const originalDatabases = factory.databases.bind(factory);
      let injected = false;
      let enumerationCalls = 0;
      Object.defineProperty(factory, 'databases', {
        configurable: true,
        writable: true,
        value: async function () {
          const databases = await originalDatabases();
          enumerationCalls += 1;
          if (!injected && enumerationCalls === 2 &&
              databases.some(item => item && item.name === vanishedName)) {
            injected = true;
            await new Promise((resolve, reject) => {
              const request = factory.deleteDatabase(vanishedName);
              request.onsuccess = resolve;
              request.onerror = () => reject(request.error);
              request.onblocked = () => reject(new Error('synthetic stage deletion was blocked'));
            });
          }
          return databases;
        }
      });

      let firstCleanup;
      try {
        firstCleanup = await LocalBackupCenterEffectsRestore.finishPendingCleanup({
          storage: localStorage,
          expectedOperationId: journal.operationId
        });
      } finally {
        if (originalDescriptor) Object.defineProperty(factory, 'databases', originalDescriptor);
        else delete factory.databases;
      }
      const afterFirstNames = await h.stageNames();
      const journalAfterFirst = h.journal();
      const resumed = await LocalBackupCenterEffectsRestore.finishPendingCleanup({
        storage: localStorage,
        expectedOperationId: journal.operationId
      });
      return {
        first,
        injected,
        vanishedName,
        firstCleanup,
        afterFirstNames,
        journalAfterFirst,
        resumed,
        finalJournal: h.journal(),
        finalNames: await h.stageNames()
      };
    });

    assert.equal(result.first.pendingCleanup, true);
    assert.equal(result.injected, true);
    assert.equal(result.firstCleanup.pendingCleanup, true);
    assert.ok(result.journalAfterFirst, 'failed race verification must keep a resumable journal');
    assert.ok(!result.afterFirstNames.includes(result.vanishedName), 'a vanished stage must remain absent');
    assert.ok(result.journalAfterFirst.stageDatabaseNames.includes(result.vanishedName),
      'journal must retain the name until the next successful cleanup pass');
    assert.equal(result.resumed.completed, true, 'a genuinely absent stage must be idempotently accepted on retry');
    assert.equal(result.finalJournal, null);
    assert.deepEqual(result.finalNames, [], 'missing stage must not be recreated as an empty orphan');
  });
});



test('R5: successful rollback persists a cleanup journal and later user edits are preserved', { timeout: 120000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const beforeRows = (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort();
      const beforeSettings = h.readSettings(localStorage);
      let failOnce = true;
      const storage = {
        getItem(key) { return localStorage.getItem(key); },
        setItem(key, value) {
          if (key === h.KEYS()[0] && failOnce) {
            failOnce = false;
            throw new Error('synthetic settings write failure');
          }
          localStorage.setItem(key, value);
        },
        removeItem(key) { localStorage.removeItem(key); }
      };
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic stage cleanup failure');
        return originalDelete.call(this, name);
      };
      let message = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage,
          createProtection: async () => protection
        });
      } catch (error) {
        message = error.message;
      } finally {
        IDBFactory.prototype.deleteDatabase = originalDelete;
      }

      const journal = h.journal();
      const rollbackRows = (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort();
      const rollbackSettings = h.readSettings(localStorage);
      const editDb = await h.openDb(h.EFFECTS_DB, 'effects', 'id');
      await new Promise((resolve, reject) => {
        const tx = editDb.transaction('effects', 'readwrite');
        const store = tx.objectStore('effects');
        const request = store.get('effect-existing');
        request.onsuccess = () => {
          const row = request.result;
          row.template = 'color:#abcdef;';
          store.put(row);
        };
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('synthetic post-rollback edit aborted'));
      });
      editDb.close();
      localStorage.setItem(h.KEYS()[0], JSON.stringify('user-edit-after-rollback'));
      const userRows = (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort();
      const userSettings = h.readSettings(localStorage);

      const resumed = await LocalBackupCenterEffectsRestore.finishPendingCleanup({
        storage,
        expectedOperationId: journal.operationId
      });
      return {
        message,
        journal,
        beforeRows,
        beforeSettings,
        rollbackRows,
        rollbackSettings,
        userRows,
        userSettings,
        resumed,
        rowsAfter: (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort(),
        settingsAfter: h.readSettings(localStorage),
        journalAfter: h.journal(),
        stageNamesAfter: await h.stageNames()
      };
    });

    assert.match(result.message, /当前数据已回滚/);
    assert.ok(result.journal, 'rollback cleanup must keep a resumable journal');
    assert.equal(result.journal.phase, 'applying');
    assert.equal(result.journal.rollbackCompleted, true);
    assert.equal(result.journal.restoreCompleted, false);
    assert.equal(result.journal.dataFingerprintVersion, 2);
    assert.deepEqual(result.rollbackRows, result.beforeRows);
    assert.deepEqual(result.rollbackSettings, result.beforeSettings);
    assert.equal(result.resumed.rolledBack, true);
    assert.equal(result.resumed.cleanupOnly, true);
    assert.equal(result.resumed.completed, true);
    assert.deepEqual(result.rowsAfter, result.userRows, 'cleanup must not overwrite later user edits');
    assert.deepEqual(result.settingsAfter, result.userSettings, 'cleanup must preserve later setting edits');
    assert.equal(result.journalAfter, null);
    assert.deepEqual(result.stageNamesAfter, []);
  });
});



test('R5: legacy terminal effects journal with owned stages remains resumable', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic cleanup failure');
        return originalDelete.call(this, name);
      };
      let first;
      try {
        first = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage,
          createProtection: async () => protection
        });
      } finally {
        IDBFactory.prototype.deleteDatabase = originalDelete;
      }
      const pending = h.journal();
      h.setJournal({
        ...pending,
        phase: 'completed',
        restoreCompleted: true
      });
      const resumed = await LocalBackupCenterEffectsRestore.finishPendingCleanup({
        storage: localStorage,
        expectedOperationId: pending.operationId
      });
      return {
        first,
        pendingNames: pending.stageDatabaseNames,
        resumed,
        journalAfter: h.journal(),
        stageNamesAfter: await h.stageNames()
      };
    });
    assert.equal(result.first.pendingCleanup, true);
    assert.ok(result.pendingNames.length > 0);
    assert.equal(result.resumed.completed, true);
    assert.equal(result.journalAfter, null);
    assert.deepEqual(result.stageNamesAfter, []);
  });
});



test('R5: a pre-journal snapshot failure persists a resumable cleanup record before stage deletion', { timeout: 120000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const beforeRows = (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort();
      const beforeSettings = h.readSettings(localStorage);
      const subtle = crypto.subtle;
      const originalDigestDescriptor = Object.getOwnPropertyDescriptor(subtle, 'digest');
      const originalDigest = subtle.digest.bind(subtle);
      let failOnce = true;
      Object.defineProperty(subtle, 'digest', {
        configurable: true,
        writable: true,
        value: async function (algorithm, data) {
          const serialized = new TextDecoder().decode(data);
          if (failOnce && serialized.startsWith('{"databasePresent":')) {
            failOnce = false;
            throw new Error('synthetic pre-journal snapshot digest failure');
          }
          return originalDigest(algorithm, data);
        }
      });
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic pre-journal cleanup failure');
        return originalDelete.call(this, name);
      };
      let message = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage,
          createProtection: async () => protection
        });
      } catch (error) {
        message = error.message;
      } finally {
        if (originalDigestDescriptor) Object.defineProperty(subtle, 'digest', originalDigestDescriptor);
        else delete subtle.digest;
        IDBFactory.prototype.deleteDatabase = originalDelete;
      }
      const journal = h.journal();
      const namesBeforeResume = await h.stageNames();
      const editDb = await h.openDb(h.EFFECTS_DB, 'effects', 'id');
      await new Promise((resolve, reject) => {
        const tx = editDb.transaction('effects', 'readwrite');
        const store = tx.objectStore('effects');
        const request = store.get('effect-existing');
        request.onsuccess = () => {
          const row = request.result;
          row.template = 'color:#fedcba;';
          store.put(row);
        };
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('synthetic post-abort edit aborted'));
      });
      editDb.close();
      localStorage.setItem(h.KEYS()[0], JSON.stringify('user-edit-after-no-write-abort'));
      const userRows = (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort();
      const userSettings = h.readSettings(localStorage);
      const resumed = await LocalBackupCenterEffectsRestore.finishPendingCleanup({
        storage: localStorage,
        expectedOperationId: journal.operationId
      });
      return {
        message,
        journal,
        namesBeforeResume,
        resumed,
        userRows,
        userSettings,
        rowsAfter: (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort(),
        settingsAfter: h.readSettings(localStorage),
        journalAfter: h.journal(),
        stageNamesAfter: await h.stageNames()
      };
    });
    assert.match(result.message, /synthetic pre-journal snapshot digest failure/);
    assert.ok(result.journal, 'staged databases created before journal creation must gain a cleanup journal');
    assert.equal(result.journal.phase, 'applying');
    assert.equal(result.journal.rollbackCompleted, false);
    assert.equal(result.journal.restoreNotApplied, true);
    assert.equal(result.journal.restoreCompleted, false);
    assert.equal(result.journal.dataFingerprintVersion, 2);
    assert.ok(result.namesBeforeResume.length > 0);
    assert.equal(result.resumed.restoreNotApplied, true);
    assert.equal(result.resumed.rolledBack, false);
    assert.equal(result.resumed.completed, true);
    assert.deepEqual(result.rowsAfter, result.userRows, 'later user edits must survive cleanup-only recovery');
    assert.deepEqual(result.settingsAfter, result.userSettings, 'later setting edits must survive cleanup-only recovery');
    assert.equal(result.journalAfter, null);
    assert.deepEqual(result.stageNamesAfter, []);
  });
});



test('R5: an incomplete database enumeration cannot make an existing owned stage look absent', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic cleanup failure');
        return originalDelete.call(this, name);
      };
      let first;
      try {
        first = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage,
          createProtection: async () => protection
        });
      } finally {
        IDBFactory.prototype.deleteDatabase = originalDelete;
      }
      const journal = h.journal();
      const hiddenName = journal.stageDatabaseNames[0];
      const factory = indexedDB;
      const originalDescriptor = Object.getOwnPropertyDescriptor(factory, 'databases');
      const originalDatabases = factory.databases.bind(factory);
      Object.defineProperty(factory, 'databases', {
        configurable: true,
        writable: true,
        value: async function () {
          const databases = await originalDatabases();
          return databases.filter(item => !item || item.name !== hiddenName);
        }
      });
      let firstResume;
      try {
        firstResume = await LocalBackupCenterEffectsRestore.finishPendingCleanup({
          storage: localStorage,
          expectedOperationId: journal.operationId
        });
      } finally {
        if (originalDescriptor) Object.defineProperty(factory, 'databases', originalDescriptor);
        else delete factory.databases;
      }
      const journalAfterIncompleteEnumeration = h.journal();
      const namesAfterIncompleteEnumeration = await h.stageNames();
      const resumed = await LocalBackupCenterEffectsRestore.finishPendingCleanup({
        storage: localStorage,
        expectedOperationId: journal.operationId
      });
      return {
        first,
        hiddenName,
        firstResume,
        journalAfterIncompleteEnumeration,
        namesAfterIncompleteEnumeration,
        resumed,
        finalJournal: h.journal(),
        finalNames: await h.stageNames()
      };
    });
    assert.equal(result.first.pendingCleanup, true);
    assert.equal(result.firstResume.pendingCleanup, true, 'incomplete enumeration must fail closed');
    assert.ok(result.journalAfterIncompleteEnumeration, 'journal must remain when enumeration cannot confirm deletion');
    assert.ok(result.namesAfterIncompleteEnumeration.includes(result.hiddenName), 'hidden but existing stage must not be deleted');
    assert.equal(result.resumed.completed, true, 'a later complete enumeration must allow idempotent cleanup');
    assert.equal(result.finalJournal, null);
    assert.deepEqual(result.finalNames, []);
  });
});

test('F4: finishPendingCleanup refuses a missing or invalid expectedOperationId', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic cleanup failure');
        return originalDelete.call(this, name);
      };
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage, createProtection: async () => protection
        });
      } finally { IDBFactory.prototype.deleteDatabase = originalDelete; }
      const journal = h.journal();
      const stageBefore = await h.stageNames();
      const messages = [];
      for (const options of [
        { storage: localStorage },
        { storage: localStorage, expectedOperationId: '' },
        { storage: localStorage, expectedOperationId: 'not-a-uuid' },
        { storage: localStorage, expectedOperationId: crypto.randomUUID() }
      ]) {
        try { await LocalBackupCenterEffectsRestore.finishPendingCleanup(options); messages.push(''); }
        catch (error) { messages.push(error.message); }
      }
      return { messages, journal, stageBefore, stageAfter: await h.stageNames() };
    });
    assert.match(result.messages[0], /必须提供有效/);
    assert.match(result.messages[1], /必须提供有效/);
    assert.match(result.messages[2], /必须提供有效/);
    assert.match(result.messages[3], /其他操作更新/);
    assert.deepEqual(result.stageAfter, result.stageBefore, 'no staged database may be deleted');
  });
});

test('F2/P2: journal readback failure leaves all nine settings keys and IndexedDB unchanged', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const keys = h.KEYS();
      const settingsBefore = h.readSettings(localStorage);
      const rowsBefore = (await h.readAll(h.EFFECTS_DB, 'effects')).map(r => r.id + ':' + r.template).sort();
      let journalGets = 0;
      const storage = {
        getItem(key) {
          if (key === h.JOURNAL_KEY) {
            journalGets++;
            const real = localStorage.getItem(key);
            if (journalGets === 3 && real !== null) {
              return JSON.stringify({ ...JSON.parse(real), targetFileName: 'tampered.dycbak' });
            }
          }
          return localStorage.getItem(key);
        },
        setItem(key, value) { localStorage.setItem(key, value); },
        removeItem(key) { localStorage.removeItem(key); }
      };
      let message = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage, createProtection: async () => protection
        });
      } catch (error) { message = error.message; }
      return {
        message, keys, settingsBefore, rowsBefore,
        settingsAfter: h.readSettings(localStorage),
        rowsAfter: (await h.readAll(h.EFFECTS_DB, 'effects')).map(r => r.id + ':' + r.template).sort(),
        journal: h.journal()
      };
    });
    assert.match(result.message, /读回校验失败/);
    assert.equal(result.settingsBefore.length, 9);
    assert.deepEqual(result.settingsAfter, result.settingsBefore, 'all nine settings keys must be unchanged');
    assert.deepEqual(result.rowsAfter, result.rowsBefore, 'IndexedDB rows must be unchanged');
    assert.equal(result.journal.phase, 'applying');
  });
});

test('F5: malformed terminal effects journals with wrong types, wrong category and missing fields are not cleared', { timeout: 60000 }, async () => {
  const mutations = [
    { label: 'wrong type operationId', mutate: j => { j.operationId = 123; } },
    { label: 'wrong type stageOwnership', mutate: j => { j.stageOwnership = 'not-array'; } },
    { label: 'wrong type dataFingerprint', mutate: j => { j.dataFingerprint = 42; } },
    { label: 'unknown dataFingerprintVersion', mutate: j => { j.dataFingerprintVersion = 3; } },
    { label: 'wrong type restoreCompleted', mutate: j => { j.restoreCompleted = 'true'; } },
    { label: 'wrong type rollbackCompleted', mutate: j => { j.rollbackCompleted = 'true'; } },
    { label: 'wrong type restoreNotApplied', mutate: j => { j.restoreNotApplied = 'true'; } },
    { label: 'both completion states true', mutate: j => { j.restoreCompleted = true; j.rollbackCompleted = true; } },
    { label: 'rollback and no-write both true', mutate: j => { j.rollbackCompleted = true; j.restoreNotApplied = true; } },
    { label: 'wrong category', mutate: j => { j.category = 'effects-corrupted'; } },
    { label: 'missing protectionFileName', mutate: j => { delete j.protectionFileName; } },
    { label: 'missing startedAt', mutate: j => { delete j.startedAt; } },
    { label: 'missing dataFingerprint', mutate: j => { delete j.dataFingerprint; } }
  ];
  for (const phase of ['completed', 'rolled-back']) {
    for (const mutation of mutations) {
      await withPage(async page => {
        const result = await page.evaluate(async input => {
          const h = window.__harness;
          const backup = await h.seedBackupAndCurrent();
          const protection = await h.makeProtection(localStorage);
          const journal = h.makeJournal({ phase: input.phase });
          // apply mutation by label
          if (input.label === 'wrong type operationId') journal.operationId = 123;
          else if (input.label === 'wrong type stageOwnership') journal.stageOwnership = 'not-array';
          else if (input.label === 'wrong type dataFingerprint') journal.dataFingerprint = 42;
          else if (input.label === 'unknown dataFingerprintVersion') journal.dataFingerprintVersion = 3;
          else if (input.label === 'wrong type restoreCompleted') journal.restoreCompleted = 'true';
          else if (input.label === 'wrong type rollbackCompleted') journal.rollbackCompleted = 'true';
          else if (input.label === 'wrong type restoreNotApplied') journal.restoreNotApplied = 'true';
          else if (input.label === 'both completion states true') { journal.restoreCompleted = true; journal.rollbackCompleted = true; }
          else if (input.label === 'rollback and no-write both true') { journal.rollbackCompleted = true; journal.restoreNotApplied = true; }
          else if (input.label === 'wrong category') journal.category = 'effects-corrupted';
          else if (input.label === 'missing protectionFileName') delete journal.protectionFileName;
          else if (input.label === 'missing startedAt') delete journal.startedAt;
          else if (input.label === 'missing dataFingerprint') delete journal.dataFingerprint;
          h.setJournal(journal);
          let message = '';
          try {
            await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
              storage: localStorage, createProtection: async () => protection
            });
          } catch (error) { message = error.message; }
          return { message, journal: h.journal() };
        }, { phase, label: mutation.label });
        assert.match(result.message, /无法读取或格式异常/, phase + ' / ' + mutation.label);
        assert.equal(result.journal.phase, phase, phase + ' / ' + mutation.label + ' terminal journal must remain');
      });
    }
  }
});

test('F2: restart cleanup after a successful restore never rewrites live data', { timeout: 90000 }, async () => {
  await withPage(async (page, { reload }) => {
    const phase1 = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic cleanup failure');
        return originalDelete.call(this, name);
      };
      let first;
      try {
        first = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage, createProtection: async () => protection
        });
      } finally { IDBFactory.prototype.deleteDatabase = originalDelete; }
      return {
        first, journal: h.journal(),
        rows: (await h.readAll(h.EFFECTS_DB, 'effects')).map(r => r.id + ':' + r.template).sort(),
        settings: h.readSettings(localStorage),
        protectionBytes: Array.from(new Uint8Array(await protection.file.arrayBuffer())),
        protectionFileName: protection.fileName,
        protectionBackupId: protection.backupId,
        protectionDescription: protection.description
      };
    });
    assert.equal(phase1.first.restoreCompleted !== true || phase1.journal.restoreCompleted === true, true);
    const dataBefore = phase1.rows;
    const settingsBefore = phase1.settings;

    await reload();
    const phase2 = await page.evaluate(async input => {
      const h = window.__harness;
      const file = new File([new Uint8Array(input.protectionBytes)], input.protectionFileName, {
        type: 'application/octet-stream'
      });
      const result = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(file, {
        storage: localStorage, isJournalRecovery: true,
        expectedBackupId: input.protectionBackupId,
        expectedDescription: input.protectionDescription,
        expectedFileName: input.protectionFileName
      });
      return {
        result, journal: h.journal(), stageNames: await h.stageNames(),
        rows: (await h.readAll(h.EFFECTS_DB, 'effects')).map(r => r.id + ':' + r.template).sort(),
        settings: h.readSettings(localStorage)
      };
    }, phase1);
    assert.equal(phase2.result.cleanupOnly, true);
    assert.equal(phase2.journal, null);
    assert.deepEqual(phase2.stageNames, []);
    assert.deepEqual(phase2.rows, dataBefore, 'live IndexedDB must not be rewritten during cleanup-only restart');
    assert.deepEqual(phase2.settings, settingsBefore, 'live settings must not be rewritten during cleanup-only restart');
  });
});

function hCompare(a, b) {
  return a.key === b.key && a.present === b.present && a.value === b.value;
}


async function runFingerprintFailureCase(mode) {
  await withPage(async page => {
    const result = await page.evaluate(async mode => {
      const h = window.__harness;
      await h.seedBackupAndCurrent();
      const journal = h.makeJournal();
      h.setJournal(journal);
      const subtle = crypto.subtle;
      const originalDescriptor = Object.getOwnPropertyDescriptor(subtle, 'digest');
      const replacement = mode === 'missing'
        ? undefined
        : (async () => {
          if (mode === 'throws') throw new Error('synthetic digest failure');
          if (mode === 'wrong-type') return new Uint8Array(32);
          return new ArrayBuffer(31);
        });
      Object.defineProperty(subtle, 'digest', {
        configurable: true,
        writable: true,
        value: replacement
      });
      let message = '';
      try {
        await LocalBackupCenterEffectsRestore.finishPendingCleanup({
          storage: localStorage,
          expectedOperationId: journal.operationId
        });
      } catch (error) {
        message = error.message;
      } finally {
        if (originalDescriptor) Object.defineProperty(subtle, 'digest', originalDescriptor);
        else delete subtle.digest;
      }
      return {
        message,
        journal: h.journal(),
        rows: (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort(),
        settings: h.readSettings(localStorage),
        stageNames: await h.stageNames()
      };
    }, mode);
    assert.ok(result.message, 'fingerprint failure must stop cleanup');
    assert.ok(result.journal, 'journal must remain after fingerprint failure');
    assert.equal(result.journal.phase, 'applying');
    assert.deepEqual(result.stageNames, []);
    assert.ok(result.rows.includes('effect-existing:color:#ff0000;'));
    assert.deepEqual(result.settings.length, 9);
    if (mode === 'missing') assert.match(result.message, /SHA-256/);
    if (mode === 'throws') assert.match(result.message, /SHA-256.*失败/);
    if (mode === 'short') assert.match(result.message, /摘要类型或长度/);
    if (mode === 'wrong-type') assert.match(result.message, /摘要类型或长度/);
  });
}

test('R1: missing SubtleCrypto digest fails closed without clearing journal or changing live data', { timeout: 60000 }, async () => {
  await runFingerprintFailureCase('missing');
});

test('R1: rejected SHA-256 digest fails closed without clearing journal or changing live data', { timeout: 60000 }, async () => {
  await runFingerprintFailureCase('throws');
});

test('R1: malformed SHA-256 digest length fails closed without clearing journal or changing live data', { timeout: 60000 }, async () => {
  await runFingerprintFailureCase('short');
});

test('R1: legacy FNV fingerprints and unknown journal algorithms are rejected', { timeout: 60000 }, async () => {
  const mutations = [
    { label: 'legacy FNV fingerprint', patch: { dataFingerprint: 'fnv64:0123456789abcdef' } },
    { label: 'unknown algorithm', patch: { fingerprintAlgorithm: 'sha512:v1' } }
  ];
  for (const mutation of mutations) {
    await withPage(async page => {
      const result = await page.evaluate(async patch => {
        const h = window.__harness;
        await h.seedBackupAndCurrent();
        const journal = h.makeJournal(patch);
        h.setJournal(journal);
        let message = '';
        try {
          await LocalBackupCenterEffectsRestore.finishPendingCleanup({
            storage: localStorage,
            expectedOperationId: journal.operationId
          });
        } catch (error) {
          message = error.message;
        }
        return {
          message,
          journal: h.journal(),
          rows: (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort(),
          settings: h.readSettings(localStorage)
        };
      }, mutation.patch);
      assert.match(result.message, /没有可继续处理/);
      assert.ok(result.journal, mutation.label + ': malformed journal must remain');
      assert.equal(result.journal.phase, 'applying');
      assert.ok(result.rows.includes('effect-existing:color:#ff0000;'));
      assert.equal(result.settings.length, 9);
    });
  }
});


test('R1: non-ArrayBuffer SHA-256 output is rejected even when it contains 32 bytes', { timeout: 60000 }, async () => {
  await runFingerprintFailureCase('wrong-type');
});, { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const initialSettings = h.readSettings(localStorage);
      const firstKey = initialSettings[0] && initialSettings[0].key;
      const secondKey = initialSettings[1] && initialSettings[1].key;
      if (!firstKey || !secondKey) throw new Error('test requires at least two effect settings');
      let injected = false;
      const applySettingMutation = (key, apply) => {
        if (key === h.JOURNAL_KEY) {
          apply();
          return;
        }
        if (key === firstKey) {
          apply();
          // Simulate another tab editing the just-restored key before a later
          // settings mutation fails and causes rollback to begin. The first
          // restored value may be represented by either setItem or removeItem.
          localStorage.setItem(key, '__external_concurrent_edit__');
          injected = true;
          return;
        }
        if (key === secondKey) throw new Error('synthetic later settings write failure');
        apply();
      };
      const storage = {
        getItem(key) { return localStorage.getItem(key); },
        removeItem(key) {
          applySettingMutation(key, () => localStorage.removeItem(key));
        },
        setItem(key, value) {
          applySettingMutation(key, () => localStorage.setItem(key, value));
        }
      };
      let message = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage,
          createProtection: async () => protection
        });
      } catch (error) { message = error.message; }
      return {
        injected,
        message,
        firstKey,
        firstValue: localStorage.getItem(firstKey),
        journal: h.journal(),
        stageNames: await h.stageNames(),
        rows: (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort()
      };
    });
    assert.equal(result.injected, true, 'test must inject an external edit after the restore wrote the setting');
    assert.match(result.message, /自动回滚也未完成/);
    assert.match(result.message, /并发修改已恢复的特效设置/);
    assert.equal(result.firstValue, '__external_concurrent_edit__', 'rollback must not overwrite the external setting edit');
    assert.ok(result.journal, 'journal must remain to make the incomplete rollback diagnosable');
    assert.equal(result.journal.phase, 'rollback-required');
    assert.ok(result.stageNames.length > 0, 'staging databases must remain while rollback is incomplete');
    assert.ok(result.rows.includes('effect-existing:color:#ff0000;'), 'IndexedDB rollback should still return to the protection point');
  });
});

test('R7: a concurrent IndexedDB edit queued after the final snapshot check is preserved by atomic compare-and-write', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const prototype = IDBDatabase.prototype;
      const originalTransaction = prototype.transaction;
      let injected = false;
      prototype.transaction = function (storeNames, mode, options) {
        const names = typeof storeNames === 'string' ? [storeNames] : Array.from(storeNames || []);
        if (!injected && this.name === h.EFFECTS_DB && mode === 'readwrite' && names.includes('effects')) {
          injected = true;
          // Queue the competing tab's transaction first on the same database
          // connection. The restore transaction is created immediately after it,
          // so IndexedDB must serialize the edit before the restore CAS read.
          const external = originalTransaction.call(this, 'effects', 'readwrite');
          const store = external.objectStore('effects');
          const request = store.get('effect-existing');
          request.onsuccess = () => {
            const row = request.result;
            row.template = 'color:#abcdef;';
            store.put(row);
          };
        }
        return originalTransaction.call(this, storeNames, mode, options);
      };

      let message = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage,
          createProtection: async () => protection
        });
      } catch (error) {
        message = error && error.message || String(error);
      } finally {
        prototype.transaction = originalTransaction;
      }
      return {
        injected,
        message,
        journal: h.journal(),
        rows: (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort(),
        stageNames: await h.stageNames()
      };
    });

    assert.equal(result.injected, true, 'test must inject the competing edit immediately before the restore write transaction');
    assert.match(result.message, /原子写入比较失败/);
    assert.ok(result.rows.includes('effect-existing:color:#abcdef;'), 'concurrent edit must remain intact');
    assert.equal(result.journal, null, 'a rejected compare-and-write must be recorded as no restore write and cleaned safely');
    assert.deepEqual(result.stageNames, [], 'verified staging databases should be cleaned after the no-write abort');
  });
});

test('R3: IndexedDB edits after staging are detected before the first live restore write', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const subtle = crypto.subtle;
      const originalDescriptor = Object.getOwnPropertyDescriptor(subtle, 'digest');
      const originalDigest = subtle.digest.bind(subtle);
      const originalSettings = h.readSettings(localStorage);
      let mutated = false;
      Object.defineProperty(subtle, 'digest', {
        configurable: true,
        writable: true,
        value: async function (algorithm, data) {
          const serialized = new TextDecoder().decode(data);
          if (!mutated && serialized.startsWith('{"databasePresent":')) {
            mutated = true;
            const db = await h.openDb(h.EFFECTS_DB, 'effects', 'id');
            await new Promise((resolve, reject) => {
              const tx = db.transaction('effects', 'readwrite');
              const store = tx.objectStore('effects');
              const request = store.get('effect-existing');
              request.onsuccess = () => {
                const row = request.result;
                row.template = 'color:#abcdef;';
                store.put(row);
              };
              tx.oncomplete = resolve;
              tx.onerror = () => reject(tx.error);
              tx.onabort = () => reject(tx.error || new Error('synthetic external edit aborted'));
            });
            db.close();
          }
          return originalDigest(algorithm, data);
        }
      });

      let message = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage,
          createProtection: async () => protection
        });
      } catch (error) {
        message = error.message;
      } finally {
        if (originalDescriptor) Object.defineProperty(subtle, 'digest', originalDescriptor);
        else delete subtle.digest;
      }
      return {
        mutated,
        message,
        journal: h.journal(),
        rows: (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort(),
        settings: h.readSettings(localStorage),
        originalSettings,
        stageNames: await h.stageNames()
      };
    });

    assert.equal(result.mutated, true, 'test must edit the live IndexedDB after staging');
    assert.match(result.message, /保护备份后特效记录发生变化/);
    assert.equal(result.journal, null, 'no live restore has started, so no pending journal should remain');
    assert.deepEqual(result.stageNames, [], 'all verified staging databases should be cleaned');
    assert.ok(result.rows.includes('effect-existing:color:#abcdef;'), 'external edit must not be overwritten');
    assert.deepEqual(result.settings, result.originalSettings, 'settings must remain unchanged');
  });
});

test('R3: recovery after a user edit must not reapply the old protection snapshot', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic cleanup failure');
        return originalDelete.call(this, name);
      };
      let first;
      try {
        first = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage,
          createProtection: async () => protection
        });
      } finally {
        IDBFactory.prototype.deleteDatabase = originalDelete;
      }
      const journalBefore = h.journal();
      const db = await h.openDb(h.EFFECTS_DB, 'effects', 'id');
      await new Promise((resolve, reject) => {
        const tx = db.transaction('effects', 'readwrite');
        const store = tx.objectStore('effects');
        const request = store.get('effect-existing');
        request.onsuccess = () => {
          const row = request.result;
          row.template = 'color:#222222;';
          store.put(row);
        };
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('synthetic user edit aborted'));
      });
      db.close();
      const userEditKey = h.KEYS()[0];
      localStorage.setItem(userEditKey, JSON.stringify('user-edited-after-restore'));
      const userRows = (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort();
      const userSettings = h.readSettings(localStorage);

      let recovered = null;
      let message = '';
      try {
        recovered = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(protection.file, {
          storage: localStorage,
          isJournalRecovery: true,
          expectedBackupId: protection.backupId,
          expectedDescription: protection.description,
          expectedFileName: protection.fileName
        });
      } catch (error) {
        message = error.message;
      }
      return {
        first,
        journalBefore,
        recovered,
        message,
        userRows,
        userSettings,
        rowsAfter: (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort(),
        settingsAfter: h.readSettings(localStorage),
        journalAfter: h.journal(),
        stageNamesAfter: await h.stageNames()
      };
    });

    assert.equal(result.first.pendingCleanup, true);
    assert.equal(result.journalBefore.restoreCompleted, true);
    assert.equal(result.message, '', result.message);
    assert.equal(result.recovered && result.recovered.cleanupOnly, true,
      'a completed restore with later user edits must resume cleanup, not restore the old protection snapshot');
    assert.deepEqual(result.rowsAfter, result.userRows, 'user-edited IndexedDB records must be preserved');
    assert.deepEqual(result.settingsAfter, result.userSettings, 'user-edited settings must be preserved');
    assert.equal(result.journalAfter, null);
    assert.deepEqual(result.stageNamesAfter, []);
  });
});



test('R4: versioned data fingerprint distinguishes an absent effects database from an empty one', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      await h.seedBackupAndCurrent();
      await h.deleteDatabases([h.EFFECTS_DB]);
      const backup = await h.exportEffects(localStorage, { description: '空特效数据库目标版本' }, 'empty-effects-target.dycbak');
      const protection = await h.makeProtection(localStorage);
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic cleanup failure');
        return originalDelete.call(this, name);
      };
      let first;
      try {
        first = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage,
          createProtection: async () => protection
        });
      } finally {
        IDBFactory.prototype.deleteDatabase = originalDelete;
      }

      const journalBefore = h.journal();
      localStorage.setItem(h.JOURNAL_KEY, JSON.stringify({ ...journalBefore, restoreCompleted: false }));
      const emptyDb = await h.openDb(h.EFFECTS_DB, 'effects', 'id', 1);
      emptyDb.close();

      let message = '';
      try {
        await LocalBackupCenterEffectsRestore.finishPendingCleanup({
          storage: localStorage,
          expectedOperationId: journalBefore.operationId
        });
      } catch (error) {
        message = error.message;
      }
      return {
        first,
        journalVersion: journalBefore.dataFingerprintVersion,
        message,
        journalAfter: h.journal(),
        rows: await h.readAll(h.EFFECTS_DB, 'effects'),
        stageNames: await h.stageNames()
      };
    });

    assert.equal(result.first.pendingCleanup, true);
    assert.equal(result.journalVersion, 2, 'new operations must use full snapshot fingerprints');
    assert.match(result.message, /实时数据不处于/);
    assert.ok(result.journalAfter, 'mismatched database presence must keep the journal');
    assert.deepEqual(result.rows, [], 'the empty live database must remain empty');
    assert.ok(result.stageNames.length > 0, 'staged protection data must remain available');
  });
});



test('R4: legacy SHA-256 v1 journals without snapshot version remain recoverable', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic cleanup failure');
        return originalDelete.call(this, name);
      };
      let first;
      try {
        first = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage,
          createProtection: async () => protection
        });
      } finally {
        IDBFactory.prototype.deleteDatabase = originalDelete;
      }
      const rows = (await h.readAll(h.EFFECTS_DB, 'effects')).sort((a, b) => a.id < b.id ? -1 : (a.id > b.id ? 1 : 0));
      const settings = h.readSettings(localStorage);
      const digest = new Uint8Array(await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(JSON.stringify({ rows, settings }))
      ));
      const legacyFingerprint = 'sha256:' + Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
      const journal = h.journal();
      delete journal.dataFingerprintVersion;
      journal.dataFingerprint = legacyFingerprint;
      h.setJournal(journal);

      const resumed = await LocalBackupCenterEffectsRestore.finishPendingCleanup({
        storage: localStorage,
        expectedOperationId: journal.operationId
      });
      return {
        first,
        resumed,
        journal: h.journal(),
        stageNames: await h.stageNames(),
        rowsAfter: (await h.readAll(h.EFFECTS_DB, 'effects')).sort((a, b) => a.id < b.id ? -1 : (a.id > b.id ? 1 : 0)),
        rows,
        settingsAfter: h.readSettings(localStorage),
        settings
      };
    });
    assert.equal(result.first.pendingCleanup, true);
    assert.equal(result.resumed.completed, true);
    assert.equal(result.journal, null);
    assert.deepEqual(result.stageNames, []);
    assert.deepEqual(result.rowsAfter, result.rows);
    assert.deepEqual(result.settingsAfter, result.settings);
  });
});



test('R4: completed protection recovery leaves applying state so later edits are cleanup-only', { timeout: 120000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic first cleanup failure');
        return originalDelete.call(this, name);
      };
      let first;
      try {
        first = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage,
          createProtection: async () => protection
        });
      } finally {
        IDBFactory.prototype.deleteDatabase = originalDelete;
      }

      const journal = h.journal();
      const db = await h.openDb(h.EFFECTS_DB, 'effects', 'id');
      await new Promise((resolve, reject) => {
        const tx = db.transaction('effects', 'readwrite');
        const store = tx.objectStore('effects');
        const request = store.get('effect-existing');
        request.onsuccess = () => {
          const row = request.result;
          row.template = 'color:#333333;';
          store.put(row);
        };
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('synthetic partial recovery edit aborted'));
      });
      db.close();
      h.setJournal({ ...journal, phase: 'rollback-required', restoreCompleted: false });

      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic recovery cleanup failure');
        return originalDelete.call(this, name);
      };
      let recovered;
      try {
        recovered = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(protection.file, {
          storage: localStorage,
          isJournalRecovery: true,
          expectedBackupId: protection.backupId,
          expectedDescription: protection.description,
          expectedFileName: protection.fileName
        });
      } finally {
        IDBFactory.prototype.deleteDatabase = originalDelete;
      }
      const recoveryJournal = h.journal();

      const editDb = await h.openDb(h.EFFECTS_DB, 'effects', 'id');
      await new Promise((resolve, reject) => {
        const tx = editDb.transaction('effects', 'readwrite');
        const store = tx.objectStore('effects');
        const request = store.get('effect-existing');
        request.onsuccess = () => {
          const row = request.result;
          row.template = 'color:#444444;';
          store.put(row);
        };
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('synthetic post-recovery edit aborted'));
      });
      editDb.close();
      const key = h.KEYS()[0];
      localStorage.setItem(key, JSON.stringify('user-edit-after-protection-recovery'));
      const userRows = (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort();
      const userSettings = h.readSettings(localStorage);

      const resumed = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(protection.file, {
        storage: localStorage,
        isJournalRecovery: true,
        expectedBackupId: protection.backupId,
        expectedDescription: protection.description,
        expectedFileName: protection.fileName
      });
      return {
        first,
        recovered,
        recoveryJournal,
        resumed,
        userRows,
        userSettings,
        rowsAfter: (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort(),
        settingsAfter: h.readSettings(localStorage),
        journalAfter: h.journal(),
        stageNamesAfter: await h.stageNames()
      };
    });

    assert.equal(result.first.pendingCleanup, true);
    assert.equal(result.recovered.recovery, true);
    assert.equal(result.recovered.pendingCleanup, true);
    assert.equal(result.recoveryJournal.phase, 'applying');
    assert.equal(result.recoveryJournal.restoreCompleted, true);
    assert.equal(result.resumed.cleanupOnly, true);
    assert.deepEqual(result.rowsAfter, result.userRows);
    assert.deepEqual(result.settingsAfter, result.userSettings);
    assert.equal(result.journalAfter, null);
    assert.deepEqual(result.stageNamesAfter, []);
  });
});



test('R5: a stage deleted between enumeration and marker open is not recreated as an empty database', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic initial cleanup failure');
        return originalDelete.call(this, name);
      };
      let first;
      try {
        first = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage,
          createProtection: async () => protection
        });
      } finally {
        IDBFactory.prototype.deleteDatabase = originalDelete;
      }
      const journal = h.journal();
      const vanishedName = journal.stageDatabaseNames[0];
      const factory = indexedDB;
      const originalDescriptor = Object.getOwnPropertyDescriptor(factory, 'databases');
      const originalDatabases = factory.databases.bind(factory);
      let injected = false;
      let enumerationCalls = 0;
      Object.defineProperty(factory, 'databases', {
        configurable: true,
        writable: true,
        value: async function () {
          const databases = await originalDatabases();
          enumerationCalls += 1;
          if (!injected && enumerationCalls === 2 &&
              databases.some(item => item && item.name === vanishedName)) {
            injected = true;
            await new Promise((resolve, reject) => {
              const request = factory.deleteDatabase(vanishedName);
              request.onsuccess = resolve;
              request.onerror = () => reject(request.error);
              request.onblocked = () => reject(new Error('synthetic stage deletion was blocked'));
            });
          }
          return databases;
        }
      });

      let firstCleanup;
      try {
        firstCleanup = await LocalBackupCenterEffectsRestore.finishPendingCleanup({
          storage: localStorage,
          expectedOperationId: journal.operationId
        });
      } finally {
        if (originalDescriptor) Object.defineProperty(factory, 'databases', originalDescriptor);
        else delete factory.databases;
      }
      const afterFirstNames = await h.stageNames();
      const journalAfterFirst = h.journal();
      const resumed = await LocalBackupCenterEffectsRestore.finishPendingCleanup({
        storage: localStorage,
        expectedOperationId: journal.operationId
      });
      return {
        first,
        injected,
        vanishedName,
        firstCleanup,
        afterFirstNames,
        journalAfterFirst,
        resumed,
        finalJournal: h.journal(),
        finalNames: await h.stageNames()
      };
    });

    assert.equal(result.first.pendingCleanup, true);
    assert.equal(result.injected, true);
    assert.equal(result.firstCleanup.pendingCleanup, true);
    assert.ok(result.journalAfterFirst, 'failed race verification must keep a resumable journal');
    assert.ok(!result.afterFirstNames.includes(result.vanishedName), 'a vanished stage must remain absent');
    assert.ok(result.journalAfterFirst.stageDatabaseNames.includes(result.vanishedName),
      'journal must retain the name until the next successful cleanup pass');
    assert.equal(result.resumed.completed, true, 'a genuinely absent stage must be idempotently accepted on retry');
    assert.equal(result.finalJournal, null);
    assert.deepEqual(result.finalNames, [], 'missing stage must not be recreated as an empty orphan');
  });
});



test('R5: successful rollback persists a cleanup journal and later user edits are preserved', { timeout: 120000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const beforeRows = (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort();
      const beforeSettings = h.readSettings(localStorage);
      let failOnce = true;
      const storage = {
        getItem(key) { return localStorage.getItem(key); },
        setItem(key, value) {
          if (key === h.KEYS()[0] && failOnce) {
            failOnce = false;
            throw new Error('synthetic settings write failure');
          }
          localStorage.setItem(key, value);
        },
        removeItem(key) { localStorage.removeItem(key); }
      };
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic stage cleanup failure');
        return originalDelete.call(this, name);
      };
      let message = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage,
          createProtection: async () => protection
        });
      } catch (error) {
        message = error.message;
      } finally {
        IDBFactory.prototype.deleteDatabase = originalDelete;
      }

      const journal = h.journal();
      const rollbackRows = (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort();
      const rollbackSettings = h.readSettings(localStorage);
      const editDb = await h.openDb(h.EFFECTS_DB, 'effects', 'id');
      await new Promise((resolve, reject) => {
        const tx = editDb.transaction('effects', 'readwrite');
        const store = tx.objectStore('effects');
        const request = store.get('effect-existing');
        request.onsuccess = () => {
          const row = request.result;
          row.template = 'color:#abcdef;';
          store.put(row);
        };
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('synthetic post-rollback edit aborted'));
      });
      editDb.close();
      localStorage.setItem(h.KEYS()[0], JSON.stringify('user-edit-after-rollback'));
      const userRows = (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort();
      const userSettings = h.readSettings(localStorage);

      const resumed = await LocalBackupCenterEffectsRestore.finishPendingCleanup({
        storage,
        expectedOperationId: journal.operationId
      });
      return {
        message,
        journal,
        beforeRows,
        beforeSettings,
        rollbackRows,
        rollbackSettings,
        userRows,
        userSettings,
        resumed,
        rowsAfter: (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort(),
        settingsAfter: h.readSettings(localStorage),
        journalAfter: h.journal(),
        stageNamesAfter: await h.stageNames()
      };
    });

    assert.match(result.message, /当前数据已回滚/);
    assert.ok(result.journal, 'rollback cleanup must keep a resumable journal');
    assert.equal(result.journal.phase, 'applying');
    assert.equal(result.journal.rollbackCompleted, true);
    assert.equal(result.journal.restoreCompleted, false);
    assert.equal(result.journal.dataFingerprintVersion, 2);
    assert.deepEqual(result.rollbackRows, result.beforeRows);
    assert.deepEqual(result.rollbackSettings, result.beforeSettings);
    assert.equal(result.resumed.rolledBack, true);
    assert.equal(result.resumed.cleanupOnly, true);
    assert.equal(result.resumed.completed, true);
    assert.deepEqual(result.rowsAfter, result.userRows, 'cleanup must not overwrite later user edits');
    assert.deepEqual(result.settingsAfter, result.userSettings, 'cleanup must preserve later setting edits');
    assert.equal(result.journalAfter, null);
    assert.deepEqual(result.stageNamesAfter, []);
  });
});



test('R5: legacy terminal effects journal with owned stages remains resumable', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic cleanup failure');
        return originalDelete.call(this, name);
      };
      let first;
      try {
        first = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage,
          createProtection: async () => protection
        });
      } finally {
        IDBFactory.prototype.deleteDatabase = originalDelete;
      }
      const pending = h.journal();
      h.setJournal({
        ...pending,
        phase: 'completed',
        restoreCompleted: true
      });
      const resumed = await LocalBackupCenterEffectsRestore.finishPendingCleanup({
        storage: localStorage,
        expectedOperationId: pending.operationId
      });
      return {
        first,
        pendingNames: pending.stageDatabaseNames,
        resumed,
        journalAfter: h.journal(),
        stageNamesAfter: await h.stageNames()
      };
    });
    assert.equal(result.first.pendingCleanup, true);
    assert.ok(result.pendingNames.length > 0);
    assert.equal(result.resumed.completed, true);
    assert.equal(result.journalAfter, null);
    assert.deepEqual(result.stageNamesAfter, []);
  });
});



test('R5: a pre-journal snapshot failure persists a resumable cleanup record before stage deletion', { timeout: 120000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const beforeRows = (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort();
      const beforeSettings = h.readSettings(localStorage);
      const subtle = crypto.subtle;
      const originalDigestDescriptor = Object.getOwnPropertyDescriptor(subtle, 'digest');
      const originalDigest = subtle.digest.bind(subtle);
      let failOnce = true;
      Object.defineProperty(subtle, 'digest', {
        configurable: true,
        writable: true,
        value: async function (algorithm, data) {
          const serialized = new TextDecoder().decode(data);
          if (failOnce && serialized.startsWith('{"databasePresent":')) {
            failOnce = false;
            throw new Error('synthetic pre-journal snapshot digest failure');
          }
          return originalDigest(algorithm, data);
        }
      });
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic pre-journal cleanup failure');
        return originalDelete.call(this, name);
      };
      let message = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage,
          createProtection: async () => protection
        });
      } catch (error) {
        message = error.message;
      } finally {
        if (originalDigestDescriptor) Object.defineProperty(subtle, 'digest', originalDigestDescriptor);
        else delete subtle.digest;
        IDBFactory.prototype.deleteDatabase = originalDelete;
      }
      const journal = h.journal();
      const namesBeforeResume = await h.stageNames();
      const editDb = await h.openDb(h.EFFECTS_DB, 'effects', 'id');
      await new Promise((resolve, reject) => {
        const tx = editDb.transaction('effects', 'readwrite');
        const store = tx.objectStore('effects');
        const request = store.get('effect-existing');
        request.onsuccess = () => {
          const row = request.result;
          row.template = 'color:#fedcba;';
          store.put(row);
        };
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('synthetic post-abort edit aborted'));
      });
      editDb.close();
      localStorage.setItem(h.KEYS()[0], JSON.stringify('user-edit-after-no-write-abort'));
      const userRows = (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort();
      const userSettings = h.readSettings(localStorage);
      const resumed = await LocalBackupCenterEffectsRestore.finishPendingCleanup({
        storage: localStorage,
        expectedOperationId: journal.operationId
      });
      return {
        message,
        journal,
        namesBeforeResume,
        resumed,
        userRows,
        userSettings,
        rowsAfter: (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort(),
        settingsAfter: h.readSettings(localStorage),
        journalAfter: h.journal(),
        stageNamesAfter: await h.stageNames()
      };
    });
    assert.match(result.message, /synthetic pre-journal snapshot digest failure/);
    assert.ok(result.journal, 'staged databases created before journal creation must gain a cleanup journal');
    assert.equal(result.journal.phase, 'applying');
    assert.equal(result.journal.rollbackCompleted, false);
    assert.equal(result.journal.restoreNotApplied, true);
    assert.equal(result.journal.restoreCompleted, false);
    assert.equal(result.journal.dataFingerprintVersion, 2);
    assert.ok(result.namesBeforeResume.length > 0);
    assert.equal(result.resumed.restoreNotApplied, true);
    assert.equal(result.resumed.rolledBack, false);
    assert.equal(result.resumed.completed, true);
    assert.deepEqual(result.rowsAfter, result.userRows, 'later user edits must survive cleanup-only recovery');
    assert.deepEqual(result.settingsAfter, result.userSettings, 'later setting edits must survive cleanup-only recovery');
    assert.equal(result.journalAfter, null);
    assert.deepEqual(result.stageNamesAfter, []);
  });
});



test('R5: an incomplete database enumeration cannot make an existing owned stage look absent', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic cleanup failure');
        return originalDelete.call(this, name);
      };
      let first;
      try {
        first = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage,
          createProtection: async () => protection
        });
      } finally {
        IDBFactory.prototype.deleteDatabase = originalDelete;
      }
      const journal = h.journal();
      const hiddenName = journal.stageDatabaseNames[0];
      const factory = indexedDB;
      const originalDescriptor = Object.getOwnPropertyDescriptor(factory, 'databases');
      const originalDatabases = factory.databases.bind(factory);
      Object.defineProperty(factory, 'databases', {
        configurable: true,
        writable: true,
        value: async function () {
          const databases = await originalDatabases();
          return databases.filter(item => !item || item.name !== hiddenName);
        }
      });
      let firstResume;
      try {
        firstResume = await LocalBackupCenterEffectsRestore.finishPendingCleanup({
          storage: localStorage,
          expectedOperationId: journal.operationId
        });
      } finally {
        if (originalDescriptor) Object.defineProperty(factory, 'databases', originalDescriptor);
        else delete factory.databases;
      }
      const journalAfterIncompleteEnumeration = h.journal();
      const namesAfterIncompleteEnumeration = await h.stageNames();
      const resumed = await LocalBackupCenterEffectsRestore.finishPendingCleanup({
        storage: localStorage,
        expectedOperationId: journal.operationId
      });
      return {
        first,
        hiddenName,
        firstResume,
        journalAfterIncompleteEnumeration,
        namesAfterIncompleteEnumeration,
        resumed,
        finalJournal: h.journal(),
        finalNames: await h.stageNames()
      };
    });
    assert.equal(result.first.pendingCleanup, true);
    assert.equal(result.firstResume.pendingCleanup, true, 'incomplete enumeration must fail closed');
    assert.ok(result.journalAfterIncompleteEnumeration, 'journal must remain when enumeration cannot confirm deletion');
    assert.ok(result.namesAfterIncompleteEnumeration.includes(result.hiddenName), 'hidden but existing stage must not be deleted');
    assert.equal(result.resumed.completed, true, 'a later complete enumeration must allow idempotent cleanup');
    assert.equal(result.finalJournal, null);
    assert.deepEqual(result.finalNames, []);
  });
});

test('F4: finishPendingCleanup refuses a missing or invalid expectedOperationId', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic cleanup failure');
        return originalDelete.call(this, name);
      };
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage, createProtection: async () => protection
        });
      } finally { IDBFactory.prototype.deleteDatabase = originalDelete; }
      const journal = h.journal();
      const stageBefore = await h.stageNames();
      const messages = [];
      for (const options of [
        { storage: localStorage },
        { storage: localStorage, expectedOperationId: '' },
        { storage: localStorage, expectedOperationId: 'not-a-uuid' },
        { storage: localStorage, expectedOperationId: crypto.randomUUID() }
      ]) {
        try { await LocalBackupCenterEffectsRestore.finishPendingCleanup(options); messages.push(''); }
        catch (error) { messages.push(error.message); }
      }
      return { messages, journal, stageBefore, stageAfter: await h.stageNames() };
    });
    assert.match(result.messages[0], /必须提供有效/);
    assert.match(result.messages[1], /必须提供有效/);
    assert.match(result.messages[2], /必须提供有效/);
    assert.match(result.messages[3], /其他操作更新/);
    assert.deepEqual(result.stageAfter, result.stageBefore, 'no staged database may be deleted');
  });
});

test('F2/P2: journal readback failure leaves all nine settings keys and IndexedDB unchanged', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const keys = h.KEYS();
      const settingsBefore = h.readSettings(localStorage);
      const rowsBefore = (await h.readAll(h.EFFECTS_DB, 'effects')).map(r => r.id + ':' + r.template).sort();
      let journalGets = 0;
      const storage = {
        getItem(key) {
          if (key === h.JOURNAL_KEY) {
            journalGets++;
            const real = localStorage.getItem(key);
            if (journalGets === 3 && real !== null) {
              return JSON.stringify({ ...JSON.parse(real), targetFileName: 'tampered.dycbak' });
            }
          }
          return localStorage.getItem(key);
        },
        setItem(key, value) { localStorage.setItem(key, value); },
        removeItem(key) { localStorage.removeItem(key); }
      };
      let message = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage, createProtection: async () => protection
        });
      } catch (error) { message = error.message; }
      return {
        message, keys, settingsBefore, rowsBefore,
        settingsAfter: h.readSettings(localStorage),
        rowsAfter: (await h.readAll(h.EFFECTS_DB, 'effects')).map(r => r.id + ':' + r.template).sort(),
        journal: h.journal()
      };
    });
    assert.match(result.message, /读回校验失败/);
    assert.equal(result.settingsBefore.length, 9);
    assert.deepEqual(result.settingsAfter, result.settingsBefore, 'all nine settings keys must be unchanged');
    assert.deepEqual(result.rowsAfter, result.rowsBefore, 'IndexedDB rows must be unchanged');
    assert.equal(result.journal.phase, 'applying');
  });
});

test('F5: malformed terminal effects journals with wrong types, wrong category and missing fields are not cleared', { timeout: 60000 }, async () => {
  const mutations = [
    { label: 'wrong type operationId', mutate: j => { j.operationId = 123; } },
    { label: 'wrong type stageOwnership', mutate: j => { j.stageOwnership = 'not-array'; } },
    { label: 'wrong type dataFingerprint', mutate: j => { j.dataFingerprint = 42; } },
    { label: 'unknown dataFingerprintVersion', mutate: j => { j.dataFingerprintVersion = 3; } },
    { label: 'wrong type restoreCompleted', mutate: j => { j.restoreCompleted = 'true'; } },
    { label: 'wrong type rollbackCompleted', mutate: j => { j.rollbackCompleted = 'true'; } },
    { label: 'wrong type restoreNotApplied', mutate: j => { j.restoreNotApplied = 'true'; } },
    { label: 'both completion states true', mutate: j => { j.restoreCompleted = true; j.rollbackCompleted = true; } },
    { label: 'rollback and no-write both true', mutate: j => { j.rollbackCompleted = true; j.restoreNotApplied = true; } },
    { label: 'wrong category', mutate: j => { j.category = 'effects-corrupted'; } },
    { label: 'missing protectionFileName', mutate: j => { delete j.protectionFileName; } },
    { label: 'missing startedAt', mutate: j => { delete j.startedAt; } },
    { label: 'missing dataFingerprint', mutate: j => { delete j.dataFingerprint; } }
  ];
  for (const phase of ['completed', 'rolled-back']) {
    for (const mutation of mutations) {
      await withPage(async page => {
        const result = await page.evaluate(async input => {
          const h = window.__harness;
          const backup = await h.seedBackupAndCurrent();
          const protection = await h.makeProtection(localStorage);
          const journal = h.makeJournal({ phase: input.phase });
          // apply mutation by label
          if (input.label === 'wrong type operationId') journal.operationId = 123;
          else if (input.label === 'wrong type stageOwnership') journal.stageOwnership = 'not-array';
          else if (input.label === 'wrong type dataFingerprint') journal.dataFingerprint = 42;
          else if (input.label === 'unknown dataFingerprintVersion') journal.dataFingerprintVersion = 3;
          else if (input.label === 'wrong type restoreCompleted') journal.restoreCompleted = 'true';
          else if (input.label === 'wrong type rollbackCompleted') journal.rollbackCompleted = 'true';
          else if (input.label === 'wrong type restoreNotApplied') journal.restoreNotApplied = 'true';
          else if (input.label === 'both completion states true') { journal.restoreCompleted = true; journal.rollbackCompleted = true; }
          else if (input.label === 'rollback and no-write both true') { journal.rollbackCompleted = true; journal.restoreNotApplied = true; }
          else if (input.label === 'wrong category') journal.category = 'effects-corrupted';
          else if (input.label === 'missing protectionFileName') delete journal.protectionFileName;
          else if (input.label === 'missing startedAt') delete journal.startedAt;
          else if (input.label === 'missing dataFingerprint') delete journal.dataFingerprint;
          h.setJournal(journal);
          let message = '';
          try {
            await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
              storage: localStorage, createProtection: async () => protection
            });
          } catch (error) { message = error.message; }
          return { message, journal: h.journal() };
        }, { phase, label: mutation.label });
        assert.match(result.message, /无法读取或格式异常/, phase + ' / ' + mutation.label);
        assert.equal(result.journal.phase, phase, phase + ' / ' + mutation.label + ' terminal journal must remain');
      });
    }
  }
});

test('F2: restart cleanup after a successful restore never rewrites live data', { timeout: 90000 }, async () => {
  await withPage(async (page, { reload }) => {
    const phase1 = await page.evaluate(async () => {
      const h = window.__harness;
      const backup = await h.seedBackupAndCurrent();
      const protection = await h.makeProtection(localStorage);
      const originalDelete = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name)) throw new Error('synthetic cleanup failure');
        return originalDelete.call(this, name);
      };
      let first;
      try {
        first = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backup.file, {
          storage: localStorage, createProtection: async () => protection
        });
      } finally { IDBFactory.prototype.deleteDatabase = originalDelete; }
      return {
        first, journal: h.journal(),
        rows: (await h.readAll(h.EFFECTS_DB, 'effects')).map(r => r.id + ':' + r.template).sort(),
        settings: h.readSettings(localStorage),
        protectionBytes: Array.from(new Uint8Array(await protection.file.arrayBuffer())),
        protectionFileName: protection.fileName,
        protectionBackupId: protection.backupId,
        protectionDescription: protection.description
      };
    });
    assert.equal(phase1.first.restoreCompleted !== true || phase1.journal.restoreCompleted === true, true);
    const dataBefore = phase1.rows;
    const settingsBefore = phase1.settings;

    await reload();
    const phase2 = await page.evaluate(async input => {
      const h = window.__harness;
      const file = new File([new Uint8Array(input.protectionBytes)], input.protectionFileName, {
        type: 'application/octet-stream'
      });
      const result = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(file, {
        storage: localStorage, isJournalRecovery: true,
        expectedBackupId: input.protectionBackupId,
        expectedDescription: input.protectionDescription,
        expectedFileName: input.protectionFileName
      });
      return {
        result, journal: h.journal(), stageNames: await h.stageNames(),
        rows: (await h.readAll(h.EFFECTS_DB, 'effects')).map(r => r.id + ':' + r.template).sort(),
        settings: h.readSettings(localStorage)
      };
    }, phase1);
    assert.equal(phase2.result.cleanupOnly, true);
    assert.equal(phase2.journal, null);
    assert.deepEqual(phase2.stageNames, []);
    assert.deepEqual(phase2.rows, dataBefore, 'live IndexedDB must not be rewritten during cleanup-only restart');
    assert.deepEqual(phase2.settings, settingsBefore, 'live settings must not be rewritten during cleanup-only restart');
  });
});

function hCompare(a, b) {
  return a.key === b.key && a.present === b.present && a.value === b.value;
}


async function runFingerprintFailureCase(mode) {
  await withPage(async page => {
    const result = await page.evaluate(async mode => {
      const h = window.__harness;
      await h.seedBackupAndCurrent();
      const journal = h.makeJournal();
      h.setJournal(journal);
      const subtle = crypto.subtle;
      const originalDescriptor = Object.getOwnPropertyDescriptor(subtle, 'digest');
      const replacement = mode === 'missing'
        ? undefined
        : (async () => {
          if (mode === 'throws') throw new Error('synthetic digest failure');
          if (mode === 'wrong-type') return new Uint8Array(32);
          return new ArrayBuffer(31);
        });
      Object.defineProperty(subtle, 'digest', {
        configurable: true,
        writable: true,
        value: replacement
      });
      let message = '';
      try {
        await LocalBackupCenterEffectsRestore.finishPendingCleanup({
          storage: localStorage,
          expectedOperationId: journal.operationId
        });
      } catch (error) {
        message = error.message;
      } finally {
        if (originalDescriptor) Object.defineProperty(subtle, 'digest', originalDescriptor);
        else delete subtle.digest;
      }
      return {
        message,
        journal: h.journal(),
        rows: (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort(),
        settings: h.readSettings(localStorage),
        stageNames: await h.stageNames()
      };
    }, mode);
    assert.ok(result.message, 'fingerprint failure must stop cleanup');
    assert.ok(result.journal, 'journal must remain after fingerprint failure');
    assert.equal(result.journal.phase, 'applying');
    assert.deepEqual(result.stageNames, []);
    assert.ok(result.rows.includes('effect-existing:color:#ff0000;'));
    assert.deepEqual(result.settings.length, 9);
    if (mode === 'missing') assert.match(result.message, /SHA-256/);
    if (mode === 'throws') assert.match(result.message, /SHA-256.*失败/);
    if (mode === 'short') assert.match(result.message, /摘要类型或长度/);
    if (mode === 'wrong-type') assert.match(result.message, /摘要类型或长度/);
  });
}

test('R1: missing SubtleCrypto digest fails closed without clearing journal or changing live data', { timeout: 60000 }, async () => {
  await runFingerprintFailureCase('missing');
});

test('R1: rejected SHA-256 digest fails closed without clearing journal or changing live data', { timeout: 60000 }, async () => {
  await runFingerprintFailureCase('throws');
});

test('R1: malformed SHA-256 digest length fails closed without clearing journal or changing live data', { timeout: 60000 }, async () => {
  await runFingerprintFailureCase('short');
});

test('R1: legacy FNV fingerprints and unknown journal algorithms are rejected', { timeout: 60000 }, async () => {
  const mutations = [
    { label: 'legacy FNV fingerprint', patch: { dataFingerprint: 'fnv64:0123456789abcdef' } },
    { label: 'unknown algorithm', patch: { fingerprintAlgorithm: 'sha512:v1' } }
  ];
  for (const mutation of mutations) {
    await withPage(async page => {
      const result = await page.evaluate(async patch => {
        const h = window.__harness;
        await h.seedBackupAndCurrent();
        const journal = h.makeJournal(patch);
        h.setJournal(journal);
        let message = '';
        try {
          await LocalBackupCenterEffectsRestore.finishPendingCleanup({
            storage: localStorage,
            expectedOperationId: journal.operationId
          });
        } catch (error) {
          message = error.message;
        }
        return {
          message,
          journal: h.journal(),
          rows: (await h.readAll(h.EFFECTS_DB, 'effects')).map(row => row.id + ':' + row.template).sort(),
          settings: h.readSettings(localStorage)
        };
      }, mutation.patch);
      assert.match(result.message, /没有可继续处理/);
      assert.ok(result.journal, mutation.label + ': malformed journal must remain');
      assert.equal(result.journal.phase, 'applying');
      assert.ok(result.rows.includes('effect-existing:color:#ff0000;'));
      assert.equal(result.settings.length, 9);
    });
  }
});


test('R1: non-ArrayBuffer SHA-256 output is rejected even when it contains 32 bytes', { timeout: 60000 }, async () => {
  await runFingerprintFailureCase('wrong-type');
});