import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const HELPER_SOURCE = `
(() => {
  const PACK_DB = 'douyin_style_packs_db';
  const PACK_STORE = 'packs';
  const EFFECTS_DB = 'douyin_effects_db';
  const EFFECTS_STORE = 'effects';
  const BACKDROPS_DB = 'douyin_backdrops_db';
  const BACKDROPS_STORE = 'backdrops';
  const STYLES_DB = 'douyin_custom_backdrop_styles_db';
  const STYLES_STORE = 'styles';
  const ASSETS_DB = 'douyin_assets_db';
  const ASSETS_STORE = 'assets';
  const SETTINGS_DB = '__local_backup_center_style_pack_settings__';
  const SETTINGS_STORE = 'settings';
  const DEPENDENCY_DB = '__local_backup_center_style_pack_dependencies__';
  const DEPENDENCY_RECORDS_STORE = 'dependencies';
  const SETTINGS_KEYS = [
    'douyin_style_pack_categories_v1',
    'douyin_style_pack_evolve_settings_v1',
    'douyin_style_pack_policy_baseline_v1'
  ];
  const JOURNAL_KEY = 'douyin_local_backup_center_pending_restore_v1';

  function openDb(name, version, upgrade) {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(name, version);
      request.onupgradeneeded = () => { if (upgrade) upgrade(request.result); };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('open db failed: ' + name));
      request.onblocked = () => reject(new Error('open db blocked: ' + name));
    });
  }

  async function seed(name, store, rows, options = {}) {
    const db = await openDb(name, options.version || 1, database => {
      if (!database.objectStoreNames.contains(store)) {
        const objectStore = database.createObjectStore(store, {
          keyPath: options.keyPath || 'id',
          autoIncrement: options.autoIncrement === true
        });
        (options.indexes || []).forEach(index => {
          objectStore.createIndex(index.name, index.keyPath, {
            unique: index.unique === true,
            multiEntry: index.multiEntry === true
          });
        });
      }
    });
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(store, 'readwrite');
        const objectStore = tx.objectStore(store);
        if (options.clear === true) objectStore.clear();
        rows.forEach(row => objectStore.put(row));
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('seed tx failed'));
        tx.onabort = () => reject(tx.error || new Error('seed tx aborted'));
      });
    } finally { db.close(); }
  }

  async function put(name, store, row) {
    const db = await openDb(name, 1);
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(store, 'readwrite');
        tx.objectStore(store).put(row);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('put tx failed'));
        tx.onabort = () => reject(tx.error || new Error('put tx aborted'));
      });
    } finally { db.close(); }
  }

  async function del(name, store, key) {
    const db = await openDb(name, 1);
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(store, 'readwrite');
        tx.objectStore(store).delete(key);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('delete tx failed'));
        tx.onabort = () => reject(tx.error || new Error('delete tx aborted'));
      });
    } finally { db.close(); }
  }

  async function existingNames() {
    return new Set((await indexedDB.databases()).map(item => item && item.name).filter(Boolean));
  }

  async function readAll(name, store) {
    if (!(await existingNames()).has(name)) return [];
    const db = await openDb(name, 1);
    try {
      if (!db.objectStoreNames.contains(store)) return [];
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(store, 'readonly');
        const request = tx.objectStore(store).getAll();
        request.onsuccess = () => resolve(request.result || []);
        request.onerror = () => reject(request.error || new Error('readAll failed'));
      });
    } finally { db.close(); }
  }

  async function read(name, store, key) {
    if (!(await existingNames()).has(name)) return null;
    const db = await openDb(name, 1);
    try {
      if (!db.objectStoreNames.contains(store)) return null;
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(store, 'readonly');
        const request = tx.objectStore(store).get(key);
        request.onsuccess = () => resolve(request.result === undefined ? null : request.result);
        request.onerror = () => reject(request.error || new Error('read failed'));
      });
    } finally { db.close(); }
  }

  function makePng(color) {
    const canvas = document.createElement('canvas');
    canvas.width = 1; canvas.height = 1;
    const context = canvas.getContext('2d');
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    return canvas.toDataURL('image/png');
  }

  function setSettings(categories, evolve, policy) {
    localStorage.setItem(SETTINGS_KEYS[0], JSON.stringify(categories));
    localStorage.setItem(SETTINGS_KEYS[1], JSON.stringify(evolve));
    localStorage.setItem(SETTINGS_KEYS[2], JSON.stringify(policy));
  }

  function bytesOf(parts) {
    const size = parts.reduce((sum, part) => sum + part.byteLength, 0);
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
    return bytes;
  }

  async function makeArchive(description, isProtection = false, extra = {}) {
    const parts = [];
    const sink = {
      async write(bytes) { parts.push(bytes.slice()); },
      async close() {},
      async abort() {}
    };
    const result = await LocalBackupCenterCore.exportStylePacksTo(sink, {
      storage: localStorage,
      description,
      isProtection: Boolean(isProtection),
      ...(extra || {})
    });
    const bytes = bytesOf(parts);
    const fileName = description + '.dycbak';
    return {
      file: new File([bytes], fileName, { type: 'application/octet-stream' }),
      backupId: result.backupId,
      description,
      fileName,
      verified: true,
      category: 'style_packs'
    };
  }

  async function makeLegacyArchive(description) {
    const packs = (await readAll(PACK_DB, PACK_STORE)).slice().sort((a, b) =>
      String(a.id) < String(b.id) ? -1 : (String(a.id) > String(b.id) ? 1 : 0));
    const settings = SETTINGS_KEYS.map(key => {
      const value = localStorage.getItem(key);
      return { key, present: value !== null, value };
    }).sort((a, b) => a.key < b.key ? -1 : (a.key > b.key ? 1 : 0));
    const createdAt = new Date().toISOString();
    const header = {
      format: 'douyin-backdrop-archive',
      formatVersion: 3,
      encodingVersion: 1,
      exporterVersion: 'local-backup-center-1',
      createdAt,
      consistency: 'operational-freeze-non-atomic-cross-database',
      limits: {
        chunkTargetBytes: 1024 * 1024,
        maxRecordBytes: 16 * 1024 * 1024,
        oversizeSingleRecord: true,
        segmentedRecordMaxBytes: 64 * 1024 * 1024,
        recordSegmentBytes: 256 * 1024,
        recordSegmentVersion: 1,
        restoreWorkingSetBytes: 256 * 1024 * 1024
      },
      databases: [
        {
          name: PACK_DB,
          version: 1,
          stores: [{
            name: PACK_STORE,
            count: packs.length,
            keyPath: 'id',
            autoIncrement: false,
            indexes: [{ name: 'createdAt', keyPath: 'createdAt', unique: false, multiEntry: false }]
          }]
        },
        {
          name: SETTINGS_DB,
          version: 1,
          stores: [{
            name: SETTINGS_STORE,
            count: settings.length,
            keyPath: 'key',
            autoIncrement: false,
            indexes: []
          }]
        }
      ],
      categoryBackup: {
        version: 1,
        category: 'style_packs',
        backupId: crypto.randomUUID(),
        createdAt,
        description,
        isProtection: false,
        settingsKeys: SETTINGS_KEYS.slice(),
        restoreMode: 'merge-preserve-current-only'
      }
    };
    const parts = [];
    const sink = {
      async write(bytes) { parts.push(bytes.slice()); },
      async close() {},
      async abort() {}
    };
    const writer = BackdropPhase0ArchiveFrames.createWriter(sink, header);
    await writer.start();
    const packBuilder = BackdropPhase0ChunkBuilder.create({
      databaseName: PACK_DB,
      storeName: PACK_STORE,
      maxChunkBytes: 1024 * 1024,
      maxRecordBytes: 64 * 1024 * 1024,
      maxSegmentBytes: 256 * 1024,
      firstSequence: writer.getState().sequence,
      previousChain: writer.getState().finalChain
    });
    for (const pack of packs) {
      const stream = BackdropPhase0RecordCodec.encodeRecordStream(pack, pack.id, {
        maxRecordBytes: 64 * 1024 * 1024,
        sliceCodeUnits: 16384
      });
      for await (const chunk of packBuilder.pushStream(pack.id, stream)) await writer.writeChunk(chunk);
    }
    const packChunk = await packBuilder.finish();
    if (packChunk) await writer.writeChunk(packChunk);
    const settingsBuilder = BackdropPhase0ChunkBuilder.create({
      databaseName: SETTINGS_DB,
      storeName: SETTINGS_STORE,
      maxChunkBytes: 1024 * 1024,
      maxRecordBytes: 16 * 1024 * 1024,
      maxSegmentBytes: 256 * 1024,
      firstSequence: writer.getState().sequence,
      previousChain: writer.getState().finalChain
    });
    for (const setting of settings) {
      const encoded = await BackdropPhase0RecordCodec.encodeRecord(setting, setting.key, {
        maxRecordBytes: 16 * 1024 * 1024
      });
      for (const chunk of await settingsBuilder.push(setting.key, encoded)) await writer.writeChunk(chunk);
    }
    const settingsChunk = await settingsBuilder.finish();
    if (settingsChunk) await writer.writeChunk(settingsChunk);
    const state = writer.getState();
    await writer.finish({
      complete: true,
      chunkCount: state.chunkCount,
      totalRecords: state.totalRecords,
      finalChain: state.finalChain,
      endCounts: [
        { databaseName: PACK_DB, storeName: PACK_STORE, count: packs.length },
        { databaseName: SETTINGS_DB, storeName: SETTINGS_STORE, count: settings.length }
      ]
    });
    const bytes = bytesOf(parts);
    const fileName = description + '.dycbak';
    return {
      file: new File([bytes], fileName, { type: 'application/octet-stream' }),
      backupId: header.categoryBackup.backupId,
      description,
      fileName,
      verified: true,
      category: 'style_packs'
    };
  }

  async function snapshot() {
    const packs = await readAll(PACK_DB, PACK_STORE);
    const effects = await readAll(EFFECTS_DB, EFFECTS_STORE);
    const backdrops = await readAll(BACKDROPS_DB, BACKDROPS_STORE);
    const styles = await readAll(STYLES_DB, STYLES_STORE);
    const assets = await readAll(ASSETS_DB, ASSETS_STORE);
    const journalRaw = localStorage.getItem(JOURNAL_KEY);
    return {
      packs: packs.map(item => JSON.parse(JSON.stringify(item))).sort((a, b) => String(a.id).localeCompare(String(b.id))),
      effects: effects.map(item => JSON.parse(JSON.stringify(item))).sort((a, b) => String(a.id).localeCompare(String(b.id))),
      backdrops: backdrops.map(item => JSON.parse(JSON.stringify(item))).sort((a, b) => Number(a.id) - Number(b.id)),
      styles: styles.map(item => JSON.parse(JSON.stringify(item))).sort((a, b) => String(a.id).localeCompare(String(b.id))),
      assets: assets.map(item => JSON.parse(JSON.stringify(item))).sort((a, b) => String(a.id).localeCompare(String(b.id))),
      categories: localStorage.getItem(SETTINGS_KEYS[0]),
      evolve: localStorage.getItem(SETTINGS_KEYS[1]),
      policy: localStorage.getItem(SETTINGS_KEYS[2]),
      journal: journalRaw ? JSON.parse(journalRaw) : null,
      stageDbs: (await indexedDB.databases()).map(item => item.name).filter(name => name.startsWith('__phase0_restore__')).sort()
    };
  }

  async function restoreWithProtection(target, options = {}) {
    let protection = null;
    let protectionContext = null;
    let protectionCalls = 0;
    const restoreOptions = {
      storage: options.storage || localStorage,
      expectedBackupId: target.backupId,
      expectedDescription: target.description,
      expectedFileName: target.fileName
    };
    if (options.isJournalRecovery) restoreOptions.isJournalRecovery = true;
    restoreOptions.createProtection = async context => {
      protectionCalls++;
      protectionContext = context || {};
      const archive = await makeArchive(
        '恢复前保护点 · 样式包', true,
        protectionContext.dependencyFallback
          ? { dependencyFallback: protectionContext.dependencyFallback } : {}
      );
      protection = archive;
      if (options.afterProtection) await options.afterProtection(archive, protectionContext);
      return archive;
    };
    const result = await LocalBackupCenterStylePacksRestore.restoreStylePacksFrom(target.file, restoreOptions);
    return { result, protection, protectionContext, protectionCalls };
  }

  window.__qa03 = {
    PACK_DB, PACK_STORE, EFFECTS_DB, EFFECTS_STORE, BACKDROPS_DB, BACKDROPS_STORE,
    STYLES_DB, STYLES_STORE, ASSETS_DB, ASSETS_STORE, DEPENDENCY_DB, DEPENDENCY_RECORDS_STORE,
    JOURNAL_KEY, SETTINGS_KEYS,
    openDb, seed, put, del, read, readAll, makePng, setSettings,
    makeArchive, makeLegacyArchive, snapshot, restoreWithProtection
  };
})();
`;

