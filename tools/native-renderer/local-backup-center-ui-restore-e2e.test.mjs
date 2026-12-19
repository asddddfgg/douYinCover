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
  'local-backup-center-delete.js',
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
    assert.match(state.status, /恢复版本：.+目标样式包版本/);
    assert.match(state.status, /撤销恢复/);
    assert.equal(/恢复前保护点：|依赖资源：|引用ID调整|当前独有风格包：|隔离暂存库|journal|sidecar|manifest|SHA-256/.test(state.status), false, '成功提示不得暴露内部实现术语');
    assert.equal(state.confirmMessages.length, 1, '双击恢复只能确认一次');
    assert.equal(state.confirmMessages[0].includes('确定恢复这份样式包备份吗'), true);
    assert.match(state.confirmMessages[0], /恢复版本：.+目标样式包版本/);
    assert.match(state.confirmMessages[0], /恢复前系统会再次完整校验这份备份并建立保护版本/);
    assert.match(state.confirmMessages[0], /如果恢复失败，系统会自动尝试恢复到恢复前的状态/);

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
    // UI-03 fix: success hint must bind to the actual protection point created by this restore.
    assert.equal(state.status.includes('如需撤销本次恢复，请在历史记录中展开“详情”，找到“文件：' + protectionName + '”的记录，点击“撤销恢复”。'), true, '成功提示必须精确指向本次生成的保护点文件名');
    const restoredTargetName = state.metas.find(item => !item.isProtection).fileName;
    assert.equal(state.status.includes('“文件：' + restoredTargetName + '”'), false, '撤销指引不得指向被恢复的普通备份自身');
    const protectionRow = panel.locator('div[data-file-name="' + protectionName + '"]');
    assert.equal(await protectionRow.count(), 1, '保护点记录必须出现在历史列表中');
    assert.equal(await protectionRow.getByRole('button', { name: '撤销恢复' }).count(), 1);
    await protectionRow.locator('summary').click();
    const protectionDetails = await protectionRow.locator('details').innerText();
    assert.equal(protectionDetails.includes('文件：' + protectionName), true, '历史详情中可核对该唯一标识');
    assert.match(protectionDetails, /类型：恢复前保护点/);
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).count(), 1);
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).isDisabled(), false);
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).count(), 1);
    assert.equal(await panel.getByRole('button', { name: '立即备份样式包' }).isDisabled(), false);
    assert.equal(await panel.getByRole('status').isVisible(), true);
  });
});

test('effects restore success hint uniquely identifies the protection point it created', { timeout: 90000 }, async () => {
  await withRestorePage(async page => {
    await seedEffectsSyntheticState(page);
    await loadModules(page, { includeUi: true });
    const panel = await openPanelForCategory(page, '目标特效版本', '特效');
    await panel.getByRole('button', { name: '恢复', exact: true }).click();
    await waitForRestoreStatus(page, '特效恢复成功');
    const state = await collectEffectsState(page);
    const protections = state.metas.filter(item => item.isProtection);
    assert.equal(protections.length, 1, '特效恢复成功只生成一个保护点');
    const protectionName = protections[0].fileName;
    assert.equal(protections[0].description, '恢复前保护点 · 特效');
    assert.equal(state.protectionVerify.valid, true);
    assert.equal(state.protectionVerify.category, 'effects');
    assert.equal(state.protectionVerify.isProtection, true);
    assert.equal(state.status.includes('如需撤销本次恢复，请在历史记录中展开“详情”，找到“文件：' + protectionName + '”的记录，点击“撤销恢复”。'), true, '特效成功提示必须绑定本次生成的特效保护点');
    const targetName = state.metas.find(item => !item.isProtection).fileName;
    assert.equal(state.status.includes('“文件：' + targetName + '”'), false);
    const protectionRow = panel.locator('div[data-file-name="' + protectionName + '"]');
    assert.equal(await protectionRow.getByRole('button', { name: '撤销恢复' }).count(), 1);
    await protectionRow.locator('summary').click();
    assert.equal((await protectionRow.locator('details').innerText()).includes('文件：' + protectionName), true);
    assert.equal(state.confirmMessages.length, 1);
    assert.equal(state.journal, null);
    assert.deepEqual(state.stageDbs, []);
  });
});

test('undo restore creates a new protection point and the success hint uniquely identifies it', { timeout: 90000 }, async () => {
  await withRestorePage(async page => {
    await seedSyntheticState(page);
    await loadModules(page, { includeUi: true });
    const panel = await openPanelAndChooseFolder(page);
    await panel.getByRole('button', { name: '恢复', exact: true }).click();
    await waitForRestoreStatus(page, '样式包恢复成功');
    const afterRestore = await collectState(page);
    const firstProtection = afterRestore.metas.filter(item => item.isProtection)[0];
    assert.equal(afterRestore.status.includes('“文件：' + firstProtection.fileName + '”'), true);
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).count(), 1);

    await panel.getByRole('button', { name: '撤销恢复' }).click();
    await waitForRestoreStatus(page, '样式包恢复成功');
    const afterUndo = await collectState(page);
    const protections = afterUndo.metas.filter(item => item.isProtection);
    assert.equal(protections.length, 2, '撤销恢复本身也会生成新的保护点');
    const secondProtection = protections.find(item => item.fileName !== firstProtection.fileName);
    assert.equal(secondProtection.description, '恢复前保护点 · 样式包');
    assert.equal(secondProtection.isProtection, true);
    assert.equal(afterUndo.status.includes('本次撤销前的状态已保存为新的保护点。如需回到撤销前的状态，请在历史记录中展开“详情”，找到“文件：' + secondProtection.fileName + '”的记录，点击“撤销恢复”。'), true,
      '撤销恢复后的指引必须精确指向本次新生成的保护点');
    assert.equal(afterUndo.status.includes('“文件：' + firstProtection.fileName + '”'), false, '不得再指向刚被恢复的旧保护点');
    assert.equal(/找到说明为|可在历史版本中找到说明为/.test(afterUndo.status), false, '不得输出无法区分多个保护点的泛化指引');
    // Merge protection keeps current-only items: pack-3 stays, while pack-1 is back to the pre-restore (P1) definition.
    assert.deepEqual(afterUndo.packs, [
      { id: 'pack-1', name: '当前修改风格包', color: '#ff0000', categoryId: 'cat-current' },
      { id: 'pack-2', name: '当前独有风格包', color: '#00ff00', categoryId: 'cat-current' },
      { id: 'pack-3', name: '目标新增风格包', color: '#654321', categoryId: 'cat-old' }
    ]);
    assert.deepEqual(afterUndo.categories.map(item => item.id), ['uncategorized', 'cat-current', 'cat-old']);
    assert.deepEqual(afterUndo.evolve, CURRENT_EVOLVE);
    assert.deepEqual(afterUndo.policy, CURRENT_POLICY);
    assert.equal(afterUndo.unrelated, 'UNRELATED_SETTING_SENTINEL');
    assert.equal(afterUndo.projectSentinel, 'PROJECT_UNTOUCHED');
    assert.equal(afterUndo.journal, null);
    assert.deepEqual(afterUndo.stageDbs, []);
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).count(), 2);
    assert.equal(await panel.locator('div[data-file-name="' + secondProtection.fileName + '"]').getByRole('button', { name: '撤销恢复' }).count(), 1);
    assert.equal(await panel.locator('div[data-file-name="' + firstProtection.fileName + '"]').getByRole('button', { name: '撤销恢复' }).count(), 1);
    const newVerify = await page.evaluate(async name => {
      const handle = await window.__dir.getFileHandle(name);
      const file = await handle.getFile();
      const verified = await BackdropPhase0ArchiveRestore.verify(file);
      return {
        valid: verified.valid,
        headerIntegrity: verified.headerIntegrity,
        category: verified.header?.categoryBackup?.category,
        isProtection: verified.header?.categoryBackup?.isProtection
      };
    }, secondProtection.fileName);
    assert.deepEqual(newVerify, { valid: true, headerIntegrity: 'sha256', category: 'style_packs', isProtection: true });
    assert.equal(afterUndo.confirmMessages.length, 2);
    assert.equal(afterUndo.confirmMessages[1].includes('确定恢复这份样式包备份吗'), true);
    assert.match(afterUndo.confirmMessages[1], /恢复版本：.+恢复前保护点 · 样式包/);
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

    assert.equal(failed.status, '样式包恢复未完成：系统已回到恢复前状态，保护备份仍保留。请检查后再重试。');
    assert.equal(/synthetic|manifest|Header|Footer|Chunk|隔离暂存库|__phase0_restore__/.test(failed.status), false);
    assert.equal(/样式包恢复成功/.test(failed.status), false);
    assert.equal(/撤销恢复|如需撤销|“文件：/.test(failed.status), false, '恢复失败不得显示撤销指引或保护点标识指引');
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
    await panel.locator('div[data-file-name="' + failedProtections[0].fileName + '"]').waitFor();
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
    const retriedProtections = retried.metas.filter(item => item.isProtection);
    assert.equal(retriedProtections.length, 2, '失败尝试的保护点与重试的保护点都保留');
    // UI-03 fix: the failed attempt left a same-name protection point behind; the retry hint must point to the NEW one.
    const failedProtectionName = failedProtections[0].fileName;
    const retriedProtectionName = retriedProtections.find(item => item.fileName !== failedProtectionName).fileName;
    assert.equal(retried.status.includes('如需撤销本次恢复，请在历史记录中展开“详情”，找到“文件：' + retriedProtectionName + '”的记录，点击“撤销恢复”。'), true,
      '重试成功提示必须指向本次重试生成的保护点');
    assert.equal(retried.status.includes('“文件：' + failedProtectionName + '”'), false, '失败尝试留下的保护点不得被误认为本次成功恢复生成的保护点');
    assert.equal(await panel.locator('div[data-file-name="' + retriedProtectionName + '"]').getByRole('button', { name: '撤销恢复' }).count(), 1);
    assert.equal(await panel.locator('div[data-file-name="' + failedProtectionName + '"]').getByRole('button', { name: '撤销恢复' }).count(), 1);
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).count(), 2);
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
    assert.match(deniedRestore.status, /样式包恢复未完成：没有获得备份文件夹访问权限，尚未开始恢复/);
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
    assert.equal(await panel.getByRole('button', { name: '立即备份样式包' }).isDisabled(), true);
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).isDisabled(), true);
    assert.equal(await panel.getByRole('button', { name: '删除备份' }).isDisabled(), true);

    await page.evaluate(() => { window.__dir._permission = 'granted'; });
    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    await qa06WaitStatusText(page, '历史记录已刷新');
    assert.equal(await panel.getByRole('button', { name: '立即备份样式包' }).isDisabled(), false);
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).isDisabled(), false);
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

