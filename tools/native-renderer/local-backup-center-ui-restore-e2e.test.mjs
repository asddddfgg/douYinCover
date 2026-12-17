import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const MODULE_SCRIPTS = [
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
  'local-backup-center-effects-restore.js',
  'local-backup-center-backdrops-restore.js',
  'local-backup-center-style-packs-restore.js'
];

const HARNESS = String.raw`
(() => {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const openDb = (name, storeName, opts = {}) => new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(storeName)) {
        const store = db.createObjectStore(storeName, { keyPath: opts.keyPath || 'id', autoIncrement: !!opts.autoIncrement });
        if (opts.index) store.createIndex(opts.index, opts.index, { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const putRows = async (name, storeName, rows, opts = {}, clearFirst = false) => {
    const db = await openDb(name, storeName, opts);
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        if (clearFirst) store.clear();
        for (const row of rows) store.put(row);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
      });
    } finally { db.close(); }
  };
  const readAll = async (name, storeName) => {
    const db = await openDb(name, storeName);
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const request = tx.objectStore(storeName).getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    } finally { db.close(); }
  };
  const readKey = async (name, storeName, key) => {
    const db = await openDb(name, storeName);
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const request = tx.objectStore(storeName).get(key);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    } finally { db.close(); }
  };
  const listDbs = async () => (await indexedDB.databases()).map(item => item.name);
  class FakeWritable {
    constructor(dir, name) { this.dir = dir; this.name = name; this.chunks = []; this.closed = false; }
    async write(chunk) {
      if (this.closed) throw new Error('writable already closed');
      if (typeof chunk === 'string') this.chunks.push(enc.encode(chunk));
      else if (chunk instanceof Uint8Array) this.chunks.push(chunk.slice());
      else if (chunk instanceof ArrayBuffer) this.chunks.push(new Uint8Array(chunk.slice(0)));
      else if (ArrayBuffer.isView(chunk)) this.chunks.push(new Uint8Array(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength)));
      else throw new Error('unsupported writable chunk');
    }
    async close() {
      this.closed = true;
      const total = this.chunks.reduce((sum, part) => sum + part.byteLength, 0);
      const bytes = new Uint8Array(total);
      let at = 0;
      for (const part of this.chunks) { bytes.set(part, at); at += part.byteLength; }
      this.dir._files.set(this.name, bytes);
      this.dir._closedWrites.push(this.name);
    }
    async abort() { this.closed = true; this.chunks = []; }
  }
  class FakeFileHandle {
    constructor(dir, name) { this.kind = 'file'; this.dir = dir; this.name = name; }
    async getFile() {
      const bytes = this.dir._files.get(this.name);
      if (bytes === undefined) throw new DOMException('file not found', 'NotFoundError');
      return new File([bytes], this.name, { type: 'application/octet-stream' });
    }
    async createWritable() { return new FakeWritable(this.dir, this.name); }
  }
  class FakeDirectoryHandle {
    constructor(name, files) {
      this.kind = 'directory';
      this.name = name;
      this._files = new Map(Object.entries(files || {}).map(([key, value]) => [key, value instanceof Uint8Array ? value.slice() : enc.encode(value)]));
      this._closedWrites = [];
      this._permission = 'granted';
      this._removeCalls = [];
      this._entriesCalls = 0;
      this._failEntriesOnce = false;
    }
    async requestPermission() { return this._permission; }
    async *entries() {
      this._entriesCalls++;
      if (this._failEntriesOnce) {
        this._failEntriesOnce = false;
        throw new Error('synthetic history scan failure');
      }
      for (const name of Array.from(this._files.keys()).sort()) yield [name, new FakeFileHandle(this, name)];
    }
    async getFileHandle(name, options = {}) {
      if (!this._files.has(name)) {
        if (!options.create) throw new DOMException('file not found', 'NotFoundError');
        this._files.set(name, new Uint8Array(0));
      }
      return new FakeFileHandle(this, name);
    }
    async removeEntry(name) {
      this._removeCalls.push(name);
      if (!this._files.delete(name)) throw new DOMException('file not found', 'NotFoundError');
    }
  }
  const makeArchive = async (description, packs, categories, evolve, policy, isProtection = false) => {
    await putRows('douyin_style_packs_db', 'packs', packs, { keyPath: 'id', index: 'createdAt' }, true);
    localStorage.setItem('douyin_style_pack_categories_v1', JSON.stringify(categories));
    localStorage.setItem('douyin_style_pack_evolve_settings_v1', JSON.stringify(evolve));
    localStorage.setItem('douyin_style_pack_policy_baseline_v1', JSON.stringify(policy));
    const parts = [];
    const sink = { async write(bytes) { parts.push(bytes.slice()); }, async close() {}, async abort() {} };
    const written = await LocalBackupCenterCore.exportStylePacksTo(sink, { storage: localStorage, description, isProtection });
    const size = parts.reduce((sum, part) => sum + part.byteLength, 0);
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const part of parts) { bytes.set(part, at); at += part.byteLength; }
    const fileName = '20261217-100000-style-packs-' + (isProtection ? 'protection' : 'target') + '.dycbak';
    const file = new File([bytes], fileName, { type: 'application/octet-stream' });
    const verified = await BackdropPhase0ArchiveRestore.verify(file);
    return { bytes, fileName, written, verified };
  };
  const archiveMeta = (archive, isProtection = false) => ({
    version: 1,
    category: 'style_packs',
    backupId: archive.written.backupId,
    createdAt: archive.written.createdAt,
    description: archive.written.description,
    fileName: archive.fileName,
    byteLength: archive.bytes.byteLength,
    recordCount: archive.verified.recordCount,
    chunkCount: archive.verified.chunkCount,
    verified: true,
    verifiedAt: new Date().toISOString(),
    isProtection
  });
  const seedDirWithArchive = (dir, archive, meta) => {
    dir._files.set(archive.fileName, archive.bytes.slice());
    dir._files.set(archive.fileName + '.meta.json', enc.encode(JSON.stringify(meta)));
  };
  const snapshotDirToIdb = async dir => {
    const rows = Array.from(dir._files.entries()).map(([name, bytes]) => ({ name, bytes: bytes.slice() }));
    await putRows('__lb_test_fs__', 'files', rows, { keyPath: 'name' }, true);
  };
  const restoreDirFromIdb = async (name) => {
    const rows = await readAll('__lb_test_fs__', 'files');
    const files = {};
    for (const row of rows) files[row.name] = row.bytes;
    return new FakeDirectoryHandle(name, files);
  };
  const readDirMeta = dir => {
    const names = Array.from(dir._files.keys()).sort();
    const metas = names.filter(name => name.endsWith('.meta.json')).map(name => JSON.parse(dec.decode(dir._files.get(name))));
    return { names, metas };
  };
  const makeCategoryArchive = async (category, description, isProtection = false) => {
    const parts = [];
    const sink = { async write(bytes) { parts.push(bytes.slice()); }, async close() {}, async abort() {} };
    const exporter = category === 'effects'
      ? LocalBackupCenterCore.exportEffectsTo
      : LocalBackupCenterCore.exportBackdropsTo;
    const written = await exporter(sink, { storage: localStorage, description, isProtection });
    const size = parts.reduce((sum, part) => sum + part.byteLength, 0);
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const part of parts) { bytes.set(part, at); at += part.byteLength; }
    const fileName = '20261217-100000-' + (category === 'effects' ? 'effects' : 'backdrops') + '-' +
      (isProtection ? 'protection' : 'target') + '.dycbak';
    const file = new File([bytes], fileName, { type: 'application/octet-stream' });
    const verified = await BackdropPhase0ArchiveRestore.verify(file);
    return { bytes, fileName, written, verified };
  };
  const categoryMeta = (category, archive, isProtection = false) => ({
    version: 1,
    category,
    backupId: archive.written.backupId,
    createdAt: archive.written.createdAt,
    description: archive.written.description,
    fileName: archive.fileName,
    byteLength: archive.bytes.byteLength,
    recordCount: archive.verified.recordCount,
    chunkCount: archive.verified.chunkCount,
    verified: true,
    verifiedAt: new Date().toISOString(),
    isProtection
  });
  const seedAssets = async rows => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('douyin_assets_db', 1);
      request.onupgradeneeded = () => {
        const d = request.result;
        if (!d.objectStoreNames.contains('assets')) {
          const s = d.createObjectStore('assets', { keyPath: 'id' });
          s.createIndex('type', 'type', { unique: false });
          s.createIndex('tags', 'tags', { unique: false, multiEntry: true });
          s.createIndex('source', 'source', { unique: false });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('assets', 'readwrite');
        for (const row of rows) tx.objectStore('assets').put(row);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally { db.close(); }
  };
  window.__lb = {
    enc, dec, openDb, putRows, readAll, readKey, listDbs, FakeDirectoryHandle,
    makeArchive, archiveMeta, seedDirWithArchive, snapshotDirToIdb, restoreDirFromIdb, readDirMeta,
    makeCategoryArchive, categoryMeta, seedAssets
  };
})();
`;