async function withPage(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-style-pack-dangling-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>style pack dangling restore</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    for (const file of [
      'backdrop-phase0-record-codec.js',
      'backdrop-phase0-chunk-builder.js',
      'backdrop-phase0-archive-frames.js',
      'backdrop-phase0-cursor-reader.js',
      'backdrop-phase0-archive-restore.js',
      'backdrop-phase0-quarantine.js',
      'style-pack-store.js',
      'style-pack-evolve.js',
      'style-pack-policy.js',
      'style-pack-image-data.js',
      'style-pack-streaming-hash.js',
      'style-pack-dependency-closure.js',
      'style-pack-local-dependency-resolver.js',
      'style-pack-dependency-restore.js',
      'local-backup-center.js',
      'local-backup-center-style-packs-restore.js'
    ]) {
      await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/' + file) });
    }
    await page.addScriptTag({ content: HELPER_SOURCE });
    await run(page);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('QA-03 repairs dangling custom dependencies from target backup across all types, shares deps, preserves current-only/orphans and protection can be restored independently', { timeout: 120000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const qa = window.__qa03;
      const png = qa.makePng('#e53935');
      const effect = { id: 'effect-missing', name: '缺失特效', template: 'color:{color};', params: { color: { type: 'color', default: '#fff' } }, createdAt: 1001 };
      const backdrop = { id: 5, name: '缺失底衬', dataUrl: png, isMask: false, createdAt: 1002 };
      const css = { id: 'bcs-missing01', format: 'douyin-custom-backdrop', version: 1, name: '缺失CSS底衬', css: 'background:linear-gradient(90deg,#111,#222);', before: '', after: '', createdAt: 1003 };
      const asset = { id: 'bgImage-missing', type: 'bgImage', name: '缺失背景图', data: png, tags: ['bgImage'], source: 'user', colorable: false, createdAt: 1004 };
      const orphanEffect = { id: 'effect-orphan', name: '孤儿特效', template: '.orphan{}', params: { a: 1 }, createdAt: 1005 };
      const orphanBackdrop = { id: 60, name: '孤儿底衬', dataUrl: qa.makePng('#43a047'), isMask: false, createdAt: 1006 };
      const orphanAsset = { id: 'bgImage-orphan', type: 'bgImage', name: '孤儿背景图', data: qa.makePng('#1e88e5'), tags: ['bgImage'], source: 'user', colorable: false, createdAt: 1007 };
      const embedded = qa.makePng('#fb8c00');
      await qa.seed(qa.PACK_DB, qa.PACK_STORE, [
        {
          id: 'pack-target', name: '目标依赖包',
          effects: [{ id: 'effect-missing' }],
          backdrop: { type: 'custom', customId: 5, opacity: 1 },
          background: { type: 'image', customImageId: 'bgImage-missing' },
          createdAt: 1, updatedAt: 1
        },
        {
          id: 'pack-shared', name: '共享依赖包',
          effects: [{ id: 'effect-missing' }],
          backdrop: { type: 'custom-css', customStyleId: 'bcs-missing01', opacity: 1 },
          background: null, createdAt: 2, updatedAt: 2
        },
        {
          id: 'pack-embedded', name: '内嵌图片包',
          effects: [], backdrop: null,
          background: { type: 'image', imageUrl: embedded },
          createdAt: 3, updatedAt: 3
        }
      ], { indexes: [{ name: 'createdAt', keyPath: 'createdAt' }] });
      await qa.seed(qa.EFFECTS_DB, qa.EFFECTS_STORE, [effect, orphanEffect]);
      await qa.seed(qa.BACKDROPS_DB, qa.BACKDROPS_STORE, [backdrop, orphanBackdrop], { autoIncrement: true });
      await qa.seed(qa.STYLES_DB, qa.STYLES_STORE, [css]);
      await qa.seed(qa.ASSETS_DB, qa.ASSETS_STORE, [asset, orphanAsset], {
        indexes: [
          { name: 'type', keyPath: 'type' },
          { name: 'tags', keyPath: 'tags', multiEntry: true },
          { name: 'source', keyPath: 'source' }
        ]
      });
      window.VisualRegistry = {
        getPreset(id) {
          return (id === 'effect-missing' || id === 'effect-orphan' || String(id).startsWith('effect-restore-'))
            ? { id, custom: true } : null;
        },
        getSnapshot() { return { presets: [] }; }
      };
      qa.setSettings([{ id: 'uncategorized', name: '未分类', builtin: true }], { enabled: false }, { version: 1 });

      const target = await qa.makeArchive('QA03目标备份', false);
      await qa.del(qa.EFFECTS_DB, qa.EFFECTS_STORE, 'effect-missing');
      await qa.del(qa.BACKDROPS_DB, qa.BACKDROPS_STORE, 5);
      await qa.del(qa.STYLES_DB, qa.STYLES_STORE, 'bcs-missing01');
      await qa.del(qa.ASSETS_DB, qa.ASSETS_STORE, 'bgImage-missing');
      await qa.put(qa.PACK_DB, qa.PACK_STORE, { id: 'pack-current', name: '当前独有包', effects: [], backdrop: null, background: null, createdAt: 4, updatedAt: 4 });
      const before = await qa.snapshot();

      const first = await qa.restoreWithProtection(target);
      const after = await qa.snapshot();
      const protectionVerified = await BackdropPhase0ArchiveRestore.verify(first.protection.file);

      // Protection point must be independently restorable: add a current-only pack, then restore the protection archive as target.
      await qa.put(qa.PACK_DB, qa.PACK_STORE, { id: 'pack-live-extra', name: '保护点后新增包', effects: [], backdrop: null, background: null, createdAt: 5, updatedAt: 5 });
      const second = await qa.restoreWithProtection(first.protection);
      const afterProtectionRestore = await qa.snapshot();

      return {
        restored: first.result.restored,
        dependencySummary: first.result.dependencySummary,
        fallbackProvided: Boolean(first.protectionContext && first.protectionContext.dependencyFallback),
        packsAfter: after.packs,
        effectsAfter: after.effects,
        backdropsAfter: after.backdrops,
        stylesAfter: after.styles,
        assetsAfter: after.assets,
        beforeCategories: before.categories,
        afterCategories: after.categories,
        beforeEvolve: before.evolve,
        afterEvolve: after.evolve,
        beforePolicy: before.policy,
        afterPolicy: after.policy,
        journalAfter: after.journal,
        stageDbsAfter: after.stageDbs,
        protectionVerified: {
          valid: protectionVerified.valid,
          headerIntegrity: protectionVerified.headerIntegrity,
          formatVersion: protectionVerified.header?.formatVersion,
          category: protectionVerified.header?.categoryBackup?.category,
          isProtection: protectionVerified.header?.categoryBackup?.isProtection
        },
        protectionRestore: {
          restored: second.result.restored,
          dependencySummary: second.result.dependencySummary,
          packs: afterProtectionRestore.packs.map(pack => pack.id),
          journal: afterProtectionRestore.journal,
          stageDbs: afterProtectionRestore.stageDbs
        }
      };
    });

    assert.equal(result.restored, true);
    assert.deepEqual(result.dependencySummary, { addedCount: 4, reusedCount: 0, remappedCount: 0 });
    assert.equal(result.fallbackProvided, true);
    const packs = Object.fromEntries(result.packsAfter.map(pack => [pack.id, pack]));
    assert.ok(packs['pack-target']);
    assert.ok(packs['pack-shared']);
    assert.ok(packs['pack-embedded']);
    assert.ok(packs['pack-current']);
    assert.equal(packs['pack-target'].effects[0].id, 'effect-missing');
    assert.equal(packs['pack-shared'].effects[0].id, 'effect-missing');
    assert.equal(packs['pack-target'].backdrop.customId, 5);
    assert.equal(packs['pack-target'].background.customImageId, 'bgImage-missing');
    assert.equal(packs['pack-shared'].backdrop.customStyleId, 'bcs-missing01');
    assert.match(packs['pack-embedded'].background.imageUrl, /^data:image\/png;base64,/);
    assert.equal(result.effectsAfter.filter(item => item.id === 'effect-missing').length, 1);
    assert.equal(result.effectsAfter.find(item => item.id === 'effect-missing').template, 'color:{color};');
    assert.equal(result.effectsAfter.some(item => item.id === 'effect-orphan'), true);
    assert.equal(result.backdropsAfter.find(item => item.id === 5).name, '缺失底衬');
    assert.equal(result.backdropsAfter.some(item => item.id === 60), true);
    assert.equal(result.stylesAfter.find(item => item.id === 'bcs-missing01').css, 'background:linear-gradient(90deg,#111,#222);');
    assert.equal(result.assetsAfter.find(item => item.id === 'bgImage-missing').name, '缺失背景图');
    assert.equal(result.assetsAfter.some(item => item.id === 'bgImage-orphan'), true);
    assert.equal(result.afterCategories, result.beforeCategories);
    assert.equal(result.afterEvolve, result.beforeEvolve);
    assert.equal(result.afterPolicy, result.beforePolicy);
    assert.equal(result.journalAfter, null);
    assert.deepEqual(result.stageDbsAfter, []);
    assert.equal(result.protectionVerified.valid, true);
    assert.equal(result.protectionVerified.headerIntegrity, 'sha256');
    assert.equal(result.protectionVerified.formatVersion, 3);
    assert.equal(result.protectionVerified.category, 'style_packs');
    assert.equal(result.protectionVerified.isProtection, true);
    assert.equal(result.protectionRestore.restored, true);
    assert.deepEqual(result.protectionRestore.dependencySummary, { addedCount: 0, reusedCount: 4, remappedCount: 0 });
    assert.deepEqual(result.protectionRestore.packs, ['pack-current', 'pack-live-extra', 'pack-embedded', 'pack-shared', 'pack-target'].sort());
    assert.equal(result.protectionRestore.journal, null);
    assert.deepEqual(result.protectionRestore.stageDbs, []);
  });
});