test('revoked permission during delete preserves files and disables stale history until reauthorized refresh', { timeout: 60000 }, async () => {
  await withRestorePage(async page => {
    await seedSyntheticState(page);
    await loadModules(page, { includeUi: true });
    const panel = await openPanelAndChooseFolder(page);
    const before = await page.evaluate(() => ({
      entries: window.__dir._entriesCalls,
      names: Array.from(window.__dir._files.keys()).sort(),
      removes: window.__dir._removeCalls.slice()
    }));
    await page.evaluate(() => { window.__dir._permission = 'denied'; });
    await panel.getByRole('button', { name: '删除备份' }).first().click();
    await waitForRestoreStatus(page, '删除备份未完成：没有获得备份文件夹访问权限');
    const denied = await page.evaluate(() => ({
      entries: window.__dir._entriesCalls,
      names: Array.from(window.__dir._files.keys()).sort(),
      removes: window.__dir._removeCalls.slice()
    }));
    assert.equal(denied.entries, before.entries, '权限拒绝后不得尝试自动扫描历史');
    assert.deepEqual(denied.names, before.names, '权限拒绝不得改变备份文件');
    assert.deepEqual(denied.removes, before.removes, '权限拒绝不得执行删除');
    assert.equal(await panel.getByRole('button', { name: '立即备份样式包' }).isDisabled(), true);
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).isDisabled(), true);
    assert.equal(await panel.getByRole('button', { name: '删除备份' }).first().isDisabled(), true);
    await page.evaluate(() => { window.__dir._permission = 'granted'; });
    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    await qa06WaitStatusText(page, '历史记录已刷新');
    assert.equal(await panel.getByRole('button', { name: '立即备份样式包' }).isDisabled(), false);
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).isDisabled(), false);
    assert.equal(await panel.getByRole('button', { name: '删除备份' }).first().isDisabled(), false);
  });
});

test('failed history refresh keeps previous rows visible but disables all operations until a successful refresh', { timeout: 60000 }, async () => {
  await withRestorePage(async page => {
    await seedSyntheticState(page);
    await loadModules(page, { includeUi: true });
    const panel = await openPanelAndChooseFolder(page);
    const initialRows = await panel.locator('[data-file-name]').count();
    assert.ok(initialRows > 0);
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).count(), 1);
    await page.evaluate(() => { window.__dir._failEntriesOnce = true; });
    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    await page.waitForFunction(() => /历史列表刷新失败/.test(
      document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]').textContent
    ));
    assert.equal(await panel.getByRole('button', { name: '立即备份样式包' }).isDisabled(), true);
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).isDisabled(), true);
    assert.equal(await panel.getByRole('button', { name: '删除备份' }).isDisabled(), true);
    assert.equal(await panel.locator('[data-file-name]').count(), initialRows, '旧记录保留展示，但不可操作');
    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    await qa06WaitStatusText(page, '历史记录已刷新');
    assert.equal(await panel.getByRole('button', { name: '立即备份样式包' }).isDisabled(), false);
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).isDisabled(), false);
    assert.equal(await panel.getByRole('button', { name: '删除备份' }).isDisabled(), false);
  });
});

test('BD-RISK-181 non-empty corrupted archive with a valid sidecar is marked damaged and cannot be restored', { timeout: 90000 }, async () => {
  await withRestorePage(async page => {
    await seedSyntheticState(page);
    await loadModules(page, { includeUi: true });
    const panel = await openPanelAndChooseFolder(page);
    const before = await page.evaluate(() => {
      const meta = window.__lb.readDirMeta(window.__dir).metas.find(item => item.category === 'style_packs');
      const archive = window.__dir._files.get(meta.fileName);
      if (!archive || archive.byteLength < 64) throw new Error('synthetic archive unexpectedly too small');
      const corrupted = archive.slice();
      corrupted[corrupted.length - 1] ^= 0x01;
      window.__dir._files.set(meta.fileName, corrupted);
      return {
        fileName: meta.fileName,
        sidecarName: meta.fileName + '.meta.json',
        archive: Array.from(corrupted),
        sidecar: Array.from(window.__dir._files.get(meta.fileName + '.meta.json')),
        size: corrupted.byteLength
      };
    });

    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    await qa06WaitStatusText(page, '历史记录已刷新');
    const row = panel.locator('div[data-file-name="' + before.fileName + '"]');
    assert.equal(await row.count(), 1, 'corrupted archive remains visible for inspection and manual verification');
    await row.locator('summary').click();
    const details = await row.locator('details').innerText();
    assert.match(details, /记录中保存的上次校验：已通过/);
    assert.match(details, /当前文件：尚未在本次历史刷新中重新验证；恢复前会再次完整校验/);
    assert.equal(await row.getByRole('button', { name: '恢复', exact: true }).isDisabled(), false,
      'history listing does not claim current integrity; restore performs full verification before writes');
    assert.equal(await row.getByRole('button', { name: '验证', exact: true }).isDisabled(), false);
    assert.equal(await row.getByRole('button', { name: '删除备份' }).isDisabled(), false);

    await row.getByRole('button', { name: '验证', exact: true }).click();
    await waitForRestoreStatus(page, '备份验证未通过');
    assert.equal(await row.getByRole('button', { name: '恢复', exact: true }).isDisabled(), true);
    assert.equal(await row.getByRole('button', { name: '删除备份' }).isDisabled(), false);
    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    await qa06WaitStatusText(page, '历史记录已刷新');
    assert.equal(await row.getByRole('button', { name: '恢复', exact: true }).isDisabled(), true,
      'a known failed verification must remain locked across history refresh');
    const after = await page.evaluate(({ fileName, sidecarName }) => ({
      archive: Array.from(window.__dir._files.get(fileName)),
      sidecar: Array.from(window.__dir._files.get(sidecarName)),
      archiveSize: window.__dir._files.get(fileName)?.byteLength
    }), { fileName: before.fileName, sidecarName: before.sidecarName });
    assert.equal(after.archiveSize, before.size);
    assert.deepEqual(after.archive, before.archive, 'scan and failed verify must not rewrite damaged archive bytes');
    assert.deepEqual(after.sidecar, before.sidecar, 'scan and failed verify must not rewrite sidecar bytes');
  });
});

test('BD-RISK-181 missing or unsupported verifier fails closed for indexed archives', { timeout: 90000 }, async () => {
  await withRestorePage(async page => {
    await seedSyntheticState(page);
    await loadModules(page, { includeUi: true });
    const originalVerify = await page.evaluate(() => {
      const original = window.BackdropPhase0ArchiveRestore;
      window.BackdropPhase0ArchiveRestore = Object.freeze({
        ...original,
        verify: async (...args) => {
          const result = await original.verify.call(original, ...args);
          return { ...result, headerIntegrity: 'fnv-64' };
        }
      });
      return true;
    });
    assert.equal(originalVerify, true);
    const panel = await openPanelAndChooseFolder(page);
    const row = panel.locator('div[data-file-name]').first();
    assert.equal(await row.getByRole('button', { name: '恢复', exact: true }).isDisabled(), false,
      'history listing is lightweight and restore will verify before writing');
    await row.getByRole('button', { name: '验证', exact: true }).click();
    await waitForRestoreStatus(page, '备份验证未通过');
    assert.equal(await row.getByRole('button', { name: '恢复', exact: true }).isDisabled(), true,
      'a non-SHA256 integrity result must fail closed');
    await page.evaluate(() => { window.BackdropPhase0ArchiveRestore = null; });
    await row.getByRole('button', { name: '验证', exact: true }).click();
    await waitForRestoreStatus(page, '备份验证未通过');
    assert.equal(await row.getByRole('button', { name: '恢复', exact: true }).isDisabled(), true,
      'a missing verifier must never mark the current file as verified');
  });
});

