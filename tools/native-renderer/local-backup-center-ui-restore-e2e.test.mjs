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
  'db.js',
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
        const store = db.createObjectStore(storeName, { keyPath: opts.keyPath || 'id', autoIncrement: Boolean(opts.autoIncrement) });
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
      this._entriesCalls = 0;
      this._permission = 'granted';
      this._removeCalls = [];
    }
    async requestPermission() { return this._permission; }
    async *entries() {
      this._entriesCalls++;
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
  const makeEffectsArchive = async (description, rows, settings, isProtection = false) => {
    await putRows('douyin_effects_db', 'effects', rows, { keyPath: 'id' }, true);
    for (const [key, value] of Object.entries(settings || {})) localStorage.setItem(key, value);
    const parts = [];
    const sink = { async write(bytes) { parts.push(bytes.slice()); }, async close() {}, async abort() {} };
    const written = await LocalBackupCenterCore.exportEffectsTo(sink, {
      storage: localStorage, description, isProtection
    });
    const size = parts.reduce((sum, part) => sum + part.byteLength, 0);
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const part of parts) { bytes.set(part, at); at += part.byteLength; }
    const fileName = '20261217-100000-effects-' + written.backupId + '.dycbak';
    const file = new File([bytes], fileName, { type: 'application/octet-stream' });
    const verified = await BackdropPhase0ArchiveRestore.verify(file);
    if (!verified.valid || verified.headerIntegrity !== 'sha256') throw new Error('synthetic effects archive did not verify');
    return { bytes, fileName, written, verified };
  };
  const makeBackdropsArchive = async (description, backdropRows, styleRows, settings, isProtection = false) => {
    await putRows('douyin_backdrops_db', 'backdrops', backdropRows, { keyPath: 'id', autoIncrement: true }, true);
    await putRows('douyin_custom_backdrop_styles_db', 'styles', styleRows, { keyPath: 'id' }, true);
    for (const [key, value] of Object.entries(settings || {})) localStorage.setItem(key, value);
    const parts = [];
    const sink = { async write(bytes) { parts.push(bytes.slice()); }, async close() {}, async abort() {} };
    const written = await LocalBackupCenterCore.exportBackdropsTo(sink, {
      storage: localStorage, description, isProtection
    });
    const size = parts.reduce((sum, part) => sum + part.byteLength, 0);
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const part of parts) { bytes.set(part, at); at += part.byteLength; }
    const fileName = '20261217-100000-backdrops-' + written.backupId + '.dycbak';
    const file = new File([bytes], fileName, { type: 'application/octet-stream' });
    const verified = await BackdropPhase0ArchiveRestore.verify(file);
    if (!verified.valid || verified.headerIntegrity !== 'sha256' || verified.header.formatVersion !== 3) {
      throw new Error('synthetic backdrops archive did not verify');
    }
    return { bytes, fileName, written, verified };
  };
  const backdropsArchiveMeta = (archive, isProtection = false) => ({
    version: 1,
    category: 'backdrops',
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

  const effectsArchiveMeta = (archive, isProtection = false) => ({
    version: 1,
    category: 'effects',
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
  window.__lb = {
    enc, dec, openDb, putRows, readAll, readKey, listDbs, FakeDirectoryHandle,
    makeArchive, archiveMeta, makeEffectsArchive, effectsArchiveMeta, makeBackdropsArchive, backdropsArchiveMeta, seedDirWithArchive, snapshotDirToIdb, restoreDirFromIdb, readDirMeta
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


async function openPanelAndChooseCategory(page, categoryName, description) {
  await page.getByRole('button', { name: '本地备份中心' }).click();
  const panel = page.getByRole('dialog', { name: '本地备份中心' });
  await panel.getByRole('button', { name: '选择备份文件夹' }).click();
  await panel.getByText(description, { exact: true }).waitFor();
  await panel.getByRole('button', { name: categoryName, exact: true }).click();
  return panel;
}


async function seedBackdropsSyntheticState(page) {
  await page.evaluate(async () => {
    const H = window.__lb;
    const targetBackdrops = [
      { id: 1, name: '原始底衬', dataUrl: 'data:image/png;base64,OLD', isMask: false, createdAt: 100 }
    ];
    const targetStyles = [
      { id: 'bcs-old0001', format: 'custom-backdrop-style', version: 1, name: '原始CSS底衬', css: '.old{color:red}', before: '', after: '', createdAt: 100, updatedAt: 100 }
    ];
    const targetMap = { '1': 'asset-old' };
    const archive = await H.makeBackdropsArchive('目标版本底衬', targetBackdrops, targetStyles, {
      douyin_backdrop_asset_map: JSON.stringify(targetMap)
    }, false);
    const meta = H.backdropsArchiveMeta(archive, false);
    await H.putRows('douyin_backdrops_db', 'backdrops', [
      { id: 1, name: '后来修改的底衬', dataUrl: 'data:image/png;base64,CHANGED', isMask: false, createdAt: 200 },
      { id: 2, name: '当前新增底衬', dataUrl: 'data:image/png;base64,CURRENT', isMask: true, createdAt: 201 }
    ], { keyPath: 'id', autoIncrement: true }, true);
    await H.putRows('douyin_custom_backdrop_styles_db', 'styles', [
      { id: 'bcs-old0001', format: 'custom-backdrop-style', version: 1, name: '后来修改的CSS', css: '.changed{color:blue}', before: '', after: '', createdAt: 100, updatedAt: 200 },
      { id: 'bcs-new0002', format: 'custom-backdrop-style', version: 1, name: '当前新增CSS', css: '.new{color:green}', before: '', after: '', createdAt: 201, updatedAt: 201 }
    ], { keyPath: 'id' }, true);
    localStorage.setItem('douyin_backdrop_asset_map', JSON.stringify({ '1': 'asset-current', '2': 'asset-current-only' }));
    localStorage.setItem('douyin_autosave_project_id', 'LOCALSTORAGE_UNTOUCHED');
    await H.putRows('douyin_effects_db', 'effects', [
      { id: 'effect-sentinel', name: 'EFFECT_UNTOUCHED', template: 'color:#fff;' }
    ], { keyPath: 'id' });
    await H.putRows('douyin_assets_db', 'assets', [
      { id: 'asset-sentinel', type: 'sticker', name: 'ASSET_UNTOUCHED', data: 'synthetic' }
    ], { keyPath: 'id' });
    await H.putRows('douyin_cover_projects_db', 'projects', [
      { id: 'project-sentinel', title: 'PROJECT_UNTOUCHED', layers: [{ backdropId: 2, customBackdropStyleId: 'bcs-new0002' }] }
    ], { keyPath: 'id' });
    await H.putRows('douyin_style_packs_db', 'packs', [
      { id: 'style-sentinel', name: 'STYLE_UNTOUCHED' }
    ], { keyPath: 'id' });
    window.__dir = new H.FakeDirectoryHandle('Synthetic backdrops backup folder', {});
    H.seedDirWithArchive(window.__dir, archive, meta);
    window.showDirectoryPicker = async () => window.__dir;
    window.__confirmMessages = [];
    window.confirm = message => { window.__confirmMessages.push(message); return true; };
  });
}

async function collectBackdropsUiState(page) {
  return page.evaluate(async () => {
    const H = window.__lb;
    const backdrops = await H.readAll('douyin_backdrops_db', 'backdrops');
    const styles = await H.readAll('douyin_custom_backdrop_styles_db', 'styles');
    const oldBackdrop = await BackdropDB.getBackdropById(1);
    const currentOnlyBackdrop = await BackdropDB.getBackdropById(2);
    const visibleBackdrops = await BackdropDB.getAllBackdrops();
    const oldStyle = await CustomBackdropStyleDB.get('bcs-old0001');
    const currentOnlyStyle = await CustomBackdropStyleDB.get('bcs-new0002');
    const { names, metas } = H.readDirMeta(window.__dir);
    const protection = metas.find(item => item.isProtection);
    let protectionVerify = null;
    if (protection) {
      const file = await (await window.__dir.getFileHandle(protection.fileName)).getFile();
      const verified = await BackdropPhase0ArchiveRestore.verify(file);
      protectionVerify = {
        valid: verified.valid,
        headerIntegrity: verified.headerIntegrity,
        formatVersion: verified.header?.formatVersion,
        category: verified.header?.categoryBackup?.category,
        isProtection: verified.header?.categoryBackup?.isProtection,
        backupIdMatches: verified.header?.categoryBackup?.backupId === protection.backupId
      };
    }
    return {
      status: document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]').textContent,
      confirms: window.__confirmMessages,
      backdrops,
      styles,
      oldBackdropName: oldBackdrop?.name,
      oldBackdropData: oldBackdrop?.dataUrl,
      currentOnlyBackdropArchived: currentOnlyBackdrop?.backupArchived,
      visibleBackdropIds: visibleBackdrops.map(item => item.id),
      oldStyleCss: oldStyle?.css,
      currentOnlyStyleArchived: currentOnlyStyle?.backupArchived,
      allStyleIds: styles.map(item => item.id).sort(),
      map: JSON.parse(localStorage.getItem('douyin_backdrop_asset_map')),
      unrelatedEffect: (await H.readAll('douyin_effects_db', 'effects'))[0]?.name,
      unrelatedAsset: (await H.readAll('douyin_assets_db', 'assets'))[0]?.name,
      unrelatedProject: (await H.readAll('douyin_cover_projects_db', 'projects'))[0]?.title,
      unrelatedStyle: (await H.readAll('douyin_style_packs_db', 'packs'))[0]?.name,
      unrelatedSetting: localStorage.getItem('douyin_autosave_project_id'),
      journal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1'),
      stageDbs: (await indexedDB.databases()).map(item => item.name).filter(name => name.startsWith('__phase0_restore__')),
      names,
      metas,
      protection,
      protectionVerify,
      entriesCalls: window.__dir._entriesCalls
    };
  });
}

async function seedEffectsSyntheticState(page) {
  await page.evaluate(async () => {
    const H = window.__lb;
    const targetRows = [
      { id: 'effect-existing', name: '现有特效', template: 'color:#111111;', params: {} },
      { id: 'effect-backup-only', name: '备份中的特效', template: 'color:#222222;', params: {} }
    ];
    const targetSettings = {
      douyin_effects_states_v3: JSON.stringify({
        'effect-existing': { hidden: false, pinned: true },
        'builtin-a': { hidden: false, pinned: true }
      }),
      douyin_effects_pinned_order_text: JSON.stringify(['effect-existing', 'builtin-a']),
      douyin_effect_no_stroke: '1'
    };
    const archive = await H.makeEffectsArchive('目标版本特效', targetRows, targetSettings, false);
    const meta = H.effectsArchiveMeta(archive, false);
    await H.putRows('douyin_effects_db', 'effects', [
      { id: 'effect-existing', name: '现有特效新版', template: 'color:#ff0000;', params: {} },
      { id: 'effect-current-only', name: '后来新增特效', template: 'color:#00ff00;', params: {} }
    ], { keyPath: 'id' }, true);
    localStorage.setItem('douyin_effects_states_v3', JSON.stringify({
      'effect-existing': { hidden: false, pinned: false },
      'effect-current-only': { hidden: false, pinned: true },
      'builtin-a': { hidden: true, pinned: false }
    }));
    localStorage.setItem('douyin_effects_pinned_order_text', JSON.stringify(['effect-current-only', 'builtin-a']));
    localStorage.setItem('douyin_effect_no_stroke', '0');
    localStorage.setItem('douyin_autosave_project_id', 'UNRELATED_SETTING_SENTINEL');
    await H.putRows('douyin_backdrops_db', 'backdrops', [
      { id: 9, name: 'BACKDROP_UNTOUCHED', dataUrl: 'synthetic' }
    ], { keyPath: 'id' });
    await H.putRows('douyin_assets_db', 'assets', [
      { id: 'sticker-sentinel', type: 'sticker', name: 'ASSET_UNTOUCHED', data: 'synthetic' }
    ], { keyPath: 'id' });
    await H.putRows('douyin_cover_projects_db', 'projects', [
      { id: 'project-sentinel', title: 'PROJECT_UNTOUCHED', layers: [{ effectId: 'effect-existing' }] }
    ], { keyPath: 'id' });
    await H.putRows('douyin_style_packs_db', 'packs', [
      { id: 'style-sentinel', name: 'STYLE_UNTOUCHED' }
    ], { keyPath: 'id' });
    window.getAllEffectsMaster = () => [
      { id: 'builtin-a', isCustom: false },
      { id: 'effect-existing', isCustom: true },
      { id: 'effect-current-only', isCustom: true }
    ];
    window.__dir = new H.FakeDirectoryHandle('Synthetic effects backup folder', {});
    H.seedDirWithArchive(window.__dir, archive, meta);
    window.showDirectoryPicker = async () => window.__dir;
    window.__confirmMessages = [];
    window.confirm = message => { window.__confirmMessages.push(message); return true; };
  });
}

async function collectEffectsUiState(page) {
  return page.evaluate(async () => {
    const H = window.__lb;
    const rows = await H.readAll('douyin_effects_db', 'effects');
    const byId = Object.fromEntries(rows.map(row => [row.id, row]));
    const states = JSON.parse(localStorage.getItem('douyin_effects_states_v3'));
    const order = JSON.parse(localStorage.getItem('douyin_effects_pinned_order_text'));
    const { names, metas } = H.readDirMeta(window.__dir);
    const protection = metas.find(item => item.isProtection);
    let protectionVerify = null;
    if (protection) {
      const file = await (await window.__dir.getFileHandle(protection.fileName)).getFile();
      const verified = await BackdropPhase0ArchiveRestore.verify(file);
      protectionVerify = {
        valid: verified.valid,
        headerIntegrity: verified.headerIntegrity,
        category: verified.header?.categoryBackup?.category,
        isProtection: verified.header?.categoryBackup?.isProtection,
        backupIdMatches: verified.header?.categoryBackup?.backupId === protection.backupId
      };
    }
    return {
      status: document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]').textContent,
      confirms: window.__confirmMessages,
      rows: byId,
      states,
      order,
      noStroke: localStorage.getItem('douyin_effect_no_stroke'),
      unrelated: localStorage.getItem('douyin_autosave_project_id'),
      backdrop: (await H.readAll('douyin_backdrops_db', 'backdrops'))[0]?.name,
      asset: (await H.readAll('douyin_assets_db', 'assets'))[0]?.name,
      project: (await H.readAll('douyin_cover_projects_db', 'projects'))[0]?.title,
      style: (await H.readAll('douyin_style_packs_db', 'packs'))[0]?.name,
      journal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1'),
      names,
      metas,
      protection,
      protectionVerify,
      entriesCalls: window.__dir._entriesCalls
    };
  });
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
    await panel.getByText('样式包恢复保护点', { exact: false }).waitFor();
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).count(), 1,
      '失败回滚完成后应自动刷新历史并显示唯一撤销入口');
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).isDisabled(), false,
      '自动显示的保护点必须可用于撤销恢复');
    assert.equal(await panel.getByRole('button', { name: '立即备份样式包' }).isDisabled(), false);
    assert.equal(await panel.getByRole('button', { name: '删除备份' }).first().isDisabled(), false);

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

