import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

// UI-06: history operation in-progress state and native button disabling.
// Every test drives the real UI click handlers and async flows through refreshHistoryWithPermission.
// Only file-system I/O and the restore/delete/verify backends are stubbed in an isolated page with
// synthetic files. No real user data, real backup directory or original project database is touched.

const UI_SCRIPT = path.resolve(process.cwd(), '../../js/local-backup-center-ui.js');

const EFFECTS_A = '20261217-100000-effects-11111111-1111-4111-8111-111111111111.dycbak';
const STYLE_B = '20261217-110000-style-packs-22222222-2222-4222-8222-222222222222.dycbak';
const BACKDROPS_C = '20261217-120000-backdrops-33333333-3333-4333-8333-333333333333.dycbak';
const PROTECTION_EXISTING = '20261217-113000-style-packs-55555555-5555-4555-8555-555555555555.dycbak';
const PROTECTION_FILE = '20261217-130000-style-packs-99999999-9999-4999-8999-999999999999.dycbak';
const ANOMALY_FILE = '20261217-140000-style-packs-44444444-4444-4444-8444-444444444444.dycbak';

function makeMeta(category, fileName, description, extra = {}) {
  return {
    version: 1,
    category,
    backupId: 'backup-' + fileName,
    createdAt: '2026-12-17T10:00:00.000Z',
    description,
    fileName,
    byteLength: 2048,
    recordCount: 7,
    chunkCount: 2,
    verified: true,
    verifiedAt: '2026-12-17T10:05:00.000Z',
    isProtection: false,
    ...extra
  };
}

function defaultItems() {
  return [
    makeMeta('effects', EFFECTS_A, '特效备份一', { createdAt: '2026-12-17T10:00:00.000Z' }),
    makeMeta('style_packs', STYLE_B, '样式包备份二', { createdAt: '2026-12-17T11:00:00.000Z' }),
    makeMeta('backdrops', BACKDROPS_C, '底衬备份三', { createdAt: '2026-12-17T12:00:00.000Z' })
  ];
}

function buildSpec(items, options = {}) {
  const files = [];
  for (const item of items) {
    files.push({ name: item.fileName + '.meta.json', text: JSON.stringify(item) });
    files.push({ name: item.fileName, text: 'synthetic-archive-' + item.fileName });
  }
  if (options.withAnomaly) {
    const anomalyMeta = makeMeta('effects', ANOMALY_FILE, '类别与文件名不匹配的异常备份');
    files.push({ name: ANOMALY_FILE + '.meta.json', text: JSON.stringify(anomalyMeta) });
    files.push({ name: ANOMALY_FILE, text: 'synthetic-anomaly-archive' });
  }
  return { files, protectionFileName: options.protectionFileName || PROTECTION_FILE };
}

