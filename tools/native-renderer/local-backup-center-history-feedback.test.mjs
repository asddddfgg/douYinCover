import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

// UI-05A: history operation result truthfulness.
// The main operation (verify / delete / restore / choose-folder) and the follow-up history refresh
// are two separate stages. A refresh failure after a successful main operation must only append a
// refresh notice: it must never be reported as a main-operation failure, never repeat the main
// operation, and never drop the restore success message, protection identity or undo hint.
// All fixtures are synthetic files and stubs inside an isolated temp page; no real user data is touched.
// The archive verifier is stubbed to return deterministic success/failure; real archive verification
// is covered by backdrop-archive-restore.test.mjs, local-backup-center-ui-restore-e2e.test.mjs and
// local-backup-center-opfs.test.mjs.

const UI_SCRIPT = path.resolve(process.cwd(), '../../js/local-backup-center-ui.js');
const PROTECTION_FILE = '20261217-120000-style-packs-99999999-9999-4999-8999-999999999999.dycbak';
const PENDING_JOURNAL_KEY = 'douyin_local_backup_center_pending_restore_v1';
const PREFS_DB = 'douyin_local_backup_center_prefs_db';

function buildFixtureItems() {
  return [
    {
      category: 'effects', backupId: 'ui05a-effects-normal',
      fileName: '20261217-100000-effects-11111111-1111-4111-8111-111111111111.dycbak',
      createdAt: '2026-12-17T10:00:00.000Z', description: 'UI-05A 特效备份',
      byteLength: 2048, recordCount: 12, verified: true,
      verifiedAt: '2026-12-17T10:05:00.000Z', isProtection: false
    },
    {
      category: 'style_packs', backupId: 'ui05a-style-normal',
      fileName: '20261217-110000-style-packs-22222222-2222-4222-8222-222222222222.dycbak',
      createdAt: '2026-12-17T11:00:00.000Z', description: 'UI-05A 样式包备份',
      byteLength: 1024, recordCount: 3, verified: true,
      verifiedAt: '2026-12-17T11:01:00.000Z', isProtection: false
    },
    {
      category: 'style_packs', backupId: 'ui05a-style-protection',
      fileName: '20261217-113000-style-packs-33333333-3333-4333-8333-333333333333.dycbak',
      createdAt: '2026-12-17T11:30:00.000Z', description: '恢复前保护点 · 样式包',
      byteLength: 1024, recordCount: 2, verified: true,
      verifiedAt: '2026-12-17T11:31:00.000Z', isProtection: true
    }
  ];
}

