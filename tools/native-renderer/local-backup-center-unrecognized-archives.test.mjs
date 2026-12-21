import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

// UI-05B-01: unrecognized backup files must never be silently skipped during history scan.
// Every test goes through the real UI history scan (choose folder / refresh), with synthetic
// files in an isolated browser page. No real user data is read or written.
// The archive verifier is stubbed only for orphan archives (archives without a sidecar), because
// real archive format verification is covered by local-backup-center-ui-restore-e2e.test.mjs.

const UI_SCRIPT = path.resolve(process.cwd(), '../../js/local-backup-center-ui.js');

const VALID_EFFECTS = '20261217-100000-backdrops-11111111-1111-4111-8111-111111111111.dycbak';
const VALID_STYLE = '20261217-110000-backdrops-22222222-2222-4222-8222-222222222222.dycbak';
const VALID_BACKDROPS = '20261217-120000-backdrops-33333333-3333-4333-8333-333333333333.dycbak';
const MISMATCH_FILE = '20261217-130000-style-packs-44444444-4444-4444-8444-444444444444.dycbak';
const NO_TOKEN_FILE = 'backup-without-category-token-55555555.dycbak';
const MISSING_FIELD_FILE = '20261217-140000-effects-55555555-5555-4555-8555-555555555555.dycbak';
const WRONG_TYPE_FILE = '20261217-140100-backdrops-66666666-6666-4666-8666-666666666666.dycbak';
const BAD_SIDECAR_FILE = '20261217-140200-effects-66666666-6666-4666-8666-666666666666.dycbak';
const ORPHAN_VALID = 'copy-backdrops-orphan-ui05b.dycbak';
// Backdrops-token orphans are the only ones the current UI inspects. Their
// verification headers are deliberately mismatched / incomplete below, so they
// remain unrecognized instead of being auto-recovered.
const ORPHAN_MISMATCH = 'orphan-backdrops-77777777-7777-4777-8777-777777777777.dycbak';
const ORPHAN_MISSING = 'orphan-backdrops-88888888-8888-4888-8888-888888888888.dycbak';
const PROTECTION_FILE = '20261217-150000-backdrops-99999999-9999-4999-8999-999999999999.dycbak';

function makeMeta(category, fileName, description, extra = {}) {
  return {
    version: 1,
    category,
    backupId: 'backup-' + fileName,
    createdAt: '2026-12-17T10:00:00.000Z',
    description,
    fileName,
    byteLength: 2048,
    recordCount: 3,
    chunkCount: 1,
    verified: true,
    verifiedAt: '2026-12-17T10:05:00.000Z',
    isProtection: false,
    ...extra
  };
}

function verifyResponseFor(meta, overrides = {}) {
  return {
    valid: true,
    headerIntegrity: 'sha256',
    header: {
      categoryBackup: {
        category: meta.category,
        backupId: meta.backupId,
        createdAt: meta.createdAt,
        description: meta.description,
        isProtection: Boolean(meta.isProtection)
      }
    },
    recordCount: meta.recordCount,
    chunkCount: meta.chunkCount,
    ...overrides
  };
}

function validBackupSpec(category, fileName, description, extra = {}) {
  const meta = makeMeta(category, fileName, description, extra);
  return {
    files: [
      { name: fileName + '.meta.json', text: JSON.stringify(meta) },
      { name: fileName, text: 'synthetic-archive-' + fileName }
    ],
    verifyResponses: { [fileName]: verifyResponseFor(meta) }
  };
}

function mergeSpecs(specs, extra = {}) {
  return {
    files: specs.flatMap(spec => spec.files).concat(extra.files || []),
    verifyResponses: Object.assign({}, ...specs.map(spec => spec.verifyResponses || {}), extra.verifyResponses || {}),
    directoryEntries: extra.directoryEntries || [],
    protectionFileName: extra.protectionFileName || PROTECTION_FILE
  };
}

function sidecarBackedAnomaly(fileName, meta, archiveText = 'synthetic-anomaly-' + fileName) {
  return {
    files: [
      { name: fileName + '.meta.json', text: JSON.stringify(meta) },
      { name: fileName, text: archiveText }
    ],
    verifyResponses: {}
  };
}