test('history refresh failure does not mask the original restore failure', { timeout: 90000 }, async () => {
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
      window.__dir.entries = async function* () {
        throw new Error('synthetic history directory scan failure');
      };
      window.__failPolicyOnce = true;
    });
    await panel.getByRole('button', { name: '恢复', exact: true }).click();
    await waitForRestoreStatus(page, '样式包恢复未完成');
    const failed = await collectState(page);

    assert.match(failed.status, /样式包恢复未完成：样式包恢复失败，已恢复样式包和设置的保护版本/);
    assert.match(failed.status, /原因：synthetic policy baseline quota failure/);
    assert.match(failed.status, /历史列表刷新失败：synthetic history directory scan failure/);
    assert.equal(/样式包恢复成功/.test(failed.status), false);
    assert.equal(failed.metas.filter(item => item.isProtection).length, 1,
      '即使目录枚举失败，已写入的保护归档仍应保留');
    assert.equal(failed.protectionVerify.valid, true,
      '保护归档本身仍须独立验证通过');
    assert.equal(failed.journal, null);
    assert.deepEqual(failed.stageDbs, []);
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

    await page.evaluate(() => { window.__dir._permission = 'denied'; });
    await panel.getByRole('button', { name: '恢复', exact: true }).click();
    await waitForRestoreStatus(page, '样式包恢复未完成');
    const deniedRestore = await collectState(page);
    assert.match(deniedRestore.status, /样式包恢复未完成：没有获得备份文件夹读写权限/);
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
    assert.match(refreshStatus, /有1个索引文件无法读取/);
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