async function preparePage(page, spec) {
  await page.evaluate(({ spec }) => {
    const enc = new TextEncoder();
    const files = new Map();
    const metaByName = {};
    for (const entry of spec.files) {
      files.set(entry.name, new File([enc.encode(entry.text)], entry.name, { type: 'application/octet-stream' }));
      if (entry.name.endsWith('.meta.json')) {
        try {
          const meta = JSON.parse(entry.text);
          if (meta && meta.fileName) metaByName[meta.fileName] = meta;
        } catch (_) {}
      }
    }
    window.__metaByName = metaByName;
    window.__fileWrites = [];
    window.__verifyCalls = [];
    window.__verifyGate = null;
    window.__verifyGateOpen = false;
    window.__verifyMode = 'valid';
    window.__deleteCalls = [];
    window.__deleteGate = null;
    window.__deleteGateOpen = false;
    window.__deleteFail = false;
    window.__restoreCalls = 0;
    window.__restoreGate = null;
    window.__restoreGateOpen = false;
    window.__restoreFail = false;
    window.__protectionFileName = spec.protectionFileName;
    window.__confirmMessages = [];
    window.__confirmDecision = false;
    window.__warnings = [];

    window.BackdropPhase0ArchiveRestore = {
      async verify(file) {
        window.__verifyCalls.push(file.name);
        window.__verifyGateOpen = true;
        if (window.__verifyGate) await window.__verifyGate;
        const meta = window.__metaByName[file.name];
        if (!meta) throw new Error('unexpected verify input: ' + file.name);
        if (window.__verifyMode === 'throw') throw new Error('synthetic verify failure');
        if (window.__verifyMode === 'invalid') {
          return { valid: false, headerIntegrity: 'sha256', header: { categoryBackup: meta }, recordCount: 0, chunkCount: 0 };
        }
        const headerIntegrity = window.__verifyMode === 'legacy' ? 'legacy-unanchored' : 'sha256';
        return {
          valid: true,
          headerIntegrity,
          header: { categoryBackup: { category: meta.category, backupId: meta.backupId, description: meta.description } },
          recordCount: meta.recordCount,
          chunkCount: meta.chunkCount
        };
      }
    };

    window.LocalBackupCenterDelete = {
      async deleteBackupFiles(directory, meta) {
        window.__deleteCalls.push(meta.fileName);
        window.__deleteGateOpen = true;
        if (window.__deleteGate) await window.__deleteGate;
        if (window.__deleteFail) throw new Error('synthetic delete failure');
        await directory.removeEntry(meta.metaFileName || (meta.fileName + '.meta.json'));
        await directory.removeEntry(meta.fileName);
      }
    };

    window.LocalBackupCenterStylePacksRestore = {
      async restoreStylePacksFrom() {
        window.__restoreCalls++;
        window.__restoreGateOpen = true;
        if (window.__restoreGate) await window.__restoreGate;
        if (window.__restoreFail) {
          throw new Error('系统已停止本次操作。请保留备份和保护点，核对后再重试。；为避免误删可能已被作品引用的素材，新增依赖可能仍被保留。保护备份仍保留。');
        }
        return {
          restored: true,
          category: 'style_packs',
          protection: { fileName: window.__protectionFileName },
          restoredPackCount: 1
        };
      }
    };
    window.LocalBackupCenterEffectsRestore = {
      async restoreEffectsFrom() { window.__restoreCalls++; throw new Error('unexpected effects restore'); }
    };
    window.LocalBackupCenterBackdropsRestore = {
      async restoreBackdropsFrom() { window.__restoreCalls++; throw new Error('unexpected backdrops restore'); }
    };

    class FakeFileHandle {
      constructor(dir, name) { this.kind = 'file'; this.dir = dir; this.name = name; }
      async getFile() {
        const file = this.dir._files.get(this.name);
        if (!file) throw new DOMException('file not found', 'NotFoundError');
        return file;
      }
      async createWritable() {
        const dir = this.dir;
        const name = this.name;
        window.__fileWrites.push(name);
        let content = '';
        return {
          async write(chunk) { content += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk); },
          async close() { dir._files.set(name, new File([content], name, { type: 'application/json' })); },
          async abort() { content = ''; }
        };
      }
    }

    class FakeDirectoryHandle {
      constructor() {
        this.kind = 'directory';
        this.name = 'Synthetic UI-06 folder';
        this._files = files;
        this.entriesCalls = 0;
        this.createCalls = 0;
        this.removeCalls = [];
      }
      async requestPermission() { return 'granted'; }
      async *entries() {
        this.entriesCalls++;
        for (const [name] of Array.from(this._files.entries())) {
          yield [name, new FakeFileHandle(this, name)];
        }
      }
      async getFileHandle(name, opts) {
        if (!this._files.has(name)) {
          if (!(opts && opts.create)) throw new DOMException('file not found', 'NotFoundError');
          this.createCalls++;
          this._files.set(name, new File([], name, { type: 'application/json' }));
        }
        return new FakeFileHandle(this, name);
      }
      async removeEntry(name) {
        this.removeCalls.push(name);
        if (!this._files.delete(name)) throw new DOMException('file not found', 'NotFoundError');
      }
    }

    window.__dir = new FakeDirectoryHandle();
    window.showDirectoryPicker = async () => window.__dir;
    window.confirm = message => {
      window.__confirmMessages.push(message);
      return window.__confirmDecision;
    };
    window.console.warn = (...args) => { window.__warnings.push(args); };
  }, { spec });
}

async function openPanel(page) {
  await page.addScriptTag({ path: UI_SCRIPT });
  await page.getByRole('button', { name: '本地备份中心' }).click();
  return page.getByRole('dialog', { name: '本地备份中心' });
}

async function chooseFolder(page, panel) {
  await panel.getByRole('button', { name: '选择备份文件夹' }).click();
  await page.waitForFunction(() => {
    const node = document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]');
    return Boolean(node) && node.textContent.includes('历史记录已刷新');
  });
  await page.evaluate(() => { window.__verifyCalls = []; });
}

function rowByFileName(panel, fileName) {
  return panel.locator('div[data-file-name="' + fileName + '"]');
}

async function clickRowAction(panel, fileName, action) {
  await rowByFileName(panel, fileName).locator('button[data-action="' + action + '"]').click();
}

async function dispatchRowAction(page, fileName, action) {
  await page.evaluate(({ fileName, action }) => {
    const row = Array.from(document.querySelectorAll('[role="dialog"][aria-label="本地备份中心"] div[data-file-name]'))
      .find(node => node.getAttribute('data-file-name') === fileName);
    if (!row) throw new Error('missing row: ' + fileName);
    const button = row.querySelector('button[data-action="' + action + '"]');
    if (!button) throw new Error('missing action: ' + action);
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  }, { fileName, action });
}

async function armGate(page, kind) {
  const gateName = '__' + kind + 'Gate';
  const openName = '__' + kind + 'GateOpen';
  await page.evaluate(({ gateName, openName }) => {
    window[openName] = false;
    window[gateName] = new Promise(resolve => { window['__release_' + gateName] = resolve; });
  }, { gateName, openName });
}

async function releaseGate(page, kind) {
  const gateName = '__' + kind + 'Gate';
  await page.evaluate(gateName => {
    const release = window['__release_' + gateName];
    if (typeof release !== 'function') throw new Error('gate not armed: ' + gateName);
    release();
    window[gateName] = null;
  }, gateName);
}