test('BD-RISK-181 archive and sidecar identity mismatch disables restore without rewriting either file', { timeout: 90000 }, async () => {
  await withRestorePage(async page => {
    await seedSyntheticState(page);
    await loadModules(page, { includeUi: true });
    const panel = await openPanelAndChooseFolder(page);
    const before = await page.evaluate(() => {
      const meta = window.__lb.readDirMeta(window.__dir).metas.find(item => item.category === 'style_packs');
      const archive = window.__dir._files.get(meta.fileName);
      const sidecarName = meta.fileName + '.meta.json';
      const sidecar = JSON.parse(new TextDecoder().decode(window.__dir._files.get(sidecarName)));
      sidecar.backupId = 'synthetic-mismatched-backup-id';
      const changedSidecar = new TextEncoder().encode(JSON.stringify(sidecar, null, 2));
      window.__dir._files.set(sidecarName, changedSidecar);
      return {
        fileName: meta.fileName,
        sidecarName,
        archive: Array.from(archive),
        sidecar: Array.from(changedSidecar)
      };
    });
    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    await qa06WaitStatusText(page, '历史记录已刷新');
    const row = panel.locator('div[data-file-name="' + before.fileName + '"]');
    assert.equal(await row.count(), 1, 'the indexed row remains visible until an explicit integrity check');
    await page.waitForFunction(fileName => {
      const row = Array.from(document.querySelectorAll('div[data-file-name]'))
        .find(item => item.getAttribute('data-file-name') === fileName);
      const restore = row && row.querySelector('button[data-action="restore"]');
      return Boolean(restore && !restore.disabled);
    }, before.fileName, { timeout: 20000 });
    assert.equal(await row.getByRole('button', { name: '恢复', exact: true }).isDisabled(), false);
    await row.getByRole('button', { name: '验证', exact: true }).click();
    await waitForRestoreStatus(page, '备份验证未通过');
    assert.equal(await row.getByRole('button', { name: '恢复', exact: true }).isDisabled(), true);
    assert.equal(await row.getByRole('button', { name: '删除备份' }).isDisabled(), true,
      'once the archive identity mismatch is proven, both restore and delete are locked');
    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    await qa06WaitStatusText(page, '历史记录已刷新');
    assert.equal(await row.getByRole('button', { name: '恢复', exact: true }).isDisabled(), true);
    assert.equal(await row.getByRole('button', { name: '删除备份' }).isDisabled(), true,
      'a known identity mismatch must remain locked across history refresh');
    const after = await page.evaluate(({ fileName, sidecarName }) => ({
      archive: Array.from(window.__dir._files.get(fileName)),
      sidecar: Array.from(window.__dir._files.get(sidecarName))
    }), { fileName: before.fileName, sidecarName: before.sidecarName });
    assert.deepEqual(after.archive, before.archive, 'history verification must not rewrite the archive');
    assert.deepEqual(after.sidecar, before.sidecar, 'history verification must not repair or rewrite a mismatched sidecar');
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
        restoreButtons: buttons.filter(button => button.getAttribute('data-action') === 'restore')
          .map(button => ({ disabled: button.disabled, text: button.textContent })),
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
    assert.deepEqual(locked.deleteButtons, [true], '恢复进行中历史行删除按钮必须原生禁用');
    assert.equal(locked.restoreButtons.length, 1, '恢复进行中应存在当前记录的恢复按钮');
    assert.equal(locked.restoreButtons[0].disabled, true, '恢复进行中历史行恢复按钮必须原生禁用');
    assert.match(locked.restoreButtons[0].text, /^恢复中/, '恢复进行中按钮应显示进行中文案');
    // UI-06: disabled buttons cannot be clicked through normal pointer interaction, so dispatch the
    // click event directly to prove the handler-level busy guard still ignores repeated actions.
    await page.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"][aria-label="本地备份中心"]');
      const deleteButton = dialog.querySelector('button[data-action="delete"]');
      const restoreButton = dialog.querySelector('button[data-action="restore"]');
      if (!deleteButton || !restoreButton) throw new Error('missing history action buttons');
      deleteButton.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      restoreButton.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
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

    assert.equal(failed.status, '特效恢复未完成：系统已回到恢复前状态，保护备份仍保留。请检查后再重试。');
    assert.equal(/synthetic|manifest|Header|Footer|Chunk|隔离暂存库|__phase0_restore__/.test(failed.status), false);
    assert.equal(/特效恢复成功/.test(failed.status), false);
    assert.equal(/撤销恢复|如需撤销|“文件：/.test(failed.status), false, '恢复失败不得显示撤销指引或保护点标识指引');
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
    await panel.locator('div[data-file-name="' + protections[0].fileName + '"]').waitFor();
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

    assert.equal(failed.status, '底衬恢复未完成：系统已回到恢复前状态，保护备份仍保留。请检查后再重试。');
    assert.equal(/synthetic|manifest|Header|Footer|Chunk|隔离暂存库|__phase0_restore__/.test(failed.status), false);
    assert.equal(/底衬恢复成功/.test(failed.status), false);
    assert.equal(/撤销恢复|如需撤销|“文件：/.test(failed.status), false, '恢复失败不得显示撤销指引或保护点标识指引');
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
    await panel.locator('div[data-file-name="' + protections[0].fileName + '"]').waitFor();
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

    assert.equal(failed.status, '底衬恢复未完成：恢复现场和保护备份已保留。请暂停编辑，不要删除保护备份，并先恢复对应保护点。');
    assert.equal(/synthetic|manifest|Header|Footer|Chunk|隔离暂存库|__phase0_restore__|rollback-required/.test(failed.status), false);
    assert.ok(failed.journal, 'rollback-required journal must be kept');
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
    await panel.locator('div[data-file-name="' + protections[0].fileName + '"]').waitFor();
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
    assert.match(recovered.status, /恢复版本：.+恢复前保护点 · 底衬/);
    assert.equal(/\.dycbak|原保护备份：|保护点文件名/.test(recovered.status), false, '中断恢复成功提示不得展示保护点文件名');
    assert.equal(/撤销恢复|如需撤销|“文件：/.test(recovered.status), false, '中断恢复不得显示普通恢复成功或撤销指引');
    assert.equal(recovered.confirmMessages.length, 2);
    assert.equal(recovered.confirmMessages[1].includes('检测到上次底衬恢复中断'), true);
    assert.match(recovered.confirmMessages[1], /恢复版本：.+恢复前保护点 · 底衬/);
    assert.match(recovered.confirmMessages[1], /上次恢复新增的依赖资源可能继续保留，不会自动删除/);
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
      window.__qaOperationWarnings = [];
      console.warn = (...args) => window.__qaOperationWarnings.push(args.map(value =>
        typeof value === 'string' ? value : JSON.stringify(value)).join(' '));
      window.__failBackdropMap = true;
      window.__dir._failEntriesOnce = true;
    });
    await panel.getByRole('button', { name: '恢复', exact: true }).click();
    await waitForRestoreStatus(page, '底衬恢复未完成');
    const failed = await collectBackdropsState(page);

    assert.equal(failed.status, '底衬恢复未完成：恢复现场和保护备份已保留。请暂停编辑，不要删除保护备份，并先恢复对应保护点。\n历史列表刷新失败。请点击“刷新历史记录”核对最新状态。');
    assert.equal(/synthetic|manifest|Header|Footer|Chunk|隔离暂存库|__phase0_restore__|rollback-required/.test(failed.status), false);
    assert.ok(failed.journal && failed.journal.phase === 'rollback-required', 'journal must survive refresh failure');
    const diagnosticText = await page.evaluate(() => (window.__qaOperationWarnings || []).join('\n'));
    assert.match(diagnosticText, /synthetic backdrop map failure/);
    assert.match(diagnosticText, /synthetic history scan failure/);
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

const QA06_PROXY_DIRECTORY_SCRIPT = String.raw`
(() => {
  const bytesToBase64 = bytes => {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  };
  const base64ToBytes = b64 => {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  };
  class ProxyWritable {
    constructor(dir, name) { this.dir = dir; this.name = name; this.parts = []; this.closed = false; }
    async write(chunk) {
      if (this.closed) throw new Error('writable already closed');
      let bytes;
      if (typeof chunk === 'string') bytes = new TextEncoder().encode(chunk);
      else if (chunk instanceof Uint8Array) bytes = chunk.slice();
      else if (chunk instanceof ArrayBuffer) bytes = new Uint8Array(chunk.slice(0));
      else if (ArrayBuffer.isView(chunk)) bytes = new Uint8Array(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength));
      else throw new Error('unsupported writable chunk');
      this.parts.push(bytes);
    }
    async close() {
      this.closed = true;
      const total = this.parts.reduce((sum, part) => sum + part.byteLength, 0);
      const bytes = new Uint8Array(total);
      let at = 0;
      for (const part of this.parts) { bytes.set(part, at); at += part.byteLength; }
      await window.__diskWrite(this.name, bytesToBase64(bytes));
    }
    async abort() { this.closed = true; this.parts = []; }
  }
  class ProxyFileHandle {
    constructor(dir, name) { this.kind = 'file'; this.dir = dir; this.name = name; }
    async getFile() {
      const b64 = await window.__diskRead(this.name);
      if (b64 === null) throw new DOMException('file not found: ' + this.name, 'NotFoundError');
      return new File([base64ToBytes(b64)], this.name, { type: 'application/octet-stream' });
    }
    async createWritable() { return new ProxyWritable(this.dir, this.name); }
  }
  class ProxyDirectoryHandle {
    constructor() { this.kind = 'directory'; this.name = 'Shared QA06 backup folder'; }
    async requestPermission() { return 'granted'; }
    async *entries() {
      const names = await window.__diskEntries();
      for (const name of names) yield [name, new ProxyFileHandle(this, name)];
    }
    async getFileHandle(name, options = {}) {
      if (!(await window.__diskHas(name)) && !options.create) {
        throw new DOMException('file not found: ' + name, 'NotFoundError');
      }
      return new ProxyFileHandle(this, name);
    }
    async removeEntry(name) {
      const result = await window.__diskRemove(name);
      if (!result || result.ok !== true) {
        throw new DOMException((result && result.message) || ('remove failed: ' + name), (result && result.code) || 'Error');
      }
    }
  }
  window.__qa06BytesToBase64 = bytesToBase64;
  window.__qa06InstallProxyDirectory = () => {
    window.__dir = new ProxyDirectoryHandle();
    window.showDirectoryPicker = async () => window.__dir;
    window.__confirmMessages = [];
    window.__confirmDecision = true;
    window.confirm = message => { window.__confirmMessages.push(message); return window.__confirmDecision; };
  };
})();
`;

function createSharedNodeDisk(initialFiles) {
  const files = new Map(Object.entries(initialFiles).map(([name, base64]) => [name, Buffer.from(base64, 'base64')]));
  const removed = [];
  const hooks = { beforeEntries: null, beforeRead: null, beforeWrite: null, beforeRemove: null };
  const disk = {
    files,
    removed,
    hooks,
    names: () => Array.from(files.keys()).sort(),
    snapshot: () => Object.fromEntries(Array.from(files.entries()).map(([name, buf]) => [name, buf.toString('base64')])),
    text: name => files.has(name) ? files.get(name).toString('utf8') : null,
    bind: async page => {
      await page.exposeFunction('__diskEntries', async () => {
        if (hooks.beforeEntries) await hooks.beforeEntries(disk);
        return Array.from(files.keys()).sort();
      });
      await page.exposeFunction('__diskHas', async name => files.has(name));
      await page.exposeFunction('__diskRead', async name => {
        if (hooks.beforeRead) await hooks.beforeRead(name, disk);
        if (!files.has(name)) return null;
        return files.get(name).toString('base64');
      });
      await page.exposeFunction('__diskWrite', async (name, base64) => {
        if (hooks.beforeWrite) await hooks.beforeWrite(name, disk);
        files.set(name, Buffer.from(base64, 'base64'));
        return true;
      });
      await page.exposeFunction('__diskRemove', async name => {
        if (hooks.beforeRemove) await hooks.beforeRemove(name, disk);
        if (!files.has(name)) return { ok: false, code: 'NotFoundError', message: 'file not found: ' + name };
        files.delete(name);
        removed.push(name);
        return { ok: true };
      });
    }
  };
  return disk;
}

async function qa06NormalizeOriginalToStandardName(page) {
  await page.evaluate(() => {
    const H = window.__lb;
    const dir = window.__dir;
    const meta = H.readDirMeta(dir).metas[0];
    const standardName = '20261217-100000-style-packs-11111111-1111-4111-8111-111111111111.dycbak';
    if (meta.fileName === standardName) return;
    const bytes = dir._files.get(meta.fileName).slice();
    const updated = { ...meta, fileName: standardName };
    dir._files.delete(meta.fileName);
    dir._files.delete(meta.fileName + '.meta.json');
    dir._files.set(standardName, bytes);
    dir._files.set(standardName + '.meta.json', H.enc.encode(JSON.stringify(updated)));
  });
}

async function withTwoTabs(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-qa06-two-tabs-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const pageA = await context.newPage();
  const pageB = await context.newPage();
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>backup center qa06 two tabs</title>');
    for (const page of [pageA, pageB]) {
      page.setDefaultTimeout(12000);
      await page.goto(pathToFileURL(html).href);
      await loadModules(page);
      await page.addScriptTag({ content: HARNESS });
    }
    await seedSyntheticState(pageA);
    await qa06NormalizeOriginalToStandardName(pageA);
    const seeded = await pageA.evaluate(() => {
      const bytesToBase64 = bytes => {
        let binary = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        return btoa(binary);
      };
      const files = {};
      for (const [name, bytes] of window.__dir._files.entries()) files[name] = bytesToBase64(bytes);
      return { files, meta: window.__lb.readDirMeta(window.__dir).metas[0] };
    });
    const disk = createSharedNodeDisk(seeded.files);
    for (const page of [pageA, pageB]) {
      await disk.bind(page);
      await page.addScriptTag({ content: QA06_PROXY_DIRECTORY_SCRIPT });
      await page.evaluate(() => window.__qa06InstallProxyDirectory());
      await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/local-backup-center-ui.js') });
    }
    await run({ pageA, pageB, disk, seededMeta: seeded.meta, root });
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}

function qa06RowByFileName(panel, fileName) {
  return panel.locator('div[data-file-name="' + fileName + '"]');
}

async function qa06WaitStatusText(page, pattern) {
  try {
    await page.waitForFunction(text => {
      const node = document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]');
      return Boolean(node) && new RegExp(text).test(node.textContent);
    }, pattern, { timeout: 20000 });
  } catch (error) {
    const status = await page.evaluate(() => document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]')?.textContent || '(no status)');
    throw new Error('QA06 status wait failed for ' + pattern + '; actual status: ' + status);
  }
}

async function qa06ReadPanelState(page) {
  return await page.evaluate(() => {
    const panelNode = document.querySelector('[role="dialog"][aria-label="本地备份中心"]');
    return {
      status: panelNode.querySelector('[role="status"]').textContent,
      deleteButtons: Array.from(panelNode.querySelectorAll('button')).filter(button => button.textContent === '删除备份').length,
      fileLines: Array.from(panelNode.querySelectorAll('div')).filter(div => div.textContent.startsWith('文件：')).map(div => div.textContent.slice(3)),
      confirmMessages: window.__confirmMessages.slice()
    };
  });
}

test('QA-06 auto-recovered orphan shows filename and provenance and deletes only the orphan copy', { timeout: 90000 }, async () => {
  await withRestorePage(async page => {
    await seedSyntheticState(page);
    await qa06NormalizeOriginalToStandardName(page);
    await page.evaluate(() => {
      const dir = window.__dir;
      const meta = window.__lb.readDirMeta(dir).metas[0];
      const originalName = meta.fileName;
      const q = {
        originalName,
        originalSidecarName: originalName + '.meta.json',
        originalArchive: Array.from(dir._files.get(originalName)),
        originalSidecar: window.__lb.dec.decode(dir._files.get(originalName + '.meta.json')),
        orphanName: 'copy-style-packs-orphan-qa06.dycbak',
        keepName: 'qa06-keep-me.txt'
      };
      dir._files.set(q.orphanName, dir._files.get(originalName).slice());
      dir._files.set(q.keepName, new TextEncoder().encode('QA06_KEEP_SENTINEL'));
      window.__qa06 = q;
      window.__confirmMessages = [];
      window.__confirmDecision = false;
      window.confirm = message => { window.__confirmMessages.push(message); return window.__confirmDecision; };
    });
    await loadModules(page, { includeUi: true });
    await page.getByRole('button', { name: '本地备份中心' }).click();
    const panel = page.getByRole('dialog', { name: '本地备份中心' });
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await panel.locator('div[data-file-name="copy-style-packs-orphan-qa06.dycbak"]').waitFor();

    const q = await page.evaluate(() => window.__qa06);
    const orphanRow = qa06RowByFileName(panel, q.orphanName);
    const originalRow = qa06RowByFileName(panel, q.originalName);
    const afterRefresh = await page.evaluate(() => {
      const H = window.__lb;
      const dir = window.__dir;
      const q = window.__qa06;
      const panelNode = document.querySelector('[role="dialog"][aria-label="本地备份中心"]');
      return {
        status: panelNode.querySelector('[role="status"]').textContent,
        orphanSidecar: JSON.parse(H.dec.decode(dir._files.get(q.orphanName + '.meta.json'))),
        originalSidecarText: H.dec.decode(dir._files.get(q.originalSidecarName)),
        orphanSidecarCount: H.readDirMeta(dir).metas.filter(item => item.fileName === q.orphanName).length,
        deleteButtons: Array.from(panelNode.querySelectorAll('button')).filter(button => button.textContent === '删除备份').length,
        panelText: panelNode.innerText
      };
    });
    assert.match(afterRefresh.status, /已自动找回1份缺少索引的完整备份。/);
    assert.equal(afterRefresh.orphanSidecar.origin, 'auto-recovered');
    assert.ok(Number.isFinite(Date.parse(afterRefresh.orphanSidecar.recoveredAt)));
    assert.equal(afterRefresh.orphanSidecar.fileName, q.orphanName);
    assert.equal(afterRefresh.orphanSidecar.verified, true);
    assert.equal(afterRefresh.orphanSidecarCount, 1);
    assert.equal(afterRefresh.originalSidecarText, q.originalSidecar);
    assert.equal(afterRefresh.deleteButtons, 2);
    assert.equal((afterRefresh.panelText.match(/目标样式包版本/g) || []).length >= 2, true);

    const orphanTitle = await orphanRow.locator('strong').innerText();
    const originalTitle = await originalRow.locator('strong').innerText();
    // UI-03: the main history row only shows time / category / description / actions; provenance lives in details.
    assert.doesNotMatch(orphanTitle, /自动找回|旧版来源未记录/);
    assert.doesNotMatch(originalTitle, /自动找回|旧版来源未记录/);
    assert.equal(await orphanRow.locator('details').evaluate(node => node.open), false, '技术详情默认收起');
    assert.equal(await originalRow.locator('details').evaluate(node => node.open), false, '技术详情默认收起');
    await orphanRow.locator('summary').click();
    await originalRow.locator('summary').click();
    assert.match(await orphanRow.locator('details').innerText(), /来源：自动找回（缺少索引的完整备份）/);
    assert.match(await orphanRow.locator('details').innerText(), /找回时间：/);
    assert.match(await originalRow.locator('details').innerText(), /来源：未记录/);
    assert.doesNotMatch(await originalRow.locator('details').innerText(), /自动找回|疑似/);
    assert.equal(await orphanRow.getByText('文件：' + q.orphanName, { exact: true }).count(), 1);
    assert.equal(await originalRow.getByText('文件：' + q.originalName, { exact: true }).count(), 1);

    // Cancel: nothing changes on disk and the confirmation shows the selected file name.
    await orphanRow.getByRole('button', { name: '删除备份' }).click();
    await page.waitForTimeout(200);
    const cancelled = await page.evaluate(() => {
      const H = window.__lb;
      const dir = window.__dir;
      const q = window.__qa06;
      const orphanMeta = JSON.parse(H.dec.decode(dir._files.get(q.orphanName + '.meta.json')));
      return {
        confirmMessage: window.__confirmMessages[window.__confirmMessages.length - 1],
        orphanTimeText: new Date(orphanMeta.createdAt).toLocaleString(),
        orphanDescription: orphanMeta.description,
        orphanFileName: orphanMeta.fileName,
        removeCalls: dir._removeCalls.slice(),
        orphanExists: dir._files.has(q.orphanName),
        orphanSidecarExists: dir._files.has(q.orphanName + '.meta.json'),
        originalSame: JSON.stringify(Array.from(dir._files.get(q.originalName))) === JSON.stringify(q.originalArchive),
        originalSidecarSame: H.dec.decode(dir._files.get(q.originalSidecarName)) === q.originalSidecar,
        keepSame: H.dec.decode(dir._files.get(q.keepName)) === 'QA06_KEEP_SENTINEL'
      };
    });
    assert.equal(cancelled.confirmMessage,
      '永久删除这份本机样式包备份？\n' +
      '备份时间：' + cancelled.orphanTimeText + '\n' +
      '备份类别：样式包\n' +
      '备份说明：' + cancelled.orphanDescription + '\n' +
      '文件：' + cancelled.orphanFileName + '\n' +
      '删除后无法恢复这份备份。不会删除当前项目数据，也不会影响其他备份。');
    assert.equal(cancelled.orphanFileName, 'copy-style-packs-orphan-qa06.dycbak');
    assert.equal(cancelled.confirmMessage.includes('\\n'), false);
    assert.deepEqual(cancelled.removeCalls, []);
    assert.equal(cancelled.orphanExists, true);
    assert.equal(cancelled.orphanSidecarExists, true);
    assert.equal(cancelled.originalSame, true);
    assert.equal(cancelled.originalSidecarSame, true);
    assert.equal(cancelled.keepSame, true);

    // Confirm: only the selected orphan archive and its own sidecar are removed.
    await page.evaluate(() => { window.__confirmDecision = true; });
    await orphanRow.getByRole('button', { name: '删除备份' }).click();
    await qa06WaitStatusText(page, '所选备份及其历史索引已删除');
    const deleted = await page.evaluate(async () => {
      const H = window.__lb;
      const dir = window.__dir;
      const q = window.__qa06;
      const panelNode = document.querySelector('[role="dialog"][aria-label="本地备份中心"]');
      const packs = await H.readAll('douyin_style_packs_db', 'packs');
      return {
        status: panelNode.querySelector('[role="status"]').textContent,
        removeCalls: dir._removeCalls.slice(),
        fileNames: Array.from(dir._files.keys()).sort(),
        originalSame: JSON.stringify(Array.from(dir._files.get(q.originalName))) === JSON.stringify(q.originalArchive),
        originalSidecarSame: H.dec.decode(dir._files.get(q.originalSidecarName)) === q.originalSidecar,
        keepSame: H.dec.decode(dir._files.get(q.keepName)) === 'QA06_KEEP_SENTINEL',
        deleteButtons: Array.from(panelNode.querySelectorAll('button')).filter(button => button.textContent === '删除备份').length,
        orphanFileLineCount: Array.from(panelNode.querySelectorAll('div')).filter(div => div.textContent === '文件：' + q.orphanName).length,
        packs: packs.map(row => ({ id: row.id, name: row.name, color: row.style?.color })).sort((a, b) => a.id.localeCompare(b.id)),
        unrelated: localStorage.getItem('douyin_autosave_project_id'),
        journal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1'),
        stageDbs: (await indexedDB.databases()).map(item => item.name).filter(name => name.startsWith('__phase0_restore__'))
      };
    });
    assert.match(deleted.status, /所选备份及其历史索引已删除/);
    assert.deepEqual(deleted.removeCalls, [q.orphanName + '.meta.json', q.orphanName]);
    assert.equal(deleted.fileNames.includes(q.orphanName), false);
    assert.equal(deleted.fileNames.includes(q.orphanName + '.meta.json'), false);
    assert.equal(deleted.fileNames.includes(q.originalName), true);
    assert.equal(deleted.fileNames.includes(q.originalName + '.meta.json'), true);
    assert.equal(deleted.originalSame, true);
    assert.equal(deleted.originalSidecarSame, true);
    assert.equal(deleted.keepSame, true);
    assert.equal(deleted.deleteButtons, 1);
    assert.equal(deleted.orphanFileLineCount, 0);
    assert.deepEqual(deleted.packs, CURRENT_PACKS.map(row => ({ id: row.id, name: row.name, color: row.style.color })).sort((a, b) => a.id.localeCompare(b.id)));
    assert.equal(deleted.unrelated, 'UNRELATED_SETTING_SENTINEL');
    assert.equal(deleted.journal, null);
    assert.deepEqual(deleted.stageDbs, []);

    // Refresh: no duplicate rows and no stale warnings.
    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    await qa06WaitStatusText(page, '历史记录已刷新');
    const refreshed = await page.evaluate(() => {
      const panelNode = document.querySelector('[role="dialog"][aria-label="本地备份中心"]');
      return {
        status: panelNode.querySelector('[role="status"]').textContent,
        deleteButtons: Array.from(panelNode.querySelectorAll('button')).filter(button => button.textContent === '删除备份').length,
        fileLines: Array.from(panelNode.querySelectorAll('div')).filter(div => div.textContent.startsWith('文件：')).map(div => div.textContent.slice(3))
      };
    });
    assert.match(refreshed.status, /历史记录已刷新/);
    assert.doesNotMatch(refreshed.status, /已自动找回/);
    assert.doesNotMatch(refreshed.status, /无法验证/);
    assert.doesNotMatch(refreshed.status, /索引文件无法读取/);
    assert.equal(refreshed.deleteButtons, 1);
    assert.deepEqual(refreshed.fileLines, [q.originalName]);

    // Normal backup deletion regression: delete the original standard-named backup as well.
    await originalRow.getByRole('button', { name: '删除备份' }).click();
    await qa06WaitStatusText(page, '所选备份及其历史索引已删除');
    const normalDeleted = await page.evaluate(() => {
      const H = window.__lb;
      const dir = window.__dir;
      const q = window.__qa06;
      const panelNode = document.querySelector('[role="dialog"][aria-label="本地备份中心"]');
      return {
        fileNames: Array.from(dir._files.keys()).sort(),
        keepSame: H.dec.decode(dir._files.get(q.keepName)) === 'QA06_KEEP_SENTINEL',
        deleteButtons: Array.from(panelNode.querySelectorAll('button')).filter(button => button.textContent === '删除备份').length,
        panelText: panelNode.innerText
      };
    });
    assert.deepEqual(normalDeleted.fileNames, [q.keepName]);
    assert.equal(normalDeleted.keepSame, true);
    assert.equal(normalDeleted.deleteButtons, 0);
    assert.match(normalDeleted.panelText, /这个文件夹中还没有备份记录/);
  });
});

test('QA-06 legacy no-origin records show a suspected label, allow verified compatibility deletion, and reject unverified non-standard records', { timeout: 90000 }, async () => {
  await withRestorePage(async page => {
    await seedSyntheticState(page);
    await qa06NormalizeOriginalToStandardName(page);
    await page.evaluate(() => {
      const H = window.__lb;
      const dir = window.__dir;
      const meta = H.readDirMeta(dir).metas[0];
      const originalName = meta.fileName;
      const legacyName = 'legacy-style-packs-copy-qa06.dycbak';
      const unverifiedName = 'unverified-style-packs-copy-qa06.dycbak';
      const legacyMeta = {
        ...meta,
        fileName: legacyName,
        description: '旧版找回记录',
        verified: true,
        verifiedAt: '2026-12-17T10:00:00.000Z',
        isProtection: false
      };
      const unverifiedMeta = {
        ...meta,
        fileName: unverifiedName,
        description: '未验证的非标准命名记录',
        verified: false,
        isProtection: false
      };
      dir._files.set(legacyName, dir._files.get(originalName).slice());
      dir._files.set(legacyName + '.meta.json', H.enc.encode(JSON.stringify(legacyMeta)));
      dir._files.set(unverifiedName, dir._files.get(originalName).slice());
      dir._files.set(unverifiedName + '.meta.json', H.enc.encode(JSON.stringify(unverifiedMeta)));
      dir._files.set('qa06-keep-me.txt', new TextEncoder().encode('QA06_KEEP_SENTINEL'));
      window.__qa06 = {
        originalName,
        originalSidecarName: originalName + '.meta.json',
        originalArchive: Array.from(dir._files.get(originalName)),
        originalSidecar: H.dec.decode(dir._files.get(originalName + '.meta.json')),
        legacyName,
        unverifiedName,
        keepName: 'qa06-keep-me.txt'
      };
      window.__confirmMessages = [];
      window.confirm = message => { window.__confirmMessages.push(message); return true; };
    });
    await loadModules(page, { includeUi: true });
    await page.getByRole('button', { name: '本地备份中心' }).click();
    const panel = page.getByRole('dialog', { name: '本地备份中心' });
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await panel.locator('div[data-file-name="legacy-style-packs-copy-qa06.dycbak"]').waitFor();
    const q = await page.evaluate(() => window.__qa06);

    const initial = await page.evaluate(() => {
      const panelNode = document.querySelector('[role="dialog"][aria-label="本地备份中心"]');
      return {
        status: panelNode.querySelector('[role="status"]').textContent,
        deleteButtons: Array.from(panelNode.querySelectorAll('button')).filter(button => button.textContent === '删除备份').length
      };
    });
    assert.doesNotMatch(initial.status, /已自动找回/);
    assert.equal(initial.deleteButtons, 3);
    const legacyRow = qa06RowByFileName(panel, q.legacyName);
    const unverifiedRow = qa06RowByFileName(panel, q.unverifiedName);
    const originalRow = qa06RowByFileName(panel, q.originalName);
    // UI-03: main row titles never claim a provenance; the details area keeps the QA-06 source marker.
    assert.doesNotMatch(await legacyRow.locator('strong').innerText(), /自动找回|旧版来源未记录/);
    assert.doesNotMatch(await unverifiedRow.locator('strong').innerText(), /自动找回|旧版来源未记录/);
    assert.doesNotMatch(await originalRow.locator('strong').innerText(), /自动找回|旧版来源未记录/);
    await legacyRow.locator('summary').click();
    await unverifiedRow.locator('summary').click();
    await originalRow.locator('summary').click();
    assert.match(await legacyRow.locator('details').innerText(), /来源：旧版来源未记录（疑似自动找回）/);
    assert.doesNotMatch(await unverifiedRow.locator('details').innerText(), /自动找回|疑似/);
    assert.match(await unverifiedRow.locator('details').innerText(), /来源：未记录/);
    assert.doesNotMatch(await originalRow.locator('details').innerText(), /自动找回|疑似/);
    assert.match(await originalRow.locator('details').innerText(), /来源：未记录/);

    // Legacy verified record deletes through the compatibility branch.
    await qa06RowByFileName(panel, q.legacyName).getByRole('button', { name: '删除备份' }).click();
    await qa06WaitStatusText(page, '所选备份及其历史索引已删除');
    const afterLegacyDelete = await page.evaluate(() => {
      const H = window.__lb;
      const dir = window.__dir;
      const q = window.__qa06;
      return {
        removeCalls: dir._removeCalls.slice(),
        legacyExists: dir._files.has(q.legacyName),
        legacySidecarExists: dir._files.has(q.legacyName + '.meta.json'),
        unverifiedExists: dir._files.has(q.unverifiedName),
        unverifiedSidecarExists: dir._files.has(q.unverifiedName + '.meta.json'),
        originalSame: JSON.stringify(Array.from(dir._files.get(q.originalName))) === JSON.stringify(q.originalArchive),
        originalSidecarSame: H.dec.decode(dir._files.get(q.originalSidecarName)) === q.originalSidecar,
        keepSame: H.dec.decode(dir._files.get(q.keepName)) === 'QA06_KEEP_SENTINEL',
        deleteButtons: Array.from(document.querySelectorAll('[role="dialog"][aria-label="本地备份中心"] button')).filter(button => button.textContent === '删除备份').length
      };
    });
    assert.deepEqual(afterLegacyDelete.removeCalls, [q.legacyName + '.meta.json', q.legacyName]);
    assert.equal(afterLegacyDelete.legacyExists, false);
    assert.equal(afterLegacyDelete.legacySidecarExists, false);
    assert.equal(afterLegacyDelete.unverifiedExists, true);
    assert.equal(afterLegacyDelete.unverifiedSidecarExists, true);
    assert.equal(afterLegacyDelete.originalSame, true);
    assert.equal(afterLegacyDelete.originalSidecarSame, true);
    assert.equal(afterLegacyDelete.keepSame, true);
    assert.equal(afterLegacyDelete.deleteButtons, 2);

    // Unverified non-standard record is rejected before any deletion, and automatic refresh stays consistent.
    await qa06RowByFileName(panel, q.unverifiedName).getByRole('button', { name: '删除备份' }).click();
    await qa06WaitStatusText(page, '删除备份已停止：所选记录与当前文件不一致。请刷新历史记录后重新选择。');
    const afterRejected = await page.evaluate(() => {
      const H = window.__lb;
      const dir = window.__dir;
      const q = window.__qa06;
      const panelNode = document.querySelector('[role="dialog"][aria-label="本地备份中心"]');
      return {
        status: panelNode.querySelector('[role="status"]').textContent,
        removeCalls: dir._removeCalls.slice(),
        unverifiedExists: dir._files.has(q.unverifiedName),
        unverifiedSidecarExists: dir._files.has(q.unverifiedName + '.meta.json'),
        originalSame: JSON.stringify(Array.from(dir._files.get(q.originalName))) === JSON.stringify(q.originalArchive),
        keepSame: H.dec.decode(dir._files.get(q.keepName)) === 'QA06_KEEP_SENTINEL',
        deleteButtons: Array.from(panelNode.querySelectorAll('button')).filter(button => button.textContent === '删除备份').length,
        fileLines: Array.from(panelNode.querySelectorAll('div')).filter(div => div.textContent.startsWith('文件：')).map(div => div.textContent.slice(3))
      };
    });
    assert.equal(afterRejected.status,
      '删除备份已停止：所选记录与当前文件不一致。请刷新历史记录后重新选择。\n' +
      '如果归档文件仍存在，刷新历史记录后会重新核验并找回，不会把未删除文件误报为已删除。');
    assert.deepEqual(afterRejected.removeCalls, [q.legacyName + '.meta.json', q.legacyName]);
    assert.equal(afterRejected.unverifiedExists, true);
    assert.equal(afterRejected.unverifiedSidecarExists, true);
    assert.equal(afterRejected.originalSame, true);
    assert.equal(afterRejected.keepSame, true);
    assert.equal(afterRejected.deleteButtons, 2);
    assert.deepEqual(afterRejected.fileLines.slice().sort(), [q.originalName, q.unverifiedName].sort());

    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    await qa06WaitStatusText(page, '历史记录已刷新');
    const refreshed = await qa06ReadPanelState(page);
    assert.equal(refreshed.deleteButtons, 2);
    assert.deepEqual(refreshed.fileLines.slice().sort(), [q.originalName, q.unverifiedName].sort());
    assert.doesNotMatch(refreshed.status, /已自动找回|无法验证|索引文件无法读取/);
  });
});

test('QA-06 concurrent refresh of the same orphan recovers one record, rejects stale identity and deletes only the orphan', { timeout: 120000 }, async () => {
  await withTwoTabs(async ({ pageA, pageB, disk, seededMeta }) => {
    const orphanName = 'copy-style-packs-orphan-qa06.dycbak';
    const originalName = seededMeta.fileName;
    const keepName = 'qa06-keep-me.txt';
    disk.files.set(orphanName, Buffer.from(disk.files.get(originalName)));
    disk.files.set(keepName, Buffer.from('QA06_KEEP_SENTINEL'));
    const originalArchiveB64 = disk.files.get(originalName).toString('base64');
    const originalSidecarText = disk.text(originalName + '.meta.json');

    let writeArrivals = 0;
    let releaseWrites;
    const writesBarrier = new Promise(resolve => { releaseWrites = resolve; });
    disk.hooks.beforeWrite = async name => {
      if (name === orphanName + '.meta.json') {
        writeArrivals++;
        if (writeArrivals === 2) releaseWrites();
        await writesBarrier;
      }
    };

    await pageA.getByRole('button', { name: '本地备份中心' }).click();
    await pageB.getByRole('button', { name: '本地备份中心' }).click();
    const panelA = pageA.getByRole('dialog', { name: '本地备份中心' });
    const panelB = pageB.getByRole('dialog', { name: '本地备份中心' });
    await Promise.all([
      panelA.getByRole('button', { name: '选择备份文件夹' }).click(),
      panelB.getByRole('button', { name: '选择备份文件夹' }).click()
    ]);
    await qa06WaitStatusText(pageA, '已自动找回1份缺少索引的完整备份');
    await qa06WaitStatusText(pageB, '已自动找回1份缺少索引的完整备份');

    const stateA = await qa06ReadPanelState(pageA);
    const stateB = await qa06ReadPanelState(pageB);
    for (const state of [stateA, stateB]) {
      assert.equal(state.deleteButtons, 2);
      assert.equal(state.fileLines.filter(name => name === orphanName).length, 1);
      assert.equal(state.fileLines.filter(name => name === originalName).length, 1);
    }
    const sidecar = JSON.parse(disk.text(orphanName + '.meta.json'));
    assert.equal(sidecar.origin, 'auto-recovered');
    assert.ok(Number.isFinite(Date.parse(sidecar.recoveredAt)));
    assert.equal(sidecar.fileName, orphanName);
    assert.equal(disk.text(originalName + '.meta.json'), originalSidecarText);

    await qa06RowByFileName(panelA, orphanName).getByRole('button', { name: '删除备份' }).click();
    await pageA.waitForFunction(() => {
      const node = document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]');
      return Boolean(node) && (node.textContent.startsWith('所选备份及其历史索引已删除') || node.textContent.startsWith('删除备份未完成：') || node.textContent.startsWith('删除备份已停止：'));
    });
    const afterA = await qa06ReadPanelState(pageA);
    if (afterA.status.startsWith('所选备份及其历史索引已删除')) {
      assert.deepEqual(disk.removed.slice(), [orphanName + '.meta.json', orphanName]);
      assert.equal(disk.files.has(orphanName), false);
      await qa06RowByFileName(panelB, orphanName).getByRole('button', { name: '删除备份' }).click();
      await pageB.waitForFunction(() => {
        const node = document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]');
        return Boolean(node) && (node.textContent.startsWith('所选备份及其历史索引已删除') || node.textContent.startsWith('删除备份未完成：') || node.textContent.startsWith('删除备份已停止：'));
      });
      const afterB = await qa06ReadPanelState(pageB);
      assert.match(afterB.status, /^删除备份已停止：所选记录与当前文件不一致。/);
      assert.deepEqual(disk.removed.slice(), [orphanName + '.meta.json', orphanName]);
    } else {
      assert.match(afterA.status, /^删除备份已停止：所选记录与当前文件不一致。/);
      assert.deepEqual(disk.removed.slice(), []);
      assert.equal(disk.files.has(orphanName), true);
      await qa06RowByFileName(panelB, orphanName).getByRole('button', { name: '删除备份' }).click();
      await qa06WaitStatusText(pageB, '所选备份及其历史索引已删除');
      assert.deepEqual(disk.removed.slice(), [orphanName + '.meta.json', orphanName]);
    }
    assert.equal(disk.files.get(originalName).toString('base64'), originalArchiveB64);
    assert.equal(disk.text(originalName + '.meta.json'), originalSidecarText);
    assert.equal(disk.text(keepName), 'QA06_KEEP_SENTINEL');

    for (const page of [pageA, pageB]) {
      await page.getByRole('dialog', { name: '本地备份中心' }).getByRole('button', { name: '刷新历史记录' }).click();
      await qa06WaitStatusText(page, '历史记录已刷新');
      const state = await qa06ReadPanelState(page);
      assert.equal(state.deleteButtons, 1);
      assert.deepEqual(state.fileLines, [originalName]);
      assert.doesNotMatch(state.status, /已自动找回|无法验证|索引文件无法读取/);
    }
  });
});