test('QA-03 rejects dangling dependencies that target backup cannot supply before creating protection', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const qa = window.__qa03;
      const effectCovered = { id: 'effect-covered', name: '可补齐特效', template: '.covered{}', params: {}, createdAt: 1 };
      await qa.seed(qa.PACK_DB, qa.PACK_STORE, [
        { id: 'pack-target', name: '目标包', effects: [{ id: 'effect-covered' }], backdrop: null, background: null, createdAt: 1, updatedAt: 1 }
      ], { indexes: [{ name: 'createdAt', keyPath: 'createdAt' }] });
      await qa.seed(qa.EFFECTS_DB, qa.EFFECTS_STORE, [effectCovered]);
      window.VisualRegistry = {
        getPreset(id) { return { id, custom: true }; },
        getSnapshot() { return { presets: [] }; }
      };
      qa.setSettings([{ id: 'uncategorized', name: '未分类', builtin: true }], { enabled: true }, { samples: 1 });
      const target = await qa.makeArchive('只包含一个依赖的备份', false);
      await qa.del(qa.EFFECTS_DB, qa.EFFECTS_STORE, 'effect-covered');
      await qa.put(qa.PACK_DB, qa.PACK_STORE, {
        id: 'pack-extra', name: '额外悬空包', effects: [{ id: 'effect-not-in-backup' }],
        backdrop: null, background: null, createdAt: 2, updatedAt: 2
      });
      const before = await qa.snapshot();
      let error = '';
      let outcome = null;
      try {
        outcome = await qa.restoreWithProtection(target);
      } catch (caught) { error = caught && caught.message ? caught.message : String(caught); }
      const after = await qa.snapshot();
      return {
        error,
        protectionCalls: outcome ? outcome.protectionCalls : 0,
        protection: outcome ? outcome.protection : null,
        before,
        after
      };
    });

    assert.match(result.error, /无法由所选样式包备份补齐的缺失依赖/);
    assert.match(result.error, /effect:string:effect-not-in-backup/);
    assert.equal(result.protectionCalls, 0);
    assert.equal(result.protection, null);
    assert.equal(result.after.journal, null);
    assert.deepEqual(result.after.stageDbs, []);
    assert.deepEqual(result.after.packs, result.before.packs);
    assert.deepEqual(result.after.effects, result.before.effects);
    assert.equal(result.after.categories, result.before.categories);
  });
});