async function preparePage(page, spec) {
  await page.evaluate(({ spec }) => {
    const enc = new TextEncoder();
    const files = new Map();
    for (const entry of spec.files) {
      files.set(entry.name, new File([enc.encode(entry.text)], entry.name, { type: 'application/octet-stream' }));
    }
    window.__verifyResponses = spec.verifyResponses || {};
    window.__verifyCalls = [];
    window.BackdropPhase0ArchiveRestore = {
      async verify(file) {
        window.__verifyCalls.push(file.name);
        const response = window.__verifyResponses[file.name];
        if (!response) throw new Error('unexpected verify call: ' + file.name);
        if (response === 'throw') throw new Error('synthetic verify failure');
        return response;
      }
    };
    window.__fileWrites = [];
    window.__deleteCalls = [];
    window.__restoreCalls = 0;
    window.__confirmMessages = [];
    window.__confirmDecision = false;
    window.confirm = message => {
      window.__confirmMessages.push(message);
      return window.__confirmDecision;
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
        this.name = 'Synthetic UI-05B-01 folder';
        this._files = files;
        this._directoryEntries = spec.directoryEntries || [];
        this.removeCalls = [];
        this.entriesCalls = 0;
        this.createCalls = 0;
      }
      async requestPermission() { return 'granted'; }
      async *entries() {
        this.entriesCalls++;
        for (const [name] of Array.from(this._files.entries())) {
          yield [name, new FakeFileHandle(this, name)];
        }
        for (const name of this._directoryEntries) {
          yield [name, { kind: 'directory', name }];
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
    window.LocalBackupCenterDelete = {
      async deleteBackupFiles(directory, meta) {
        window.__deleteCalls.push(meta.fileName);
        await directory.removeEntry(meta.metaFileName || (meta.fileName + '.meta.json'));
        await directory.removeEntry(meta.fileName);
      }
    };
    window.LocalBackupCenterStylePacksRestore = {
      async restoreStylePacksFrom() {
        window.__restoreCalls++;
        return {
          restored: true,
          category: 'backdrops',
          protection: { fileName: spec.protectionFileName },
          restoredPackCount: 1
        };
      }
    };
    window.LocalBackupCenterBackdropsRestore = {
      async restoreBackdropsFrom() {
        window.__restoreCalls++;
        return {
          restored: true,
          category: 'backdrops',
          protection: { fileName: spec.protectionFileName },
          restoredEffectCount: 1
        };
      }
    };
    window.LocalBackupCenterEffectsRestore = {
      async restoreEffectsFrom() { window.__restoreCalls++; throw new Error('unexpected backdrops restore'); }
    };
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
}

async function refreshHistory(page, panel) {
  const before = await page.evaluate(() => window.__dir.entriesCalls);
  await panel.getByRole('button', { name: '刷新历史记录' }).click();
  await page.waitForFunction(n => window.__dir.entriesCalls >= n + 2, before);
}

async function readState(page) {
  return await page.evaluate(() => {
    const panel = document.querySelector('[role="dialog"][aria-label="本地备份中心"]');
    const notice = panel.querySelector('[data-scan-anomalies]');
    const rows = Array.from(panel.querySelectorAll('div[data-file-name]'));
    return {
      status: panel.querySelector('[role="status"]').textContent,
      panelText: panel.innerText,
      rows: rows.map(row => row.getAttribute('data-file-name')),
      rowButtonLabels: rows.map(row => Array.from(row.querySelectorAll('button')).map(button => button.textContent)),
      anomalyCount: notice ? Number(notice.getAttribute('data-scan-anomalies')) : 0,
      anomalyVisible: Boolean(notice) && notice.style.display !== 'none',
      anomalyVisibleText: notice ? notice.innerText : '',
      anomalyFullText: notice ? notice.textContent : '',
      anomalySummary: notice ? notice.querySelector('summary').innerText : '',
      anomalyDetailsOpen: notice ? notice.querySelector('details').open : null,
      anomalyListItems: notice ? Array.from(notice.querySelectorAll('li')).map(node => node.textContent) : [],
      files: Array.from(window.__dir._files.keys()).sort(),
      writes: window.__fileWrites.slice(),
      createCalls: window.__dir.createCalls,
      removeCalls: window.__dir.removeCalls.slice(),
      verifyCalls: window.__verifyCalls.slice(),
      deleteCalls: window.__deleteCalls.slice(),
      restoreCalls: window.__restoreCalls
    };
  });
}

async function snapshotFiles(page) {
  return await page.evaluate(async () => {
    const entries = [];
    for (const [name, file] of window.__dir._files.entries()) {
      entries.push({ name, text: await file.text(), size: file.size });
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    return entries;
  });
}

function sorted(values) {
  return values.slice().sort();
}

async function withPage(spec, run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-ui05b01-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>UI-05B-01 unrecognized archives</title>');
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    await page.goto(pathToFileURL(html).href);
    await preparePage(page, spec);
    await run(page);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('UI-05B-01: normal backups with matching sidecars show no unrecognized warning', { timeout: 30000 }, async () => {
  const spec = mergeSpecs([
    validBackupSpec('backdrops', VALID_EFFECTS, '正常底衬备份'),
    validBackupSpec('backdrops', VALID_STYLE, '正常底衬备份'),
    validBackupSpec('backdrops', VALID_BACKDROPS, '正常底衬备份')
  ]);
  await withPage(spec, async page => {
    const before = await snapshotFiles(page);
    const panel = await openPanel(page);
    await chooseFolder(page, panel);
    const state = await readState(page);
    assert.deepEqual(sorted(state.rows), sorted([VALID_EFFECTS, VALID_STYLE, VALID_BACKDROPS]));
    assert.equal(state.anomalyCount, 0);
    assert.equal(state.anomalyVisible, false);
    assert.equal(state.status.includes('无法识别'), false);
    assert.equal(state.status, '历史记录已刷新。恢复前会再次核对备份文件。');
    for (const labels of state.rowButtonLabels) {
      assert.deepEqual(labels, ['验证', '恢复', '删除备份']);
    }
    assert.deepEqual(state.writes, []);
    assert.deepEqual(state.removeCalls, []);
    assert.deepEqual(state.verifyCalls, []);
    assert.deepEqual(await snapshotFiles(page), before);
  });
});

test('UI-05B-01: a non-empty archive with a stale verified sidecar is never shown as currently verified', { timeout: 30000 }, async () => {
  const meta = makeMeta('backdrops', VALID_BACKDROPS, '旧索引标记已验证但归档已损坏', {
    verified: true,
    verifiedAt: '2026-12-17T10:05:00.000Z'
  });
  const spec = mergeSpecs([
    sidecarBackedAnomaly(VALID_BACKDROPS, meta, 'non-empty-corrupt-archive')
  ], {
    verifyResponses: {
      [VALID_BACKDROPS]: { valid: false, headerIntegrity: 'none', header: {} }
    }
  });
  await withPage(spec, async page => {
    const panel = await openPanel(page);
    await chooseFolder(page, panel);
    const row = panel.locator('div[data-file-name="' + VALID_BACKDROPS + '"]');
    await row.waitFor();
    await row.locator('details summary').click();
    const details = await row.locator('details').innerText();
    assert.match(details, /校验状态：备份文件存在，本次刷新未重新验证；恢复时会完整校验/);
    assert.doesNotMatch(details, /校验状态：已通过验证/);
    const before = await snapshotFiles(page);
    await row.getByRole('button', { name: '验证' }).click();
    await page.waitForFunction(() => {
      const node = document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]');
      return Boolean(node) && node.textContent.startsWith('备份验证失败：');
    });
    const state = await readState(page);
    assert.deepEqual(state.verifyCalls, [VALID_BACKDROPS]);
    assert.equal(state.writes.length, 0, '损坏归档不得把旧 verified 标记重新写回 sidecar');
    assert.deepEqual(await snapshotFiles(page), before, '失败验证不得修改归档或 sidecar');
  });
});

test('UI-05B-01: unrelated files are ignored without any warning', { timeout: 30000 }, async () => {
  const spec = mergeSpecs([validBackupSpec('backdrops', VALID_EFFECTS, '正常底衬备份')], {
    files: [
      { name: 'readme.txt', text: 'unrelated note' },
      { name: 'cover.png', text: 'not a real png' },
      { name: 'notes.meta.json', text: '{"note":"not a backup sidecar"}' },
      { name: 'random-backup.dycbak', text: 'no category token and no sidecar' },
      { name: 'temp-backdrops-draft.tmp', text: 'temporary file' }
    ],
    directoryEntries: ['subfolder']
  });
  await withPage(spec, async page => {
    const before = await snapshotFiles(page);
    const panel = await openPanel(page);
    await chooseFolder(page, panel);
    const state = await readState(page);
    assert.deepEqual(state.rows, [VALID_EFFECTS]);
    assert.equal(state.anomalyCount, 0);
    assert.equal(state.anomalyVisible, false);
    assert.equal(state.status.includes('无法识别'), false);
    assert.equal(state.status.includes('无法验证'), false);
    assert.equal(state.panelText.includes('readme.txt'), false);
    assert.equal(state.panelText.includes('random-backup.dycbak'), false);
    assert.deepEqual(state.writes, []);
    assert.deepEqual(state.removeCalls, []);
    assert.deepEqual(await snapshotFiles(page), before);
  });
});

test('UI-05B-01: archive name token mismatching sidecar category is reported and kept out of history', { timeout: 30000 }, async () => {
  const meta = makeMeta('backdrops', MISMATCH_FILE, '类别不匹配的备份索引');
  const spec = mergeSpecs([
    sidecarBackedAnomaly(MISMATCH_FILE, meta)
  ]);
  await withPage(spec, async page => {
    const before = await snapshotFiles(page);
    const panel = await openPanel(page);
    await chooseFolder(page, panel);
    const state = await readState(page);
    assert.deepEqual(state.rows, []);
    assert.match(state.status, /发现1个无法识别的备份文件，未将它们加入历史记录。这些文件没有被修改或删除。请核对文件后再处理。/);
    assert.equal(state.anomalyCount, 1);
    assert.equal(state.anomalyVisible, true);
    assert.equal(state.anomalyDetailsOpen, false, '异常文件详情必须默认收起');
    assert.equal(state.anomalyVisibleText.includes(MISMATCH_FILE), false, '文件名不得直接显示在主界面');
    assert.equal(state.anomalyFullText.includes(MISMATCH_FILE), true);
    assert.deepEqual(state.anomalyListItems, [MISMATCH_FILE]);
    assert.equal(state.anomalyVisibleText.includes('无法识别'), true);
    assert.equal(/损坏|丢失|破坏|已删除/.test(state.anomalyVisibleText), false, '只能说明无法识别，不得认定为损坏或数据丢失');
    assert.equal(state.panelText.includes('这个文件夹中还没有备份记录。'), true);
    assert.deepEqual(state.writes, []);
    assert.deepEqual(state.removeCalls, []);
    assert.deepEqual(state.deleteCalls, []);
    assert.equal(state.verifyCalls.length, 0);
    assert.deepEqual(await snapshotFiles(page), before);
  });
});

test('UI-05B-01: archive name missing its category token is reported and kept out of history', { timeout: 30000 }, async () => {
  const meta = makeMeta('backdrops', NO_TOKEN_FILE, '缺少类别标识的备份索引');
  const spec = mergeSpecs([
    sidecarBackedAnomaly(NO_TOKEN_FILE, meta)
  ]);
  await withPage(spec, async page => {
    const before = await snapshotFiles(page);
    const panel = await openPanel(page);
    await chooseFolder(page, panel);
    const state = await readState(page);
    assert.deepEqual(state.rows, []);
    assert.match(state.status, /发现1个无法识别的备份文件，未将它们加入历史记录。这些文件没有被修改或删除。请核对文件后再处理。/);
    assert.equal(state.anomalyCount, 1);
    assert.equal(state.anomalyDetailsOpen, false);
    assert.deepEqual(state.anomalyListItems, [NO_TOKEN_FILE]);
    assert.equal(/损坏|丢失|破坏|已删除/.test(state.anomalyVisibleText), false);
    assert.deepEqual(state.writes, []);
    assert.deepEqual(state.removeCalls, []);
    assert.deepEqual(state.deleteCalls, []);
    assert.deepEqual(await snapshotFiles(page), before);
  });
});

test('UI-05B-01: sidecar with missing or wrong-typed fields is reported and kept out of history', { timeout: 30000 }, async () => {
  const missingMeta = makeMeta('backdrops', MISSING_FIELD_FILE, '缺失字段');
  delete missingMeta.description;
  const wrongTypeMeta = makeMeta('backdrops', WRONG_TYPE_FILE, '字段类型错误', { createdAt: 123456 });
  const spec = mergeSpecs([
    sidecarBackedAnomaly(MISSING_FIELD_FILE, missingMeta),
    sidecarBackedAnomaly(WRONG_TYPE_FILE, wrongTypeMeta)
  ]);
  await withPage(spec, async page => {
    const before = await snapshotFiles(page);
    const panel = await openPanel(page);
    await chooseFolder(page, panel);
    const state = await readState(page);
    assert.deepEqual(state.rows, []);
    assert.match(state.status, /发现2个无法识别的备份文件，未将它们加入历史记录。这些文件没有被修改或删除。请核对文件后再处理。/);
    assert.equal(state.anomalyCount, 2);
    assert.deepEqual(sorted(state.anomalyListItems), sorted([MISSING_FIELD_FILE, WRONG_TYPE_FILE]));
    assert.equal(state.status.includes('索引文件无法读取'), false, '字段异常应进入无法识别提示，而不是只按索引读取失败处理');
    assert.deepEqual(state.writes, []);
    assert.deepEqual(state.removeCalls, []);
    assert.deepEqual(state.deleteCalls, []);
    assert.deepEqual(await snapshotFiles(page), before);
  });
});

test('UI-05B-01: valid history rows stay visible next to unrecognized files', { timeout: 30000 }, async () => {
  const mismatchMeta = makeMeta('backdrops', MISMATCH_FILE, '类别不匹配');
  const noTokenMeta = makeMeta('backdrops', NO_TOKEN_FILE, '缺少类别标识');
  const spec = mergeSpecs([
    validBackupSpec('backdrops', VALID_EFFECTS, '有效底衬备份'),
    validBackupSpec('backdrops', VALID_STYLE, '有效底衬备份'),
    validBackupSpec('backdrops', VALID_BACKDROPS, '有效底衬备份'),
    sidecarBackedAnomaly(MISMATCH_FILE, mismatchMeta),
    sidecarBackedAnomaly(NO_TOKEN_FILE, noTokenMeta)
  ], {
    files: [{ name: 'readme.txt', text: 'unrelated' }]
  });
  await withPage(spec, async page => {
    const panel = await openPanel(page);
    await chooseFolder(page, panel);
    const state = await readState(page);
    assert.deepEqual(sorted(state.rows), sorted([VALID_EFFECTS, VALID_STYLE, VALID_BACKDROPS]));
    assert.equal(state.anomalyCount, 2);
    assert.match(state.status, /发现2个无法识别的备份文件/);
    for (const fileName of [VALID_EFFECTS, VALID_STYLE, VALID_BACKDROPS]) {
      const row = panel.locator('div[data-file-name="' + fileName + '"]');
      assert.equal(await row.count(), 1);
      assert.deepEqual(await row.locator('button').allTextContents(), ['验证', '恢复', '删除备份']);
      assert.equal(await row.locator('button').first().isDisabled(), false);
    }
    for (const anomalyName of [MISMATCH_FILE, NO_TOKEN_FILE]) {
      assert.equal(await panel.locator('div[data-file-name="' + anomalyName + '"]').count(), 0);
      assert.equal(state.rows.includes(anomalyName), false);
    }
  });
});

test('UI-05B-01: multiple unrecognized files are counted once each', { timeout: 30000 }, async () => {
  const mismatchMeta = makeMeta('backdrops', MISMATCH_FILE, '类别不匹配');
  const noTokenMeta = makeMeta('backdrops', NO_TOKEN_FILE, '缺少类别标识');
  const badSidecarMeta = makeMeta('backdrops', BAD_SIDECAR_FILE, '缺失备份标识');
  delete badSidecarMeta.backupId;
  const orphanMismatchHeader = verifyResponseFor(makeMeta('style_packs', ORPHAN_MISMATCH, '孤儿归档类别不匹配'));
  const orphanMissingMeta = makeMeta('backdrops', ORPHAN_MISSING, undefined);
  const orphanMissingHeader = verifyResponseFor(orphanMissingMeta);
  delete orphanMissingHeader.header.categoryBackup.description;
  const spec = mergeSpecs([
    sidecarBackedAnomaly(MISMATCH_FILE, mismatchMeta),
    sidecarBackedAnomaly(NO_TOKEN_FILE, noTokenMeta),
    sidecarBackedAnomaly(BAD_SIDECAR_FILE, badSidecarMeta),
    { files: [{ name: ORPHAN_MISMATCH, text: 'synthetic-orphan-1' }], verifyResponses: { [ORPHAN_MISMATCH]: orphanMismatchHeader } },
    { files: [{ name: ORPHAN_MISSING, text: 'synthetic-orphan-2' }], verifyResponses: { [ORPHAN_MISSING]: orphanMissingHeader } }
  ]);
  await withPage(spec, async page => {
    const panel = await openPanel(page);
    await chooseFolder(page, panel);
    const state = await readState(page);
    assert.deepEqual(state.rows, []);
    assert.equal(state.anomalyCount, 5);
    assert.match(state.status, /发现5个无法识别的备份文件，未将它们加入历史记录。/);
    assert.equal(state.anomalyListItems.length, 5);
    assert.equal(new Set(state.anomalyListItems).size, 5, '同一个异常文件不得重复计数');
    assert.deepEqual(sorted(state.anomalyListItems), sorted([
      MISMATCH_FILE, NO_TOKEN_FILE, BAD_SIDECAR_FILE, ORPHAN_MISMATCH, ORPHAN_MISSING
    ]));
    assert.equal(state.writes.length, 0, '无法识别的孤儿归档不得被自动写入索引');
    assert.equal(state.files.includes(ORPHAN_MISMATCH + '.meta.json'), false);
    assert.equal(state.files.includes(ORPHAN_MISSING + '.meta.json'), false);
    assert.deepEqual(state.removeCalls, []);
  });
});

test('UI-05B-01: unrecognized files are left untouched (name, content, no writes or removals)', { timeout: 30000 }, async () => {
  const mismatchMeta = makeMeta('backdrops', MISMATCH_FILE, '类别不匹配');
  const orphanHeader = verifyResponseFor(makeMeta('style_packs', ORPHAN_MISMATCH, '孤儿归档类别不匹配'));
  const spec = mergeSpecs([
    sidecarBackedAnomaly(MISMATCH_FILE, mismatchMeta),
    { files: [{ name: ORPHAN_MISMATCH, text: 'synthetic-orphan-anomaly' }], verifyResponses: { [ORPHAN_MISMATCH]: orphanHeader } }
  ]);
  await withPage(spec, async page => {
    const before = await snapshotFiles(page);
    const panel = await openPanel(page);
    await chooseFolder(page, panel);
    const afterScan = await snapshotFiles(page);
    assert.deepEqual(afterScan, before, '扫描后异常文件的名称和内容必须完全不变');
    let state = await readState(page);
    assert.equal(state.anomalyCount, 2);
    assert.deepEqual(state.writes, []);
    assert.deepEqual(state.removeCalls, []);
    assert.equal(state.createCalls, 0);

    const oldFirstChild = await page.evaluate(() => {
      const notice = document.querySelector('[data-scan-anomalies]');
      window.__oldNoticeFirstChild = notice.firstChild;
      return true;
    });
    assert.equal(oldFirstChild, true);
    await refreshHistory(page, panel);
    await page.waitForFunction(() => {
      const notice = document.querySelector('[data-scan-anomalies]');
      return Boolean(notice) && notice.firstChild !== window.__oldNoticeFirstChild;
    });
    const afterRefresh = await snapshotFiles(page);
    assert.deepEqual(afterRefresh, before, '刷新后异常文件的名称和内容必须完全不变');
    state = await readState(page);
    assert.equal(state.anomalyCount, 2);
    assert.deepEqual(state.writes, []);
    assert.deepEqual(state.removeCalls, []);
    assert.equal(state.createCalls, 0);
  });
});

test('UI-05B-01: refresh updates the warning and clears it once anomalies disappear', { timeout: 30000 }, async () => {
  const mismatchMeta = makeMeta('backdrops', MISMATCH_FILE, '类别不匹配');
  const spec = mergeSpecs([
    validBackupSpec('backdrops', VALID_EFFECTS, '有效底衬备份'),
    sidecarBackedAnomaly(MISMATCH_FILE, mismatchMeta)
  ]);
  await withPage(spec, async page => {
    const panel = await openPanel(page);
    await chooseFolder(page, panel);
    let state = await readState(page);
    assert.equal(state.anomalyCount, 1);
    assert.match(state.status, /发现1个无法识别的备份文件/);
    assert.deepEqual(sorted(state.rows), [VALID_EFFECTS]);

    // Simulate the user resolving the anomaly outside the app, then refreshing history.
    await page.evaluate(names => {
      for (const name of names) window.__dir._files.delete(name);
    }, [MISMATCH_FILE, MISMATCH_FILE + '.meta.json']);
    await refreshHistory(page, panel);
    await page.waitForFunction(() => {
      const panelNode = document.querySelector('[role="dialog"][aria-label="本地备份中心"]');
      const status = panelNode.querySelector('[role="status"]').textContent;
      return !panelNode.querySelector('[data-scan-anomalies]') && status.includes('历史记录已刷新') && !status.includes('无法识别');
    });
    state = await readState(page);
    assert.equal(state.anomalyCount, 0);
    assert.equal(state.anomalyVisible, false);
    assert.equal(state.status.includes('无法识别'), false);
    assert.equal(state.panelText.includes('无法识别'), false);
    assert.deepEqual(sorted(state.rows), [VALID_EFFECTS]);
    assert.deepEqual(state.removeCalls, [], '界面刷新不得代替用户删除异常文件');

    // Simulate an anomaly appearing later, then refresh again: warning must come back for this scan.
    await page.evaluate(({ fileName, meta }) => {
      window.__dir._files.set(fileName, new File(['new-anomaly'], fileName, { type: 'application/octet-stream' }));
      window.__dir._files.set(fileName + '.meta.json', new File([JSON.stringify(meta)], fileName + '.meta.json', { type: 'application/json' }));
    }, { fileName: MISMATCH_FILE, meta: mismatchMeta });
    await refreshHistory(page, panel);
    await page.waitForFunction(() => {
      const notice = document.querySelector('[data-scan-anomalies]');
      return Boolean(notice) && notice.getAttribute('data-scan-anomalies') === '1';
    });
    state = await readState(page);
    assert.equal(state.anomalyCount, 1);
    assert.equal(state.anomalyVisible, true);
    assert.match(state.status, /发现1个无法识别的备份文件/);
    assert.deepEqual(sorted(state.rows), [VALID_EFFECTS]);
  });
});

test('UI-05B-01: orphan auto-recovery and provenance rules are unchanged', { timeout: 30000 }, async () => {
  const orphanValidMeta = makeMeta('backdrops', ORPHAN_VALID, '自动找回的孤儿备份', {
    backupId: 'orphan-valid-ui05b',
    createdAt: '2026-12-16T09:00:00.000Z',
    isProtection: false
  });
  const orphanValidHeader = verifyResponseFor(orphanValidMeta);
  const orphanMismatchHeader = verifyResponseFor(makeMeta('style_packs', ORPHAN_MISMATCH, '孤儿归档类别不匹配', {
    backupId: 'orphan-mismatch-ui05b'
  }));
  const spec = mergeSpecs([
    { files: [{ name: ORPHAN_VALID, text: 'synthetic-valid-orphan' }], verifyResponses: { [ORPHAN_VALID]: orphanValidHeader } },
    { files: [{ name: ORPHAN_MISMATCH, text: 'synthetic-anomaly-orphan' }], verifyResponses: { [ORPHAN_MISMATCH]: orphanMismatchHeader } }
  ]);
  await withPage(spec, async page => {
    const before = await snapshotFiles(page);
    const panel = await openPanel(page);
    await chooseFolder(page, panel);
    const state = await readState(page);
    assert.deepEqual(state.rows, [ORPHAN_VALID]);
    assert.match(state.status, /已自动找回1份缺少索引的完整备份。/);
    assert.match(state.status, /发现1个无法识别的备份文件/);
    assert.equal(state.anomalyCount, 1);
    assert.deepEqual(state.anomalyListItems, [ORPHAN_MISMATCH]);
    assert.deepEqual(state.writes, [ORPHAN_VALID + '.meta.json']);
    assert.equal(state.files.includes(ORPHAN_VALID + '.meta.json'), true);
    assert.equal(state.files.includes(ORPHAN_MISMATCH + '.meta.json'), false, '无法识别的孤儿归档不得生成索引');
    const after = await snapshotFiles(page);
    const anomalyBefore = before.find(entry => entry.name === ORPHAN_MISMATCH);
    const anomalyAfter = after.find(entry => entry.name === ORPHAN_MISMATCH);
    assert.deepEqual(anomalyAfter, anomalyBefore, '无法识别的孤儿归档不得被修改');

    const row = panel.locator('div[data-file-name="' + ORPHAN_VALID + '"]');
    await row.locator('summary').click();
    const details = await row.locator('details').innerText();
    assert.match(details, /来源：自动找回（缺少索引的完整备份）/);
    assert.match(details, /找回时间：/);
    assert.match(details, /类型：普通备份/);
  });
});

test('UI-05B-01: filtering and verification of valid backups still work with anomalies present', { timeout: 30000 }, async () => {
  const mismatchMeta = makeMeta('backdrops', MISMATCH_FILE, '类别不匹配');
  const spec = mergeSpecs([
    validBackupSpec('backdrops', VALID_EFFECTS, '有效底衬备份甲'),
    validBackupSpec('backdrops', VALID_STYLE, '有效底衬备份乙'),
    validBackupSpec('backdrops', VALID_BACKDROPS, '有效底衬备份丙'),
    sidecarBackedAnomaly(MISMATCH_FILE, mismatchMeta)
  ]);
  await withPage(spec, async page => {
    const panel = await openPanel(page);
    await chooseFolder(page, panel);
    const before = await snapshotFiles(page);
    let state = await readState(page);
    assert.equal(state.rows.length, 3);
    assert.equal(state.anomalyCount, 1);

    // Backdrops-only UI: category filtering is gone, description search remains.
    await panel.locator('input[aria-label="搜索备份说明关键词"]').fill('乙');
    await page.waitForFunction(() => document.querySelectorAll('[role="dialog"][aria-label="本地备份中心"] div[data-file-name]').length === 1);
    state = await readState(page);
    assert.deepEqual(state.rows, [VALID_STYLE]);
    assert.equal(state.anomalyCount, 1);
    assert.equal(state.anomalyVisible, true);

    await panel.locator('input[aria-label="搜索备份说明关键词"]').fill('');
    await panel.locator('input[aria-label="搜索备份说明关键词"]').fill('');
    await page.waitForFunction(() => document.querySelectorAll('[role="dialog"][aria-label="本地备份中心"] div[data-file-name]').length === 3);

    // UI-02/UI-03 verification of a valid row still works and persists its sidecar.
    const row = panel.locator('div[data-file-name="' + VALID_EFFECTS + '"]');
    await row.getByRole('button', { name: '验证' }).click();
    await page.waitForFunction(() => {
      const node = document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]');
      return Boolean(node) && node.textContent.startsWith('验证通过：' + '20261217-100000-backdrops-11111111-1111-4111-8111-111111111111.dycbak');
    });
    state = await readState(page);
    assert.match(state.status, /验证通过：20261217-100000-backdrops-11111111-1111-4111-8111-111111111111\.dycbak，共3条记录。/);
    assert.equal(state.verifyCalls.includes(VALID_EFFECTS), true);
    assert.deepEqual(state.writes, [VALID_EFFECTS + '.meta.json']);
    assert.equal(state.anomalyCount, 1, '验证正常备份后异常提示不得丢失');
    assert.equal(state.anomalyVisible, true);
    assert.deepEqual(state.removeCalls, []);
    assert.deepEqual(state.deleteCalls, []);
    const after = await snapshotFiles(page);
    const anomalyBefore = before.find(entry => entry.name === MISMATCH_FILE);
    const anomalyAfter = after.find(entry => entry.name === MISMATCH_FILE);
    assert.deepEqual(anomalyAfter, anomalyBefore, '验证正常备份不得改动异常文件');
    const anomalySidecarBefore = before.find(entry => entry.name === MISMATCH_FILE + '.meta.json');
    const anomalySidecarAfter = after.find(entry => entry.name === MISMATCH_FILE + '.meta.json');
    assert.deepEqual(anomalySidecarAfter, anomalySidecarBefore);
  });
});

test('UI-05B-01: restore and deletion of valid backups still work with anomalies present', { timeout: 30000 }, async () => {
  const mismatchMeta = makeMeta('backdrops', MISMATCH_FILE, '类别不匹配');
  const spec = mergeSpecs([
    validBackupSpec('backdrops', VALID_EFFECTS, '有效底衬备份'),
    validBackupSpec('backdrops', VALID_STYLE, '有效底衬备份'),
    sidecarBackedAnomaly(MISMATCH_FILE, mismatchMeta)
  ]);
  await withPage(spec, async page => {
    const panel = await openPanel(page);
    await chooseFolder(page, panel);
    const before = await snapshotFiles(page);
    await page.evaluate(() => { window.__confirmDecision = true; });

    // UI-03/UI-04 restore of a valid style-pack backup still succeeds and keeps its undo hint.
    const styleRow = panel.locator('div[data-file-name="' + VALID_STYLE + '"]');
    await styleRow.getByRole('button', { name: '恢复' }).click();
    await page.waitForFunction(() => {
      const node = document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]');
      return Boolean(node) && node.textContent.startsWith('底衬恢复成功');
    });
    let state = await readState(page);
    assert.equal(state.restoreCalls, 1);
    assert.equal(state.status.startsWith('底衬恢复成功。\n恢复版本：'), true);
    assert.equal(state.status.includes('文件：' + PROTECTION_FILE), true);
    assert.equal(state.anomalyCount, 1);
    assert.equal(state.anomalyVisible, true);
    assert.equal(state.files.includes(MISMATCH_FILE), true);

    // UI-02/UI-03 controlled deletion of a valid backup only removes its own archive and sidecar.
    const backdropsRow = panel.locator('div[data-file-name="' + VALID_EFFECTS + '"]');
    await backdropsRow.getByRole('button', { name: '删除备份' }).click();
    await page.waitForFunction(() => {
      const node = document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]');
      return Boolean(node) && node.textContent.startsWith('所选备份及其历史索引已删除');
    });
    state = await readState(page);
    assert.deepEqual(state.deleteCalls, [VALID_EFFECTS]);
    assert.equal(state.rows.includes(VALID_EFFECTS), false);
    assert.equal(state.rows.includes(VALID_STYLE), true);
    assert.equal(state.files.includes(VALID_EFFECTS), false);
    assert.equal(state.files.includes(VALID_EFFECTS + '.meta.json'), false);
    assert.equal(state.files.includes(MISMATCH_FILE), true, '删除正常备份不得删除异常文件');
    assert.equal(state.files.includes(MISMATCH_FILE + '.meta.json'), true);
    assert.equal(state.anomalyCount, 1);
    assert.equal(state.anomalyVisible, true);
    const after = await snapshotFiles(page);
    const anomalyBefore = before.find(entry => entry.name === MISMATCH_FILE);
    const anomalyAfter = after.find(entry => entry.name === MISMATCH_FILE);
    assert.deepEqual(anomalyAfter, anomalyBefore, '删除正常备份不得修改异常文件');
    const anomalySidecarBefore = before.find(entry => entry.name === MISMATCH_FILE + '.meta.json');
    const anomalySidecarAfter = after.find(entry => entry.name === MISMATCH_FILE + '.meta.json');
    assert.deepEqual(anomalySidecarAfter, anomalySidecarBefore);
  });
});