async function withRestorePage(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-restore-e2e-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>backup center restore e2e</title>');
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    await page.goto(pathToFileURL(html).href);
    await loadModules(page);
    await page.addScriptTag({ content: HARNESS });
    await run(page, root);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function loadModules(page, { includeUi = false } = {}) {
  for (const file of MODULE_SCRIPTS) {
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/' + file) });
  }
  if (includeUi) await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/local-backup-center-ui.js') });
}

const TARGET_PACKS = [
  { id: 'pack-1', version: 1, name: '目标版本风格包', categoryId: 'cat-old', style: { color: '#123456' }, effects: [], backdrop: null, background: null, createdAt: 100, updatedAt: 100 },
  { id: 'pack-3', version: 1, name: '目标新增风格包', categoryId: 'cat-old', style: { color: '#654321' }, effects: [], backdrop: null, background: null, createdAt: 101, updatedAt: 101 }
];
const TARGET_CATEGORIES = [{ id: 'uncategorized', name: '未分类', builtin: true }, { id: 'cat-old', name: '备份分类', builtin: false }];
const TARGET_EVOLVE = { enabled: true, minImpressions: 20, minTryons: 8 };
const TARGET_POLICY = { samples: 20, applyRate: 0.5, undoRate: 0.2, skipRate: 0.3, updatedAt: 100 };
const CURRENT_PACKS = [
  { id: 'pack-1', version: 1, name: '当前修改风格包', categoryId: 'cat-current', style: { color: '#ff0000' }, effects: [], backdrop: null, background: null, createdAt: 100, updatedAt: 200 },
  { id: 'pack-2', version: 1, name: '当前独有风格包', categoryId: 'cat-current', style: { color: '#00ff00' }, effects: [], backdrop: null, background: null, createdAt: 201, updatedAt: 201 }
];
const CURRENT_CATEGORIES = [{ id: 'uncategorized', name: '未分类', builtin: true }, { id: 'cat-current', name: '当前分类', builtin: false }];
const CURRENT_EVOLVE = { enabled: false, minImpressions: 99 };
const CURRENT_POLICY = { samples: 99, applyRate: 0.1 };

async function seedSyntheticState(page) {
  await page.evaluate(async ({ targetPacks, targetCategories, targetEvolve, targetPolicy, currentPacks, currentCategories, currentEvolve, currentPolicy }) => {
    const H = window.__lb;
    const target = await H.makeArchive('目标样式包版本', targetPacks, targetCategories, targetEvolve, targetPolicy, false);
    const meta = H.archiveMeta(target, false);
    await H.putRows('douyin_style_packs_db', 'packs', currentPacks, { keyPath: 'id', index: 'createdAt' }, true);
    localStorage.setItem('douyin_style_pack_categories_v1', JSON.stringify(currentCategories));
    localStorage.setItem('douyin_style_pack_evolve_settings_v1', JSON.stringify(currentEvolve));
    localStorage.setItem('douyin_style_pack_policy_baseline_v1', JSON.stringify(currentPolicy));
    localStorage.setItem('douyin_autosave_project_id', 'UNRELATED_SETTING_SENTINEL');
    await H.putRows('douyin_effects_db', 'effects', [{ id: 'effect-sentinel', name: 'EFFECT_UNTOUCHED' }]);
    await H.putRows('douyin_backdrops_db', 'backdrops', [{ id: 9, name: 'BACKDROP_UNTOUCHED' }]);
    await H.putRows('douyin_cover_projects_db', 'projects', [{ id: 'project-sentinel', title: 'PROJECT_UNTOUCHED', layers: [{ packId: 'pack-1' }] }]);
    window.__dir = new H.FakeDirectoryHandle('Synthetic backup folder', {});
    H.seedDirWithArchive(window.__dir, target, meta);
    window.showDirectoryPicker = async () => window.__dir;
    window.__confirmMessages = [];
    window.confirm = message => { window.__confirmMessages.push(message); return true; };
  }, {
    targetPacks: TARGET_PACKS, targetCategories: TARGET_CATEGORIES, targetEvolve: TARGET_EVOLVE, targetPolicy: TARGET_POLICY,
    currentPacks: CURRENT_PACKS, currentCategories: CURRENT_CATEGORIES, currentEvolve: CURRENT_EVOLVE, currentPolicy: CURRENT_POLICY
  });
}

async function openPanelAndChooseFolder(page) {
  await page.getByRole('button', { name: '本地备份中心' }).click();
  const panel = page.getByRole('dialog', { name: '本地备份中心' });
  await panel.getByRole('button', { name: '选择备份文件夹' }).click();
  await panel.getByText('目标样式包版本').waitFor();
  await panel.getByRole('button', { name: '样式包' }).click();
  return panel;
}

async function waitForRestoreStatus(page, pattern) {
  try {
    await page.waitForFunction(text => {
      const node = document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]');
      return Boolean(node) && new RegExp(text).test(node.textContent);
    }, pattern, { timeout: 20000 });
  } catch (error) {
    const status = await page.evaluate(() => document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]')?.textContent || '(no status)');
    throw new Error('restore status wait failed for ' + pattern + '; actual status: ' + status);
  }
}

async function collectState(page) {
  return await page.evaluate(async () => {
    const H = window.__lb;
    const dir = window.__dir;
    const packs = await H.readAll('douyin_style_packs_db', 'packs');
    const { names, metas } = H.readDirMeta(dir);
    let protectionVerify = null;
    const protectionMeta = metas.find(item => item.isProtection);
    if (protectionMeta) {
      const handle = await dir.getFileHandle(protectionMeta.fileName);
      const file = await handle.getFile();
      const verified = await BackdropPhase0ArchiveRestore.verify(file);
      protectionVerify = {
        valid: verified.valid,
        headerIntegrity: verified.headerIntegrity,
        formatVersion: verified.header?.formatVersion,
        category: verified.header?.categoryBackup?.category,
        isProtection: verified.header?.categoryBackup?.isProtection,
        backupIdMatches: verified.header?.categoryBackup?.backupId === protectionMeta.backupId,
        recordCount: verified.recordCount
      };
    }
    const project = await H.readKey('douyin_cover_projects_db', 'projects', 'project-sentinel');
    return {
      status: document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]').textContent,
      confirmMessages: window.__confirmMessages,
      packs: packs.map(row => ({ id: row.id, name: row.name, color: row.style?.color, categoryId: row.categoryId })).sort((a, b) => a.id.localeCompare(b.id)),
      categories: JSON.parse(localStorage.getItem('douyin_style_pack_categories_v1')),
      evolve: JSON.parse(localStorage.getItem('douyin_style_pack_evolve_settings_v1')),
      policy: JSON.parse(localStorage.getItem('douyin_style_pack_policy_baseline_v1')),
      unrelated: localStorage.getItem('douyin_autosave_project_id'),
      journal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1'),
      stageDbs: (await indexedDB.databases()).map(item => item.name).filter(name => name.startsWith('__phase0_restore__')),
      effectSentinel: (await H.readKey('douyin_effects_db', 'effects', 'effect-sentinel'))?.name,
      backdropSentinel: (await H.readKey('douyin_backdrops_db', 'backdrops', 9))?.name,
      projectSentinel: project?.title,
      projectLayers: project?.layers,
      fileNames: names,
      metas,
      protectionVerify,
      removeCalls: dir._removeCalls.slice()
    };
  });
}