test('QA-03 never uses builtin or corrupted payloads as fallback', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const builtinResult = await page.evaluate(async () => {
      const qa = window.__qa03;
      await qa.seed(qa.PACK_DB, qa.PACK_STORE, [
        { id: 'pack-builtin', name: '内置特效包', effects: [{ id: 'effect-builtin' }], backdrop: null, background: null, createdAt: 1, updatedAt: 1 }
      ], { indexes: [{ name: 'createdAt', keyPath: 'createdAt' }] });
      window.VisualRegistry = {
        getPreset(id) { return id === 'effect-builtin' ? { id, custom: false } : null; },
        getSnapshot() { return { presets: [{ id: 'effect-builtin', custom: false }] }; }
      };
      qa.setSettings([{ id: 'uncategorized', name: '未分类', builtin: true }], { enabled: true }, { samples: 1 });
      const target = await qa.makeArchive('内置特效备份', false);
      // At restore time the same ID is no longer recognized as builtin and is missing from the custom store.
      window.VisualRegistry = {
        getPreset(id) { return id === 'effect-builtin' ? { id, custom: true } : null; },
        getSnapshot() { return { presets: [] }; }
      };
      const before = await qa.snapshot();
      let error = '';
      let outcome = null;
      try { outcome = await qa.restoreWithProtection(target); }
      catch (caught) { error = caught && caught.message ? caught.message : String(caught); }
      const after = await qa.snapshot();
      return { error, protectionCalls: outcome ? outcome.protectionCalls : 0, before, after };
    });
    assert.match(builtinResult.error, /归档内置特效当前不存在或身份已变化/);
    assert.equal(builtinResult.protectionCalls, 0);
    assert.equal(builtinResult.after.journal, null);
    assert.deepEqual(builtinResult.after.stageDbs, []);
    assert.deepEqual(builtinResult.after.effects, builtinResult.before.effects);
  });

  await withPage(async page => {
    const corruptResult = await page.evaluate(async () => {
      const qa = window.__qa03;
      const effect = { id: 'effect-corrupt', name: '原始特效', template: '.original{}', params: {}, createdAt: 1 };
      await qa.seed(qa.PACK_DB, qa.PACK_STORE, [
        { id: 'pack-target', name: '目标包', effects: [{ id: 'effect-corrupt' }], backdrop: null, background: null, createdAt: 1, updatedAt: 1 }
      ], { indexes: [{ name: 'createdAt', keyPath: 'createdAt' }] });
      await qa.seed(qa.EFFECTS_DB, qa.EFFECTS_STORE, [effect]);
      window.VisualRegistry = {
        getPreset(id) { return { id, custom: true }; },
        getSnapshot() { return { presets: [] }; }
      };
      qa.setSettings([{ id: 'uncategorized', name: '未分类', builtin: true }], { enabled: true }, { samples: 1 });
      const target = await qa.makeArchive('待损坏目标备份', false);
      await qa.del(qa.EFFECTS_DB, qa.EFFECTS_STORE, 'effect-corrupt');

      const originalRestore = globalThis.BackdropPhase0ArchiveRestore;
      let corruptFirstStage = true;
      globalThis.BackdropPhase0ArchiveRestore = Object.freeze({
        ...originalRestore,
        async restore(file, options) {
          const stage = await originalRestore.restore(file, options);
          if (corruptFirstStage) {
            corruptFirstStage = false;
            const depDb = stage.databases.find(item => item.sourceName === qa.DEPENDENCY_DB);
            if (depDb) {
              const db = await new Promise((resolve, reject) => {
                const request = indexedDB.open(depDb.name);
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
              });
              await new Promise((resolve, reject) => {
                const tx = db.transaction(qa.DEPENDENCY_RECORDS_STORE, 'readwrite');
                const request = tx.objectStore(qa.DEPENDENCY_RECORDS_STORE).openCursor();
                request.onsuccess = () => {
                  const cursor = request.result;
                  if (!cursor) return;
                  const value = cursor.value;
                  if (value && value.record) {
                    value.record = { ...value.record, name: value.record.name + '-corrupted' };
                    cursor.update(value);
                  }
                };
                tx.oncomplete = resolve;
                tx.onerror = () => reject(tx.error);
              });
              db.close();
            }
          }
          return stage;
        }
      });

      let error = '';
      let outcome = null;
      try { outcome = await qa.restoreWithProtection(target); }
      catch (caught) { error = caught && caught.message ? caught.message : String(caught); }
      finally { globalThis.BackdropPhase0ArchiveRestore = originalRestore; }
      const after = await qa.snapshot();
      return { error, protectionCalls: outcome ? outcome.protectionCalls : 0, after };
    });
    assert.match(corruptResult.error, /自定义样式包依赖内容哈希不匹配/);
    assert.equal(corruptResult.protectionCalls, 0);
    assert.equal(corruptResult.after.journal, null);
    assert.deepEqual(corruptResult.after.stageDbs, []);
  });
});

test('QA-03 remaps conflicting live dependency while repairing dangling dependency without overwriting', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const qa = window.__qa03;
      const conflictOriginal = { id: 'effect-conflict', name: '归档特效', template: '.archived{}', params: { intensity: 0.1 }, createdAt: 1 };
      const missingOriginal = { id: 'effect-missing', name: '缺失特效', template: '.missing{}', params: { intensity: 0.2 }, createdAt: 2 };
      const conflictCurrent = { id: 'effect-conflict', name: '当前特效', template: '.current{}', params: { intensity: 0.9 }, createdAt: 3 };
      await qa.seed(qa.PACK_DB, qa.PACK_STORE, [
        {
          id: 'pack-target', name: '冲突与悬空包',
          effects: [{ id: 'effect-conflict' }, { id: 'effect-missing' }],
          backdrop: null, background: null, createdAt: 1, updatedAt: 1
        }
      ], { indexes: [{ name: 'createdAt', keyPath: 'createdAt' }] });
      await qa.seed(qa.EFFECTS_DB, qa.EFFECTS_STORE, [conflictOriginal, missingOriginal]);
      window.VisualRegistry = {
        getPreset(id) { return (id === 'effect-conflict' || id === 'effect-missing' || String(id).startsWith('effect-restore-')) ? { id, custom: true } : null; },
        getSnapshot() { return { presets: [] }; }
      };
      qa.setSettings([{ id: 'uncategorized', name: '未分类', builtin: true }], { enabled: true }, { samples: 1 });
      const target = await qa.makeArchive('冲突与悬空目标备份', false);
      await qa.del(qa.EFFECTS_DB, qa.EFFECTS_STORE, 'effect-missing');
      await qa.put(qa.EFFECTS_DB, qa.EFFECTS_STORE, conflictCurrent);

      const outcome = await qa.restoreWithProtection(target);
      const after = await qa.snapshot();
      const pack = after.packs.find(item => item.id === 'pack-target');
      const liveConflict = after.effects.find(item => item.id === 'effect-conflict');
      const restoredConflict = after.effects.find(item => item.template === '.archived{}');
      const restoredMissing = after.effects.find(item => item.id === 'effect-missing');
      return {
        restored: outcome.result.restored,
        dependencySummary: outcome.result.dependencySummary,
        packEffects: pack.effects.map(item => item.id),
        liveConflictTemplate: liveConflict && liveConflict.template,
        restoredConflictId: restoredConflict && restoredConflict.id,
        restoredConflictTemplate: restoredConflict && restoredConflict.template,
        restoredMissingTemplate: restoredMissing && restoredMissing.template,
        effectCount: after.effects.length,
        journalPhase: terminalJournal && terminalJournal.phase,
        journalPhaseAtCleanup,
        journalWarning: recovered.journalWarning,
        stageDbs: after.stageDbs
      };
    });

    assert.equal(result.restored, true);
    assert.deepEqual(result.dependencySummary, { addedCount: 2, reusedCount: 0, remappedCount: 1 });
    assert.equal(result.liveConflictTemplate, '.current{}');
    assert.equal(result.restoredConflictTemplate, '.archived{}');
    assert.ok(result.restoredConflictId && result.restoredConflictId.startsWith('effect-restore-'));
    assert.equal(result.restoredMissingTemplate, '.missing{}');
    assert.equal(result.effectCount, 3);
    assert.equal(result.packEffects.includes(result.restoredConflictId), true);
    assert.equal(result.packEffects.includes('effect-missing'), true);
    assert.equal(result.packEffects.includes('effect-conflict'), false);
    assert.equal(result.journalPhase, 'completed', 'terminal marker must remain if journal removal fails');
    assert.equal(result.journalPhaseAtCleanup, 'completed', 'terminal marker must be durable before stage cleanup begins');
    assert.match(result.journalWarning, /synthetic terminal journal removal failure/);
    assert.deepEqual(result.stageDbs, []);
  });
});

test('QA-03 rolls back packs/settings to exact dangling pre-state when restore fails midway', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const qa = window.__qa03;
      const effect = { id: 'effect-missing', name: '缺失特效', template: '.original{}', params: { intensity: 0.4 }, createdAt: 1 };
      await qa.seed(qa.PACK_DB, qa.PACK_STORE, [
        { id: 'pack-target', name: '目标包', effects: [{ id: 'effect-missing' }], backdrop: null, background: null, createdAt: 1, updatedAt: 1 }
      ], { indexes: [{ name: 'createdAt', keyPath: 'createdAt' }] });
      await qa.seed(qa.EFFECTS_DB, qa.EFFECTS_STORE, [effect]);
      window.VisualRegistry = {
        getPreset(id) { return (id === 'effect-missing' || String(id).startsWith('effect-restore-')) ? { id, custom: true } : null; },
        getSnapshot() { return { presets: [] }; }
      };
      qa.setSettings(
        [{ id: 'uncategorized', name: '未分类', builtin: true }, { id: 'cat-before', name: '原始分类', builtin: false }],
        { enabled: false, minImpressions: 77 },
        { samples: 77, applyRate: 0.3 }
      );
      const target = await qa.makeArchive('回滚目标备份', false);
      await qa.del(qa.EFFECTS_DB, qa.EFFECTS_STORE, 'effect-missing');
      await qa.put(qa.PACK_DB, qa.PACK_STORE, { id: 'pack-current', name: '当前独有包', effects: [], backdrop: null, background: null, createdAt: 2, updatedAt: 2 });
      const before = await qa.snapshot();

      let failOnce = true;
      const storage = {
        getItem(key) { return localStorage.getItem(key); },
        setItem(key, value) {
          if (key === 'douyin_style_pack_policy_baseline_v1' && failOnce) {
            failOnce = false;
            throw new Error('QA03 synthetic policy failure');
          }
          return localStorage.setItem(key, value);
        },
        removeItem(key) { return localStorage.removeItem(key); }
      };
      let error = '';
      try { await qa.restoreWithProtection(target, { storage }); }
      catch (caught) { error = caught && caught.message ? caught.message : String(caught); }
      const after = await qa.snapshot();
      return { error, before, after };
    });

    assert.match(result.error, /已恢复样式包和设置的保护版本/);
    assert.match(result.error, /新增依赖可能仍被保留/);
    assert.deepEqual(result.after.packs, result.before.packs);
    assert.equal(result.after.categories, result.before.categories);
    assert.equal(result.after.evolve, result.before.evolve);
    assert.equal(result.after.policy, result.before.policy);
    assert.equal(result.after.journal, null);
    assert.deepEqual(result.after.stageDbs, []);
    assert.equal(result.after.effects.some(item => item.id === 'effect-missing' && item.template === '.original{}'), true);
  });
});