async function waitGateOpen(page, kind) {
  const openName = '__' + kind + 'GateOpen';
  await page.waitForFunction(name => window[name] === true, openName);
}

async function waitStatus(page, pattern) {
  await page.waitForFunction(text => {
    const node = document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]');
    return Boolean(node) && new RegExp(text).test(node.textContent);
  }, pattern, { timeout: 10000 });
  return await page.getByRole('dialog', { name: '本地备份中心' }).getByRole('status').textContent();
}

async function readUi(page) {
  return await page.evaluate(() => {
    const panel = document.querySelector('[role="dialog"][aria-label="本地备份中心"]');
    const allButtons = Array.from(panel.querySelectorAll('button'));
    const byText = text => allButtons.find(button => button.textContent === text);
    const rows = Array.from(panel.querySelectorAll('div[data-file-name]'));
    const notice = panel.querySelector('[data-scan-anomalies]');
    return {
      status: panel.querySelector('[role="status"]').textContent,
      rows: rows.map(row => ({
        fileName: row.getAttribute('data-file-name'),
        buttons: Array.from(row.querySelectorAll('button')).map(button => ({
          action: button.getAttribute('data-action'),
          text: button.textContent,
          disabled: button.disabled
        }))
      })),
      anomalyCount: notice ? notice.getAttribute('data-scan-anomalies') : null,
      anomalyVisible: Boolean(notice) && notice.style.display !== 'none',
      anomalyText: notice ? notice.textContent : '',
      chooseDisabled: byText('选择备份文件夹') ? byText('选择备份文件夹').disabled : null,
      refreshDisabled: byText('刷新历史记录') ? byText('刷新历史记录').disabled : null,
      backupDisabled: allButtons.find(button => /^立即备份/.test(button.textContent)).disabled,
      noteDisabled: panel.querySelector('textarea').disabled,
      verifyCalls: window.__verifyCalls.slice(),
      deleteCalls: window.__deleteCalls.slice(),
      restoreCalls: window.__restoreCalls,
      confirmMessages: window.__confirmMessages.slice(),
      files: Array.from(window.__dir._files.keys()).sort(),
      removeCalls: window.__dir.removeCalls.slice(),
      writes: window.__fileWrites.slice()
    };
  });
}