test('style-pack restore succeeds through real UI clicks and verifies data, references, protection point and untouched categories', { timeout: 60000 }, async () => {
  await withRestorePage(async page => {
    await seedSyntheticState(page);
    await loadModules(page, { includeUi: true });
    const panel = await openPanelAndChooseFolder(page);
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).count(), 1);
    await panel.getByRole('button', { name: '恢复', exact: true }).dblclick();
    await waitForRestoreStatus(page, '样式包恢复成功');
    const state = await collectState(page);

    assert.match(state.status, /样式包恢复成功/);
    assert.match(state.status, /恢复风格包：2款/);
    assert.match(state.status, /当前独有风格包：1款保留/);
    assert.match(state.status, /依赖资源：新增 0 项，复用 0 项，引用ID调整 0 项/);
    assert.match(state.status, /现有资源未被覆盖，当前独有资源保留，作品数据未改动/);
    assert.match(state.status, /恢复前保护点：\d{8}-\d{6}-style-packs-[0-9a-f-]+\.dycbak/);
    assert.equal(state.confirmMessages.length, 1, '双击恢复只能确认一次');
    assert.equal(state.confirmMessages[0].includes('确定恢复这份样式包备份吗'), true);

    assert.deepEqual(state.packs, [
      { id: 'pack-1', name: '目标版本风格包', color: '#123456', categoryId: 'cat-old' },
      { id: 'pack-2', name: '当前独有风格包', color: '#00ff00', categoryId: 'cat-current' },
      { id: 'pack-3', name: '目标新增风格包', color: '#654321', categoryId: 'cat-old' }
    ]);
    assert.deepEqual(state.categories.map(item => item.id), ['uncategorized', 'cat-old', 'cat-current']);
    assert.deepEqual(state.evolve, TARGET_EVOLVE);
    assert.deepEqual(state.policy, TARGET_POLICY);
    assert.equal(state.unrelated, 'UNRELATED_SETTING_SENTINEL');
    assert.equal(state.effectSentinel, 'EFFECT_UNTOUCHED');
    assert.equal(state.backdropSentinel, 'BACKDROP_UNTOUCHED');
    assert.equal(state.projectSentinel, 'PROJECT_UNTOUCHED');
    assert.deepEqual(state.projectLayers, [{ packId: 'pack-1' }]);
    assert.equal(state.journal, null);
    assert.deepEqual(state.stageDbs, []);

    const protections = state.metas.filter(item => item.isProtection);
    assert.equal(protections.length, 1, '双击恢复只生成一个保护点');
    assert.equal(protections[0].category, 'style_packs');
    assert.equal(protections[0].description, '恢复前保护点 · 样式包');
    assert.equal(protections[0].verified, true);
    assert.equal(state.protectionVerify.valid, true);
    assert.equal(state.protectionVerify.headerIntegrity, 'sha256');
    assert.equal(state.protectionVerify.formatVersion, 3);
    assert.equal(state.protectionVerify.category, 'style_packs');
    assert.equal(state.protectionVerify.isProtection, true);
    assert.equal(state.protectionVerify.backupIdMatches, true);
    assert.equal(state.protectionVerify.recordCount, protections[0].recordCount);

    const protectionName = protections[0].fileName;
    assert.ok(state.fileNames.includes(protectionName));
    assert.ok(state.fileNames.includes(protectionName + '.meta.json'));
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).count(), 1);
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).isDisabled(), false);
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).count(), 1);
    assert.equal(await panel.getByRole('button', { name: '立即备份样式包' }).isDisabled(), false);
    assert.equal(await panel.getByRole('status').isVisible(), true);
  });
});

test('style-pack restore failure rolls back to pre-restore data, clears journal and allows retry', { timeout: 90000 }, async () => {
  await withRestorePage(async page => {
    await seedSyntheticState(page);
    await loadModules(page, { includeUi: true });
    const panel = await openPanelAndChooseFolder(page);
    await page.evaluate(() => {
      window.__failPolicyOnce = false;
      const originalSetItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (window.__failPolicyOnce && key === 'douyin_style_pack_policy_baseline_v1') {
          window.__failPolicyOnce = false;
          throw new Error('synthetic policy baseline quota failure');
        }
        return originalSetItem.call(this, key, value);
      };
    });
    await page.evaluate(() => { window.__failPolicyOnce = true; });
    await panel.getByRole('button', { name: '恢复', exact: true }).click();
    await waitForRestoreStatus(page, '样式包恢复未完成');
    const failed = await collectState(page);

    assert.match(failed.status, /样式包恢复未完成：样式包恢复失败，已恢复样式包和设置的保护版本/);
    assert.match(failed.status, /原因：synthetic policy baseline quota failure/);
    assert.equal(/样式包恢复成功/.test(failed.status), false);
    assert.deepEqual(failed.packs, CURRENT_PACKS.map(row => ({ id: row.id, name: row.name, color: row.style.color, categoryId: row.categoryId })).sort((a, b) => a.id.localeCompare(b.id)));
    assert.deepEqual(failed.categories, CURRENT_CATEGORIES);
    assert.deepEqual(failed.evolve, CURRENT_EVOLVE);
    assert.deepEqual(failed.policy, CURRENT_POLICY);
    assert.equal(failed.unrelated, 'UNRELATED_SETTING_SENTINEL');
    assert.equal(failed.effectSentinel, 'EFFECT_UNTOUCHED');
    assert.equal(failed.backdropSentinel, 'BACKDROP_UNTOUCHED');
    assert.equal(failed.projectSentinel, 'PROJECT_UNTOUCHED');
    assert.deepEqual(failed.projectLayers, [{ packId: 'pack-1' }]);
    assert.equal(failed.journal, null);
    assert.deepEqual(failed.stageDbs, []);

    const failedProtections = failed.metas.filter(item => item.isProtection);
    assert.equal(failedProtections.length, 1);
    assert.equal(failed.protectionVerify.valid, true);
    assert.equal(failed.protectionVerify.isProtection, true);
    // QA-02: the failure path must refresh the history list automatically; no manual refresh click here.
    await panel.getByText('样式包恢复保护点', { exact: false }).first().waitFor();
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).count(), 1, '失败回滚后保护点必须自动出现且只出现一次');
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).isDisabled(), false);
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).count(), 1);
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).isDisabled(), false);
    assert.equal(await panel.getByRole('button', { name: '立即备份样式包' }).isDisabled(), false);
    assert.deepEqual(await panel.getByRole('button', { name: '删除备份' }).evaluateAll(nodes => nodes.map(node => node.disabled)), [false, false]);
    assert.equal(await panel.getByRole('status').isVisible(), true);

    await panel.getByRole('button', { name: '恢复', exact: true }).click();
    await waitForRestoreStatus(page, '样式包恢复成功');
    const retried = await collectState(page);
    assert.match(retried.status, /样式包恢复成功/);
    assert.deepEqual(retried.packs, [
      { id: 'pack-1', name: '目标版本风格包', color: '#123456', categoryId: 'cat-old' },
      { id: 'pack-2', name: '当前独有风格包', color: '#00ff00', categoryId: 'cat-current' },
      { id: 'pack-3', name: '目标新增风格包', color: '#654321', categoryId: 'cat-old' }
    ]);
    assert.deepEqual(retried.categories.map(item => item.id), ['uncategorized', 'cat-old', 'cat-current']);
    assert.deepEqual(retried.evolve, TARGET_EVOLVE);
    assert.deepEqual(retried.policy, TARGET_POLICY);
    assert.equal(retried.journal, null);
    assert.deepEqual(retried.stageDbs, []);
    assert.equal(retried.metas.filter(item => item.isProtection).length, 2, '失败尝试的保护点与重试的保护点都保留');
    assert.equal(retried.confirmMessages.length, 2);
  });
});

