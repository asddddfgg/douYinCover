import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('local backup center UI is manual-only and does not create a category backup on open', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-ui-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>backup center ui</title>');
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(pathToFileURL(html).href);
    await page.evaluate(() => { window.showDirectoryPicker = undefined; });
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/local-backup-center-ui.js') });
    await page.getByRole('button', { name: '本地备份中心' }).waitFor();
    await page.getByRole('button', { name: '本地备份中心' }).click();

    const panel = page.getByRole('dialog', { name: '本地备份中心' });
    assert.equal(await panel.isVisible(), true);
    assert.equal(await panel.locator('textarea').count(), 1);
    await panel.getByRole('button', { name: '底衬' }).click();
    assert.equal(await panel.getByRole('button', { name: '立即备份底衬' }).count(), 1);
    assert.match(await panel.locator('textarea').getAttribute('placeholder'), /底衬/);
    await panel.getByRole('button', { name: '样式包' }).click();
    assert.equal(await panel.getByRole('button', { name: '立即备份样式包' }).count(), 1);
    assert.match(await panel.locator('textarea').getAttribute('placeholder'), /风格包/);
    assert.match(await panel.locator('div').filter({ hasText: /恢复时会按需补齐样式包引用/ }).last().innerText(), /已有资源不覆盖/);
    assert.match(await panel.getByRole('status').innerText(), /恢复会按需补齐其实际引用的自定义依赖/);
    await panel.getByRole('button', { name: '特效' }).click();
    await page.waitForFunction(() => Array.from(document.querySelectorAll('button')).some(button => button.textContent === '立即备份特效' && button.disabled));

    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    assert.match(await panel.getByRole('status').innerText(), /不支持本机文件夹访问/);

    const names = await page.evaluate(async () => (await indexedDB.databases()).map(item => item.name));
    assert.ok(names.includes('douyin_local_backup_center_prefs_db'));
    assert.ok(!names.includes('douyin_effects_db'));
    assert.ok(!names.includes('douyin_backdrops_db'));
    assert.ok(!names.includes('douyin_assets_db'));
    assert.ok(!names.includes('douyin_style_packs_db'));
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});


test('style-pack restore confirmation explains dependency closure and cancel performs no restore', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-style-pack-confirm-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>backup center restore confirmation</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    await page.evaluate(() => {
      const meta = {
        version: 1,
        category: 'style_packs',
        backupId: 'synthetic-style-pack-ui-confirm',
        createdAt: '2026-12-17T00:00:00.000Z',
        description: '合成UI确认测试',
        fileName: 'synthetic-style-packs-ui.dycbak',
        byteLength: 8,
        recordCount: 1,
        verified: true,
        isProtection: false
      };
      const sidecarName = meta.fileName + '.meta.json';
      const sidecarFile = new File([JSON.stringify(meta)], sidecarName, { type: 'application/json' });
      const archiveFile = new File(['synthetic'], meta.fileName, { type: 'application/octet-stream' });
      class FakeFileHandle {
        constructor(file) { this.kind = 'file'; this.name = file.name; this.file = file; }
        async getFile() { return this.file; }
      }
      class FakeDirectoryHandle {
        constructor() {
          this.kind = 'directory';
          this.name = 'Synthetic backup folder';
          this.sidecarHandle = new FakeFileHandle(sidecarFile);
          this.archiveHandle = new FakeFileHandle(archiveFile);
        }
        async requestPermission() { return 'granted'; }
        async *entries() { yield [sidecarName, this.sidecarHandle]; }
        async getFileHandle(name) {
          if (name === meta.fileName) return this.archiveHandle;
          throw new Error('synthetic file not found: ' + name);
        }
      }
      window.__syntheticDirectory = new FakeDirectoryHandle();
      window.showDirectoryPicker = async () => window.__syntheticDirectory;
      window.__confirmMessage = '';
      window.confirm = message => { window.__confirmMessage = message; return false; };
      window.__stylePackRestoreCalls = 0;
      window.LocalBackupCenterStylePacksRestore = {
        async restoreStylePacksFrom() { window.__stylePackRestoreCalls++; }
      };
    });
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/local-backup-center-ui.js') });
    await page.getByRole('button', { name: '本地备份中心' }).click();
    const panel = page.getByRole('dialog', { name: '本地备份中心' });
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await panel.getByRole('button', { name: '恢复' }).waitFor();
    await panel.getByRole('button', { name: '恢复' }).click();

    const result = await page.evaluate(async () => ({
      confirmMessage: window.__confirmMessage,
      restoreCalls: window.__stylePackRestoreCalls,
      databaseNames: (await indexedDB.databases()).map(item => item.name)
    }));
    assert.match(result.confirmMessage, /自定义特效/);
    assert.match(result.confirmMessage, /图片\/形状底衬/);
    assert.match(result.confirmMessage, /CSS底衬/);
    assert.match(result.confirmMessage, /背景图片/);
    assert.match(result.confirmMessage, /同内容资源优先复用/);
    assert.match(result.confirmMessage, /分配新ID并同步改写样式包引用/);
    assert.equal(result.restoreCalls, 0);
    assert.ok(!result.databaseNames.includes('douyin_style_packs_db'));
    assert.ok(!result.databaseNames.includes('douyin_effects_db'));
    assert.ok(!result.databaseNames.includes('douyin_backdrops_db'));
    assert.ok(!result.databaseNames.includes('douyin_assets_db'));
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});