test('QA-06 refreshing while another tab is still writing the sidecar keeps one record and fails closed on stale identity', { timeout: 120000 }, async () => {
  await withTwoTabs(async ({ pageA, pageB, disk, seededMeta }) => {
    const orphanName = 'pending-style-packs-orphan-qa06.dycbak';
    const originalName = seededMeta.fileName;
    const keepName = 'qa06-keep-me.txt';
    disk.files.set(orphanName, Buffer.from(disk.files.get(originalName)));
    disk.files.set(keepName, Buffer.from('QA06_KEEP_SENTINEL'));
    const originalArchiveB64 = disk.files.get(originalName).toString('base64');
    const originalSidecarText = disk.text(originalName + '.meta.json');

    let releaseFirstWrite;
    const firstWriteGate = new Promise(resolve => { releaseFirstWrite = resolve; });
    let firstWriteReached;
    const reached = new Promise(resolve => { firstWriteReached = resolve; });
    let gated = false;
    disk.hooks.beforeWrite = async name => {
      if (name === orphanName + '.meta.json' && !gated) {
        gated = true;
        firstWriteReached();
        await firstWriteGate;
      }
    };

    await pageA.getByRole('button', { name: '本地备份中心' }).click();
    await pageB.getByRole('button', { name: '本地备份中心' }).click();
    const panelA = pageA.getByRole('dialog', { name: '本地备份中心' });
    const panelB = pageB.getByRole('dialog', { name: '本地备份中心' });

    const chooseA = panelA.getByRole('button', { name: '选择备份文件夹' }).click();
    await reached;
    await panelB.getByRole('button', { name: '选择备份文件夹' }).click();
    await qa06WaitStatusText(pageB, '已自动找回1份缺少索引的完整备份');
    const sidecarFromB = JSON.parse(disk.text(orphanName + '.meta.json'));
    assert.equal(sidecarFromB.origin, 'auto-recovered');

    releaseFirstWrite();
    await chooseA;
    await qa06WaitStatusText(pageA, '已自动找回1份缺少索引的完整备份');
    const sidecarFromA = JSON.parse(disk.text(orphanName + '.meta.json'));
    assert.equal(sidecarFromA.origin, 'auto-recovered');
    assert.ok(Number.isFinite(Date.parse(sidecarFromA.recoveredAt)));

    for (const page of [pageA, pageB]) {
      const state = await qa06ReadPanelState(page);
      assert.equal(state.deleteButtons, 2);
      assert.equal(state.fileLines.filter(name => name === orphanName).length, 1);
      assert.equal(state.fileLines.filter(name => name === originalName).length, 1);
    }

    // Tab A wrote last, so its snapshot matches disk; tab B's snapshot must fail closed if stale.
    await qa06RowByFileName(panelA, orphanName).getByRole('button', { name: '删除备份' }).click();
    await qa06WaitStatusText(pageA, '所选备份及其历史索引已删除');
    assert.deepEqual(disk.removed.slice(), [orphanName + '.meta.json', orphanName]);
    await qa06RowByFileName(panelB, orphanName).getByRole('button', { name: '删除备份' }).click();
    await pageB.waitForFunction(() => {
      const node = document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]');
      return Boolean(node) && (node.textContent.startsWith('所选备份及其历史索引已删除') || node.textContent.startsWith('删除备份未完成：') || node.textContent.startsWith('删除备份已停止：'));
    });
    const afterB = await qa06ReadPanelState(pageB);
    assert.match(afterB.status, /^删除备份已停止：所选记录与当前文件不一致。/);
    assert.deepEqual(disk.removed.slice(), [orphanName + '.meta.json', orphanName]);
    assert.equal(disk.files.get(originalName).toString('base64'), originalArchiveB64);
    assert.equal(disk.text(originalName + '.meta.json'), originalSidecarText);
    assert.equal(disk.text(keepName), 'QA06_KEEP_SENTINEL');

    for (const page of [pageA, pageB]) {
      await page.getByRole('dialog', { name: '本地备份中心' }).getByRole('button', { name: '刷新历史记录' }).click();
      await qa06WaitStatusText(page, '历史记录已刷新');
      const state = await qa06ReadPanelState(page);
      assert.equal(state.deleteButtons, 1);
      assert.deepEqual(state.fileLines, [originalName]);
    }
  });
});