async function preparePage(page, items, options = {}) {
  await page.evaluate(({ items, options }) => {
    const files = new Map();
    const metaByName = {};
    for (const item of items) {
      const meta = { version: 1, ...item };
      metaByName[meta.fileName] = meta;
      files.set(meta.fileName + '.meta.json', new File([JSON.stringify(meta)], meta.fileName + '.meta.json', { type: 'application/json' }));
      files.set(meta.fileName, new File([new Uint8Array(Math.min(meta.byteLength, 64))], meta.fileName, { type: 'application/octet-stream' }));
    }
    window.__metaByName = metaByName;
    window.__fileWrites = [];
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
        window.__fileWrites.push({ name, op: 'createWritable' });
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
        this.name = 'Synthetic UI-05A folder';
        this._files = files;
        this._permission = options.permission || 'granted';
        this._failEntriesOnce = false;
        this.removeCalls = [];
        this.entriesCalls = 0;
        this.createCalls = 0;
      }
      async requestPermission() { return this._permission; }
      async *entries() {
        this.entriesCalls++;
        if (this._failEntriesOnce) {
          this._failEntriesOnce = false;
          throw new Error('synthetic history scan failure');
        }
        for (const [name, file] of Array.from(this._files.entries())) {
          yield [name, new FakeFileHandle(this, name)];
        }
      }
      async getFileHandle(name, opts) {
        if (!this._files.has(name)) {
          if (!(opts && opts.create)) throw new DOMException('file not found', 'NotFoundError');
          this.createCalls++;
          window.__fileWrites.push({ name, op: 'getFileHandle:create' });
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
    if (options.failFirstScan) window.__dir._failEntriesOnce = true;
    if (options.picker === 'cancel') {
      window.showDirectoryPicker = () => Promise.reject(new DOMException('The user aborted a request.', 'AbortError'));
    } else {
      window.showDirectoryPicker = async () => window.__dir;
    }
    window.__confirmMessages = [];
    window.__confirmDecision = false;
    window.confirm = message => {
      window.__confirmMessages.push(message);
      return window.__confirmDecision;
    };
    window.__warnings = [];
    console.warn = (...args) => { window.__warnings.push(args); };
    window.__journalReads = 0;
    const originalGetItem = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      if (key === 'douyin_local_backup_center_pending_restore_v1') window.__journalReads++;
      return originalGetItem.call(this, key);
    };

    // Verifier stub: deterministic success / invalid / throw, counted so tests can prove it is not re-run.
    window.__verifyCalls = 0;
    window.__verifyMode = 'valid';
    window.BackdropPhase0ArchiveRestore = {
      async verify(file) {
        window.__verifyCalls++;
        const meta = window.__metaByName[file.name];
        if (window.__verifyMode === 'throw') throw new Error('synthetic verify failure');
        if (window.__verifyMode === 'invalid') {
          return { valid: false, headerIntegrity: 'sha256', header: { categoryBackup: meta }, recordCount: 0, chunkCount: 0 };
        }
        return {
          valid: true,
          headerIntegrity: 'sha256',
          header: { categoryBackup: { category: meta.category, backupId: meta.backupId, description: meta.description } },
          recordCount: 7,
          chunkCount: 2
        };
      }
    };

    // Delete stub: records calls, optionally fails before removing anything.
    window.__deleteCalls = 0;
    window.__deleteFail = false;
    window.LocalBackupCenterDelete = {
      async deleteBackupFiles(directory, meta) {
        window.__deleteCalls++;
        if (window.__deleteFail) throw new Error('synthetic delete failure');
        await directory.removeEntry(meta.fileName + '.meta.json');
        await directory.removeEntry(meta.fileName);
      }
    };

    // Restore stubs: style-pack restore returns success with a concrete protection point, or throws
    // the real module's rollback/retention failure message when __restoreFail is set.
    window.__restoreCalls = 0;
    window.__restoreFail = false;
    window.__restoreFailMessage = null;
    window.LocalBackupCenterStylePacksRestore = {
      async restoreStylePacksFrom() {
        window.__restoreCalls++;
        if (window.__restoreFail) {
          throw new Error(window.__restoreFailMessage || '系统已停止本次操作。请保留备份和保护点，核对后再重试。');
        }
        return {
          restored: true,
          category: 'style_packs',
          protection: { fileName: options.protectionFileName },
          restoredPackCount: 1
        };
      }
    };
    const unexpected = name => ({ async restoreBackdropsFrom() { window.__restoreCalls++; throw new Error('unexpected ' + name); } });
    window.LocalBackupCenterBackdropsRestore = unexpected('backdrops');
    window.LocalBackupCenterEffectsRestore = { async restoreEffectsFrom() { window.__restoreCalls++; throw new Error('unexpected effects'); } };
  }, { items, options });
}

async function openPanel(page) {
  await page.addScriptTag({ path: UI_SCRIPT });
  await page.getByRole('button', { name: '本地备份中心' }).click();
  return page.getByRole('dialog', { name: '本地备份中心' });
}

async function openWithFolder(page, panel) {
  await panel.getByRole('button', { name: '选择备份文件夹' }).click();
  await panel.locator('div[data-file-name]').first().waitFor();
  return panel;
}

function rowByFileName(panel, fileName) {
  return panel.locator('div[data-file-name="' + fileName + '"]');
}

async function waitForStatus(page, panel, pattern) {
  await page.waitForFunction(text => {
    const node = document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]');
    return Boolean(node) && new RegExp(text).test(node.textContent);
  }, pattern, { timeout: 10000 });
  return await panel.getByRole('status').textContent();
}

async function snapshot(page) {
  return page.evaluate(() => ({
    writes: window.__fileWrites.slice(),
    createCalls: window.__dir.createCalls,
    entriesCalls: window.__dir.entriesCalls,
    removeCalls: window.__dir.removeCalls.slice(),
    verifyCalls: window.__verifyCalls,
    deleteCalls: window.__deleteCalls,
    restoreCalls: window.__restoreCalls,
    journalReads: window.__journalReads,
    files: Array.from(window.__dir._files.keys()).sort(),
    storage: Object.keys(localStorage).sort()
  }));
}