test('pending style-pack recovery locks normal restore, backup and deletion while allowing only its matching protection point', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-pending-lock-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  const step = async (name, action) => {
    let timer;
    try {
      return await Promise.race([
        action,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('pending UI step timed out: ' + name)), 5000); })
      ]);
    } finally { clearTimeout(timer); }
  };
  try {
    await step('write fixture', writeFile(html, '<!doctype html><meta charset="utf-8"><title>backup center pending lock</title>'));
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    page.setDefaultNavigationTimeout(5000);
    await step('navigate', page.goto(pathToFileURL(html).href));
    await step('seed synthetic files and journal', page.evaluate(() => {
      const target = {
        version: 1, category: 'style_packs', backupId: 'synthetic-style-pack-target',
        createdAt: '2026-12-17T00:00:00.000Z', description: '普通历史版本',
        fileName: 'synthetic-style-packs-target.dycbak', byteLength: 8, recordCount: 1,
        verified: true, isProtection: false
      };
      const protection = {
        version: 1, category: 'style_packs', backupId: 'synthetic-style-pack-protection',
        createdAt: '2026-12-17T00:01:00.000Z', description: '恢复前保护点',
        fileName: 'synthetic-style-packs-protection.dycbak', byteLength: 8, recordCount: 1,
        verified: true, isProtection: true
      };
      const files = [target, protection].flatMap(meta => {
        const sidecarName = meta.fileName + '.meta.json';
        return [
          [sidecarName, new File([JSON.stringify(meta)], sidecarName, { type: 'application/json' })],
          [meta.fileName, new File(['synthetic'], meta.fileName, { type: 'application/octet-stream' })]
        ];
      });
      class FakeFileHandle {
        constructor(file) { this.kind = 'file'; this.name = file.name; this.file = file; }
        async getFile() { return this.file; }
      }
      class FakeDirectoryHandle {
        constructor() {
          this.kind = 'directory';
          this.name = 'Synthetic pending folder';
          this.handles = new Map(files.map(([name, file]) => [name, new FakeFileHandle(file)]));
        }
        async requestPermission() { return 'granted'; }
        async *entries() {
          for (const [name, handle] of this.handles) {
            if (name.endsWith('.meta.json')) yield [name, handle];
          }
        }
        async getFileHandle(name) {
          const handle = this.handles.get(name);
          if (!handle) throw new Error('synthetic file not found: ' + name);
          return handle;
        }
      }
      window.showDirectoryPicker = async () => new FakeDirectoryHandle();
      localStorage.setItem('douyin_local_backup_center_pending_restore_v1', JSON.stringify({
        version: 1, category: 'style_packs', operationId: 'synthetic-pending-operation',
        phase: 'applying', protectionBackupId: protection.backupId,
        protectionFileName: protection.fileName, protectionDescription: protection.description,
        stageDatabaseNames: []
      }));
      window.__confirmMessage = '';
      window.confirm = message => { window.__confirmMessage = message; return false; };
      window.__restoreCalls = 0;
      window.LocalBackupCenterStylePacksRestore = {
        async restoreStylePacksFrom() { window.__restoreCalls++; }
      };
    }));
    await step('load UI script', page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/local-backup-center-ui.js') }));
    await step('open panel', page.getByRole('button', { name: '本地备份中心' }).click());
    const panel = page.getByRole('dialog', { name: '本地备份中心' });
    await step('choose backup folder', panel.getByRole('button', { name: '选择备份文件夹' }).click());
    await step('select style-pack category', panel.getByRole('button', { name: '样式包' }).click());
    await step('wait for history row', panel.getByText('普通历史版本').waitFor({ timeout: 5000 }));
    await step('wait for matching protection button', panel.getByRole('button', { name: '恢复保护点' }).waitFor({ timeout: 5000 }));
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).isDisabled(), true);
    const deleteButtons = panel.getByRole('button', { name: '删除备份' });
    assert.equal(await deleteButtons.count(), 2);
    assert.equal(await deleteButtons.nth(0).isDisabled(), true);
    assert.equal(await deleteButtons.nth(1).isDisabled(), true);
    assert.equal(await panel.getByRole('button', { name: '恢复保护点' }).isDisabled(), false);
    assert.equal(await panel.getByRole('button', { name: '立即备份样式包' }).isDisabled(), true);
    await step('click matching protection button', panel.getByRole('button', { name: '恢复保护点' }).click());
    const result = await step('read confirmation result', page.evaluate(() => ({
      confirmMessage: window.__confirmMessage,
      restoreCalls: window.__restoreCalls
    })));
    assert.match(result.confirmMessage, /上次样式包恢复中断/);
    assert.equal(result.restoreCalls, 0, '取消保护点确认不得启动恢复');
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});