test('QA-06 deleting while another tab refreshes leaves the original untouched and resolves to a consistent history', { timeout: 120000 }, async () => {
  await withTwoTabs(async ({ pageA, pageB, disk, seededMeta }) => {
    const orphanName = 'delete-vs-refresh-style-packs-qa06.dycbak';
    const originalName = seededMeta.fileName;
    const keepName = 'qa06-keep-me.txt';
    disk.files.set(orphanName, Buffer.from(disk.files.get(originalName)));
    disk.files.set(keepName, Buffer.from('QA06_KEEP_SENTINEL'));
    const originalArchiveB64 = disk.files.get(originalName).toString('base64');
    const originalSidecarText = disk.text(originalName + '.meta.json');

    await pageA.getByRole('button', { name: '本地备份中心' }).click();
    await pageB.getByRole('button', { name: '本地备份中心' }).click();
    const panelA = pageA.getByRole('dialog', { name: '本地备份中心' });
    const panelB = pageB.getByRole('dialog', { name: '本地备份中心' });
    await panelA.getByRole('button', { name: '选择备份文件夹' }).click();
    await qa06WaitStatusText(pageA, '已自动找回1份缺少索引的完整备份');
    await panelB.getByRole('button', { name: '选择备份文件夹' }).click();
    await qa06WaitStatusText(pageB, '历史记录已刷新');

    let releaseRead;
    const readGate = new Promise(resolve => { releaseRead = resolve; });
    let readReached;
    const reached = new Promise(resolve => { readReached = resolve; });
    let paused = false;
    disk.hooks.beforeRead = async name => {
      if (name === orphanName && !paused) {
        paused = true;
        readReached();
        await readGate;
      }
    };

    await panelB.getByRole('button', { name: '刷新历史记录' }).click();
    await reached;
    await qa06RowByFileName(panelA, orphanName).getByRole('button', { name: '删除备份' }).click();
    await qa06WaitStatusText(pageA, '所选备份及其历史索引已删除');
    assert.equal(disk.files.has(orphanName), false);
    assert.equal(disk.files.has(orphanName + '.meta.json'), false);
    releaseRead();
    await qa06RowByFileName(panelB, orphanName).locator('details').getByText(/备份文件缺失或为空/).waitFor({ state: 'attached' });
    const stateB = await qa06ReadPanelState(pageB);
    assert.equal(stateB.fileLines.filter(name => name === orphanName).length, 1);
    assert.equal(stateB.fileLines.filter(name => name === originalName).length, 1);
    assert.equal(stateB.deleteButtons, 2);
    assert.deepEqual(disk.removed.slice(), [orphanName + '.meta.json', orphanName]);
    assert.equal(disk.files.get(originalName).toString('base64'), originalArchiveB64);
    assert.equal(disk.text(originalName + '.meta.json'), originalSidecarText);
    assert.equal(disk.text(keepName), 'QA06_KEEP_SENTINEL');

    await panelB.getByRole('button', { name: '刷新历史记录' }).click();
    await panelB.getByText('文件：' + orphanName, { exact: true }).waitFor({ state: 'detached' });
    const finalB = await qa06ReadPanelState(pageB);
    assert.equal(finalB.deleteButtons, 1);
    assert.deepEqual(finalB.fileLines, [originalName]);
  });
});