async function readPrefsRecord(page) {
  return await page.evaluate(async () => {
    const names = (await indexedDB.databases()).map(db => db.name);
    if (!names.includes('douyin_local_backup_center_prefs_db')) return { dbExists: false, record: null };
    return await new Promise((resolve, reject) => {
      const request = indexedDB.open('douyin_local_backup_center_prefs_db');
      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('prefs')) { db.close(); resolve({ dbExists: true, record: null }); return; }
        const tx = db.transaction('prefs', 'readonly');
        const get = tx.objectStore('prefs').get('backupDirectory');
        get.onsuccess = () => {
          db.close();
          resolve({ dbExists: true, record: get.result ? { name: get.result.name, hasHandle: Boolean(get.result.handle) } : null });
        };
        get.onerror = () => { db.close(); reject(get.error); };
      };
      request.onerror = () => reject(request.error);
    });
  });
}

async function withPage(options, run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-ui05a-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>UI-05A history feedback</title>');
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(pathToFileURL(html).href);
    const items = options.items || buildFixtureItems();
    await preparePage(page, items, options);
    const panel = await openPanel(page);
    await run({ page, panel, items });
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}

const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('UI-05A: verify success + history refresh success keeps verify result, saves sidecar and refreshes once', { timeout: 40000 }, async () => {
  await withPage({}, async ({ page, panel, items }) => {
    await openWithFolder(page, panel);
    const before = await snapshot(page);
    assert.equal(before.entriesCalls, 2, '选择文件夹后的首次扫描应完成（两轮遍历）');
    assert.equal(before.writes.length, 0, '仅选择文件夹不得写文件');

    await rowByFileName(panel, items[0].fileName).getByRole('button', { name: '验证' }).click();
    const status = await waitForStatus(page, panel, '验证通过：');
    assert.equal(status, '验证通过：' + items[0].fileName + '，共7条记录。');
    const after = await snapshot(page);
    assert.equal(after.verifyCalls, 1);
    assert.equal(after.entriesCalls - before.entriesCalls, 2, '验证成功后应完成一次历史刷新');
    assert.deepEqual(after.removeCalls, [], '验证不得删除任何备份文件');
    assert.equal(after.files.includes(items[0].fileName), true);
    assert.equal(after.files.includes(items[0].fileName + '.meta.json'), true);
    const sidecar = await page.evaluate(name => window.__dir._files.get(name).text().then(JSON.parse), items[0].fileName + '.meta.json');
    assert.equal(sidecar.verified, true, '验证结果必须写回 sidecar');
    assert.equal(sidecar.recordCount, 7, '验证结果写回记录数量');
    assert.equal(sidecar.chunkCount, 2);
    assert.notEqual(sidecar.verifiedAt, items[0].verifiedAt, '验证时间应更新');
  });
});

test('UI-05A: verify success + history refresh failure still reports verification success, never re-verifies or deletes', { timeout: 40000 }, async () => {
  await withPage({}, async ({ page, panel, items }) => {
    await openWithFolder(page, panel);
    const before = await snapshot(page);
    await page.evaluate(() => { window.__dir._failEntriesOnce = true; });

    await rowByFileName(panel, items[0].fileName).getByRole('button', { name: '验证' }).click();
    const status = await waitForStatus(page, panel, '验证通过：');
    assert.equal(status,
      '验证通过：' + items[0].fileName + '，共7条记录。\n' +
      '历史列表刷新失败。请点击“刷新历史记录”核对最新状态。');
    assert.equal(/备份验证失败/.test(status), false, '刷新失败不得被报告为验证失败');
    const after = await snapshot(page);
    assert.equal(after.verifyCalls, 1, '刷新失败不得重新执行验证');
    assert.equal(after.entriesCalls - before.entriesCalls, 1, '刷新失败后不得重试或额外刷新');
    assert.deepEqual(after.removeCalls, [], '刷新失败不得删除任何备份文件');
    assert.equal(after.files.includes(items[0].fileName), true);
    assert.equal(after.files.includes(items[0].fileName + '.meta.json'), true);
    assert.equal(after.files.includes(items[1].fileName), true);
    assert.equal(after.files.includes(items[1].fileName + '.meta.json'), true);
    const sidecar = await page.evaluate(name => window.__dir._files.get(name).text().then(JSON.parse), items[0].fileName + '.meta.json');
    assert.equal(sidecar.verified, true, '刷新失败前验证结果已写回');
    assert.equal(sidecar.recordCount, 7);
    assert.equal(await panel.getByRole('button', { name: '刷新历史记录' }).isDisabled(), false, '结束后必须解除忙状态');
    assert.equal(await panel.getByRole('button', { name: '立即备份特效' }).isDisabled(), true, '历史刷新失败后必须先重新刷新才能操作');

    // Manual refresh afterwards recovers the list without repeating verification.
    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    const refreshStatus = await waitForStatus(page, panel, '历史记录已刷新');
    assert.match(refreshStatus, /^历史记录已刷新。/);
    assert.equal(await panel.locator('div[data-file-name]').count(), 3);
    assert.equal((await snapshot(page)).verifyCalls, 1);
  });
});