test('QA-03 preserves rollback-required journal when rollback fails', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const qa = window.__qa03;
      const effect = { id: 'effect-missing', name: '缺失特效', template: '.original{}', params: {}, createdAt: 1 };
      await qa.seed(qa.PACK_DB, qa.PACK_STORE, [
        { id: 'pack-target', name: '目标包', effects: [{ id: 'effect-missing' }], backdrop: null, background: null, createdAt: 1, updatedAt: 1 }
      ], { indexes: [{ name: 'createdAt', keyPath: 'createdAt' }] });
      await qa.seed(qa.EFFECTS_DB, qa.EFFECTS_STORE, [effect]);
      window.VisualRegistry = {
        getPreset(id) { return (id === 'effect-missing' || String(id).startsWith('effect-restore-')) ? { id, custom: true } : null; },
        getSnapshot() { return { presets: [] }; }
      };
      qa.setSettings([{ id: 'uncategorized', name: '未分类', builtin: true }], { enabled: false }, { samples: 7 });
      const target = await qa.makeArchive('回滚失败目标备份', false);
      await qa.del(qa.EFFECTS_DB, qa.EFFECTS_STORE, 'effect-missing');

      let remainingFailures = 2;
      const storage = {
        getItem(key) { return localStorage.getItem(key); },
        setItem(key, value) {
          if (key === 'douyin_style_pack_policy_baseline_v1' && remainingFailures > 0) {
            remainingFailures--;
            throw new Error('QA03 synthetic policy failure #' + (2 - remainingFailures));
          }
          return localStorage.setItem(key, value);
        },
        removeItem(key) { return localStorage.removeItem(key); }
      };
      let error = '';
      try { await qa.restoreWithProtection(target, { storage }); }
      catch (caught) { error = caught && caught.message ? caught.message : String(caught); }
      const after = await qa.snapshot();
      return { error, journal: after.journal, stageDbs: after.stageDbs };
    });

    assert.match(result.error, /样式包恢复失败，自动回滚也未完成/);
    assert.ok(result.journal);
    assert.equal(result.journal.category, 'style_packs');
    assert.equal(result.journal.phase, 'rollback-required');
    assert.match(result.journal.lastError || '', /synthetic policy failure/);
    assert.ok(result.stageDbs.length >= 1);
  });
});

test('QA-03 fails closed when live packs change after protection creation', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const qa = window.__qa03;
      const effect = { id: 'effect-missing', name: '缺失特效', template: '.original{}', params: {}, createdAt: 1 };
      await qa.seed(qa.PACK_DB, qa.PACK_STORE, [
        { id: 'pack-target', name: '目标包', effects: [{ id: 'effect-missing' }], backdrop: null, background: null, createdAt: 1, updatedAt: 1 }
      ], { indexes: [{ name: 'createdAt', keyPath: 'createdAt' }] });
      await qa.seed(qa.EFFECTS_DB, qa.EFFECTS_STORE, [effect]);
      window.VisualRegistry = {
        getPreset(id) { return (id === 'effect-missing' || String(id).startsWith('effect-restore-')) ? { id, custom: true } : null; },
        getSnapshot() { return { presets: [] }; }
      };
      qa.setSettings([{ id: 'uncategorized', name: '未分类', builtin: true }], { enabled: false }, { samples: 7 });
      const target = await qa.makeArchive('并发变更目标备份', false);
      await qa.del(qa.EFFECTS_DB, qa.EFFECTS_STORE, 'effect-missing');

      let error = '';
      try {
        await qa.restoreWithProtection(target, {
          async afterProtection() {
            await qa.put(qa.PACK_DB, qa.PACK_STORE, {
              id: 'pack-concurrent', name: '并发新增包', effects: [], backdrop: null, background: null,
              createdAt: 9, updatedAt: 9
            });
          }
        });
      } catch (caught) { error = caught && caught.message ? caught.message : String(caught); }
      const after = await qa.snapshot();
      return { error, packs: after.packs.map(item => item.id), effects: after.effects.map(item => item.id), journal: after.journal, stageDbs: after.stageDbs };
    });

    assert.match(result.error, /保护备份后样式包主键发生变化/);
    assert.deepEqual(result.packs, ['pack-concurrent', 'pack-target']);
    assert.deepEqual(result.effects, []);
    assert.equal(result.journal, null);
    assert.deepEqual(result.stageDbs, []);
  });
});

test('QA-03 fails closed when a planned dependency ID is occupied after precheck', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const qa = window.__qa03;
      const effect = { id: 'effect-missing', name: '缺失特效', template: '.original{}', params: {}, createdAt: 1 };
      await qa.seed(qa.PACK_DB, qa.PACK_STORE, [
        { id: 'pack-target', name: '目标包', effects: [{ id: 'effect-missing' }], backdrop: null, background: null, createdAt: 1, updatedAt: 1 }
      ], { indexes: [{ name: 'createdAt', keyPath: 'createdAt' }] });
      await qa.seed(qa.EFFECTS_DB, qa.EFFECTS_STORE, [effect]);
      window.VisualRegistry = {
        getPreset(id) { return (id === 'effect-missing' || String(id).startsWith('effect-restore-')) ? { id, custom: true } : null; },
        getSnapshot() { return { presets: [] }; }
      };
      qa.setSettings([{ id: 'uncategorized', name: '未分类', builtin: true }], { enabled: false }, { samples: 7 });
      const target = await qa.makeArchive('预检占用目标备份', false);
      await qa.del(qa.EFFECTS_DB, qa.EFFECTS_STORE, 'effect-missing');

      const originalDependencyRestore = globalThis.StylePackDependencyRestore;
      globalThis.StylePackDependencyRestore = Object.freeze({
        ...originalDependencyRestore,
        async createPlan(stage, manifest) {
          const plan = await originalDependencyRestore.createPlan(stage, manifest);
          const write = plan.writes[0];
          if (write) {
            await qa.put(qa.EFFECTS_DB, qa.EFFECTS_STORE, {
              id: write.id, name: '预检后并发占用', template: '.occupied{}', params: {}, createdAt: 99
            });
          }
          return plan;
        }
      });
      let error = '';
      try { await qa.restoreWithProtection(target); }
      catch (caught) { error = caught && caught.message ? caught.message : String(caught); }
      finally { globalThis.StylePackDependencyRestore = originalDependencyRestore; }
      const after = await qa.snapshot();
      return {
        error,
        effects: after.effects.map(item => ({ id: item.id, template: item.template })),
        packs: after.packs,
        journal: after.journal,
        stageDbs: after.stageDbs
      };
    });

    assert.match(result.error, /依赖新ID在恢复预检后被占用/);
    assert.equal(result.effects.some(item => item.id === 'effect-missing' && item.template === '.occupied{}'), true);
    assert.equal(result.effects.some(item => item.template === '.original{}'), false);
    assert.equal(result.packs.length, 1);
    assert.equal(result.journal, null);
    assert.deepEqual(result.stageDbs, []);
  });
});

test('QA-03 manual backup stays strict and legacy archive fails clearly for dangling dependencies', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const qa = window.__qa03;
      await qa.seed(qa.PACK_DB, qa.PACK_STORE, [
        { id: 'pack-dangling', name: '悬空包', effects: [{ id: 'effect-missing' }], backdrop: null, background: null, createdAt: 1, updatedAt: 1 }
      ], { indexes: [{ name: 'createdAt', keyPath: 'createdAt' }] });
      await qa.seed(qa.EFFECTS_DB, qa.EFFECTS_STORE, []);
      window.VisualRegistry = {
        getPreset(id) { return id === 'effect-missing' ? { id, custom: true } : null; },
        getSnapshot() { return { presets: [] }; }
      };
      qa.setSettings([{ id: 'uncategorized', name: '未分类', builtin: true }], { enabled: true }, { samples: 1 });

      let manualError = '';
      let aborted = false;
      try {
        const parts = [];
        const sink = {
          async write(bytes) { parts.push(bytes.slice()); },
          async close() {},
          async abort() { aborted = true; }
        };
        await LocalBackupCenterCore.exportStylePacksTo(sink, {
          storage: localStorage, description: '手动备份', isProtection: false
        });
      } catch (caught) { manualError = caught && caught.message ? caught.message : String(caught); }

      let fallbackGuardError = '';
      let fallbackCalled = false;
      try {
        const sink = { async write() {}, async close() {}, async abort() {} };
        await LocalBackupCenterCore.exportStylePacksTo(sink, {
          storage: localStorage, description: '手动备份伪造回退', isProtection: false,
          dependencyFallback: { async resolve() { fallbackCalled = true; return null; } }
        });
      } catch (caught) { fallbackGuardError = caught && caught.message ? caught.message : String(caught); }

      const legacy = await qa.makeLegacyArchive('旧版无依赖归档');
      const before = await qa.snapshot();
      let legacyError = '';
      let outcome = null;
      try { outcome = await qa.restoreWithProtection(legacy); }
      catch (caught) { legacyError = caught && caught.message ? caught.message : String(caught); }
      const after = await qa.snapshot();
      return {
        manualError, aborted, fallbackGuardError, fallbackCalled,
        legacyError,
        legacyProtectionCalls: outcome ? outcome.protectionCalls : 0,
        before, after
      };
    });

    assert.match(result.manualError, /本地自定义依赖不存在：effect\/effect-missing/);
    assert.equal(result.aborted, true);
    assert.match(result.fallbackGuardError, /仅恢复保护点备份允许使用受控缺失依赖回退/);
    assert.equal(result.fallbackCalled, false);
    assert.match(result.legacyError, /旧版归档.*无法补齐当前缺失依赖/);
    assert.match(result.legacyError, /effect:string:effect-missing/);
    assert.equal(result.legacyProtectionCalls, 0);
    assert.equal(result.after.journal, null);
    assert.deepEqual(result.after.stageDbs, []);
    assert.deepEqual(result.after.packs, result.before.packs);
  });
});