test('QA-06 simultaneous deletion of the same orphan by two tabs removes it once and fails the second tab closed', { timeout: 120000 }, async () => {
  await withTwoTabs(async ({ pageA, pageB, disk, seededMeta }) => {
    const orphanName = 'double-delete-style-packs-qa06.dycbak';
    const originalName = seededMeta.fileName;
    const keepName = 'qa06-keep-me.txt';
    disk.files.set(orphanName, Buffer.from(disk.files.get(originalName)));
    disk.files.set(keepName, Buffer.from('QA06_KEEP_SENTINEL'));
    const originalArchiveB64 = disk.files.get(originalName).toString('base64');
    const originalSidecarText = disk.text(originalName + '.meta.json');

    await pageA.getByRole('button', { name: '本地备份中心' }).click();
    await pageB.getByRole('button', { name: '本地备份中心' }).click();
    const panelA = pageA.getByRole('dialog', { name: '本地备份中心' });
    const panelB = pageB.getByRole('dialog', { name: '本地备份中心' });
    await panelA.getByRole('button', { name: '选择备份文件夹' }).click();
    await qa06WaitStatusText(pageA, '已自动找回1份缺少索引的完整备份');
    await panelB.getByRole('button', { name: '选择备份文件夹' }).click();
    await qa06WaitStatusText(pageB, '历史记录已刷新');

    let arrivals = 0;
    let releaseBarrier;
    const barrier = new Promise(resolve => { releaseBarrier = resolve; });
    disk.hooks.beforeRemove = async name => {
      if (name === orphanName + '.meta.json') {
        arrivals++;
        if (arrivals === 2) releaseBarrier();
        await barrier;
      }
    };

    await Promise.all([
      qa06RowByFileName(panelA, orphanName).getByRole('button', { name: '删除备份' }).click(),
      qa06RowByFileName(panelB, orphanName).getByRole('button', { name: '删除备份' }).click()
    ]);
    for (const page of [pageA, pageB]) {
      await page.waitForFunction(() => {
        const node = document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]');
        return Boolean(node) && (node.textContent.startsWith('所选备份及其历史索引已删除') || node.textContent.startsWith('删除备份未完成：') || node.textContent.startsWith('删除备份已停止：'));
      });
    }
    const stateA = await qa06ReadPanelState(pageA);
    const stateB = await qa06ReadPanelState(pageB);
    const successes = [stateA, stateB].filter(state => state.status.startsWith('所选备份及其历史索引已删除')).length;
    assert.equal(successes, 1, '两个标签页同时删除同一条记录只能有一个成功');
    const failureState = [stateA, stateB].find(state => !state.status.startsWith('所选备份及其历史索引已删除'));
    assert.match(failureState.status, /^删除备份未完成：/);
    assert.deepEqual(disk.removed.slice(), [orphanName + '.meta.json', orphanName]);
    assert.equal(disk.files.has(orphanName), false);
    assert.equal(disk.files.has(orphanName + '.meta.json'), false);
    assert.equal(disk.files.get(originalName).toString('base64'), originalArchiveB64);
    assert.equal(disk.text(originalName + '.meta.json'), originalSidecarText);
    assert.equal(disk.text(keepName), 'QA06_KEEP_SENTINEL');

    for (const page of [pageA, pageB]) {
      await page.getByRole('dialog', { name: '本地备份中心' }).getByRole('button', { name: '刷新历史记录' }).click();
      await qa06WaitStatusText(page, '历史记录已刷新');
      const state = await qa06ReadPanelState(page);
      assert.equal(state.deleteButtons, 1);
      assert.deepEqual(state.fileLines, [originalName]);
    }
  });
});