test('UI-05A: verify failure itself still reports verification failure and does not refresh or write', { timeout: 40000 }, async () => {
  await withPage({}, async ({ page, panel, items }) => {
    await openWithFolder(page, panel);
    const before = await snapshot(page);
    await page.evaluate(() => { window.__verifyMode = 'invalid'; });

    await rowByFileName(panel, items[0].fileName).getByRole('button', { name: '验证' }).click();
    const status = await waitForStatus(page, panel, '备份验证未通过：');
    assert.equal(status, '备份验证未通过：文件可能损坏、格式不受支持，或与历史索引不一致。未执行恢复，也未修改当前项目数据。');
    assert.equal(/验证通过/.test(status), false);
    const after = await snapshot(page);
    assert.equal(after.verifyCalls, 1);
    assert.equal(after.entriesCalls, before.entriesCalls, '验证失败不得触发历史刷新');
    assert.equal(after.createCalls, 0, '验证失败不得写回 sidecar');
    assert.equal(after.writes.length, before.writes.length);
    assert.deepEqual(after.removeCalls, []);

    // A thrown verifier error keeps the same failure path.
    await page.evaluate(() => { window.__verifyMode = 'throw'; });
    await rowByFileName(panel, items[0].fileName).getByRole('button', { name: '验证' }).click();
    const thrownStatus = await waitForStatus(page, panel, '备份验证未通过：文件可能损坏、格式不受支持，或与历史索引不一致。未执行恢复，也未修改当前项目数据。');
    assert.equal(thrownStatus, '备份验证未通过：文件可能损坏、格式不受支持，或与历史索引不一致。未执行恢复，也未修改当前项目数据。');
    assert.equal((await snapshot(page)).verifyCalls, 2);
  });
});

test('UI-05A: delete success + history refresh success removes only that backup and reports deletion', { timeout: 40000 }, async () => {
  await withPage({}, async ({ page, panel, items }) => {
    await openWithFolder(page, panel);
    const before = await snapshot(page);
    await page.evaluate(() => { window.__confirmDecision = true; });

    await rowByFileName(panel, items[0].fileName).getByRole('button', { name: '删除备份' }).click();
    const status = await waitForStatus(page, panel, '所选备份及其历史索引已删除');
    assert.equal(status, '所选备份及其历史索引已删除；当前项目数据和其他备份未修改。');
    const after = await snapshot(page);
    assert.equal(after.deleteCalls, 1);
    assert.equal(after.entriesCalls - before.entriesCalls, 2, '删除成功后应完成一次历史刷新');
    assert.deepEqual(after.removeCalls, [items[0].fileName + '.meta.json', items[0].fileName]);
    assert.equal(after.files.includes(items[0].fileName), false);
    assert.equal(after.files.includes(items[0].fileName + '.meta.json'), false);
    for (const item of items.slice(1)) {
      assert.equal(after.files.includes(item.fileName), true, '不得误删其他备份：' + item.fileName);
      assert.equal(after.files.includes(item.fileName + '.meta.json'), true, '不得误删其他备份索引：' + item.fileName);
    }
    assert.equal(await panel.locator('div[data-file-name]').count(), 2);
  });
});