test('QA-03 repairs a dangling custom effect even after it disappears from VisualRegistry', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const qa = window.__qa03;
      const effect = { id: 'effect-deleted-from-ui', name: '被删除特效', template: '.deleted{}', params: { intensity: 0.4 }, createdAt: 1 };
      await qa.seed(qa.PACK_DB, qa.PACK_STORE, [
        { id: 'pack-target', name: '目标包', effects: [{ id: 'effect-deleted-from-ui' }], backdrop: null, background: null, createdAt: 1, updatedAt: 1 }
      ], { indexes: [{ name: 'createdAt', keyPath: 'createdAt' }] });
      await qa.seed(qa.EFFECTS_DB, qa.EFFECTS_STORE, [effect]);
      window.VisualRegistry = {
        getPreset(id) { return id === 'effect-deleted-from-ui' ? { id, custom: true } : null; },
        getSnapshot() { return { presets: [] }; }
      };
      qa.setSettings([{ id: 'uncategorized', name: '未分类', builtin: true }], { enabled: false }, { samples: 3 });
      const target = await qa.makeArchive('注册表已移除目标备份', false);
      await qa.del(qa.EFFECTS_DB, qa.EFFECTS_STORE, 'effect-deleted-from-ui');
      // Real app refresh after deleting a custom effect removes it from VisualRegistry as well.
      window.VisualRegistry = {
        getPreset() { return null; },
        getSnapshot() { return { presets: [] }; }
      };

      const outcome = await qa.restoreWithProtection(target);
      const after = await qa.snapshot();
      return {
        restored: outcome.result.restored,
        dependencySummary: outcome.result.dependencySummary,
        effects: after.effects,
        journal: after.journal,
        stageDbs: after.stageDbs
      };
    });

    assert.equal(result.restored, true);
    assert.deepEqual(result.dependencySummary, { addedCount: 1, reusedCount: 0, remappedCount: 0 });
    assert.equal(result.effects.length, 1);
    assert.equal(result.effects[0].id, 'effect-deleted-from-ui');
    assert.equal(result.effects[0].template, '.deleted{}');
    assert.equal(result.journal, null);
    assert.deepEqual(result.stageDbs, []);
  });
});

test('QA-03 repairs a dangling dependency when the whole dependency database is absent', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const qa = window.__qa03;
      const effect = { id: 'effect-missing', name: '缺失特效', template: '.original{}', params: { intensity: 0.4 }, createdAt: 1 };
      await qa.seed(qa.PACK_DB, qa.PACK_STORE, [
        { id: 'pack-target', name: '目标包', effects: [{ id: 'effect-missing' }], backdrop: null, background: null, createdAt: 1, updatedAt: 1 }
      ], { indexes: [{ name: 'createdAt', keyPath: 'createdAt' }] });
      await qa.seed(qa.EFFECTS_DB, qa.EFFECTS_STORE, [effect]);
      window.VisualRegistry = {
        getPreset(id) { return (id === 'effect-missing' || String(id).startsWith('effect-restore-')) ? { id, custom: true } : null; },
        getSnapshot() { return { presets: [] }; }
      };
      qa.setSettings([{ id: 'uncategorized', name: '未分类', builtin: true }], { enabled: false }, { samples: 3 });
      const target = await qa.makeArchive('数据库缺失目标备份', false);
      await new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase(qa.EFFECTS_DB);
        request.onsuccess = request.onerror = request.onblocked = () => resolve();
      });

      const outcome = await qa.restoreWithProtection(target);
      const after = await qa.snapshot();
      return {
        restored: outcome.result.restored,
        dependencySummary: outcome.result.dependencySummary,
        effects: after.effects,
        journal: after.journal,
        stageDbs: after.stageDbs
      };
    });

    assert.equal(result.restored, true);
    assert.deepEqual(result.dependencySummary, { addedCount: 1, reusedCount: 0, remappedCount: 0 });
    assert.equal(result.effects.length, 1);
    assert.equal(result.effects[0].id, 'effect-missing');
    assert.equal(result.effects[0].template, '.original{}');
    assert.equal(result.journal, null);
    assert.deepEqual(result.stageDbs, []);
  });
});

test('QA-03 preserves legacy archive restore compatibility when live dependencies are resolvable', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const qa = window.__qa03;
      const effect = { id: 'effect-present', name: '存在特效', template: '.present{}', params: {}, createdAt: 1 };
      await qa.seed(qa.PACK_DB, qa.PACK_STORE, [
        { id: 'pack-legacy', name: '旧版归档包', effects: [{ id: 'effect-present' }], backdrop: null, background: null, createdAt: 1, updatedAt: 1 }
      ], { indexes: [{ name: 'createdAt', keyPath: 'createdAt' }] });
      await qa.seed(qa.EFFECTS_DB, qa.EFFECTS_STORE, [effect]);
      window.VisualRegistry = {
        getPreset(id) { return id === 'effect-present' ? { id, custom: true } : null; },
        getSnapshot() { return { presets: [] }; }
      };
      qa.setSettings([{ id: 'uncategorized', name: '未分类', builtin: true }], { enabled: true }, { samples: 1 });
      const legacy = await qa.makeLegacyArchive('旧版可恢复归档');
      await qa.put(qa.PACK_DB, qa.PACK_STORE, { id: 'pack-current', name: '当前独有包', effects: [], backdrop: null, background: null, createdAt: 2, updatedAt: 2 });

      const outcome = await qa.restoreWithProtection(legacy);
      const after = await qa.snapshot();
      return {
        restored: outcome.result.restored,
        dependencySummary: outcome.result.dependencySummary,
        packs: after.packs.map(item => item.id).sort(),
        journal: after.journal,
        stageDbs: after.stageDbs
      };
    });

    assert.equal(result.restored, true);
    assert.deepEqual(result.dependencySummary, { addedCount: 0, reusedCount: 0, remappedCount: 0 });
    assert.deepEqual(result.packs, ['pack-current', 'pack-legacy']);
    assert.equal(result.journal, null);
    assert.deepEqual(result.stageDbs, []);
  });
});

test('BD-RISK-176 protection backup using dependencyFallback completes final verification and keeps live data untouched', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const qa = window.__qa03;
      const danglingRecord = {
        id: 'fx-z-dangling', name: '悬空特效', template: '.dangling{}', params: { strength: 1 }, createdAt: 1
      };
      const danglingHash = await StylePackStreamingHash.hashRecord(danglingRecord);
      await qa.seed(qa.PACK_DB, qa.PACK_STORE, [{
        id: 'pack-fallback-ok', name: '保护点悬空包',
        effects: [{ id: 'fx-z-dangling' }], backdrop: null, background: null, createdAt: 1, updatedAt: 1
      }], { indexes: [{ name: 'createdAt', keyPath: 'createdAt' }] });
      qa.setSettings([{ id: 'uncategorized', name: '未分类', builtin: true }], { enabled: false }, { samples: 1 });
      window.VisualRegistry = {
        getPreset(id) { return id === 'fx-z-dangling' ? { id, custom: true } : null; },
        getSnapshot() { return { presets: [] }; }
      };
      const fallbackCalls = [];
      const dependencyFallback = {
        async resolve(reference, liveError) {
          fallbackCalls.push(reference.id);
          if (reference.type !== 'effect' || reference.id !== 'fx-z-dangling') throw liveError;
          return {
            kind: 'custom', formatVersion: 1, contentHash: danglingHash,
            record: JSON.parse(JSON.stringify(danglingRecord))
          };
        }
      };
      const parts = [];
      let wrote = false, closed = false, aborted = false;
      const sink = {
        async write(bytes) { wrote = true; parts.push(bytes.slice()); },
        async close() { closed = true; },
        async abort() { aborted = true; }
      };
      let error = '';
      let exported = null;
      try {
        exported = await LocalBackupCenterCore.exportStylePacksTo(sink, {
          storage: localStorage,
          description: '保护点悬空补齐最终复核',
          isProtection: true,
          dependencyFallback
        });
      } catch (failure) { error = failure.message; }
      const size = parts.reduce((sum, part) => sum + part.byteLength, 0);
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
      const verified = await BackdropPhase0ArchiveRestore.verify(
        new File([bytes], 'protection-fallback.dycbak', { type: 'application/octet-stream' })
      );
      const after = await qa.snapshot();
      return {
        error,
        written: exported && exported.written,
        verified: verified.valid,
        headerIntegrity: verified.headerIntegrity,
        isProtection: verified.header?.categoryBackup?.isProtection,
        dependencyCount: verified.header?.categoryBackup?.dependencies?.dependencyCount,
        fallbackCalls,
        wrote, closed, aborted,
        effects: after.effects.map(item => item.id),
        packCount: after.packs.length,
        journal: after.journal,
        stageDbs: after.stageDbs
      };
    });

    assert.equal(result.error, '');
    assert.equal(result.written, true);
    assert.equal(result.verified, true);
    assert.equal(result.headerIntegrity, 'sha256');
    assert.equal(result.isProtection, true);
    assert.equal(result.dependencyCount, 1);
    assert.equal(result.fallbackCalls.length >= 1, true);
    assert.equal(result.fallbackCalls.every(id => id === 'fx-z-dangling'), true);
    assert.equal(result.wrote, true);
    assert.equal(result.closed, true);
    assert.equal(result.aborted, false);
    assert.deepEqual(result.effects, []);
    assert.equal(result.packCount, 1);
    assert.equal(result.journal, null);
    assert.deepEqual(result.stageDbs, []);
  });
});