test('folder and restore permission denial keeps data unchanged, reports the error and allows retry after re-granting', { timeout: 90000 }, async () => {
  await withRestorePage(async page => {
    await seedSyntheticState(page);
    await loadModules(page, { includeUi: true });
    await page.getByRole('button', { name: '本地备份中心' }).click();
    const panel = page.getByRole('dialog', { name: '本地备份中心' });
    await page.evaluate(() => { window.__dir._permission = 'denied'; });
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await page.waitForFunction(() => /选择文件夹失败/.test(document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]').textContent));
    const deniedFolder = await page.evaluate(async () => {
      const H = window.__lb;
      const dir = window.__dir;
      const prefs = await H.openDb('douyin_local_backup_center_prefs_db', 'prefs');
      const record = await new Promise((resolve, reject) => {
        const tx = prefs.transaction('prefs', 'readonly');
        const request = tx.objectStore('prefs').get('backupDirectory');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      prefs.close();
      return {
        status: document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]').textContent,
        folderLine: document.querySelector('[role="dialog"][aria-label="本地备份中心"]').innerText.includes('尚未选择本机备份文件夹'),
        record: record === undefined ? null : record,
        files: H.readDirMeta(dir).names,
        closedWrites: dir._closedWrites.slice(),
        backupDisabled: Array.from(document.querySelectorAll('[role="dialog"][aria-label="本地备份中心"] button')).find(button => /^立即备份/.test(button.textContent)).disabled,
        historyButtons: Array.from(document.querySelectorAll('[role="dialog"][aria-label="本地备份中心"] button')).filter(button => ['恢复', '删除备份'].includes(button.textContent)).length,
        journal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1')
      };
    });
    assert.match(deniedFolder.status, /选择文件夹失败：没有获得文件夹读写权限/);
    assert.equal(deniedFolder.folderLine, true);
    assert.equal(deniedFolder.record, null);
    assert.equal(deniedFolder.files.length, 2);
    assert.deepEqual(deniedFolder.closedWrites, []);
    assert.equal(deniedFolder.backupDisabled, true);
    assert.equal(deniedFolder.historyButtons, 0);
    assert.equal(deniedFolder.journal, null);

    await page.evaluate(() => { window.__dir._permission = 'granted'; });
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await panel.getByText('目标样式包版本').waitFor();
    await panel.getByRole('button', { name: '样式包' }).click();
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).count(), 1);
    const entriesBeforeDeniedRestore = await page.evaluate(() => window.__dir._entriesCalls);

    await page.evaluate(() => { window.__dir._permission = 'denied'; });
    await panel.getByRole('button', { name: '恢复', exact: true }).click();
    await waitForRestoreStatus(page, '样式包恢复未完成');
    const deniedRestore = await collectState(page);
    assert.match(deniedRestore.status, /样式包恢复未完成：没有获得备份文件夹读写权限/);
    assert.equal(/历史列表自动刷新失败/.test(deniedRestore.status), false, '权限拒绝时不得追加历史刷新失败提示');
    assert.equal(await page.evaluate(() => window.__dir._entriesCalls), entriesBeforeDeniedRestore, '权限拒绝时不得触发自动历史刷新');
    assert.equal(deniedRestore.confirmMessages.length, 1);
    assert.deepEqual(deniedRestore.packs, CURRENT_PACKS.map(row => ({ id: row.id, name: row.name, color: row.style.color, categoryId: row.categoryId })).sort((a, b) => a.id.localeCompare(b.id)));
    assert.deepEqual(deniedRestore.categories, CURRENT_CATEGORIES);
    assert.deepEqual(deniedRestore.evolve, CURRENT_EVOLVE);
    assert.deepEqual(deniedRestore.policy, CURRENT_POLICY);
    assert.equal(deniedRestore.unrelated, 'UNRELATED_SETTING_SENTINEL');
    assert.equal(deniedRestore.effectSentinel, 'EFFECT_UNTOUCHED');
    assert.equal(deniedRestore.backdropSentinel, 'BACKDROP_UNTOUCHED');
    assert.equal(deniedRestore.projectSentinel, 'PROJECT_UNTOUCHED');
    assert.equal(deniedRestore.journal, null);
    assert.deepEqual(deniedRestore.stageDbs, []);
    assert.equal(deniedRestore.metas.filter(item => item.isProtection).length, 0);
    assert.equal(deniedRestore.fileNames.length, 2);
    assert.deepEqual(deniedRestore.removeCalls, []);
    assert.equal(await panel.getByRole('button', { name: '立即备份样式包' }).isDisabled(), false);

    await page.evaluate(() => { window.__dir._permission = 'granted'; });
    await panel.getByRole('button', { name: '恢复', exact: true }).click();
    await waitForRestoreStatus(page, '样式包恢复成功');
    const retried = await collectState(page);
    assert.match(retried.status, /样式包恢复成功/);
    assert.deepEqual(retried.packs, [
      { id: 'pack-1', name: '目标版本风格包', color: '#123456', categoryId: 'cat-old' },
      { id: 'pack-2', name: '当前独有风格包', color: '#00ff00', categoryId: 'cat-current' },
      { id: 'pack-3', name: '目标新增风格包', color: '#654321', categoryId: 'cat-old' }
    ]);
    assert.deepEqual(retried.categories.map(item => item.id), ['uncategorized', 'cat-old', 'cat-current']);
    assert.equal(retried.journal, null);
    assert.deepEqual(retried.stageDbs, []);
    assert.equal(retried.metas.filter(item => item.isProtection).length, 1);
    assert.equal(retried.protectionVerify.valid, true);
  });
});

test('restore in progress locks conflicting controls and ignores repeated restore and delete clicks', { timeout: 60000 }, async () => {
  await withRestorePage(async page => {
    await seedSyntheticState(page);
    await loadModules(page, { includeUi: true });
    const panel = await openPanelAndChooseFolder(page);
    await page.evaluate(() => {
      const real = window.LocalBackupCenterCore;
      window.__protectionGateOpen = false;
      window.LocalBackupCenterCore = Object.assign({}, real, {
        async exportStylePacksTo(writable, options) {
          window.__protectionGateOpen = true;
          await new Promise(resolve => { window.__releaseProtection = resolve; });
          return real.exportStylePacksTo(writable, options);
        }
      });
    });
    await panel.getByRole('button', { name: '恢复', exact: true }).click();
    await page.waitForFunction(() => window.__protectionGateOpen === true);
    const locked = await page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll('[role="dialog"][aria-label="本地备份中心"] button'));
      const byText = text => buttons.find(button => button.textContent === text);
      return {
        chooseDisabled: byText('选择备份文件夹').disabled,
        refreshDisabled: byText('刷新历史记录').disabled,
        backupDisabled: Array.from(buttons).find(button => /^立即备份/.test(button.textContent)).disabled,
        confirmCount: window.__confirmMessages.length,
        deleteButtons: buttons.filter(button => button.textContent === '删除备份').map(button => button.disabled),
        files: Array.from(window.__dir._files.keys()).sort(),
        metas: window.__lb.readDirMeta(window.__dir).metas,
        closedWrites: window.__dir._closedWrites.slice()
      };
    });
    assert.equal(locked.chooseDisabled, true);
    assert.equal(locked.refreshDisabled, true);
    assert.equal(locked.backupDisabled, true);
    assert.equal(locked.confirmCount, 1);
    assert.equal(locked.metas.length, 1, '恢复进行中尚未登记保护点索引');
    assert.equal(locked.metas.filter(item => item.isProtection).length, 0);
    assert.deepEqual(locked.closedWrites, [], '恢复进行中尚未完成任何文件写入');
    await panel.getByRole('button', { name: '删除备份' }).first().click();
    await panel.getByRole('button', { name: '恢复', exact: true }).click();
    const duringBusy = await page.evaluate(() => ({
      confirmCount: window.__confirmMessages.length,
      removeCalls: window.__dir._removeCalls.slice(),
      files: Array.from(window.__dir._files.keys()).sort(),
      metas: window.__lb.readDirMeta(window.__dir).metas,
      closedWrites: window.__dir._closedWrites.slice()
    }));
    assert.equal(duringBusy.confirmCount, 1, '恢复进行中再次点击恢复不得再次确认');
    assert.deepEqual(duringBusy.removeCalls, [], '恢复进行中点击删除不得删除任何文件');
    assert.deepEqual(duringBusy.files, locked.files, '恢复进行中其他操作不得改动目录文件');
    assert.equal(duringBusy.metas.length, 1);
    assert.deepEqual(duringBusy.closedWrites, []);
    await page.evaluate(() => window.__releaseProtection());
    await waitForRestoreStatus(page, '样式包恢复成功');
    const done = await collectState(page);
    assert.equal(done.confirmMessages.length, 1);
    assert.equal(done.metas.filter(item => item.isProtection).length, 1);
    assert.deepEqual(done.packs, [
      { id: 'pack-1', name: '目标版本风格包', color: '#123456', categoryId: 'cat-old' },
      { id: 'pack-2', name: '当前独有风格包', color: '#00ff00', categoryId: 'cat-current' },
      { id: 'pack-3', name: '目标新增风格包', color: '#654321', categoryId: 'cat-old' }
    ]);
  });
});