test('UI-05A: delete success + history refresh failure still reports deletion success, no repeated delete, no "still exists" contradiction', { timeout: 40000 }, async () => {
  await withPage({}, async ({ page, panel, items }) => {
    await openWithFolder(page, panel);
    const before = await snapshot(page);
    await page.evaluate(() => {
      window.__confirmDecision = true;
      window.__dir._failEntriesOnce = true;
    });

    await rowByFileName(panel, items[0].fileName).getByRole('button', { name: '删除备份' }).click();
    const status = await waitForStatus(page, panel, '所选备份及其历史索引已删除');
    assert.equal(status,
      '所选备份及其历史索引已删除；当前项目数据和其他备份未修改。\n' +
      '历史列表刷新失败。请点击“刷新历史记录”核对最新状态。');
    assert.equal(/删除备份未完成/.test(status), false, '刷新失败不得被报告为删除未完成');
    assert.equal(/仍存在/.test(status), false, '刷新失败不得出现“备份仍存在”的矛盾提示');
    const after = await snapshot(page);
    assert.equal(after.deleteCalls, 1, '刷新失败不得再次执行删除');
    assert.equal(after.entriesCalls - before.entriesCalls, 1, '刷新失败后不得重试或额外刷新');
    assert.deepEqual(after.removeCalls, [items[0].fileName + '.meta.json', items[0].fileName]);
    assert.equal(after.files.includes(items[0].fileName), false, '备份文件必须已被删除');
    assert.equal(after.files.includes(items[0].fileName + '.meta.json'), false, '索引文件必须已被删除');
    for (const item of items.slice(1)) {
      assert.equal(after.files.includes(item.fileName), true, '不得误删其他备份：' + item.fileName);
      assert.equal(after.files.includes(item.fileName + '.meta.json'), true, '不得误删其他备份索引：' + item.fileName);
    }
    assert.equal(after.writes.length, before.writes.length, '删除流程不得产生额外写入');
    assert.equal(await panel.getByRole('button', { name: '刷新历史记录' }).isDisabled(), false);

    // The stale list still shows the removed row until the user refreshes; manual refresh fixes it.
    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    const refreshStatus = await waitForStatus(page, panel, '历史记录已刷新');
    assert.match(refreshStatus, /^历史记录已刷新。/);
    assert.equal(await panel.locator('div[data-file-name]').count(), 2);
    assert.equal((await snapshot(page)).deleteCalls, 1);
  });
});

test('UI-05A: delete failure itself still reports incomplete deletion, keeps protection warning and removes nothing', { timeout: 40000 }, async () => {
  await withPage({}, async ({ page, panel, items }) => {
    await openWithFolder(page, panel);
    const before = await snapshot(page);
    const protection = items[2];

    // Protection-point deletion confirmation keeps its warning; cancel removes nothing.
    const protectionRow = rowByFileName(panel, protection.fileName);
    const protectionTime = (await protectionRow.locator('strong').innerText()).split(' · ')[0];
    await protectionRow.getByRole('button', { name: '删除备份' }).click();
    const confirmMessages = await page.evaluate(() => window.__confirmMessages.slice());
    assert.equal(confirmMessages.length, 1);
    assert.equal(confirmMessages[0],
      '永久删除这份本机样式包备份？\n' +
      '备份时间：' + protectionTime + '\n' +
      '备份类别：样式包\n' +
      '备份说明：恢复前保护点 · 样式包\n' +
      '文件：' + protection.fileName + '\n' +
      '删除后无法恢复这份备份。不会删除当前项目数据，也不会影响其他备份。\n\n' +
      '注意：这是恢复前保护点。删除后，将无法通过它撤销对应的恢复操作。');
    assert.deepEqual((await snapshot(page)).removeCalls, []);

    // Confirmed deletion that fails inside the delete module keeps the original failure path.
    await page.evaluate(() => {
      window.__confirmMessages = [];
      window.__confirmDecision = true;
      window.__deleteFail = true;
    });
    await rowByFileName(panel, protection.fileName).getByRole('button', { name: '删除备份' }).click();
    const status = await waitForStatus(page, panel, '删除备份未完成');
    assert.equal(status,
      '删除备份未完成：系统无法确认所有相关文件均已删除。请刷新历史记录核对；仍存在的文件会继续保留，不会误报为已删除。\n' +
      '如果归档文件仍存在，刷新历史记录后会重新核验并找回，不会把未删除文件误报为已删除。');
    assert.equal(/所选备份及其历史索引已删除|当前项目数据和其他备份未修改/.test(status), false, '删除失败不得显示删除成功文案');
    const after = await snapshot(page);
    assert.equal(after.deleteCalls, 1);
    assert.equal(after.entriesCalls - before.entriesCalls, 2, '删除失败后仍按原逻辑尝试刷新一次历史');
    assert.deepEqual(after.removeCalls, []);
    assert.equal(after.files.includes(protection.fileName), true);
    assert.equal(after.files.includes(protection.fileName + '.meta.json'), true);
    assert.equal(await panel.locator('div[data-file-name]').count(), 3);
  });
});