test('effects restore succeeds through real UI clicks, preserves unrelated categories and exposes a verified protection point', { timeout: 90000 }, async () => {
  await withRestorePage(async page => {
    await loadModules(page, { includeUi: true });
    await seedEffectsSyntheticState(page);
    const panel = await openPanelAndChooseCategory(page, '特效', '目标版本特效');
    await panel.getByRole('button', { name: '恢复', exact: true }).click();
    await waitForRestoreStatus(page, '特效恢复成功');
    const state = await collectEffectsUiState(page);

    assert.match(state.status, /特效恢复成功/);
    assert.match(state.status, /恢复特效：2款/);
    assert.match(state.status, /当前新增特效：1款（已隐藏保留）/);
    assert.equal(state.confirms.length, 1);
    assert.match(state.confirms[0], /同ID特效会恢复到备份时的定义/);
    assert.equal(state.rows['effect-existing'].template, 'color:#111111;');
    assert.equal(state.rows['effect-backup-only'].name, '备份中的特效');
    assert.equal(state.rows['effect-current-only'].hidden, true);
    assert.deepEqual(state.states['effect-current-only'], { hidden: true, deleted: false, pinned: false });
    assert.deepEqual(state.states['builtin-a'], { hidden: false, pinned: true });
    assert.deepEqual(state.order, ['effect-existing', 'builtin-a']);
    assert.equal(state.noStroke, '1');
    assert.equal(state.unrelated, 'UNRELATED_SETTING_SENTINEL');
    assert.equal(state.backdrop, 'BACKDROP_UNTOUCHED');
    assert.equal(state.asset, 'ASSET_UNTOUCHED');
    assert.equal(state.project, 'PROJECT_UNTOUCHED');
    assert.equal(state.style, 'STYLE_UNTOUCHED');
    assert.equal(state.journal, null);
    assert.equal(state.protection.category, 'effects');
    assert.equal(state.protection.description, '恢复前保护点 · 特效');
    assert.equal(state.protection.isProtection, true);
    assert.equal(state.protectionVerify.valid, true);
    assert.equal(state.protectionVerify.headerIntegrity, 'sha256');
    assert.equal(state.protectionVerify.category, 'effects');
    assert.equal(state.protectionVerify.isProtection, true);
    assert.equal(state.protectionVerify.backupIdMatches, true);
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).count(), 1);
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).isDisabled(), false);
  });
});