async function snapshotFiles(page) {
  return await page.evaluate(async () => {
    const entries = [];
    for (const [name, file] of window.__dir._files.entries()) {
      entries.push({ name, text: await file.text() });
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    return entries;
  });
}

function rowOf(ui, fileName) {
  const row = ui.rows.find(item => item.fileName === fileName);
  assert.ok(row, 'missing row ' + fileName);
  return row;
}

function buttonOf(row, action) {
  const button = row.buttons.find(item => item.action === action);
  assert.ok(button, 'missing button ' + action + ' in ' + row.fileName);
  return button;
}

function assertIdleButtons(ui, fileName) {
  const row = rowOf(ui, fileName);
  assert.deepEqual(buttonOf(row, 'verify'), { action: 'verify', text: '验证', disabled: false });
  assert.deepEqual(buttonOf(row, 'restore'), { action: 'restore', text: '恢复', disabled: false });
  assert.deepEqual(buttonOf(row, 'delete'), { action: 'delete', text: '删除备份', disabled: false });
}

function assertRowLocked(ui, fileName, activeAction, activeText) {
  const row = rowOf(ui, fileName);
  const expected = {
    verify: activeAction === 'verify' ? activeText : '验证',
    restore: activeAction === 'restore' ? activeText : '恢复',
    delete: activeAction === 'delete' ? activeText : '删除备份'
  };
  for (const action of ['verify', 'restore', 'delete']) {
    assert.deepEqual(buttonOf(row, action), { action, text: expected[action], disabled: true }, fileName + ' ' + action + ' should be natively disabled');
  }
}

function assertOtherRowLocked(ui, fileName) {
  const row = rowOf(ui, fileName);
  assert.deepEqual(buttonOf(row, 'verify'), { action: 'verify', text: '验证', disabled: true });
  assert.deepEqual(buttonOf(row, 'restore'), { action: 'restore', text: '恢复', disabled: true });
  assert.deepEqual(buttonOf(row, 'delete'), { action: 'delete', text: '删除备份', disabled: true });
}

function assertTopControls(ui, disabled) {
  assert.equal(ui.chooseDisabled, disabled);
  assert.equal(ui.refreshDisabled, disabled);
  assert.equal(ui.backupDisabled, disabled);
  assert.equal(ui.noteDisabled, disabled);
}

async function withPage(spec, run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-ui06-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>UI-06 history operation progress</title>');
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(pathToFileURL(html).href);
    await preparePage(page, spec);
    const panel = await openPanel(page);
    await run({ page, panel });
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('UI-06: verify shows 验证中… with native disabled immediately, ignores repeats and restores after success', { timeout: 30000 }, async () => {
  const spec = buildSpec([makeMeta('effects', EFFECTS_A, '特效备份一'), makeMeta('style_packs', STYLE_B, '样式包备份二', { createdAt: '2026-12-17T11:00:00.000Z' })]);
  await withPage(spec, async ({ page, panel }) => {
    await chooseFolder(page, panel);
    await armGate(page, 'verify');
    await clickRowAction(panel, EFFECTS_A, 'verify');
    await waitGateOpen(page, 'verify');

    let ui = await readUi(page);
    assertRowLocked(ui, EFFECTS_A, 'verify', '验证中…');
    assertOtherRowLocked(ui, STYLE_B);
    assertTopControls(ui, true);
    assert.deepEqual(ui.verifyCalls, [EFFECTS_A]);

    await dispatchRowAction(page, EFFECTS_A, 'verify');
    await dispatchRowAction(page, EFFECTS_A, 'verify');
    await dispatchRowAction(page, EFFECTS_A, 'delete');
    await dispatchRowAction(page, STYLE_B, 'verify');
    ui = await readUi(page);
    assert.deepEqual(ui.verifyCalls, [EFFECTS_A], '进行中重复点击不得重复调用验证');
    assert.deepEqual(ui.deleteCalls, [], '进行中点击删除不得触发删除');
    assert.deepEqual(ui.confirmMessages, [], '进行中点击删除不得弹出确认');

    await releaseGate(page, 'verify');
    const status = await waitStatus(page, '验证通过：');
    assert.match(status, /验证通过：20261217-100000-effects-11111111-1111-4111-8111-111111111111\.dycbak，共7条记录。/);
    ui = await readUi(page);
    assert.deepEqual(ui.verifyCalls, [EFFECTS_A]);
    assertIdleButtons(ui, EFFECTS_A);
    assertIdleButtons(ui, STYLE_B);
    assertTopControls(ui, false);
  });
});

test('UI-06: restore shows 恢复中… with native disabled immediately, ignores repeats and restores after success', { timeout: 30000 }, async () => {
  const spec = buildSpec([makeMeta('effects', EFFECTS_A, '特效备份一'), makeMeta('style_packs', STYLE_B, '样式包备份二', { createdAt: '2026-12-17T11:00:00.000Z' })]);
  await withPage(spec, async ({ page, panel }) => {
    await chooseFolder(page, panel);
    await page.evaluate(() => { window.__confirmDecision = true; });
    await armGate(page, 'restore');
    await clickRowAction(panel, STYLE_B, 'restore');
    await waitGateOpen(page, 'restore');

    let ui = await readUi(page);
    assertRowLocked(ui, STYLE_B, 'restore', '恢复中…');
    assertOtherRowLocked(ui, EFFECTS_A);
    assertTopControls(ui, true);
    assert.equal(ui.restoreCalls, 1);
    assert.equal(ui.confirmMessages.length, 1);

    await dispatchRowAction(page, STYLE_B, 'restore');
    await dispatchRowAction(page, STYLE_B, 'delete');
    await dispatchRowAction(page, STYLE_B, 'verify');
    await dispatchRowAction(page, EFFECTS_A, 'restore');
    ui = await readUi(page);
    assert.equal(ui.restoreCalls, 1, '进行中重复点击不得重复调用恢复');
    assert.equal(ui.confirmMessages.length, 1, '进行中重复点击不得再次确认');
    assert.deepEqual(ui.verifyCalls, []);
    assert.deepEqual(ui.deleteCalls, []);

    await releaseGate(page, 'restore');
    const status = await waitStatus(page, '样式包恢复成功');
    assert.match(status, /样式包恢复成功。/);
    assert.equal(status.includes('文件：' + PROTECTION_FILE), true);
    ui = await readUi(page);
    assert.equal(ui.restoreCalls, 1);
    assertIdleButtons(ui, STYLE_B);
    assertIdleButtons(ui, EFFECTS_A);
    assertTopControls(ui, false);
  });
});

test('UI-06: delete shows 删除中… with native disabled immediately, ignores repeats and restores after success', { timeout: 30000 }, async () => {
  const spec = buildSpec([makeMeta('effects', EFFECTS_A, '特效备份一'), makeMeta('style_packs', STYLE_B, '样式包备份二', { createdAt: '2026-12-17T11:00:00.000Z' })]);
  await withPage(spec, async ({ page, panel }) => {
    await chooseFolder(page, panel);
    await page.evaluate(() => { window.__confirmDecision = true; });
    await armGate(page, 'delete');
    await clickRowAction(panel, EFFECTS_A, 'delete');
    await waitGateOpen(page, 'delete');

    let ui = await readUi(page);
    assertRowLocked(ui, EFFECTS_A, 'delete', '删除中…');
    assertOtherRowLocked(ui, STYLE_B);
    assertTopControls(ui, true);
    assert.deepEqual(ui.deleteCalls, [EFFECTS_A]);
    assert.equal(ui.confirmMessages.length, 1);

    await dispatchRowAction(page, EFFECTS_A, 'delete');
    await dispatchRowAction(page, EFFECTS_A, 'verify');
    await dispatchRowAction(page, STYLE_B, 'delete');
    ui = await readUi(page);
    assert.deepEqual(ui.deleteCalls, [EFFECTS_A], '进行中重复点击不得重复调用删除');
    assert.equal(ui.confirmMessages.length, 1);
    assert.deepEqual(ui.verifyCalls, []);

    await releaseGate(page, 'delete');
    const status = await waitStatus(page, '所选备份及其历史索引已删除');
    assert.match(status, /^所选备份及其历史索引已删除/);
    ui = await readUi(page);
    assert.deepEqual(ui.deleteCalls, [EFFECTS_A]);
    assert.equal(ui.rows.some(row => row.fileName === EFFECTS_A), false);
    assertIdleButtons(ui, STYLE_B);
    assertTopControls(ui, false);
  });
});

test('UI-06: verify failure restores labels and locks restore until verification succeeds', { timeout: 30000 }, async () => {
  const spec = buildSpec([makeMeta('effects', EFFECTS_A, '特效备份一'), makeMeta('style_packs', STYLE_B, '样式包备份二', { createdAt: '2026-12-17T11:00:00.000Z' })]);
  await withPage(spec, async ({ page, panel }) => {
    await chooseFolder(page, panel);
    await page.evaluate(() => { window.__verifyMode = 'throw'; });
    await armGate(page, 'verify');
    await clickRowAction(panel, EFFECTS_A, 'verify');
    await waitGateOpen(page, 'verify');
    let ui = await readUi(page);
    assertRowLocked(ui, EFFECTS_A, 'verify', '验证中…');
    assertOtherRowLocked(ui, STYLE_B);

    await releaseGate(page, 'verify');
    const status = await waitStatus(page, '备份验证未通过：文件可能损坏、格式不受支持，或与历史索引不一致。未执行恢复，也未修改当前项目数据。');
    assert.equal(status, '备份验证未通过：文件可能损坏、格式不受支持，或与历史索引不一致。未执行恢复，也未修改当前项目数据。');
    ui = await readUi(page);
    assert.deepEqual(ui.verifyCalls, [EFFECTS_A]);
    const failedRow = rowOf(ui, EFFECTS_A);
    assert.deepEqual(buttonOf(failedRow, 'verify'), { action: 'verify', text: '验证', disabled: false });
    assert.deepEqual(buttonOf(failedRow, 'restore'), { action: 'restore', text: '恢复', disabled: true },
      'a failed current-file verification must lock restore until a later verification succeeds');
    assert.deepEqual(buttonOf(failedRow, 'delete'), { action: 'delete', text: '删除备份', disabled: false });
    assertIdleButtons(ui, STYLE_B);
    assertTopControls(ui, false);
    assert.equal(status.includes('验证通过'), false);
  });
});

test('UI-06: delete failure restores row buttons and labels after the async operation ends', { timeout: 30000 }, async () => {
  const spec = buildSpec([makeMeta('effects', EFFECTS_A, '特效备份一'), makeMeta('style_packs', STYLE_B, '样式包备份二', { createdAt: '2026-12-17T11:00:00.000Z' })]);
  await withPage(spec, async ({ page, panel }) => {
    await chooseFolder(page, panel);
    await page.evaluate(() => { window.__confirmDecision = true; window.__deleteFail = true; });
    await armGate(page, 'delete');
    await clickRowAction(panel, EFFECTS_A, 'delete');
    await waitGateOpen(page, 'delete');
    let ui = await readUi(page);
    assertRowLocked(ui, EFFECTS_A, 'delete', '删除中…');
    assertOtherRowLocked(ui, STYLE_B);

    await releaseGate(page, 'delete');
    const status = await waitStatus(page, '删除备份未完成：系统无法确认所有相关文件均已删除。');
    assert.match(status, /^删除备份未完成：系统无法确认所有相关文件均已删除。/);
    ui = await readUi(page);
    assert.deepEqual(ui.deleteCalls, [EFFECTS_A]);
    assert.deepEqual(ui.removeCalls, []);
    assertIdleButtons(ui, EFFECTS_A);
    assertIdleButtons(ui, STYLE_B);
    assertTopControls(ui, false);
    assert.equal(ui.rows.some(row => row.fileName === EFFECTS_A), true);
  });
});

test('UI-06: restore failure restores row buttons and labels after the async operation ends', { timeout: 30000 }, async () => {
  const spec = buildSpec([makeMeta('effects', EFFECTS_A, '特效备份一'), makeMeta('style_packs', STYLE_B, '样式包备份二', { createdAt: '2026-12-17T11:00:00.000Z' })]);
  await withPage(spec, async ({ page, panel }) => {
    await chooseFolder(page, panel);
    await page.evaluate(() => { window.__confirmDecision = true; window.__restoreFail = true; });
    await armGate(page, 'restore');
    await clickRowAction(panel, STYLE_B, 'restore');
    await waitGateOpen(page, 'restore');
    let ui = await readUi(page);
    assertRowLocked(ui, STYLE_B, 'restore', '恢复中…');
    assertOtherRowLocked(ui, EFFECTS_A);

    await releaseGate(page, 'restore');
    const status = await waitStatus(page, '样式包恢复未完成：');
    assert.match(status, /^样式包恢复未完成：系统已停止本次操作。请保留备份和保护点，核对后再重试。/);
    ui = await readUi(page);
    assert.equal(ui.restoreCalls, 1);
    assert.equal(ui.confirmMessages.length, 1);
    assertIdleButtons(ui, STYLE_B);
    assertIdleButtons(ui, EFFECTS_A);
    assertTopControls(ui, false);
  });
});

test('UI-06: filter, search and sort during an operation keep busy bound to the stable fileName', { timeout: 30000 }, async () => {
  const spec = buildSpec(defaultItems());
  await withPage(spec, async ({ page, panel }) => {
    await chooseFolder(page, panel);
    await armGate(page, 'verify');
    await clickRowAction(panel, EFFECTS_A, 'verify');
    await waitGateOpen(page, 'verify');

    const filter = panel.locator('select[aria-label="按备份类别筛选历史版本"]');
    const search = panel.locator('input[aria-label="搜索备份说明关键词"]');
    const sort = panel.locator('select[aria-label="历史版本按时间排序"]');

    await filter.selectOption('backdrops');
    await page.waitForFunction(() => document.querySelectorAll('[role="dialog"][aria-label="本地备份中心"] div[data-file-name]').length === 1);
    let ui = await readUi(page);
    assert.deepEqual(ui.rows.map(row => row.fileName), [BACKDROPS_C]);
    assertOtherRowLocked(ui, BACKDROPS_C);
    assert.equal(ui.rows[0].buttons.some(button => button.text.includes('中…')), false, '忙碌文案不得错误应用到另一条记录');

    await filter.selectOption('all');
    await sort.selectOption('oldest');
    await page.waitForFunction(() => document.querySelectorAll('[role="dialog"][aria-label="本地备份中心"] div[data-file-name]').length === 3);
    ui = await readUi(page);
    assert.deepEqual(ui.rows.map(row => row.fileName), [EFFECTS_A, STYLE_B, BACKDROPS_C]);
    assertRowLocked(ui, EFFECTS_A, 'verify', '验证中…');
    assertOtherRowLocked(ui, STYLE_B);
    assertOtherRowLocked(ui, BACKDROPS_C);

    await sort.selectOption('newest');
    await page.waitForFunction(() => {
      const first = document.querySelector('[role="dialog"][aria-label="本地备份中心"] div[data-file-name]');
      return Boolean(first) && first.getAttribute('data-file-name') === '20261217-120000-backdrops-33333333-3333-4333-8333-333333333333.dycbak';
    });
    ui = await readUi(page);
    assert.deepEqual(ui.rows.map(row => row.fileName), [BACKDROPS_C, STYLE_B, EFFECTS_A]);
    assertRowLocked(ui, EFFECTS_A, 'verify', '验证中…');
    assertOtherRowLocked(ui, STYLE_B);
    assertOtherRowLocked(ui, BACKDROPS_C);

    await search.fill('样式包');
    await page.waitForFunction(() => document.querySelectorAll('[role="dialog"][aria-label="本地备份中心"] div[data-file-name]').length === 1);
    ui = await readUi(page);
    assert.deepEqual(ui.rows.map(row => row.fileName), [STYLE_B]);
    assertOtherRowLocked(ui, STYLE_B);
    await search.fill('');
    await page.waitForFunction(() => document.querySelectorAll('[role="dialog"][aria-label="本地备份中心"] div[data-file-name]').length === 3);
    ui = await readUi(page);
    assertRowLocked(ui, EFFECTS_A, 'verify', '验证中…');

    await releaseGate(page, 'verify');
    await waitStatus(page, '验证通过：');
    ui = await readUi(page);
    assert.deepEqual(ui.verifyCalls, [EFFECTS_A]);
    for (const fileName of [EFFECTS_A, STYLE_B, BACKDROPS_C]) assertIdleButtons(ui, fileName);
    assertTopControls(ui, false);
  });
});

test('UI-06: same-tick rapid repeated clicks never duplicate verify, restore or delete', { timeout: 40000 }, async () => {
  const spec = buildSpec([makeMeta('effects', EFFECTS_A, '特效备份一'), makeMeta('style_packs', STYLE_B, '样式包备份二', { createdAt: '2026-12-17T11:00:00.000Z' })]);
  await withPage(spec, async ({ page, panel }) => {
    await chooseFolder(page, panel);
    await page.evaluate(() => { window.__confirmDecision = true; });

    await armGate(page, 'verify');
    await page.evaluate(() => {
      const button = document.querySelector('div[data-file-name="20261217-100000-effects-11111111-1111-4111-8111-111111111111.dycbak"] button[data-action="verify"]');
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await waitGateOpen(page, 'verify');
    let ui = await readUi(page);
    assert.deepEqual(ui.verifyCalls, [EFFECTS_A], '同任务连点验证只能调用一次');
    assertRowLocked(ui, EFFECTS_A, 'verify', '验证中…');
    await releaseGate(page, 'verify');
    await waitStatus(page, '验证通过：');

    await armGate(page, 'restore');
    await page.evaluate(() => {
      const button = document.querySelector('div[data-file-name="20261217-110000-style-packs-22222222-2222-4222-8222-222222222222.dycbak"] button[data-action="restore"]');
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await waitGateOpen(page, 'restore');
    ui = await readUi(page);
    assert.equal(ui.confirmMessages.length, 1, '同任务连点恢复只能确认一次');
    assert.equal(ui.restoreCalls, 1, '同任务连点恢复只能调用一次');
    assertRowLocked(ui, STYLE_B, 'restore', '恢复中…');
    await releaseGate(page, 'restore');
    await waitStatus(page, '样式包恢复成功');

    await armGate(page, 'delete');
    await page.evaluate(() => {
      const button = document.querySelector('div[data-file-name="20261217-100000-effects-11111111-1111-4111-8111-111111111111.dycbak"] button[data-action="delete"]');
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await waitGateOpen(page, 'delete');
    ui = await readUi(page);
    assert.equal(ui.confirmMessages.length, 2, '同任务连点删除只能新增一次确认');
    assert.deepEqual(ui.deleteCalls, [EFFECTS_A], '同任务连点删除只能调用一次');
    assertRowLocked(ui, EFFECTS_A, 'delete', '删除中…');
    await releaseGate(page, 'delete');
    await waitStatus(page, '所选备份及其历史索引已删除');
  });
});

test('UI-06: different rows follow the existing global busy mutex and become usable after it ends', { timeout: 30000 }, async () => {
  const spec = buildSpec([makeMeta('effects', EFFECTS_A, '特效备份一'), makeMeta('style_packs', STYLE_B, '样式包备份二', { createdAt: '2026-12-17T11:00:00.000Z' })]);
  await withPage(spec, async ({ page, panel }) => {
    await chooseFolder(page, panel);
    await page.evaluate(() => { window.__confirmDecision = true; });
    const before = await snapshotFiles(page);
    await armGate(page, 'verify');
    await clickRowAction(panel, EFFECTS_A, 'verify');
    await waitGateOpen(page, 'verify');

    let ui = await readUi(page);
    assertOtherRowLocked(ui, STYLE_B);
    await dispatchRowAction(page, STYLE_B, 'verify');
    await dispatchRowAction(page, STYLE_B, 'restore');
    await dispatchRowAction(page, STYLE_B, 'delete');
    ui = await readUi(page);
    assert.deepEqual(ui.verifyCalls, [EFFECTS_A], '其他记录在全局 busy 期间不得触发验证');
    assert.equal(ui.restoreCalls, 0, '其他记录在全局 busy 期间不得触发恢复');
    assert.deepEqual(ui.deleteCalls, [], '其他记录在全局 busy 期间不得触发删除');
    assert.equal(ui.confirmMessages.length, 0);
    assert.deepEqual(await snapshotFiles(page), before);

    await releaseGate(page, 'verify');
    await waitStatus(page, '验证通过：');
    ui = await readUi(page);
    assertIdleButtons(ui, STYLE_B);
    await page.evaluate(() => { window.__verifyGate = null; window.__verifyGateOpen = false; });
    await clickRowAction(panel, STYLE_B, 'verify');
    const secondStatus = await waitStatus(page, '验证通过：20261217-110000-style-packs-22222222-2222-4222-8222-222222222222.dycbak');
    assert.match(secondStatus, /共7条记录/);
    ui = await readUi(page);
    assert.deepEqual(ui.verifyCalls, [EFFECTS_A, STYLE_B]);
    assertIdleButtons(ui, EFFECTS_A);
    assertIdleButtons(ui, STYLE_B);
  });
});

test('UI-06: anomaly notice, manual refresh and failure recovery keep existing behavior', { timeout: 30000 }, async () => {
  const spec = buildSpec([makeMeta('effects', EFFECTS_A, '特效备份一'), makeMeta('style_packs', STYLE_B, '样式包备份二', { createdAt: '2026-12-17T11:00:00.000Z' })], { withAnomaly: true });
  await withPage(spec, async ({ page, panel }) => {
    await chooseFolder(page, panel);
    const before = await snapshotFiles(page);
    let ui = await readUi(page);
    assert.equal(ui.anomalyCount, '1');
    assert.equal(ui.anomalyVisible, true);
    assert.deepEqual(ui.rows.map(row => row.fileName).sort(), [EFFECTS_A, STYLE_B].sort());

    await armGate(page, 'verify');
    await clickRowAction(panel, EFFECTS_A, 'verify');
    await waitGateOpen(page, 'verify');
    ui = await readUi(page);
    assert.equal(ui.anomalyCount, '1', '操作进行中异常提示不得消失');
    assert.equal(ui.anomalyVisible, true);
    await releaseGate(page, 'verify');
    await waitStatus(page, '验证通过：');
    ui = await readUi(page);
    assert.equal(ui.anomalyCount, '1');
    assert.equal(ui.anomalyVisible, true);
    assert.equal(ui.anomalyText.includes('无法识别'), true);
    assertIdleButtons(ui, EFFECTS_A);
    assertIdleButtons(ui, STYLE_B);
    // Verification legitimately writes its result back to the verified row's sidecar (UI-05A),
    // while archives and the unrecognized anomaly files must stay byte-identical.
    const afterVerify = await snapshotFiles(page);
    const beforeAnomaly = before.filter(entry => entry.name.startsWith(ANOMALY_FILE));
    const afterAnomaly = afterVerify.filter(entry => entry.name.startsWith(ANOMALY_FILE));
    assert.deepEqual(afterAnomaly, beforeAnomaly, '验证不得改动异常文件');
    for (const name of [EFFECTS_A, STYLE_B]) {
      assert.deepEqual(afterVerify.find(entry => entry.name === name), before.find(entry => entry.name === name));
    }
    assert.deepEqual(afterVerify.find(entry => entry.name === STYLE_B + '.meta.json'), before.find(entry => entry.name === STYLE_B + '.meta.json'));

    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    const refreshStatus = await waitStatus(page, '历史记录已刷新');
    assert.match(refreshStatus, /^历史记录已刷新。/);
    assert.match(refreshStatus, /发现1个无法识别的备份文件/);
    ui = await readUi(page);
    assert.equal(ui.anomalyCount, '1');
    assert.equal(ui.rows.length, 2);
    assert.deepEqual(await snapshotFiles(page), afterVerify, '手动刷新不得改动任何备份文件');

    await page.evaluate(() => { window.__confirmDecision = true; window.__deleteFail = true; });
    await armGate(page, 'delete');
    await clickRowAction(panel, EFFECTS_A, 'delete');
    await waitGateOpen(page, 'delete');
    await releaseGate(page, 'delete');
    const failedStatus = await waitStatus(page, '删除备份未完成');
    assert.match(failedStatus, /^删除备份未完成：系统无法确认所有相关文件均已删除。/);
    ui = await readUi(page);
    assert.equal(ui.anomalyCount, '1', '操作失败后异常提示仍保留');
    assert.equal(ui.anomalyVisible, true);
    assertIdleButtons(ui, EFFECTS_A);
    assertIdleButtons(ui, STYLE_B);
    assert.deepEqual(await snapshotFiles(page), afterVerify, '删除失败不得改动任何备份文件');
  });
});

test('UI-06: protection row restores 撤销恢复 label and enabled state after an operation failure', { timeout: 30000 }, async () => {
  const protectionMeta = makeMeta('style_packs', PROTECTION_EXISTING, '恢复前保护点 · 样式包', {
    createdAt: '2026-12-17T11:30:00.000Z',
    isProtection: true
  });
  const spec = buildSpec([protectionMeta]);
  await withPage(spec, async ({ page, panel }) => {
    await chooseFolder(page, panel);
    let ui = await readUi(page);
    const idleRow = rowOf(ui, PROTECTION_EXISTING);
    assert.deepEqual(buttonOf(idleRow, 'restore'), { action: 'restore', text: '撤销恢复', disabled: false });

    await page.evaluate(() => { window.__confirmDecision = true; window.__restoreFail = true; });
    await armGate(page, 'restore');
    await clickRowAction(panel, PROTECTION_EXISTING, 'restore');
    await waitGateOpen(page, 'restore');
    ui = await readUi(page);
    assertRowLocked(ui, PROTECTION_EXISTING, 'restore', '恢复中…');
    assert.match(ui.confirmMessages[0], /确定恢复这份样式包备份吗/);

    await releaseGate(page, 'restore');
    await waitStatus(page, '样式包恢复未完成：');
    ui = await readUi(page);
    const restoredRow = rowOf(ui, PROTECTION_EXISTING);
    assert.deepEqual(buttonOf(restoredRow, 'restore'), { action: 'restore', text: '撤销恢复', disabled: false });
    assert.deepEqual(buttonOf(restoredRow, 'verify'), { action: 'verify', text: '验证', disabled: false });
    assert.deepEqual(buttonOf(restoredRow, 'delete'), { action: 'delete', text: '删除备份', disabled: false });
    assertTopControls(ui, false);
  });
});

test('UI-06: legacy version-1 archive remains readable with an explicit unanchored-header warning', { timeout: 30000 }, async () => {
  const spec = buildSpec([makeMeta('effects', EFFECTS_A, '旧格式特效备份')]);
  await withPage(spec, async ({ page, panel }) => {
    await chooseFolder(page, panel);
    await page.evaluate(() => { window.__verifyMode = 'legacy'; });
    await clickRowAction(panel, EFFECTS_A, 'verify');
    const status = await waitStatus(page, '旧格式结构校验通过：');
    assert.match(status, /未对头部使用SHA-256锚定/);
    const ui = await readUi(page);
    assert.deepEqual(ui.verifyCalls, [EFFECTS_A]);
    assert.match(ui.status, /恢复前仍会再次完整校验/);
    assertIdleButtons(ui, EFFECTS_A);
  });
});