test('interrupted restore before live writes leaves no journal or partial state and can be retried', { timeout: 90000 }, async () => {
  await withRestorePage(async page => {
    await seedSyntheticState(page);
    await loadModules(page, { includeUi: true });
    const panel = await openPanelAndChooseFolder(page);
    await page.evaluate(() => {
      const real = window.LocalBackupCenterCore;
      window.__protectionGateOpen = false;
      window.LocalBackupCenterCore = Object.assign({}, real, {
        async exportStylePacksTo(writable, options) {
          window.__protectionGateOpen = true;
          await new Promise(resolve => { window.__releaseProtection = resolve; });
          return real.exportStylePacksTo(writable, options);
        }
      });
    });
    await panel.getByRole('button', { name: '恢复', exact: true }).click();
    await page.waitForFunction(() => window.__protectionGateOpen === true);
    await page.evaluate(async () => {
      const H = window.__lb;
      await H.snapshotDirToIdb(window.__dir);
    });
    await page.reload();
    await loadModules(page);
    await page.addScriptTag({ content: HARNESS });
    await page.evaluate(async () => {
      const H = window.__lb;
      window.__dir = await H.restoreDirFromIdb('Synthetic backup folder');
      window.showDirectoryPicker = async () => window.__dir;
      window.__confirmMessages = [];
      window.confirm = message => { window.__confirmMessages.push(message); return true; };
    });
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/local-backup-center-ui.js') });
    await page.getByRole('button', { name: '本地备份中心' }).click();
    const reopened = page.getByRole('dialog', { name: '本地备份中心' });
    const afterReload = await page.evaluate(() => ({
      journal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1'),
      panelText: document.querySelector('[role="dialog"][aria-label="本地备份中心"]').innerText
    }));
    assert.equal(afterReload.journal, null);
    assert.match(afterReload.panelText, /原备份文件夹授权需要重新选择/);
    await reopened.getByRole('button', { name: '选择备份文件夹' }).click();
    await reopened.getByText('目标样式包版本').waitFor();
    const refreshStatus = await reopened.getByRole('status').innerText();
    await reopened.getByRole('button', { name: '样式包' }).click();
    const interrupted = await collectState(page);
    assert.match(refreshStatus, /历史记录已刷新/);
    assert.match(refreshStatus, /有1个未完成或空归档文件无法验证/);
    assert.doesNotMatch(refreshStatus, /索引文件无法读取/);
    assert.deepEqual(interrupted.packs, CURRENT_PACKS.map(row => ({ id: row.id, name: row.name, color: row.style.color, categoryId: row.categoryId })).sort((a, b) => a.id.localeCompare(b.id)));
    assert.deepEqual(interrupted.categories, CURRENT_CATEGORIES);
    assert.deepEqual(interrupted.evolve, CURRENT_EVOLVE);
    assert.deepEqual(interrupted.policy, CURRENT_POLICY);
    assert.equal(interrupted.journal, null);
    assert.deepEqual(interrupted.stageDbs, []);
    assert.equal(interrupted.metas.filter(item => item.isProtection).length, 0);
    assert.equal(await reopened.getByRole('button', { name: '恢复', exact: true }).count(), 1);
    assert.equal(await reopened.getByRole('button', { name: '撤销恢复' }).count(), 0);
    await reopened.getByRole('button', { name: '恢复', exact: true }).click();
    await waitForRestoreStatus(page, '样式包恢复成功');
    const retried = await collectState(page);
    assert.match(retried.status, /样式包恢复成功/);
    assert.deepEqual(retried.packs, [
      { id: 'pack-1', name: '目标版本风格包', color: '#123456', categoryId: 'cat-old' },
      { id: 'pack-2', name: '当前独有风格包', color: '#00ff00', categoryId: 'cat-current' },
      { id: 'pack-3', name: '目标新增风格包', color: '#654321', categoryId: 'cat-old' }
    ]);
    assert.equal(retried.journal, null);
    assert.equal(retried.metas.filter(item => item.isProtection).length, 1);
    assert.equal(retried.protectionVerify.valid, true);
  });
});

test('empty orphan archive is reported accurately and does not block a later real effects backup', { timeout: 90000 }, async () => {
  await withRestorePage(async page => {
    await seedSyntheticState(page);
    await loadModules(page, { includeUi: true });
    await page.evaluate(() => {
      window.__dir._files.set('20261217-090000-effects-11111111-1111-4111-8111-111111111111.dycbak', new Uint8Array(0));
    });
    await page.getByRole('button', { name: '本地备份中心' }).click();
    const panel = page.getByRole('dialog', { name: '本地备份中心' });
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await panel.getByText('目标样式包版本').waitFor();
    const initialStatus = await panel.getByRole('status').innerText();
    assert.match(initialStatus, /有1个未完成或空归档文件无法验证/);
    assert.doesNotMatch(initialStatus, /索引文件无法读取/);
    const before = await page.evaluate(() => ({
      orphanSize: window.__dir._files.get('20261217-090000-effects-11111111-1111-4111-8111-111111111111.dycbak')?.byteLength,
      deleteCount: Array.from(document.querySelectorAll('[role="dialog"][aria-label="本地备份中心"] button')).filter(button => button.textContent === '删除备份').length
    }));
    assert.equal(before.orphanSize, 0);
    assert.equal(before.deleteCount, 1, '只有有效目标备份进入历史');
    await panel.getByRole('button', { name: '特效', exact: true }).click();
    await panel.locator('textarea').fill('QA05后续正常特效备份');
    await panel.getByRole('button', { name: '立即备份特效' }).click();
    await waitForRestoreStatus(page, '特效备份成功');
    await page.waitForFunction(() => {
      const panelNode = document.querySelector('[role="dialog"][aria-label="本地备份中心"]');
      const button = Array.from(panelNode.querySelectorAll('button')).find(item => item.textContent === '刷新历史记录');
      return button && !button.disabled;
    });
    const afterBackup = await page.evaluate(() => {
      const meta = window.__lb.readDirMeta(window.__dir);
      const effectsMetas = meta.metas.filter(item => item.category === 'effects');
      return {
        effectsMetaCount: effectsMetas.length,
        effectsArchiveSize: effectsMetas[0] ? window.__dir._files.get(effectsMetas[0].fileName)?.byteLength : 0,
        orphanStillExists: window.__dir._files.has('20261217-090000-effects-11111111-1111-4111-8111-111111111111.dycbak'),
        orphanSize: window.__dir._files.get('20261217-090000-effects-11111111-1111-4111-8111-111111111111.dycbak')?.byteLength,
        removeCalls: window.__dir._removeCalls.slice()
      };
    });
    assert.equal(afterBackup.effectsMetaCount, 1);
    assert.ok(afterBackup.effectsArchiveSize > 0, '后续正常备份归档必须写入非空内容');
    assert.equal(afterBackup.orphanStillExists, true, '空归档不得被自动删除');
    assert.equal(afterBackup.orphanSize, 0);
    assert.equal(afterBackup.removeCalls.some(name => name.includes('11111111-1111-4111-8111-111111111111')), false);
    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    await page.waitForFunction(() => document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]')?.textContent.includes('历史记录已刷新'));
    const refreshedStatus = await panel.getByRole('status').innerText();
    assert.match(refreshedStatus, /有1个未完成或空归档文件无法验证/);
    assert.doesNotMatch(refreshedStatus, /索引文件无法读取/);
    assert.equal(await panel.getByRole('button', { name: '删除备份' }).count(), 2, '后续正常备份应出现在历史中');
  });
});

const BACKDROP_ASSET_TARGET = 'backdrop-1700000000000-111111';
const BACKDROP_ASSET_CURRENT = 'backdrop-1700000000001-222222';
const BACKDROP_ASSET_SENTINEL = 'backdrop-1700000000005-666666';
const STICKER_ASSET_SENTINEL = 'sticker-1700000000002-333333';
const SENTINEL_ASSET_IDS = [BACKDROP_ASSET_SENTINEL, STICKER_ASSET_SENTINEL];

async function openPanelForCategory(page, descriptionText, categoryButton) {
  await page.getByRole('button', { name: '本地备份中心' }).click();
  const panel = page.getByRole('dialog', { name: '本地备份中心' });
  await panel.getByRole('button', { name: '选择备份文件夹' }).click();
  await panel.getByText(descriptionText).waitFor();
  await panel.getByRole('button', { name: categoryButton, exact: true }).click();
  return panel;
}