test('effects restore permission denial performs no restore and can be retried after permission is granted', { timeout: 90000 }, async () => {
  await withRestorePage(async page => {
    await loadModules(page, { includeUi: true });
    await seedEffectsSyntheticState(page);
    const panel = await openPanelAndChooseCategory(page, '特效', '目标版本特效');
    const before = await collectEffectsUiState(page);
    await page.evaluate(() => { window.__dir._permission = 'denied'; });
    await panel.getByRole('button', { name: '恢复', exact: true }).click();
    await waitForRestoreStatus(page, '特效恢复未完成');
    const denied = await collectEffectsUiState(page);
    assert.match(denied.status, /没有获得备份文件夹读写权限/);
    assert.equal(denied.entriesCalls, before.entriesCalls, 'permission denial must not trigger a directory rescan');
    assert.equal(denied.rows['effect-existing'].template, 'color:#ff0000;');
    assert.equal(denied.rows['effect-current-only'].hidden, undefined);
    assert.equal(denied.noStroke, '0');
    assert.equal(denied.protection, undefined);

    await page.evaluate(() => { window.__dir._permission = 'granted'; });
    await panel.getByRole('button', { name: '恢复', exact: true }).click();
    await waitForRestoreStatus(page, '特效恢复成功');
    const retried = await collectEffectsUiState(page);
    assert.equal(retried.rows['effect-existing'].template, 'color:#111111;');
    assert.equal(retried.protectionVerify.valid, true);
  });
});