test('UI-05A: restore success + history refresh success keeps success message, version and full undo hint', { timeout: 40000 }, async () => {
  await withPage({ protectionFileName: PROTECTION_FILE }, async ({ page, panel, items }) => {
    await openWithFolder(page, panel);
    const before = await snapshot(page);
    await page.evaluate(() => {
      window.__confirmDecision = true;
      window.__journalReads = 0;
    });

    await rowByFileName(panel, items[1].fileName).getByRole('button', { name: '恢复', exact: true }).click();
    const status = await waitForStatus(page, panel, '样式包恢复成功');
    assert.equal(status.startsWith('样式包恢复成功。\n恢复版本：'), true);
    assert.match(status, new RegExp('^样式包恢复成功。\\n恢复版本：.+ · UI-05A 样式包备份\\n如需撤销本次恢复，请在历史记录中展开“详情”，找到“文件：' + escapeRegExp(PROTECTION_FILE) + '”的记录，点击“撤销恢复”。$'));
    assert.equal(/历史列表刷新失败/.test(status), false);
    const after = await snapshot(page);
    assert.equal(after.restoreCalls, 1);
    assert.equal(after.entriesCalls - before.entriesCalls, 2, '恢复成功后应完成一次历史刷新');
    assert.deepEqual(after.removeCalls, []);
    assert.equal(after.storage.includes(PENDING_JOURNAL_KEY), false);
  });
});

test('UI-05A: restore success + history refresh failure keeps success message, protection identity and undo hint intact', { timeout: 40000 }, async () => {
  await withPage({ protectionFileName: PROTECTION_FILE }, async ({ page, panel, items }) => {
    await openWithFolder(page, panel);
    const before = await snapshot(page);
    await page.evaluate(() => {
      window.__confirmDecision = true;
      window.__journalReads = 0;
      window.__dir._failEntriesOnce = true;
    });

    await rowByFileName(panel, items[1].fileName).getByRole('button', { name: '恢复', exact: true }).click();
    const status = await waitForStatus(page, panel, '样式包恢复成功');
    assert.equal(status.startsWith('样式包恢复成功。\n恢复版本：'), true);
    assert.match(status, new RegExp('^样式包恢复成功。\\n恢复版本：.+ · UI-05A 样式包备份\\n如需撤销本次恢复，请在历史记录中展开“详情”，找到“文件：' + escapeRegExp(PROTECTION_FILE) + '”的记录，点击“撤销恢复”。\\n历史列表刷新失败。请点击“刷新历史记录”核对最新状态。$'));
    assert.equal(/恢复未完成/.test(status), false, '刷新失败不得进入恢复失败分支');
    assert.equal(/自动刷新失败/.test(status), false, '刷新失败不得走恢复失败分支的旧提示');
    assert.equal(status.split(PROTECTION_FILE).length - 1, 1, '本次保护点身份必须完整保留且只出现一次');
    const after = await snapshot(page);
    assert.equal(after.restoreCalls, 1, '刷新失败不得重新执行恢复');
    assert.equal(after.entriesCalls - before.entriesCalls, 1, '刷新失败后不得重试或额外刷新');
    assert.equal(after.journalReads, 1, '只允许成功路径读取一次待恢复记录，不得调用失败补偿逻辑');
    assert.deepEqual(after.removeCalls, [], '刷新失败不得删除任何备份或保护点文件');
    assert.equal(after.storage.includes(PENDING_JOURNAL_KEY), false, '不得写入待恢复记录');
    assert.equal(await panel.getByRole('button', { name: '刷新历史记录' }).isDisabled(), false);
    assert.equal(await panel.getByRole('button', { name: '立即备份特效' }).isDisabled(), true, '历史刷新失败后必须先重新刷新才能操作');
    const confirmCount = await page.evaluate(() => window.__confirmMessages.length);
    assert.equal(confirmCount, 1);
  });
});