test('interrupted style-pack recovery confirmation warns that newly added dependencies may remain', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-style-pack-recovery-confirm-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>backup center recovery confirmation</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    await page.evaluate(() => {
      const meta = {
        version: 1,
        category: 'style_packs',
        backupId: 'synthetic-style-pack-protection',
        createdAt: '2026-12-17T00:00:00.000Z',
        description: '中断恢复保护点',
        fileName: 'synthetic-style-packs-protection.dycbak',
        byteLength: 8,
        recordCount: 1,
        verified: true,
        isProtection: true
      };
      const sidecarName = meta.fileName + '.meta.json';
      const sidecarFile = new File([JSON.stringify(meta)], sidecarName, { type: 'application/json' });
      const archiveFile = new File(['synthetic'], meta.fileName, { type: 'application/octet-stream' });
      class FakeFileHandle {
        constructor(file) { this.kind = 'file'; this.name = file.name; this.file = file; }
        async getFile() { return this.file; }
      }
      class FakeDirectoryHandle {
        constructor() {
          this.kind = 'directory';
          this.name = 'Synthetic recovery folder';
          this.sidecarHandle = new FakeFileHandle(sidecarFile);
          this.archiveHandle = new FakeFileHandle(archiveFile);
        }
        async requestPermission() { return 'granted'; }
        async *entries() { yield [sidecarName, this.sidecarHandle]; }
        async getFileHandle(name) {
          if (name === meta.fileName) return this.archiveHandle;
          throw new Error('synthetic file not found: ' + name);
        }
      }
      window.showDirectoryPicker = async () => new FakeDirectoryHandle();
      localStorage.setItem('douyin_local_backup_center_pending_restore_v1', JSON.stringify({
        version: 1,
        category: 'style_packs',
        operationId: 'synthetic-interrupted-operation',
        phase: 'applying',
        protectionBackupId: meta.backupId,
        protectionFileName: meta.fileName,
        protectionDescription: meta.description,
        stageDatabaseNames: []
      }));
      window.__confirmMessage = '';
      window.confirm = message => { window.__confirmMessage = message; return false; };
    });
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/local-backup-center-ui.js') });
    await page.getByRole('button', { name: '本地备份中心' }).click();
    const panel = page.getByRole('dialog', { name: '本地备份中心' });
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await panel.getByRole('button', { name: '恢复保护点' }).waitFor();
    await panel.getByRole('button', { name: '恢复保护点' }).click();
    const result = await page.evaluate(() => ({
      message: window.__confirmMessage,
      journal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1')
    }));
    assert.match(result.message, /恢复到操作前的保护版本/);
    assert.match(result.message, /上次恢复新增的依赖资源可能继续保留/);
    assert.match(result.message, /不会自动删除/);
    assert.ok(result.journal, '取消确认不得清除待恢复journal');
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});