test('effects restore failure rolls back through the UI and keeps its protection point visible', { timeout: 90000 }, async () => {
  await withRestorePage(async page => {
    await loadModules(page, { includeUi: true });
    await seedEffectsSyntheticState(page);
    await page.evaluate(() => {
      const original = Storage.prototype.setItem;
      let failed = false;
      Storage.prototype.setItem = function(key, value) {
        if (!failed && key === 'douyin_effect_no_stroke') {
          failed = true;
          window.__effectsWriteFailureInjected = true;
          throw new Error('synthetic effects setting write failure');
        }
        return original.call(this, key, value);
      };
    });
    const panel = await openPanelAndChooseCategory(page, '特效', '目标版本特效');
    await panel.getByRole('button', { name: '恢复', exact: true }).click();
    await waitForRestoreStatus(page, '特效恢复未完成');
    const state = await collectEffectsUiState(page);
    assert.match(state.status, /synthetic effects setting write failure/);
    assert.equal(state.rows['effect-existing'].template, 'color:#ff0000;');
    assert.equal(state.rows['effect-current-only'].template, 'color:#00ff00;');
    assert.equal(state.noStroke, '0');
    assert.deepEqual(state.states['effect-current-only'], { hidden: false, pinned: true });
    assert.equal(state.journal, null);
    assert.equal(state.protection.category, 'effects');
    assert.equal(state.protectionVerify.valid, true);
    assert.equal(state.protectionVerify.isProtection, true);
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).count(), 1);
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).isDisabled(), false);
    assert.equal(/特效恢复成功/.test(state.status), false);
  });
});