async function seedEffectsSyntheticState(page) {
  await page.evaluate(async () => {
    const H = window.__lb;
    const targetEffects = [{ id: 'eff-target', name: '目标特效', template: '<div class="t"></div>', css: '.t{}' }];
    const currentEffects = [{ id: 'eff-current', name: '当前特效', css: '.c{}' }];
    await H.putRows('douyin_effects_db', 'effects', targetEffects, { keyPath: 'id' }, true);
    localStorage.setItem('douyin_custom_effects_v3', JSON.stringify(['target-custom']));
    localStorage.setItem('douyin_effects_states_v3', JSON.stringify({ 'eff-target': { hidden: false } }));
    const target = await H.makeCategoryArchive('effects', '目标特效版本', false);
    const meta = H.categoryMeta('effects', target, false);
    await H.putRows('douyin_effects_db', 'effects', currentEffects, { keyPath: 'id' }, true);
    localStorage.setItem('douyin_custom_effects_v3', JSON.stringify(['current-custom']));
    localStorage.setItem('douyin_effects_states_v3', JSON.stringify({ 'eff-current': { hidden: false } }));
    localStorage.setItem('douyin_autosave_project_id', 'UNRELATED_SETTING_SENTINEL');
    await H.putRows('douyin_backdrops_db', 'backdrops', [{ id: 9, name: 'BACKDROP_UNTOUCHED' }]);
    await H.putRows('douyin_cover_projects_db', 'projects', [{ id: 'project-sentinel', title: 'PROJECT_UNTOUCHED', layers: [] }]);
    window.__dir = new H.FakeDirectoryHandle('Synthetic backup folder', {});
    H.seedDirWithArchive(window.__dir, target, meta);
    window.showDirectoryPicker = async () => window.__dir;
    window.__confirmMessages = [];
    window.confirm = message => { window.__confirmMessages.push(message); return true; };
  });
}

async function collectEffectsState(page) {
  return await page.evaluate(async () => {
    const H = window.__lb;
    const effects = await H.readAll('douyin_effects_db', 'effects');
    const { names, metas } = H.readDirMeta(window.__dir);
    const protectionMeta = metas.find(item => item.isProtection);
    let protectionVerify = null;
    if (protectionMeta) {
      const handle = await window.__dir.getFileHandle(protectionMeta.fileName);
      const file = await handle.getFile();
      const verified = await BackdropPhase0ArchiveRestore.verify(file);
      protectionVerify = {
        valid: verified.valid,
        headerIntegrity: verified.headerIntegrity,
        category: verified.header?.categoryBackup?.category,
        isProtection: verified.header?.categoryBackup?.isProtection,
        backupIdMatches: verified.header?.categoryBackup?.backupId === protectionMeta.backupId
      };
    }
    return {
      status: document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]').textContent,
      confirmMessages: window.__confirmMessages,
      effects: effects.map(row => ({ id: row.id, name: row.name, hidden: row.hidden === true })).sort((a, b) => a.id.localeCompare(b.id)),
      customEffects: localStorage.getItem('douyin_custom_effects_v3'),
      states: localStorage.getItem('douyin_effects_states_v3'),
      unrelated: localStorage.getItem('douyin_autosave_project_id'),
      journal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1'),
      stageDbs: (await indexedDB.databases()).map(item => item.name).filter(name => name.startsWith('__phase0_restore__')),
      backdropSentinel: (await H.readKey('douyin_backdrops_db', 'backdrops', 9))?.name,
      projectSentinel: (await H.readKey('douyin_cover_projects_db', 'projects', 'project-sentinel'))?.title,
      fileNames: names,
      metas,
      protectionVerify
    };
  });
}

async function seedBackdropsSyntheticState(page) {
  await page.evaluate(async ({ assetTarget, assetCurrent, assetSentinel, stickerSentinel }) => {
    const H = window.__lb;
    const targetBackdrops = [{ id: 1, name: '目标图片底衬', dataUrl: 'data:image/png;base64,TARGET', isMask: false, createdAt: 111 }];
    const targetStyles = [{ id: 'style-target', name: '目标CSS材质', css: '.target{}', createdAt: 111 }];
    const currentBackdrops = [{ id: 1, name: '当前图片底衬', dataUrl: 'data:image/png;base64,CURRENT', isMask: false, createdAt: 222 }];
    const currentStyles = [{ id: 'style-current', name: '当前CSS材质', css: '.current{}', createdAt: 222 }];
    await H.putRows('douyin_backdrops_db', 'backdrops', targetBackdrops, { keyPath: 'id', autoIncrement: true }, true);
    await H.putRows('douyin_custom_backdrop_styles_db', 'styles', targetStyles, { keyPath: 'id' }, true);
    localStorage.setItem('douyin_backdrop_asset_map', JSON.stringify({ '1': assetTarget }));
    const target = await H.makeCategoryArchive('backdrops', '目标底衬版本', false);
    const meta = H.categoryMeta('backdrops', target, false);
    await H.putRows('douyin_backdrops_db', 'backdrops', currentBackdrops, { keyPath: 'id', autoIncrement: true }, true);
    await H.putRows('douyin_custom_backdrop_styles_db', 'styles', currentStyles, { keyPath: 'id' }, true);
    localStorage.setItem('douyin_backdrop_asset_map', JSON.stringify({ '1': assetCurrent }));
    localStorage.setItem('douyin_autosave_project_id', 'UNRELATED_SETTING_SENTINEL');
    await H.seedAssets([
      { id: assetSentinel, type: 'backdrop', name: 'OTHER_BACKDROP_SENTINEL', data: 'data:image/png;base64,OTHER', tags: ['backdrop', 'uploaded'], source: 'user', colorable: false, createdAt: 4 },
      { id: stickerSentinel, type: 'sticker', name: 'STICKER_SENTINEL', data: 'data:image/png;base64,STICKER', tags: ['sticker'], source: 'user', colorable: false, createdAt: 1 }
    ]);
    await H.putRows('douyin_effects_db', 'effects', [{ id: 'effect-sentinel', name: 'EFFECT_UNTOUCHED' }]);
    await H.putRows('douyin_cover_projects_db', 'projects', [{ id: 'project-sentinel', title: 'PROJECT_UNTOUCHED', layers: [] }]);
    window.__dir = new H.FakeDirectoryHandle('Synthetic backup folder', {});
    H.seedDirWithArchive(window.__dir, target, meta);
    window.showDirectoryPicker = async () => window.__dir;
    window.__confirmMessages = [];
    window.confirm = message => { window.__confirmMessages.push(message); return true; };
  }, {
    assetTarget: BACKDROP_ASSET_TARGET, assetCurrent: BACKDROP_ASSET_CURRENT,
    assetSentinel: BACKDROP_ASSET_SENTINEL, stickerSentinel: STICKER_ASSET_SENTINEL
  });
}

async function collectBackdropsState(page) {
  return await page.evaluate(async () => {
    const H = window.__lb;
    const backdrops = await H.readAll('douyin_backdrops_db', 'backdrops');
    const styles = await H.readAll('douyin_custom_backdrop_styles_db', 'styles');
    const assets = await H.readAll('douyin_assets_db', 'assets');
    const { names, metas } = H.readDirMeta(window.__dir);
    const protectionMeta = metas.find(item => item.isProtection);
    let protectionVerify = null;
    if (protectionMeta) {
      const handle = await window.__dir.getFileHandle(protectionMeta.fileName);
      const file = await handle.getFile();
      const verified = await BackdropPhase0ArchiveRestore.verify(file);
      protectionVerify = {
        valid: verified.valid,
        headerIntegrity: verified.headerIntegrity,
        formatVersion: verified.header?.formatVersion,
        category: verified.header?.categoryBackup?.category,
        isProtection: verified.header?.categoryBackup?.isProtection,
        backupIdMatches: verified.header?.categoryBackup?.backupId === protectionMeta.backupId
      };
    }
    const journalRaw = localStorage.getItem('douyin_local_backup_center_pending_restore_v1');
    return {
      status: document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]').textContent,
      panelText: document.querySelector('[role="dialog"][aria-label="本地备份中心"]').innerText,
      confirmMessages: window.__confirmMessages,
      backdrops: backdrops.map(row => ({ id: row.id, name: row.name, dataUrl: row.dataUrl, archived: row.backupArchived === true })).sort((a, b) => a.id - b.id),
      styles: styles.map(row => ({ id: row.id, name: row.name, archived: row.backupArchived === true })).sort((a, b) => a.id.localeCompare(b.id)),
      assets: assets.map(row => ({ id: row.id, type: row.type, name: row.name, data: row.data })).sort((a, b) => a.id.localeCompare(b.id)),
      map: JSON.parse(localStorage.getItem('douyin_backdrop_asset_map') || 'null'),
      unrelated: localStorage.getItem('douyin_autosave_project_id'),
      journal: journalRaw ? JSON.parse(journalRaw) : null,
      stageDbs: (await indexedDB.databases()).map(item => item.name).filter(name => name.startsWith('__phase0_restore__')),
      effectSentinel: (await H.readKey('douyin_effects_db', 'effects', 'effect-sentinel'))?.name,
      projectSentinel: (await H.readKey('douyin_cover_projects_db', 'projects', 'project-sentinel'))?.title,
      fileNames: names,
      metas,
      protectionVerify,
      removeCalls: window.__dir._removeCalls.slice()
    };
  });
}