test('BD-RISK-176 protection backup aborts when a live-resolved dependency is modified during backup even with fallback present', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const qa = window.__qa03;
      const liveRecord = {
        id: 'fx-a-live', name: '实时特效', template: '.live{}', params: { strength: 1 }, createdAt: 1
      };
      const danglingRecord = {
        id: 'fx-z-dangling', name: '悬空特效', template: '.dangling{}', params: { strength: 1 }, createdAt: 1
      };
      const liveHash = await StylePackStreamingHash.hashRecord(liveRecord);
      const danglingHash = await StylePackStreamingHash.hashRecord(danglingRecord);
      await qa.seed(qa.PACK_DB, qa.PACK_STORE, [{
        id: 'pack-fallback-race', name: '保护点竞态包',
        effects: [{ id: 'fx-a-live' }, { id: 'fx-z-dangling' }], backdrop: null, background: null, createdAt: 1, updatedAt: 1
      }], { indexes: [{ name: 'createdAt', keyPath: 'createdAt' }] });
      await qa.seed(qa.EFFECTS_DB, qa.EFFECTS_STORE, [liveRecord]);
      qa.setSettings([{ id: 'uncategorized', name: '未分类', builtin: true }], { enabled: false }, { samples: 1 });
      window.VisualRegistry = {
        getPreset(id) { return (id === 'fx-a-live' || id === 'fx-z-dangling') ? { id, custom: true } : null; },
        getSnapshot() { return { presets: [] }; }
      };
      const fallbackRecords = { 'fx-a-live': liveRecord, 'fx-z-dangling': danglingRecord };
      const fallbackHashes = { 'fx-a-live': liveHash, 'fx-z-dangling': danglingHash };
      const fallbackCalls = [];
      const dependencyFallback = {
        async resolve(reference, liveError) {
          fallbackCalls.push(reference.id);
          if (reference.type !== 'effect' || !Object.prototype.hasOwnProperty.call(fallbackRecords, reference.id)) throw liveError;
          return {
            kind: 'custom', formatVersion: 1, contentHash: fallbackHashes[reference.id],
            record: JSON.parse(JSON.stringify(fallbackRecords[reference.id]))
          };
        }
      };
      const effectDb = await qa.openDb(qa.EFFECTS_DB, 1);
      let changed = false;
      let mutationDone = null;
      const sink = { async write() {}, async close() {}, async abort() {} };
      let wrote = false, closed = false, aborted = false;
      sink.write = async () => { wrote = true; };
      sink.close = async () => { closed = true; };
      sink.abort = async () => { aborted = true; };
      let error = '';
      try {
        await LocalBackupCenterCore.exportStylePacksTo(sink, {
          storage: localStorage,
          description: '保护点实时依赖修改竞态',
          isProtection: true,
          dependencyFallback,
          onProgress(progress) {
            if (!changed && progress.storeName === 'dependencies') {
              changed = true;
              mutationDone = new Promise((resolve, reject) => {
                const tx = effectDb.transaction('effects', 'readwrite');
                tx.objectStore('effects').put({
                  id: 'fx-a-live', name: '备份期间被修改', template: '.changed{}', params: { strength: 9 }, createdAt: 1
                });
                tx.oncomplete = resolve;
                tx.onerror = () => reject(tx.error);
                tx.onabort = () => reject(tx.error);
              });
            }
          }
        });
      } catch (failure) { error = failure.message; }
      if (mutationDone) { try { await mutationDone; } catch (_) {} }
      effectDb.close();
      const after = await qa.snapshot();
      return {
        error,
        changed,
        fallbackCalls,
        wrote, closed, aborted,
        currentTemplate: after.effects.find(item => item.id === 'fx-a-live')?.template || null,
        packCount: after.packs.length,
        journal: after.journal,
        stageDbs: after.stageDbs
      };
    });

    assert.match(result.error, /样式包依赖在备份期间发生变化/);
    assert.equal(result.changed, true);
    assert.equal(result.fallbackCalls.includes('fx-z-dangling'), true);
    assert.equal(result.fallbackCalls.includes('fx-a-live'), false);
    assert.equal(result.wrote, true);
    assert.equal(result.aborted, true);
    assert.equal(result.closed, false);
    assert.equal(result.currentTemplate, '.changed{}');
    assert.equal(result.packCount, 1);
    assert.equal(result.journal, null);
    assert.deepEqual(result.stageDbs, []);
  });
});