test('backdrop restore succeeds through real UI clicks and preserves current-only and unrelated data', { timeout: 120000 }, async () => {
  await withRestorePage(async page => {
    await loadModules(page, { includeUi: true });
    await seedBackdropsSyntheticState(page);
    const panel = await openPanelAndChooseCategory(page, '底衬', '目标版本底衬');
    await panel.getByRole('button', { name: '恢复', exact: true }).click();
    await waitForRestoreStatus(page, '底衬恢复成功');
    const state = await collectBackdropsUiState(page);

    assert.match(state.status, /底衬恢复成功/);
    assert.match(state.status, /图片\/遮罩：1项，CSS材质：1项/);
    assert.match(state.status, /当前新增资源：1项底衬、1项CSS材质（已隐藏保留）/);
    assert.equal(state.confirms.length, 1);
    assert.equal(state.oldBackdropName, '原始底衬');
    assert.equal(state.oldBackdropData, 'data:image/png;base64,OLD');
    assert.equal(state.currentOnlyBackdropArchived, true);
    assert.deepEqual(state.visibleBackdropIds, [1]);
    assert.equal(state.oldStyleCss, '.old{color:red}');
    assert.equal(state.currentOnlyStyleArchived, true);
    assert.deepEqual(state.allStyleIds, ['bcs-new0002', 'bcs-old0001']);
    assert.deepEqual(state.map, { '1': 'asset-old', '2': 'asset-current-only' });
    assert.equal(state.unrelatedEffect, 'EFFECT_UNTOUCHED');
    assert.equal(state.unrelatedAsset, 'ASSET_UNTOUCHED');
    assert.equal(state.unrelatedProject, 'PROJECT_UNTOUCHED');
    assert.equal(state.unrelatedStyle, 'STYLE_UNTOUCHED');
    assert.equal(state.unrelatedSetting, 'LOCALSTORAGE_UNTOUCHED');
    assert.equal(state.journal, null);
    assert.deepEqual(state.stageDbs, []);
    assert.equal(state.protection.category, 'backdrops');
    assert.equal(state.protection.description, '恢复前保护点 · 底衬');
    assert.equal(state.protection.isProtection, true);
    assert.equal(state.protectionVerify.valid, true);
    assert.equal(state.protectionVerify.headerIntegrity, 'sha256');
    assert.equal(state.protectionVerify.formatVersion, 3);
    assert.equal(state.protectionVerify.category, 'backdrops');
    assert.equal(state.protectionVerify.isProtection, true);
    assert.equal(state.protectionVerify.backupIdMatches, true);
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).count(), 1);
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).isDisabled(), false);
  });
});

