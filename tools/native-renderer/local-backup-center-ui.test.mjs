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