async function installBackdropMapFailureHook(page) {
  await page.evaluate(() => {
    window.__failBackdropMap = false;
    window.__failBackdropMapOnce = false;
    const originalSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === 'douyin_backdrop_asset_map') {
        if (window.__failBackdropMap) throw new Error('synthetic backdrop map failure');
        if (window.__failBackdropMapOnce) {
          window.__failBackdropMapOnce = false;
          throw new Error('synthetic backdrop map failure');
        }
      }
      return originalSetItem.call(this, key, value);
    };
  });
}

test('effects restore failure rolls back data and auto-refreshes history to show the protection point', { timeout: 90000 }, async () => {
  await withRestorePage(async page => {
    await seedEffectsSyntheticState(page);
    await loadModules(page, { includeUi: true });
    const panel = await openPanelForCategory(page, '目标特效版本', '特效');
    await page.evaluate(() => {
      window.__failEffectsSettingsOnce = false;
      const originalSetItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (window.__failEffectsSettingsOnce && key === 'douyin_custom_effects_v3') {
          window.__failEffectsSettingsOnce = false;
          throw new Error('synthetic effects settings failure');
        }
        return originalSetItem.call(this, key, value);
      };
      window.__failEffectsSettingsOnce = true;
    });
    await panel.getByRole('button', { name: '恢复', exact: true }).click();
    await waitForRestoreStatus(page, '特效恢复未完成');
    const failed = await collectEffectsState(page);

    assert.match(failed.status, /特效恢复未完成：特效恢复失败，当前数据已回滚；恢复前保护备份仍保留/);
    assert.match(failed.status, /原因：synthetic effects settings failure/);
    assert.equal(/特效恢复成功/.test(failed.status), false);
    assert.equal(/历史列表自动刷新失败/.test(failed.status), false);
    assert.deepEqual(failed.effects, [{ id: 'eff-current', name: '当前特效', hidden: false }]);
    assert.equal(failed.customEffects, JSON.stringify(['current-custom']));
    assert.equal(failed.states, JSON.stringify({ 'eff-current': { hidden: false } }));
    assert.equal(failed.unrelated, 'UNRELATED_SETTING_SENTINEL');
    assert.equal(failed.backdropSentinel, 'BACKDROP_UNTOUCHED');
    assert.equal(failed.projectSentinel, 'PROJECT_UNTOUCHED');
    assert.equal(failed.journal, null);
    assert.deepEqual(failed.stageDbs, []);
    assert.equal(failed.confirmMessages.length, 1);
    assert.equal(failed.confirmMessages[0].includes('确定恢复这份特效备份吗'), true);

    const protections = failed.metas.filter(item => item.isProtection);
    assert.equal(protections.length, 1);
    assert.equal(protections[0].category, 'effects');
    assert.equal(protections[0].description, '恢复前保护点 · 特效');
    assert.equal(protections[0].verified, true);
    assert.equal(failed.protectionVerify.valid, true);
    assert.equal(failed.protectionVerify.headerIntegrity, 'sha256');
    assert.equal(failed.protectionVerify.category, 'effects');
    assert.equal(failed.protectionVerify.isProtection, true);
    assert.equal(failed.protectionVerify.backupIdMatches, true);

    // QA-02: no manual refresh click; the protection point must already be listed as undoable.
    await panel.getByText('特效恢复保护点', { exact: false }).first().waitFor();
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).count(), 1);
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).isDisabled(), false);
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).count(), 1);
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).isDisabled(), false);
    assert.equal(await panel.getByRole('button', { name: '立即备份特效' }).isDisabled(), false);
    assert.deepEqual(await panel.getByRole('button', { name: '删除备份' }).evaluateAll(nodes => nodes.map(node => node.disabled)), [false, false]);
  });
});

test('backdrop restore failure auto-rolls back, compensates created assets and auto-refreshes history', { timeout: 120000 }, async () => {
  await withRestorePage(async page => {
    await seedBackdropsSyntheticState(page);
    await loadModules(page, { includeUi: true });
    const panel = await openPanelForCategory(page, '目标底衬版本', '底衬');
    await installBackdropMapFailureHook(page);
    await page.evaluate(() => { window.__failBackdropMapOnce = true; });
    await panel.getByRole('button', { name: '恢复', exact: true }).click();
    await waitForRestoreStatus(page, '底衬恢复未完成');
    const failed = await collectBackdropsState(page);

    assert.match(failed.status, /底衬恢复未完成：底衬恢复失败，已自动回滚到恢复前状态。保护备份仍保留/);
    assert.match(failed.status, /原因：synthetic backdrop map failure/);
    assert.equal(/底衬恢复成功/.test(failed.status), false);
    assert.equal(/历史列表自动刷新失败/.test(failed.status), false);
    assert.deepEqual(failed.backdrops, [{ id: 1, name: '当前图片底衬', dataUrl: 'data:image/png;base64,CURRENT', archived: false }]);
    assert.deepEqual(failed.styles.filter(row => !row.archived).map(row => row.id), ['style-current']);
    assert.deepEqual(failed.map, { '1': BACKDROP_ASSET_CURRENT });
    assert.deepEqual(failed.assets.map(row => row.id), SENTINEL_ASSET_IDS);
    assert.equal(failed.assets.find(row => row.id === STICKER_ASSET_SENTINEL).data, 'data:image/png;base64,STICKER');
    assert.equal(failed.assets.find(row => row.id === BACKDROP_ASSET_SENTINEL).data, 'data:image/png;base64,OTHER');
    assert.equal(failed.unrelated, 'UNRELATED_SETTING_SENTINEL');
    assert.equal(failed.effectSentinel, 'EFFECT_UNTOUCHED');
    assert.equal(failed.projectSentinel, 'PROJECT_UNTOUCHED');
    assert.equal(failed.journal, null);
    assert.deepEqual(failed.stageDbs, []);
    assert.equal(failed.confirmMessages.length, 1);
    assert.equal(failed.confirmMessages[0].includes('确定恢复这份底衬备份吗'), true);

    const protections = failed.metas.filter(item => item.isProtection);
    assert.equal(protections.length, 1);
    assert.equal(protections[0].category, 'backdrops');
    assert.equal(protections[0].description, '恢复前保护点 · 底衬');
    assert.equal(protections[0].verified, true);
    assert.equal(failed.protectionVerify.valid, true);
    assert.equal(failed.protectionVerify.headerIntegrity, 'sha256');
    assert.equal(failed.protectionVerify.formatVersion, 3);
    assert.equal(failed.protectionVerify.category, 'backdrops');
    assert.equal(failed.protectionVerify.isProtection, true);
    assert.equal(failed.protectionVerify.backupIdMatches, true);

    // QA-02: no manual refresh click; the protection point must already be listed as undoable.
    await panel.getByText('底衬恢复保护点', { exact: false }).first().waitFor();
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).count(), 1);
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).isDisabled(), false);
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).count(), 1);
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).isDisabled(), false);
    assert.equal(await panel.getByRole('button', { name: '立即备份底衬' }).isDisabled(), false);
    assert.deepEqual(await panel.getByRole('button', { name: '删除备份' }).evaluateAll(nodes => nodes.map(node => node.disabled)), [false, false]);
  });
});