test('BD-RISK-176 protection backup aborts when a live-resolved dependency is deleted during backup and fallback cannot mask it', { timeout: 90000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const qa = window.__qa03;
      const liveRecord = {
        id: 'fx-a-live', name: '实时特效', template: '.live{}', params: { strength: 1 }, createdAt: 1
      };
      const danglingRecord = {
        id: 'fx-z-dangling', name: '悬空特效', template: '.dangling{}', params: { strength: 1 }, createdAt: 1
      };
      const liveHash = await StylePackStreamingHash.hashRecord(liveRecord);
      const danglingHash = await StylePackStreamingHash.hashRecord(danglingRecord);
      await qa.seed(qa.PACK_DB, qa.PACK_STORE, [{
        id: 'pack-fallback-delete-race', name: '保护点删除竞态包',
        effects: [{ id: 'fx-a-live' }, { id: 'fx-z-dangling' }], backdrop: null, background: null, createdAt: 1, updatedAt: 1
      }], { indexes: [{ name: 'createdAt', keyPath: 'createdAt' }] });
      await qa.seed(qa.EFFECTS_DB, qa.EFFECTS_STORE, [liveRecord]);
      qa.setSettings([{ id: 'uncategorized', name: '未分类', builtin: true }], { enabled: false }, { samples: 1 });
      window.VisualRegistry = {
        getPreset(id) { return (id === 'fx-a-live' || id === 'fx-z-dangling') ? { id, custom: true } : null; },
        getSnapshot() { return { presets: [] }; }
      };
      const fallbackRecords = { 'fx-a-live': liveRecord, 'fx-z-dangling': danglingRecord };
      const fallbackHashes = { 'fx-a-live': liveHash, 'fx-z-dangling': danglingHash };
      const fallbackCalls = [];
      const dependencyFallback = {
        async resolve(reference, liveError) {
          fallbackCalls.push(reference.id);
          if (reference.type !== 'effect' || !Object.prototype.hasOwnProperty.call(fallbackRecords, reference.id)) throw liveError;
          return {
            kind: 'custom', formatVersion: 1, contentHash: fallbackHashes[reference.id],
            record: JSON.parse(JSON.stringify(fallbackRecords[reference.id]))
          };
        }
      };
      const effectDb = await qa.openDb(qa.EFFECTS_DB, 1);
      let changed = false;
      let mutationDone = null;
      let wrote = false, closed = false, aborted = false;
      const sink = {
        async write() { wrote = true; },
        async close() { closed = true; },
        async abort() { aborted = true; }
      };
      let error = '';
      try {
        await LocalBackupCenterCore.exportStylePacksTo(sink, {
          storage: localStorage,
          description: '保护点实时依赖删除竞态',
          isProtection: true,
          dependencyFallback,
          onProgress(progress) {
            if (!changed && progress.storeName === 'dependencies') {
              changed = true;
              mutationDone = new Promise((resolve, reject) => {
                const tx = effectDb.transaction('effects', 'readwrite');
                tx.objectStore('effects').delete('fx-a-live');
                tx.oncomplete = resolve;
                tx.onerror = () => reject(tx.error);
                tx.onabort = () => reject(tx.error);
              });
            }
          }
        });
      } catch (failure) { error = failure.message; }
      if (mutationDone) { try { await mutationDone; } catch (_) {} }
      effectDb.close();
      const after = await qa.snapshot();
      return {
        error,
        changed,
        fallbackCalls,
        wrote, closed, aborted,
        liveEffects: after.effects.map(item => item.id),
        packCount: after.packs.length,
        journal: after.journal,
        stageDbs: after.stageDbs
      };
    });

    assert.match(result.error, /本地自定义依赖不存在：effect\/fx-a-live/);
    assert.equal(result.changed, true);
    assert.equal(result.fallbackCalls.includes('fx-z-dangling'), true);
    assert.equal(result.fallbackCalls.includes('fx-a-live'), false);
    assert.equal(result.wrote, true);
    assert.equal(result.aborted, true);
    assert.equal(result.closed, false);
    assert.deepEqual(result.liveEffects, []);
    assert.equal(result.packCount, 1);
    assert.equal(result.journal, null);
    assert.deepEqual(result.stageDbs, []);
  });
});

 
test('BD-RISK-178 journal recovery restores missing dependencies from the verified protection archive', { timeout: 120000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const qa = window.__qa03;
      const png = qa.makePng('#1565c0');
      const effect = { id: 'effect-journal-fallback', name: '中断前特效', template: '.journal-fallback{}', params: { strength: 1 }, createdAt: 1801 };
      const backdrop = { id: 18, name: '中断前图片底衬', dataUrl: png, isMask: false, createdAt: 1802 };
      const css = { id: 'bcs-journalfb01', format: 'douyin-custom-backdrop', version: 1, name: '中断前CSS底衬', css: 'background:#1565c0;', before: '', after: '', createdAt: 1803 };
      const asset = { id: 'bgImage-journal-fallback', type: 'bgImage', name: '中断前背景图', data: png, tags: ['bgImage'], source: 'user', colorable: false, createdAt: 1804 };
      await qa.seed(qa.PACK_DB, qa.PACK_STORE, [
        {
          id: 'pack-journal-fallback', name: '中断前原始包',
          effects: [{ id: effect.id }],
          backdrop: { type: 'custom', customId: backdrop.id, opacity: 1 },
          background: { type: 'image', customImageId: asset.id },
          createdAt: 1, updatedAt: 1
        },
        {
          id: 'pack-journal-css-fallback', name: '中断前CSS依赖包',
          effects: [], backdrop: { type: 'custom-css', customStyleId: css.id, opacity: 1 },
          background: null, createdAt: 2, updatedAt: 1
        }
      ], { indexes: [{ name: 'createdAt', keyPath: 'createdAt' }] });
      await qa.seed(qa.EFFECTS_DB, qa.EFFECTS_STORE, [effect]);
      await qa.seed(qa.BACKDROPS_DB, qa.BACKDROPS_STORE, [backdrop], { autoIncrement: true });
      await qa.seed(qa.STYLES_DB, qa.STYLES_STORE, [css]);
      await qa.seed(qa.ASSETS_DB, qa.ASSETS_STORE, [asset], {
        indexes: [
          { name: 'type', keyPath: 'type' },
          { name: 'tags', keyPath: 'tags', multiEntry: true },
          { name: 'source', keyPath: 'source' }
        ]
      });
      window.VisualRegistry = {
        getPreset(id) { return id === effect.id ? { id, custom: true } : null; },
        getSnapshot() { return { presets: [] }; }
      };
      qa.setSettings([{ id: 'uncategorized', name: '未分类', builtin: true }], { enabled: true }, { version: 1 });

      // Export a valid target while all dependencies exist, then simulate the
      // original live snapshot having dangling references before protection.
      const target = await qa.makeArchive('BD-RISK-178目标备份', false);
      await qa.del(qa.EFFECTS_DB, qa.EFFECTS_STORE, effect.id);
      await qa.del(qa.BACKDROPS_DB, qa.BACKDROPS_STORE, backdrop.id);
      await qa.del(qa.STYLES_DB, qa.STYLES_STORE, css.id);
      await qa.del(qa.ASSETS_DB, qa.ASSETS_STORE, asset.id);

      let protection = null;
      let interruptedMessage = '';
      try {
        await qa.restoreWithProtection(target, {
          afterProtection: async archive => {
            protection = archive;
            throw new Error('synthetic interruption after protection archive creation');
          }
        });
      } catch (error) { interruptedMessage = error.message || String(error); }
      if (!protection) throw new Error('the protection archive with dependency fallback was not captured');
      const protectionCheck = await BackdropPhase0ArchiveRestore.verify(protection.file);
      // A user edit after the interruption occupies the old CSS dependency ID.
      // Recovery must preserve it and remap the protection pack to a new ID.
      const conflictingCss = { ...css, css: 'background:#f44336;' };
      await qa.put(qa.STYLES_DB, qa.STYLES_STORE, conflictingCss);
      const beforeRecovery = await qa.snapshot();
      localStorage.setItem(qa.JOURNAL_KEY, JSON.stringify({
        version: 1,
        category: 'style_packs',
        operationId: 'synthetic-bd-risk-178-journal',
        phase: 'applying',
        targetBackupId: target.backupId,
        targetFileName: target.fileName,
        protectionBackupId: protection.backupId,
        protectionFileName: protection.fileName,
        protectionDescription: protection.description,
        stageDatabaseNames: [],
        dependencyWrites: [],
        startedAt: new Date().toISOString()
      }));

      let journalPhaseAtCleanup = null;
      const originalDeleteDatabase = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.deleteDatabase = function (name) {
        if (BackdropPhase0Quarantine.isManagedName(name) && journalPhaseAtCleanup === null) {
          const raw = localStorage.getItem(qa.JOURNAL_KEY);
          journalPhaseAtCleanup = raw ? JSON.parse(raw).phase : null;
        }
        return originalDeleteDatabase.call(this, name);
      };
      const recoveryStorage = {
        getItem: key => localStorage.getItem(key),
        setItem: (key, value) => localStorage.setItem(key, value),
        removeItem(key) {
          if (key === qa.JOURNAL_KEY) throw new Error('synthetic terminal journal removal failure');
          localStorage.removeItem(key);
        }
      };
      let recovered;
      try {
        recovered = await LocalBackupCenterStylePacksRestore.restoreStylePacksFrom(protection.file, {
          storage: recoveryStorage,
          expectedBackupId: protection.backupId,
          expectedDescription: protection.description,
          expectedFileName: protection.fileName,
          isJournalRecovery: true
        });
      } finally {
        IDBFactory.prototype.deleteDatabase = originalDeleteDatabase;
      }
      const after = await qa.snapshot();
      const terminalJournal = JSON.parse(localStorage.getItem(qa.JOURNAL_KEY) || 'null');
      const pack = after.packs.find(item => item.id === 'pack-journal-fallback');
      const cssPack = after.packs.find(item => item.id === 'pack-journal-css-fallback');
      return {
        interruptedMessage,
        protectionValid: protectionCheck.valid,
        protectionDependencyCount: protectionCheck.header?.categoryBackup?.dependencies?.dependencyCount,
        missingBefore: beforeRecovery.effects.length === 0 && beforeRecovery.backdrops.length === 0 &&
          beforeRecovery.styles.length === 1 && beforeRecovery.styles[0].id === css.id &&
          beforeRecovery.styles[0].css === conflictingCss.css && beforeRecovery.assets.length === 0,
        recovered: recovered.recovery === true,
        effectRestored: after.effects.some(item => item.id === effect.id && item.template === effect.template),
        backdropRestored: after.backdrops.some(item => item.id === backdrop.id && item.name === backdrop.name),
        cssConflictPreserved: after.styles.some(item => item.id === css.id && item.css === conflictingCss.css),
        cssRemapped: Boolean(cssPack && cssPack.backdrop.customStyleId !== css.id),
        cssRestored: Boolean(cssPack && after.styles.some(item =>
          String(item.id) === String(cssPack.backdrop.customStyleId) && item.css === css.css)),
        assetRestored: after.assets.some(item => item.id === asset.id && item.data === asset.data),
        packReferencesRestored: Boolean(pack && pack.effects[0].id === effect.id &&
          pack.backdrop.customId === backdrop.id && pack.background.customImageId === asset.id &&
          cssPack && cssPack.backdrop.customStyleId !== css.id),
        journalPhase: terminalJournal && terminalJournal.phase,
        journalPhaseAtCleanup,
        journalWarning: recovered.journalWarning,
        stageDbs: after.stageDbs
      };
    });
    assert.match(result.interruptedMessage, /synthetic interruption after protection archive creation/);
    assert.equal(result.protectionValid, true);
    assert.equal(result.protectionDependencyCount, 4);
    assert.equal(result.missingBefore, true);
    assert.equal(result.recovered, true);
    assert.equal(result.effectRestored, true);
    assert.equal(result.backdropRestored, true);
    assert.equal(result.cssConflictPreserved, true);
    assert.equal(result.cssRemapped, true);
    assert.equal(result.cssRestored, true);
    assert.equal(result.assetRestored, true);
    assert.equal(result.packReferencesRestored, true);
    assert.equal(result.journalPhase, 'completed', 'terminal marker must remain if journal removal fails');
    assert.equal(result.journalPhaseAtCleanup, 'completed', 'terminal marker must be durable before stage cleanup begins');
    assert.match(result.journalWarning, /synthetic terminal journal removal failure/);
    assert.deepEqual(result.stageDbs, []);
  });
});