test('UI-05A: restore failure itself keeps rollback/protection messages and the existing failure path', { timeout: 40000 }, async () => {
  await withPage({ protectionFileName: PROTECTION_FILE }, async ({ page, panel, items }) => {
    await openWithFolder(page, panel);
    await page.evaluate(() => {
      window.__confirmDecision = true;
      window.__restoreFail = true;
    });
    const failureMessage = '系统已停止本次操作。请保留备份和保护点，核对后再重试。';

    await rowByFileName(panel, items[1].fileName).getByRole('button', { name: '恢复', exact: true }).click();
    const status = await waitForStatus(page, panel, '样式包恢复未完成');
    assert.equal(status, '样式包恢复未完成：' + failureMessage);
    assert.equal(/样式包恢复成功|如需撤销|历史列表刷新失败/.test(status), false, '恢复失败不得显示成功或撤销指引');
    const afterFirst = await snapshot(page);
    assert.equal(afterFirst.restoreCalls, 1);
    assert.equal(afterFirst.entriesCalls, 4, '恢复失败后仍按原逻辑尝试刷新一次历史（两轮遍历）');

    // Restore failure + history refresh failure keeps the original combined failure message.
    await page.evaluate(() => { window.__dir._failEntriesOnce = true; });
    await rowByFileName(panel, items[1].fileName).getByRole('button', { name: '恢复', exact: true }).click();
    const combined = await waitForStatus(page, panel, '历史列表刷新失败');
    assert.equal(combined,
      '样式包恢复未完成：' + failureMessage + '\n' +
      '历史列表刷新失败。请点击“刷新历史记录”核对最新状态。');
    assert.equal(/样式包恢复成功|如需撤销/.test(combined), false);
    const afterSecond = await snapshot(page);
    assert.equal(afterSecond.restoreCalls, 2);
    assert.equal(afterSecond.entriesCalls - afterFirst.entriesCalls, 1, '失败分支的刷新尝试失败一次即止');
    assert.deepEqual(afterSecond.removeCalls, []);
    assert.equal(afterSecond.files.length, items.length * 2, '恢复失败不得删除任何备份或保护点文件');

    // A failed history scan locks old rows until an explicit successful refresh.
    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    await waitForStatus(page, panel, '历史记录已刷新');

    // Permission text must not hide a journal/rollback failure that may have
    // happened after recovery began. The protection-preservation guidance wins.
    await page.evaluate(() => {
      window.__restoreFailMessage = 'NotAllowedError: permission denied; rollback-required; __phase0_restore__synthetic';
    });
    await rowByFileName(panel, items[1].fileName).getByRole('button', { name: '恢复', exact: true }).click();
    const mixed = await waitForStatus(page, panel, '样式包恢复未完成：恢复现场和保护备份已保留');
    assert.equal(mixed,
      '样式包恢复未完成：恢复现场和保护备份已保留。请暂停编辑，不要删除保护备份，并先恢复对应保护点。');
    assert.equal(/NotAllowedError|rollback-required|__phase0_restore__/.test(mixed), false);
    const afterThird = await snapshot(page);
    assert.equal(afterThird.restoreCalls, 3);
    assert.deepEqual(afterThird.removeCalls, []);
  });
});