test('canceling backup deletion performs no file or index writes', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-delete-cancel-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>backup center delete cancellation</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    await page.evaluate(() => {
      const meta = {
        version: 1,
        category: 'style_packs',
        backupId: 'synthetic-delete-cancel',
        createdAt: '2026-12-17T00:00:00.000Z',
        description: '删除取消测试',
        fileName: 'synthetic-style-packs-delete-cancel.dycbak',
        byteLength: 8,
        recordCount: 1,
        verified: true,
        isProtection: false
      };
      const sidecarName = meta.fileName + '.meta.json';
      const sidecarFile = new File([JSON.stringify(meta)], sidecarName, { type: 'application/json' });
      const archiveFile = new File(['synthetic'], meta.fileName, { type: 'application/octet-stream' });
      class FakeFileHandle {
        constructor(file) { this.kind = 'file'; this.name = file.name; this.file = file; }
        async getFile() { return this.file; }
      }
      class FakeDirectoryHandle {
        constructor() {
          this.kind = 'directory';
          this.name = 'Synthetic delete folder';
          this.sidecarHandle = new FakeFileHandle(sidecarFile);
          this.archiveHandle = new FakeFileHandle(archiveFile);
          this.deleteCalls = [];
        }
        async requestPermission() { return 'granted'; }
        async *entries() { yield [sidecarName, this.sidecarHandle]; }
        async getFileHandle(name) {
          if (name === meta.fileName) return this.archiveHandle;
          throw new Error('synthetic file not found: ' + name);
        }
        async removeEntry(name) { this.deleteCalls.push(name); }
      }
      window.__deleteDirectory = new FakeDirectoryHandle();
      window.showDirectoryPicker = async () => window.__deleteDirectory;
      window.__confirmMessage = '';
      window.confirm = message => { window.__confirmMessage = message; return false; };
    });
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/local-backup-center-ui.js') });
    await page.getByRole('button', { name: '本地备份中心' }).click();
    const panel = page.getByRole('dialog', { name: '本地备份中心' });
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await panel.getByRole('button', { name: '删除备份' }).waitFor();
    await panel.getByRole('button', { name: '删除备份' }).click();
    const result = await page.evaluate(() => ({
      message: window.__confirmMessage,
      deleteCalls: window.__deleteDirectory.deleteCalls
    }));
    assert.match(result.message, /永久删除这份本机样式包备份/);
    assert.deepEqual(result.deleteCalls, []);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});