test('backdrop restore permission denial performs no restore and can be retried after permission is granted', { timeout: 120000 }, async () => {
  await withRestorePage(async page => {
    await loadModules(page, { includeUi: true });
    await seedBackdropsSyntheticState(page);
    const panel = await openPanelAndChooseCategory(page, '底衬', '目标版本底衬');
    const before = await collectBackdropsUiState(page);
    await page.evaluate(() => { window.__dir._permission = 'denied'; });
    await panel.getByRole('button', { name: '恢复', exact: true }).click();
    await waitForRestoreStatus(page, '底衬恢复未完成');
    const denied = await collectBackdropsUiState(page);
    assert.match(denied.status, /没有获得备份文件夹读写权限/);
    assert.equal(denied.entriesCalls, before.entriesCalls);
    assert.equal(denied.oldBackdropName, '后来修改的底衬');
    assert.deepEqual(denied.map, { '1': 'asset-current', '2': 'asset-current-only' });
    assert.equal(denied.protection, undefined);
    assert.equal(denied.journal, null);

    await page.evaluate(() => { window.__dir._permission = 'granted'; });
    await panel.getByRole('button', { name: '恢复', exact: true }).click();
    await waitForRestoreStatus(page, '底衬恢复成功');
    const retried = await collectBackdropsUiState(page);
    assert.equal(retried.oldBackdropName, '原始底衬');
    assert.equal(retried.protectionVerify.valid, true);
  });
});

test('backdrop restore failure rolls back through the UI and keeps the verified protection point visible', { timeout: 120000 }, async () => {
  await withRestorePage(async page => {
    await loadModules(page, { includeUi: true });
    await seedBackdropsSyntheticState(page);
    await page.evaluate(() => {
      const original = Storage.prototype.setItem;
      let failed = false;
      Storage.prototype.setItem = function(key, value) {
        if (!failed && key === 'douyin_backdrop_asset_map') {
          failed = true;
          window.__backdropWriteFailureInjected = true;
          throw new Error('synthetic backdrop asset-map write failure');
        }
        return original.call(this, key, value);
      };
    });
    const panel = await openPanelAndChooseCategory(page, '底衬', '目标版本底衬');
    await panel.getByRole('button', { name: '恢复', exact: true }).click();
    await waitForRestoreStatus(page, '底衬恢复未完成');
    const state = await collectBackdropsUiState(page);
    assert.match(state.status, /synthetic backdrop asset-map write failure/);
    assert.equal(state.oldBackdropName, '后来修改的底衬');
    assert.equal(state.currentOnlyBackdropArchived, undefined);
    assert.equal(state.map['1'], 'asset-current');
    assert.equal(state.map['2'], 'asset-current-only');
    assert.equal(state.journal, null);
    assert.deepEqual(state.stageDbs, []);
    assert.equal(state.protection.category, 'backdrops');
    assert.equal(state.protectionVerify.valid, true);
    assert.equal(state.protectionVerify.isProtection, true);
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).count(), 1);
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).isDisabled(), false);
    assert.equal(/底衬恢复成功/.test(state.status), false);
  });
});