test('backdrop rollback-required keeps journal and quarantine, auto-refreshes history and allows protection-point recovery', { timeout: 120000 }, async () => {
  await withRestorePage(async page => {
    await seedBackdropsSyntheticState(page);
    await loadModules(page, { includeUi: true });
    const panel = await openPanelForCategory(page, '目标底衬版本', '底衬');
    await installBackdropMapFailureHook(page);
    await page.evaluate(() => { window.__failBackdropMap = true; });
    await panel.getByRole('button', { name: '恢复', exact: true }).click();
    await waitForRestoreStatus(page, '底衬恢复未完成');
    const failed = await collectBackdropsState(page);

    assert.match(failed.status, /底衬恢复未完成：底衬恢复失败，自动回滚也未完成。请保留本次保护备份和隔离暂存库，不要继续编辑/);
    assert.match(failed.status, /恢复错误：synthetic backdrop map failure/);
    assert.match(failed.status, /回滚错误：synthetic backdrop map failure/);
    assert.equal(/历史列表自动刷新失败/.test(failed.status), false);
    assert.ok(failed.journal, 'rollback-required journal must be kept');
    assert.equal(failed.journal.phase, 'rollback-required');
    assert.equal(failed.journal.category, 'backdrops');
    assert.equal(failed.journal.assetRepair.creates.length, 1);
    assert.equal(failed.journal.assetRepair.creates[0].assetId, BACKDROP_ASSET_TARGET);
    assert.ok(failed.stageDbs.length >= 2, 'quarantine stage databases must be kept');
    assert.deepEqual(failed.assets.map(row => row.id), SENTINEL_ASSET_IDS, 'created asset must be compensated even when rollback fails');
    assert.equal(failed.unrelated, 'UNRELATED_SETTING_SENTINEL');
    assert.equal(failed.effectSentinel, 'EFFECT_UNTOUCHED');
    assert.equal(failed.projectSentinel, 'PROJECT_UNTOUCHED');

    const protections = failed.metas.filter(item => item.isProtection);
    assert.equal(protections.length, 1);
    assert.equal(failed.journal.protectionBackupId, protections[0].backupId);
    assert.equal(failed.journal.protectionFileName, protections[0].fileName);
    assert.equal(failed.protectionVerify.valid, true);
    assert.equal(failed.protectionVerify.category, 'backdrops');
    assert.equal(failed.protectionVerify.isProtection, true);
    assert.equal(failed.protectionVerify.backupIdMatches, true);

    // QA-02: history must be refreshed automatically; only the protection point is actionable.
    await panel.getByText('底衬恢复保护点', { exact: false }).first().waitFor();
    assert.match(failed.panelText, /检测到上次底衬恢复未正常结束/);
    assert.equal(await panel.getByRole('button', { name: '恢复保护点' }).count(), 1);
    assert.equal(await panel.getByRole('button', { name: '恢复保护点' }).isDisabled(), false);
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).count(), 0);
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).count(), 1);
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).isDisabled(), true);
    assert.deepEqual(await panel.getByRole('button', { name: '删除备份' }).evaluateAll(nodes => nodes.map(node => node.disabled)), [true, true]);
    assert.equal(await panel.getByRole('button', { name: '立即备份底衬' }).isDisabled(), true);

    await page.evaluate(() => { window.__failBackdropMap = false; });
    await panel.getByRole('button', { name: '恢复保护点' }).click();
    await waitForRestoreStatus(page, '上次中断的底衬恢复已安全回到保护版本');
    const recovered = await collectBackdropsState(page);

    assert.match(recovered.status, /上次中断的底衬恢复已安全回到保护版本/);
    assert.match(recovered.status, /原保护备份：\d{8}-\d{6}-backdrops-[0-9a-f-]+\.dycbak/);
    assert.equal(recovered.confirmMessages.length, 2);
    assert.equal(recovered.confirmMessages[1].includes('检测到上次底衬恢复中断'), true);
    assert.equal(recovered.journal, null);
    assert.deepEqual(recovered.stageDbs, []);
    assert.deepEqual(recovered.backdrops, [{ id: 1, name: '当前图片底衬', dataUrl: 'data:image/png;base64,CURRENT', archived: false }]);
    assert.deepEqual(recovered.styles.filter(row => !row.archived).map(row => row.id), ['style-current']);
    assert.deepEqual(recovered.map, { '1': BACKDROP_ASSET_CURRENT });
    assert.deepEqual(recovered.assets.map(row => row.id), SENTINEL_ASSET_IDS);
    assert.equal(recovered.unrelated, 'UNRELATED_SETTING_SENTINEL');
    assert.equal(recovered.effectSentinel, 'EFFECT_UNTOUCHED');
    assert.equal(recovered.projectSentinel, 'PROJECT_UNTOUCHED');
    assert.equal(recovered.metas.filter(item => item.isProtection).length, 1);
    assert.equal(recovered.protectionVerify.valid, true);

    assert.equal(/检测到上次底衬恢复未正常结束/.test(recovered.panelText), false, 'pending banner must disappear after recovery');
    assert.equal(await panel.getByRole('button', { name: '恢复保护点' }).count(), 0);
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).count(), 1);
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).isDisabled(), false);
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).count(), 1);
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).isDisabled(), false);
    assert.equal(await panel.getByRole('button', { name: '立即备份底衬' }).isDisabled(), false);
    assert.deepEqual(await panel.getByRole('button', { name: '删除备份' }).evaluateAll(nodes => nodes.map(node => node.disabled)), [false, false]);
  });
});

test('history refresh failure after restore failure preserves original error, journal and quarantine, then manual refresh recovers', { timeout: 120000 }, async () => {
  await withRestorePage(async page => {
    await seedBackdropsSyntheticState(page);
    await loadModules(page, { includeUi: true });
    const panel = await openPanelForCategory(page, '目标底衬版本', '底衬');
    await installBackdropMapFailureHook(page);
    await page.evaluate(() => {
      window.__failBackdropMap = true;
      window.__dir._failEntriesOnce = true;
    });
    await panel.getByRole('button', { name: '恢复', exact: true }).click();
    await waitForRestoreStatus(page, '底衬恢复未完成');
    const failed = await collectBackdropsState(page);

    assert.match(failed.status, /底衬恢复未完成：底衬恢复失败，自动回滚也未完成。请保留本次保护备份和隔离暂存库，不要继续编辑/);
    assert.match(failed.status, /恢复错误：synthetic backdrop map failure/);
    assert.match(failed.status, /回滚错误：synthetic backdrop map failure/);
    assert.match(failed.status, /历史列表自动刷新失败：synthetic history scan failure。请稍后点击“刷新历史记录”查看是否已生成恢复保护点。/);
    assert.ok(failed.journal && failed.journal.phase === 'rollback-required', 'journal must survive refresh failure');
    assert.ok(failed.stageDbs.length >= 2, 'quarantine must survive refresh failure');
    const protections = failed.metas.filter(item => item.isProtection);
    assert.equal(protections.length, 1, 'protection backup on disk must survive refresh failure');
    assert.equal(failed.protectionVerify.valid, true);
    assert.deepEqual(failed.assets.map(row => row.id), SENTINEL_ASSET_IDS);
    assert.equal(failed.removeCalls.length, 0);

    // History list is stale because the automatic refresh failed; the pending banner is already shown.
    assert.equal(await panel.getByRole('button', { name: '恢复保护点' }).count(), 0);
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).count(), 0);
    assert.match(failed.panelText, /检测到上次底衬恢复未正常结束/);
    assert.equal(await panel.getByRole('button', { name: '立即备份底衬' }).isDisabled(), true);
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).isDisabled(), true);
    assert.deepEqual(await panel.getByRole('button', { name: '删除备份' }).evaluateAll(nodes => nodes.map(node => node.disabled)), [true]);

    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    await panel.getByRole('button', { name: '恢复保护点' }).waitFor();
    const refreshed = await collectBackdropsState(page);
    assert.match(refreshed.status, /历史记录已刷新/);
    assert.equal(await panel.getByRole('button', { name: '恢复保护点' }).isDisabled(), false);
    assert.match(refreshed.panelText, /检测到上次底衬恢复未正常结束/);
    assert.ok(refreshed.journal && refreshed.journal.phase === 'rollback-required');
    assert.ok(refreshed.stageDbs.length >= 2);
    assert.equal(refreshed.metas.filter(item => item.isProtection).length, 1);

    await page.evaluate(() => { window.__failBackdropMap = false; });
    await panel.getByRole('button', { name: '恢复保护点' }).click();
    await waitForRestoreStatus(page, '上次中断的底衬恢复已安全回到保护版本');
    const recovered = await collectBackdropsState(page);
    assert.match(recovered.status, /上次中断的底衬恢复已安全回到保护版本/);
    assert.equal(recovered.journal, null);
    assert.deepEqual(recovered.stageDbs, []);
    assert.deepEqual(recovered.backdrops, [{ id: 1, name: '当前图片底衬', dataUrl: 'data:image/png;base64,CURRENT', archived: false }]);
    assert.deepEqual(recovered.styles.filter(row => !row.archived).map(row => row.id), ['style-current']);
    assert.deepEqual(recovered.map, { '1': BACKDROP_ASSET_CURRENT });
    assert.deepEqual(recovered.assets.map(row => row.id), SENTINEL_ASSET_IDS);
    assert.equal(recovered.unrelated, 'UNRELATED_SETTING_SENTINEL');
    assert.equal(recovered.effectSentinel, 'EFFECT_UNTOUCHED');
    assert.equal(recovered.projectSentinel, 'PROJECT_UNTOUCHED');
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).count(), 1);
    assert.equal(await panel.getByRole('button', { name: '立即备份底衬' }).isDisabled(), false);
  });
});