test('UI-05A: folder saved + first history scan failure reports folder selected and scan failure separately, keeping the saved handle', { timeout: 40000 }, async () => {
  await withPage({ failFirstScan: true }, async ({ page, panel, items }) => {
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    const status = await waitForStatus(page, panel, '读取历史记录失败');
    assert.equal(status,
      '已选择保存文件夹。历史版本会保存在这个本机文件夹中。\n' +
      '历史列表刷新失败。请点击“刷新历史记录”核对最新状态。');
    assert.equal(/选择文件夹失败/.test(status), false, '文件夹已保存后不得报告选择文件夹失败');
    assert.equal(/请重新点击“选择备份文件夹”/.test(status), false, '不得要求用户重新选择文件夹掩盖扫描错误');

    const folderLine = await panel.locator('p').filter({ hasText: '备份位置：' }).textContent();
    assert.equal(folderLine, '备份位置：Synthetic UI-05A folder（需要重新授权或刷新历史记录；当前记录暂不可操作）');
    const prefs = await readPrefsRecord(page);
    assert.deepEqual(prefs, { dbExists: true, record: { name: 'Synthetic UI-05A folder', hasHandle: true } }, '目录句柄必须保留在设置区');
    assert.equal(await panel.getByRole('button', { name: '立即备份特效' }).isDisabled(), true, '历史未刷新前不得操作旧记录或创建备份');
    assert.equal(await panel.getByRole('button', { name: '选择备份文件夹' }).isDisabled(), false);
    assert.equal(await panel.getByRole('button', { name: '刷新历史记录' }).isDisabled(), false);
    assert.equal(await panel.locator('div[data-file-name]').count(), 0, '首次扫描失败时历史列表保持为空');
    const first = await snapshot(page);
    assert.equal(first.entriesCalls, 1, '首次扫描失败一次即止');
    assert.equal(first.writes.length, 0, '选择文件夹与失败的扫描不得写入文件');

    // The retry hint works: manual refresh lists the backups with the same saved folder.
    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    const refreshStatus = await waitForStatus(page, panel, '历史记录已刷新');
    assert.match(refreshStatus, /^历史记录已刷新。/);
    assert.equal(await panel.locator('div[data-file-name]').count(), items.length);
    const refreshedFolderLine = await panel.locator('p').filter({ hasText: '备份位置：' }).textContent();
    assert.equal(refreshedFolderLine, '备份位置：Synthetic UI-05A folder · 历史版本：' + items.length + '份');
    assert.equal(await panel.getByRole('button', { name: '立即备份特效' }).isDisabled(), false, '成功刷新后恢复操作入口');
    assert.equal((await snapshot(page)).entriesCalls, 3, '手动刷新完成两轮遍历');
  });
});

test('UI-05A: folder permission denied writes no preference, no file and reports selection failure', { timeout: 40000 }, async () => {
  await withPage({ permission: 'denied' }, async ({ page, panel }) => {
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    const status = await waitForStatus(page, panel, '选择文件夹失败');
    assert.equal(status, '选择文件夹失败：没有获得文件夹读写权限。请重新点击“选择备份文件夹”并允许访问该文件夹。');
    const prefs = await readPrefsRecord(page);
    assert.equal(prefs.record, null, '授权被拒时不得写入目录句柄');
    const state = await snapshot(page);
    assert.equal(state.writes.length, 0);
    assert.equal(state.createCalls, 0);
    assert.equal(state.entriesCalls, 0, '授权被拒时不得扫描目录');
    assert.deepEqual(state.removeCalls, []);
    assert.equal(state.storage.includes(PENDING_JOURNAL_KEY), false);
    assert.equal(await panel.getByRole('button', { name: '立即备份特效' }).isDisabled(), true, '未授权时备份入口必须保持禁用');
    const folderLine = await panel.locator('p').filter({ hasText: '尚未选择' }).textContent();
    assert.equal(folderLine, '尚未选择本机备份文件夹。');
    assert.equal(await panel.locator('div[data-file-name]').count(), 0);
  });
});

test('UI-05A: cancelling the folder picker keeps the original cancel behaviour with zero writes', { timeout: 40000 }, async () => {
  await withPage({ picker: 'cancel' }, async ({ page, panel }) => {
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    const status = await waitForStatus(page, panel, '已取消选择文件夹');
    assert.equal(status, '已取消选择文件夹，没有写入任何文件。');
    const prefs = await readPrefsRecord(page);
    assert.equal(prefs.record, null, '取消选择不得写入目录句柄');
    const state = await snapshot(page);
    assert.equal(state.writes.length, 0);
    assert.equal(state.createCalls, 0);
    assert.equal(state.entriesCalls, 0);
    assert.deepEqual(state.removeCalls, []);
    assert.equal(await panel.getByRole('button', { name: '立即备份特效' }).isDisabled(), true);
    assert.equal(await panel.locator('p').filter({ hasText: '尚未选择' }).textContent(), '尚未选择本机备份文件夹。');
    assert.equal(await panel.locator('div[data-file-name]').count(), 0);
  });
});