async function createDeleteUiHarness(records) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-delete-ui-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>backup center delete UI</title>');
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    page.setDefaultNavigationTimeout(5000);
    await page.goto(pathToFileURL(html).href);
    await page.evaluate(seed => {
      class FakeFileHandle {
        constructor(file, directory) {
          this.kind = 'file';
          this.name = file.name;
          this.file = file;
        }
        async getFile() { return this.file; }
        async createWritable() {
          let content = '';
          return {
            write: async value => { content = value; },
            close: async () => { this.file = new File([content], this.name, { type: 'application/json' }); },
            abort: async () => {}
          };
        }
      }
      class FakeDirectoryHandle {
        constructor(items) {
          this.kind = 'directory';
          this.name = 'Synthetic deletion folder';
          this.permission = 'granted';
          this.failRemoveName = null;
          this.removeCalls = [];
          this.entriesCalls = 0;
          this.handles = new Map();
          for (const meta of items) {
            const sidecarName = meta.fileName + '.meta.json';
            this.handles.set(sidecarName, new FakeFileHandle(
              new File([JSON.stringify(meta)], sidecarName, { type: 'application/json' }), this));
            this.handles.set(meta.fileName, new FakeFileHandle(
              new File(['synthetic-archive'], meta.fileName, { type: 'application/octet-stream' }), this));
          }
        }
        async requestPermission() { return this.permission; }
        async *entries() {
          this.entriesCalls++;
          for (const item of this.handles) yield item;
        }
        async getFileHandle(name, options = {}) {
          let handle = this.handles.get(name);
          if (!handle && options.create) {
            handle = new FakeFileHandle(new File([''], name), this);
            this.handles.set(name, handle);
          }
          if (!handle) {
            const error = new Error('synthetic file not found: ' + name);
            error.name = 'NotFoundError';
            throw error;
          }
          return handle;
        }
        async removeEntry(name) {
          this.removeCalls.push(name);
          if (name === this.failRemoveName) throw new Error('synthetic archive disk failure');
          if (!this.handles.delete(name)) {
            const error = new Error('synthetic file not found: ' + name);
            error.name = 'NotFoundError';
            throw error;
          }
        }
      }
      window.__deleteDirectory = new FakeDirectoryHandle(seed);
      window.showDirectoryPicker = async () => window.__deleteDirectory;
      window.__confirmMessage = '';
      window.__confirmAnswer = true;
      window.confirm = message => {
        window.__confirmMessage = message;
        return window.__confirmAnswer;
      };
      window.BackdropPhase0ArchiveRestore = {
        async verify(file) {
          const meta = seed[0];
          return {
            valid: true,
            headerIntegrity: 'sha256',
            header: { categoryBackup: {
              category: meta.category,
              backupId: meta.backupId,
              createdAt: meta.createdAt,
              description: meta.description,
              isProtection: meta.isProtection
            } },
            recordCount: meta.recordCount,
            chunkCount: 1
          };
        }
      };
    }, records);
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/local-backup-center-delete.js') });
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/local-backup-center-ui.js') });
    await page.getByRole('button', { name: '本地备份中心' }).click();
    const panel = page.getByRole('dialog', { name: '本地备份中心' });
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await panel.getByRole('button', { name: '样式包' }).click();
    await panel.getByText(records[0].description, { exact: true }).waitFor();
    return {
      root, browser, page, panel,
      cleanup: async () => { await browser.close(); await rm(root, { recursive: true, force: true }); }
    };
  } catch (error) {
    await browser.close();
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

function syntheticDeleteMeta(overrides = {}) {
  return {
    version: 1,
    category: 'style_packs',
    backupId: 'synthetic-style-pack-delete',
    createdAt: '2026-12-17T00:00:00.000Z',
    description: '合成删除目标',
    fileName: '20261217-120000-style-packs-12345678-1234-1234-1234-123456789abc.dycbak',
    byteLength: 18,
    recordCount: 1,
    verified: true,
    isProtection: false,
    ...overrides
  };
}

test('deleting a selected backup through the UI removes only its archive and sidecar', { timeout: 30000 }, async () => {
  const target = syntheticDeleteMeta();
  const other = syntheticDeleteMeta({
    backupId: 'synthetic-style-pack-keep',
    description: '必须保留的另一份备份',
    fileName: '20261217-120001-style-packs-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.dycbak'
  });
  const harness = await createDeleteUiHarness([target, other]);
  try {
    const row = harness.panel.getByText(target.description, { exact: true }).locator('xpath=..');
    await row.getByRole('button', { name: '删除备份' }).click();
    const result = await harness.page.evaluate(() => ({
      confirmMessage: window.__confirmMessage,
      files: Array.from(window.__deleteDirectory.handles.keys()),
      removed: window.__deleteDirectory.removeCalls
    }));
    assert.match(result.confirmMessage, /永久删除这份本机样式包备份/);
    assert.ok(result.confirmMessage.includes('\n文件：'));
    await harness.page.waitForFunction(() => document.querySelector('[role="status"]')?.textContent.includes('所选备份及其历史索引已删除'));
    const final = await harness.page.evaluate(() => ({
      files: Array.from(window.__deleteDirectory.handles.keys()),
      removed: window.__deleteDirectory.removeCalls
    }));
    assert.deepEqual(final.removed, [target.fileName + '.meta.json', target.fileName]);
    assert.ok(!final.files.includes(target.fileName));
    assert.ok(!final.files.includes(target.fileName + '.meta.json'));
    assert.ok(final.files.includes(other.fileName));
    assert.ok(final.files.includes(other.fileName + '.meta.json'));
    assert.equal(await harness.panel.getByText(target.description, { exact: true }).count(), 0);
    assert.equal(await harness.panel.getByText(other.description, { exact: true }).count(), 1);
  } finally {
    await harness.cleanup();
  }
});

test('deleting a protection point requires an explicit warning and cancellation leaves files untouched', { timeout: 30000 }, async () => {
  const protection = syntheticDeleteMeta({
    backupId: 'synthetic-style-pack-protection-delete',
    description: '待删除保护点',
    fileName: '20261217-120002-style-packs-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.dycbak',
    isProtection: true
  });
  const harness = await createDeleteUiHarness([protection]);
  try {
    await harness.page.evaluate(() => { window.__confirmAnswer = false; });
    const row = harness.panel.getByText(protection.description, { exact: true }).locator('xpath=..');
    await row.getByRole('button', { name: '删除备份' }).click();
    const result = await harness.page.evaluate(() => ({
      message: window.__confirmMessage,
      files: Array.from(window.__deleteDirectory.handles.keys()),
      removed: window.__deleteDirectory.removeCalls
    }));
    assert.match(result.message, /恢复前保护点/);
    assert.match(result.message, /无法通过它撤销对应的恢复操作/);
    assert.ok(result.message.includes('\n文件：'));
    assert.deepEqual(result.removed, []);
    assert.ok(result.files.includes(protection.fileName));
    assert.ok(result.files.includes(protection.fileName + '.meta.json'));
  } finally {
    await harness.cleanup();
  }
});

test('delete permission denial performs no directory scan or file mutation', { timeout: 30000 }, async () => {
  const target = syntheticDeleteMeta();
  const harness = await createDeleteUiHarness([target]);
  try {
    await harness.page.evaluate(() => {
      window.__deleteDirectory.permission = 'denied';
      window.__confirmAnswer = true;
    });
    const before = await harness.page.evaluate(() => window.__deleteDirectory.entriesCalls);
    const row = harness.panel.getByText(target.description, { exact: true }).locator('xpath=..');
    await row.getByRole('button', { name: '删除备份' }).click();
    await harness.page.waitForFunction(() => document.querySelector('[role="status"]')?.textContent.includes('删除备份未完成'));
    const after = await harness.page.evaluate(() => ({
      entriesCalls: window.__deleteDirectory.entriesCalls,
      removed: window.__deleteDirectory.removeCalls,
      files: Array.from(window.__deleteDirectory.handles.keys()),
      status: document.querySelector('[role="status"]').textContent
    }));
    assert.equal(after.entriesCalls, before);
    assert.deepEqual(after.removed, []);
    assert.ok(after.files.includes(target.fileName));
    assert.ok(after.files.includes(target.fileName + '.meta.json'));
    assert.match(after.status, /没有获得备份文件夹读写权限/);
  } finally {
    await harness.cleanup();
  }
});

test('archive deletion failure reindexes the still-valid archive in history', { timeout: 30000 }, async () => {
  const target = syntheticDeleteMeta();
  const harness = await createDeleteUiHarness([target]);
  try {
    await harness.page.evaluate(fileName => {
      window.__deleteDirectory.failRemoveName = fileName;
    }, target.fileName);
    const row = harness.panel.getByText(target.description, { exact: true }).locator('xpath=..');
    await row.getByRole('button', { name: '删除备份' }).click();
    await harness.page.waitForFunction(() => document.querySelector('[role="status"]')?.textContent.includes('删除备份未完成'));
    await harness.panel.getByText(target.description, { exact: true }).waitFor();
    const result = await harness.page.evaluate(meta => {
      const sidecarName = meta.fileName + '.meta.json';
      const sidecarHandle = window.__deleteDirectory.handles.get(sidecarName);
      return (async () => ({
        files: Array.from(window.__deleteDirectory.handles.keys()),
        removed: window.__deleteDirectory.removeCalls,
        sidecar: sidecarHandle ? JSON.parse(await sidecarHandle.file.text()) : null,
        status: document.querySelector('[role="status"]').textContent
      }))();
    }, target);
    assert.deepEqual(result.removed, [target.fileName + '.meta.json', target.fileName]);
    assert.ok(result.files.includes(target.fileName));
    assert.ok(result.files.includes(target.fileName + '.meta.json'));
    assert.equal(result.sidecar.backupId, target.backupId);
    assert.equal(result.sidecar.verified, true);
    assert.match(result.status, /删除备份未完成：synthetic archive disk failure/);
    assert.match(await harness.panel.getByRole('status').innerText(), /如果归档文件仍存在/);
  } finally {
    await harness.cleanup();
  }
});