test('QA-06 delete failures leave a consistent history after automatic refresh and allow a later delete', { timeout: 90000 }, async () => {
  await withRestorePage(async page => {
    await seedSyntheticState(page);
    await qa06NormalizeOriginalToStandardName(page);
    await page.evaluate(() => {
      const dir = window.__dir;
      const meta = window.__lb.readDirMeta(dir).metas[0];
      const originalName = meta.fileName;
      const q = {
        originalName,
        originalSidecarName: originalName + '.meta.json',
        originalArchive: Array.from(dir._files.get(originalName)),
        originalSidecar: window.__lb.dec.decode(dir._files.get(originalName + '.meta.json')),
        orphanName: 'retry-style-packs-orphan-qa06.dycbak',
        keepName: 'qa06-keep-me.txt'
      };
      dir._files.set(q.orphanName, dir._files.get(originalName).slice());
      dir._files.set(q.keepName, new TextEncoder().encode('QA06_KEEP_SENTINEL'));
      window.__qa06 = q;
      window.__qa06FailRemoveName = null;
      window.__qa06FailRemoveMessage = '';
      const proto = Object.getPrototypeOf(dir);
      if (!proto.__qa06RemoveHookInstalled) {
        proto.__qa06RemoveHookInstalled = true;
        const originalRemove = proto.removeEntry;
        proto.removeEntry = async function (name) {
          if (window.__qa06FailRemoveName === name) {
            const message = window.__qa06FailRemoveMessage;
            window.__qa06FailRemoveName = null;
            this._removeCalls.push(name);
            throw new Error(message);
          }
          return originalRemove.call(this, name);
        };
      }
      window.__confirmMessages = [];
      window.confirm = message => { window.__confirmMessages.push(message); return true; };
    });
    await loadModules(page, { includeUi: true });
    await page.getByRole('button', { name: '本地备份中心' }).click();
    const panel = page.getByRole('dialog', { name: '本地备份中心' });
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await qa06WaitStatusText(page, '已自动找回1份缺少索引的完整备份');
    const q = await page.evaluate(() => window.__qa06);
    const orphanRow = qa06RowByFileName(panel, q.orphanName);

    // 1. Sidecar removal fails: nothing is removed and the history keeps one orphan record.
    await page.evaluate(() => {
      window.__qa06FailRemoveName = window.__qa06.orphanName + '.meta.json';
      window.__qa06FailRemoveMessage = 'synthetic sidecar delete failure';
    });
    await orphanRow.getByRole('button', { name: '删除备份' }).click();
    await qa06WaitStatusText(page, '删除备份未完成：系统无法确认所有相关文件均已删除。');
    const sidecarFailure = await page.evaluate(() => {
      const H = window.__lb;
      const dir = window.__dir;
      const q = window.__qa06;
      const panelNode = document.querySelector('[role="dialog"][aria-label="本地备份中心"]');
      return {
        status: panelNode.querySelector('[role="status"]').textContent,
        orphanExists: dir._files.has(q.orphanName),
        orphanSidecarExists: dir._files.has(q.orphanName + '.meta.json'),
        originalSame: JSON.stringify(Array.from(dir._files.get(q.originalName))) === JSON.stringify(q.originalArchive),
        originalSidecarSame: H.dec.decode(dir._files.get(q.originalSidecarName)) === q.originalSidecar,
        keepSame: H.dec.decode(dir._files.get(q.keepName)) === 'QA06_KEEP_SENTINEL',
        deleteButtons: Array.from(panelNode.querySelectorAll('button')).filter(button => button.textContent === '删除备份').length,
        fileLines: Array.from(panelNode.querySelectorAll('div')).filter(div => div.textContent.startsWith('文件：')).map(div => div.textContent.slice(3))
      };
    });
    assert.equal(sidecarFailure.status,
      '删除备份未完成：系统无法确认所有相关文件均已删除。请刷新历史记录核对；仍存在的文件会继续保留，不会误报为已删除。\n' +
      '如果归档文件仍存在，刷新历史记录后会重新核验并找回，不会把未删除文件误报为已删除。');
    assert.ok(sidecarFailure.status.includes('\n'));
    assert.ok(!sidecarFailure.status.includes('\\n'));
    assert.equal(sidecarFailure.orphanExists, true);
    assert.equal(sidecarFailure.orphanSidecarExists, true);
    assert.equal(sidecarFailure.originalSame, true);
    assert.equal(sidecarFailure.originalSidecarSame, true);
    assert.equal(sidecarFailure.keepSame, true);
    assert.equal(sidecarFailure.deleteButtons, 2);
    assert.deepEqual(sidecarFailure.fileLines.slice().sort(), [q.originalName, q.orphanName].sort());

    // 2. Archive removal fails after the sidecar was removed: automatic refresh re-recovers the orphan.
    await page.evaluate(() => {
      window.__qa06FailRemoveName = window.__qa06.orphanName;
      window.__qa06FailRemoveMessage = 'synthetic archive delete failure';
      window.__qa06ClosedWritesBeforeArchiveFail = window.__dir._closedWrites.length;
    });
    await orphanRow.getByRole('button', { name: '删除备份' }).click();
    // The previous sidecar-failure status has the same prefix. Wait for this attempt's
    // archive-removal call and sidecar restoration before reading the final UI state.
    await page.waitForFunction(() => {
      const q = window.__qa06;
      const dir = window.__dir;
      return dir._removeCalls.includes(q.orphanName) &&
        dir._closedWrites.length > window.__qa06ClosedWritesBeforeArchiveFail;
    });
    await page.waitForFunction(() => {
      const panelNode = document.querySelector('[role="dialog"][aria-label="本地备份中心"]');
      return Array.from(panelNode.querySelectorAll('button')).filter(button => button.textContent === '删除备份').length === 2;
    });
    await qa06WaitStatusText(page, '删除备份未完成：系统无法确认所有相关文件均已删除。');
    const archiveFailure = await page.evaluate(() => {
      const H = window.__lb;
      const dir = window.__dir;
      const q = window.__qa06;
      const panelNode = document.querySelector('[role="dialog"][aria-label="本地备份中心"]');
      const metas = H.readDirMeta(dir).metas;
      const orphanMeta = metas.find(item => item.fileName === q.orphanName);
      return {
        status: panelNode.querySelector('[role="status"]').textContent,
        orphanExists: dir._files.has(q.orphanName),
        orphanSidecarExists: dir._files.has(q.orphanName + '.meta.json'),
        orphanMetaOrigin: orphanMeta?.origin,
        orphanMetaRecoveredAt: orphanMeta?.recoveredAt,
        orphanMetaCount: metas.filter(item => item.fileName === q.orphanName).length,
        originalSame: JSON.stringify(Array.from(dir._files.get(q.originalName))) === JSON.stringify(q.originalArchive),
        originalSidecarSame: H.dec.decode(dir._files.get(q.originalSidecarName)) === q.originalSidecar,
        keepSame: H.dec.decode(dir._files.get(q.keepName)) === 'QA06_KEEP_SENTINEL',
        deleteButtons: Array.from(panelNode.querySelectorAll('button')).filter(button => button.textContent === '删除备份').length,
        buttonTexts: Array.from(panelNode.querySelectorAll('button')).map(button => button.textContent),
        rows: Array.from(panelNode.querySelectorAll('div[data-file-name]')).map(row => ({ fileName: row.getAttribute('data-file-name'), category: row.getAttribute('data-category') })),
        orphanSidecarText: dir._files.has(q.orphanName + '.meta.json') ? H.dec.decode(dir._files.get(q.orphanName + '.meta.json')) : null,
        fileLines: Array.from(panelNode.querySelectorAll('div')).filter(div => div.textContent.startsWith('文件：')).map(div => div.textContent.slice(3)),
        removeCalls: dir._removeCalls.slice()
      };
    });
    assert.match(archiveFailure.status, /^删除备份未完成：系统无法确认所有相关文件均已删除。请刷新历史记录核对；仍存在的文件会继续保留，不会误报为已删除。\n/);
    assert.ok(!archiveFailure.status.includes('\\n'));
    assert.equal(archiveFailure.orphanExists, true, '归档删除失败后归档仍在');
    assert.equal(archiveFailure.orphanSidecarExists, true, '自动刷新应重新找回并重建索引');
    assert.equal(archiveFailure.orphanMetaOrigin, 'auto-recovered');
    assert.ok(Number.isFinite(Date.parse(archiveFailure.orphanMetaRecoveredAt)));
    assert.equal(archiveFailure.orphanMetaCount, 1);
    assert.equal(archiveFailure.originalSame, true);
    assert.equal(archiveFailure.originalSidecarSame, true);
    assert.equal(archiveFailure.keepSame, true);
    assert.equal(archiveFailure.deleteButtons, 2, JSON.stringify({ status: archiveFailure.status, deleteButtons: archiveFailure.deleteButtons, buttonTexts: archiveFailure.buttonTexts, rows: archiveFailure.rows, fileLines: archiveFailure.fileLines, orphanSidecarText: archiveFailure.orphanSidecarText, removeCalls: archiveFailure.removeCalls }));
    assert.equal(archiveFailure.fileLines.filter(name => name === q.orphanName).length, 1);
    assert.equal(archiveFailure.fileLines.filter(name => name === q.originalName).length, 1);
    assert.deepEqual(archiveFailure.removeCalls, [q.orphanName + '.meta.json', q.orphanName + '.meta.json', q.orphanName]);

    // 3. A later delete succeeds and leaves only the original backup and unrelated sentinel.
    await orphanRow.getByRole('button', { name: '删除备份' }).click();
    await qa06WaitStatusText(page, '所选备份及其历史索引已删除');
    const final = await page.evaluate(() => {
      const H = window.__lb;
      const dir = window.__dir;
      const q = window.__qa06;
      const panelNode = document.querySelector('[role="dialog"][aria-label="本地备份中心"]');
      return {
        orphanExists: dir._files.has(q.orphanName),
        orphanSidecarExists: dir._files.has(q.orphanName + '.meta.json'),
        originalSame: JSON.stringify(Array.from(dir._files.get(q.originalName))) === JSON.stringify(q.originalArchive),
        originalSidecarSame: H.dec.decode(dir._files.get(q.originalSidecarName)) === q.originalSidecar,
        keepSame: H.dec.decode(dir._files.get(q.keepName)) === 'QA06_KEEP_SENTINEL',
        deleteButtons: Array.from(panelNode.querySelectorAll('button')).filter(button => button.textContent === '删除备份').length,
        fileLines: Array.from(panelNode.querySelectorAll('div')).filter(div => div.textContent.startsWith('文件：')).map(div => div.textContent.slice(3))
      };
    });
    assert.equal(final.orphanExists, false);
    assert.equal(final.orphanSidecarExists, false);
    assert.equal(final.originalSame, true);
    assert.equal(final.originalSidecarSame, true);
    assert.equal(final.keepSame, true);
    assert.equal(final.deleteButtons, 1);
    assert.deepEqual(final.fileLines, [q.originalName]);
  });
});
