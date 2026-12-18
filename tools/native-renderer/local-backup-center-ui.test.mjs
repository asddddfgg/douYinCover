import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

async function installFakeArchiveVerifier(page) {
  await page.evaluate(() => {
    window.BackdropPhase0ArchiveRestore = {
      async verify(file) {
        const directories = [
          window.__syntheticDirectory,
          window.__deleteDirectory,
          window.__backupDirectory,
          window.__fakeDirectory
        ].filter(Boolean);
        for (const directory of directories) {
          try {
            let sidecarHandle = null;
            try { sidecarHandle = await directory.getFileHandle(file.name + '.meta.json'); } catch (_) {}
            if (!sidecarHandle && directory.sidecarHandle && directory.sidecarHandle.name === file.name + '.meta.json') {
              sidecarHandle = directory.sidecarHandle;
            }
            if (!sidecarHandle && directory.handles instanceof Map) sidecarHandle = directory.handles.get(file.name + '.meta.json');
            if (!sidecarHandle) continue;
            const sidecar = await sidecarHandle.getFile();
            const meta = JSON.parse(await sidecar.text());
            return {
              valid: true,
              headerIntegrity: 'sha256',
              header: { categoryBackup: {
                category: meta.category,
                backupId: meta.backupId,
                description: meta.description,
                isProtection: Boolean(meta.isProtection)
              } },
              recordCount: meta.recordCount || 1,
              chunkCount: 1
            };
          } catch (_) {}
        }
        return { valid: false, headerIntegrity: 'invalid', header: null, recordCount: 0, chunkCount: 0 };
      }
    };
  });
}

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
    await installFakeArchiveVerifier(page);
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
    assert.match(await panel.locator('div').filter({ hasText: /恢复时会一并补齐样式包用到的特效/ }).last().innerText(), /不会覆盖你现有的资源/);
    assert.equal(/策略基线|ID冲突|改写引用|自定义依赖/.test(await panel.innerText()), false, '备份创建区不得出现内部实现术语');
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
    await installFakeArchiveVerifier(page);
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
    assert.match(result.confirmMessage, /作为新资源补齐并自动更新样式包引用/);
    assert.match(result.confirmMessage, /恢复版本：.+合成UI确认测试/);
    assert.match(result.confirmMessage, /不会影响：其他类别和作品数据不会被改动；当前独有的风格包和分类会保留/);
    assert.match(result.confirmMessage, /恢复前系统会再次完整校验这份备份并建立保护版本/);
    assert.match(result.confirmMessage, /如果恢复失败，系统会自动尝试恢复到恢复前的状态/);
    assert.equal(/synthetic-style-packs-ui\.dycbak|journal|sidecar|隔离暂存库|manifest|SHA-256|重映射/.test(result.confirmMessage), false, '恢复确认不得展示内部文件名或内部术语');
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
      window.__syntheticDirectory = new FakeDirectoryHandle();
      window.showDirectoryPicker = async () => window.__syntheticDirectory;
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
    await installFakeArchiveVerifier(page);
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
    assert.match(result.message, /恢复版本：.+中断恢复保护点/);
    assert.equal(/synthetic-style-packs-protection\.dycbak|journal|sidecar|隔离暂存库|manifest|SHA-256/.test(result.message), false, '中断恢复确认不得展示内部文件名或内部术语');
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
    await installFakeArchiveVerifier(page);
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/local-backup-center-ui.js') });
    await page.getByRole('button', { name: '本地备份中心' }).click();
    const panel = page.getByRole('dialog', { name: '本地备份中心' });
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await panel.getByRole('button', { name: '删除备份' }).waitFor();
    await panel.getByRole('button', { name: '删除备份' }).click();
    const result = await page.evaluate(() => ({
      message: window.__confirmMessage,
      deleteCalls: window.__deleteDirectory.deleteCalls,
      timeText: new Date('2026-12-17T00:00:00.000Z').toLocaleString()
    }));
    assert.equal(result.message,
      '永久删除这份本机样式包备份？\n' +
      '备份时间：' + result.timeText + '\n' +
      '备份类别：样式包\n' +
      '备份说明：删除取消测试\n' +
      '文件：synthetic-style-packs-delete-cancel.dycbak\n' +
      '删除后无法恢复这份备份。不会删除当前项目数据，也不会影响其他备份。');
    assert.ok(!result.message.includes('\\n'), '删除确认框不得包含字面量反斜杠n');
    assert.deepEqual(result.deleteCalls, []);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});


test('backup deletion confirmations use real newlines across all categories and protection warnings', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-delete-confirm-newline-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>backup center delete confirmation</title>');
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(pathToFileURL(html).href);
    await page.evaluate(() => {
      const metas = [
        { category: 'effects', description: '特效删除确认', fileName: '20261217-000001-effects-11111111-1111-4111-8111-111111111111.dycbak', backupId: 'synthetic-delete-effects', isProtection: false },
        { category: 'backdrops', description: '底衬删除确认', fileName: '20261217-000002-backdrops-22222222-2222-4222-8222-222222222222.dycbak', backupId: 'synthetic-delete-backdrops', isProtection: false },
        { category: 'style_packs', description: '样式包删除确认', fileName: '20261217-000003-style-packs-33333333-3333-4333-8333-333333333333.dycbak', backupId: 'synthetic-delete-style-packs', isProtection: false },
        { category: 'style_packs', description: '保护点删除确认', fileName: '20261217-000004-style-packs-44444444-4444-4444-8444-444444444444.dycbak', backupId: 'synthetic-delete-protection', isProtection: true }
      ];
      window.__metaTimes = metas.map((item, index) => new Date('2026-12-17T00:0' + index + ':00.000Z').toLocaleString());
      const files = metas.flatMap((item, index) => {
        const meta = {
          version: 1, category: item.category, backupId: item.backupId,
          createdAt: '2026-12-17T00:0' + index + ':00.000Z', description: item.description,
          fileName: item.fileName, byteLength: 8, recordCount: 1, verified: true,
          isProtection: item.isProtection
        };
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
          this.name = 'Synthetic delete confirm folder';
          this.handles = new Map(files.map(([name, file]) => [name, new FakeFileHandle(file)]));
          this.removeCalls = [];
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
        async removeEntry(name) { this.removeCalls.push(name); }
      }
      window.__deleteDirectory = new FakeDirectoryHandle();
      window.showDirectoryPicker = async () => window.__deleteDirectory;
      window.__confirmMessages = [];
      window.confirm = message => { window.__confirmMessages.push(message); return false; };
    });
    await installFakeArchiveVerifier(page);
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/local-backup-center-ui.js') });
    await page.getByRole('button', { name: '本地备份中心' }).click();
    const panel = page.getByRole('dialog', { name: '本地备份中心' });
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await panel.getByText('特效删除确认', { exact: true }).waitFor();

    const cases = [
      {
        description: '特效删除确认',
        expected: time => '永久删除这份本机特效备份？\n' +
          '备份时间：' + time + '\n' +
          '备份类别：特效\n' +
          '备份说明：特效删除确认\n' +
          '文件：20261217-000001-effects-11111111-1111-4111-8111-111111111111.dycbak\n' +
          '删除后无法恢复这份备份。不会删除当前项目数据，也不会影响其他备份。'
      },
      {
        description: '底衬删除确认',
        expected: time => '永久删除这份本机底衬备份？\n' +
          '备份时间：' + time + '\n' +
          '备份类别：底衬\n' +
          '备份说明：底衬删除确认\n' +
          '文件：20261217-000002-backdrops-22222222-2222-4222-8222-222222222222.dycbak\n' +
          '删除后无法恢复这份备份。不会删除当前项目数据，也不会影响其他备份。'
      },
      {
        description: '样式包删除确认',
        expected: time => '永久删除这份本机样式包备份？\n' +
          '备份时间：' + time + '\n' +
          '备份类别：样式包\n' +
          '备份说明：样式包删除确认\n' +
          '文件：20261217-000003-style-packs-33333333-3333-4333-8333-333333333333.dycbak\n' +
          '删除后无法恢复这份备份。不会删除当前项目数据，也不会影响其他备份。'
      },
      {
        description: '保护点删除确认',
        expected: time => '永久删除这份本机样式包备份？\n' +
          '备份时间：' + time + '\n' +
          '备份类别：样式包\n' +
          '备份说明：保护点删除确认\n' +
          '文件：20261217-000004-style-packs-44444444-4444-4444-8444-444444444444.dycbak\n' +
          '删除后无法恢复这份备份。不会删除当前项目数据，也不会影响其他备份。\n\n' +
          '注意：这是恢复前保护点。删除后，将无法通过它撤销对应的恢复操作。'
      }
    ];
    for (const item of cases) {
      const row = panel.getByText(item.description, { exact: true }).locator('..');
      await row.getByRole('button', { name: '删除备份' }).click();
    }
    const result = await page.evaluate(() => ({
      messages: window.__confirmMessages,
      removeCalls: window.__deleteDirectory.removeCalls,
      times: window.__metaTimes
    }));
    assert.equal(result.messages.length, cases.length);
    cases.forEach((item, index) => {
      const message = result.messages[index];
      assert.equal(message, item.expected(result.times[index]), item.description + ' 确认文案换行不正确');
      assert.ok(message.includes('\n'), item.description + ' 必须包含真实换行');
      assert.ok(!message.includes('\\n'), item.description + ' 不得包含字面量反斜杠n');
    });
    assert.equal(result.messages[3].includes('\n\n注意：这是恢复前保护点。'), true, '保护点额外警告必须空行分段');
    assert.deepEqual(result.removeCalls, [], '取消删除不得调用任何删除操作');
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});


test('backup deletion failure status uses a real newline and leaves files and live data unchanged', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-delete-failure-newline-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>backup center delete failure</title>');
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(pathToFileURL(html).href);
    await page.evaluate(() => {
      const meta = {
        version: 1, category: 'style_packs', backupId: 'synthetic-delete-failure',
        createdAt: '2026-12-17T00:00:00.000Z', description: '删除失败测试',
        fileName: '20261217-000005-style-packs-55555555-5555-4555-8555-555555555555.dycbak',
        byteLength: 8, recordCount: 1, verified: true, isProtection: false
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
          this.name = 'Synthetic delete failure folder';
          this.handles = new Map([
            [sidecarName, new FakeFileHandle(sidecarFile)],
            [meta.fileName, new FakeFileHandle(archiveFile)]
          ]);
          this.removeCalls = [];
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
        async removeEntry(name) {
          this.removeCalls.push(name);
          throw new Error('synthetic delete failure');
        }
      }
      window.__deleteDirectory = new FakeDirectoryHandle();
      window.showDirectoryPicker = async () => window.__deleteDirectory;
      window.confirm = () => true;
      localStorage.setItem('qa04_live_sentinel', 'UNCHANGED');
    });
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/local-backup-center-delete.js') });
    await installFakeArchiveVerifier(page);
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/local-backup-center-ui.js') });
    await page.getByRole('button', { name: '本地备份中心' }).click();
    const panel = page.getByRole('dialog', { name: '本地备份中心' });
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await panel.getByText('删除失败测试', { exact: true }).waitFor();
    const before = await page.evaluate(async () => ({
      files: Array.from(window.__deleteDirectory.handles.keys()).sort(),
      sentinel: localStorage.getItem('qa04_live_sentinel'),
      databases: (await indexedDB.databases()).map(item => item.name).sort()
    }));
    await panel.getByText('删除失败测试', { exact: true }).locator('..')
      .getByRole('button', { name: '删除备份' }).click();
    await page.waitForFunction(() => document.querySelector('[role="status"]')?.textContent.startsWith('删除备份未完成：'));
    const after = await page.evaluate(async () => {
      const status = document.querySelector('[role="status"]');
      return {
        text: status.textContent,
        innerText: status.innerText,
        whiteSpace: getComputedStyle(status).whiteSpace,
        files: Array.from(window.__deleteDirectory.handles.keys()).sort(),
        removeCalls: window.__deleteDirectory.removeCalls,
        sentinel: localStorage.getItem('qa04_live_sentinel'),
        databases: (await indexedDB.databases()).map(item => item.name).sort()
      };
    });
    assert.equal(after.text,
      '删除备份未完成：synthetic delete failure\n' +
      '如果归档文件仍存在，刷新历史记录后会重新核验并找回，不会把未删除文件误报为已删除。');
    assert.ok(after.text.includes('\n'), '删除失败提示必须包含真实换行');
    assert.ok(!after.text.includes('\\n'), '删除失败提示不得包含字面量反斜杠n');
    assert.equal(after.whiteSpace, 'pre-wrap');
    assert.ok(after.innerText.includes('\n'), '状态区渲染后应保留换行');
    assert.deepEqual(after.files, before.files);
    assert.deepEqual(after.removeCalls, ['20261217-000005-style-packs-55555555-5555-4555-8555-555555555555.dycbak.meta.json']);
    assert.equal(after.sentinel, before.sentinel);
    assert.deepEqual(after.databases, before.databases);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});


test('empty orphan archive is reported as an incomplete archive, not an unreadable index, and is left untouched', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-empty-archive-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>backup center empty archive</title>');
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(pathToFileURL(html).href);
    await page.evaluate(() => {
      const orphanName = '20261217-000001-effects-11111111-1111-4111-8111-111111111111.dycbak';
      class FakeFileHandle {
        constructor(name, bytes) { this.kind = 'file'; this.name = name; this.bytes = bytes; }
        async getFile() { return new File([this.bytes], this.name, { type: 'application/octet-stream' }); }
      }
      class FakeDirectoryHandle {
        constructor() {
          this.kind = 'directory';
          this.name = 'Synthetic empty archive folder';
          this.handles = new Map([[orphanName, new FakeFileHandle(orphanName, new Uint8Array(0))]]);
          this.removeCalls = [];
        }
        async requestPermission() { return 'granted'; }
        async *entries() {
          for (const [name, handle] of this.handles) yield [name, handle];
        }
        async getFileHandle(name) {
          const handle = this.handles.get(name);
          if (!handle) throw new DOMException('file not found', 'NotFoundError');
          return handle;
        }
        async removeEntry(name) { this.removeCalls.push(name); this.handles.delete(name); }
      }
      window.__emptyArchiveDirectory = new FakeDirectoryHandle();
      window.__emptyArchiveOrphanName = orphanName;
      window.showDirectoryPicker = async () => window.__emptyArchiveDirectory;
    });
    await installFakeArchiveVerifier(page);
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/local-backup-center-ui.js') });
    await page.getByRole('button', { name: '本地备份中心' }).click();
    const panel = page.getByRole('dialog', { name: '本地备份中心' });
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await page.waitForFunction(() => document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]')?.textContent.includes('历史记录已刷新'));
    const result = await page.evaluate(() => {
      const status = document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]');
      const panelNode = document.querySelector('[role="dialog"][aria-label="本地备份中心"]');
      const buttons = Array.from(panelNode.querySelectorAll('button')).map(button => button.textContent);
      return {
        status: status.textContent,
        orphanStillExists: window.__emptyArchiveDirectory.handles.has(window.__emptyArchiveOrphanName),
        orphanSize: window.__emptyArchiveDirectory.handles.get(window.__emptyArchiveOrphanName)?.bytes?.byteLength,
        removeCalls: window.__emptyArchiveDirectory.removeCalls.slice(),
        deleteButtonCount: buttons.filter(text => text === '删除备份').length,
        verifyButtonCount: buttons.filter(text => text === '验证').length,
        backupButtonDisabled: Array.from(panelNode.querySelectorAll('button')).find(button => button.textContent === '立即备份特效')?.disabled
      };
    });
    assert.match(result.status, /有1个未完成或空归档文件无法验证，未将其当作可恢复备份。/);
    assert.doesNotMatch(result.status, /索引文件无法读取/);
    assert.doesNotMatch(result.status, /个无法验证的归档文件/);
    assert.equal(result.orphanStillExists, true, '空归档不得被自动删除');
    assert.equal(result.orphanSize, 0);
    assert.deepEqual(result.removeCalls, []);
    assert.equal(result.deleteButtonCount, 0, '空归档不得进入可恢复历史');
    assert.equal(result.verifyButtonCount, 0);
    assert.equal(result.backupButtonDisabled, false, '存在空归档时后续正常备份仍应可用');
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});


test('corrupted sidecar and orphan archives are counted and reported separately', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-mixed-warnings-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>backup center mixed warnings</title>');
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(pathToFileURL(html).href);
    await page.evaluate(() => {
      const files = new Map([
        ['20261217-000002-effects-22222222-2222-4222-8222-222222222222.dycbak', new Uint8Array(0)],
        ['20261217-000003-effects-33333333-3333-4333-8333-333333333333.dycbak', new TextEncoder().encode('not-a-valid-archive')],
        ['20261217-000004-effects-44444444-4444-4444-8444-444444444444.dycbak.meta.json', new TextEncoder().encode('{broken json')]
      ]);
      class FakeFileHandle {
        constructor(name, bytes) { this.kind = 'file'; this.name = name; this.bytes = bytes; }
        async getFile() { return new File([this.bytes], this.name, { type: 'application/octet-stream' }); }
      }
      class FakeDirectoryHandle {
        constructor() {
          this.kind = 'directory';
          this.name = 'Synthetic mixed warnings folder';
          this.handles = new Map(Array.from(files.entries()).map(([name, bytes]) => [name, new FakeFileHandle(name, bytes)]));
          this.removeCalls = [];
        }
        async requestPermission() { return 'granted'; }
        async *entries() {
          for (const [name, handle] of this.handles) yield [name, handle];
        }
        async getFileHandle(name) {
          const handle = this.handles.get(name);
          if (!handle) throw new DOMException('file not found', 'NotFoundError');
          return handle;
        }
        async removeEntry(name) { this.removeCalls.push(name); this.handles.delete(name); }
      }
      window.__mixedWarningDirectory = new FakeDirectoryHandle();
      window.showDirectoryPicker = async () => window.__mixedWarningDirectory;
    });
    await installFakeArchiveVerifier(page);
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/local-backup-center-ui.js') });
    await page.getByRole('button', { name: '本地备份中心' }).click();
    const panel = page.getByRole('dialog', { name: '本地备份中心' });
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await page.waitForFunction(() => document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]')?.textContent.includes('历史记录已刷新'));
    const result = await page.evaluate(() => ({
      status: document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]').textContent,
      fileNames: Array.from(window.__mixedWarningDirectory.handles.keys()).sort(),
      removeCalls: window.__mixedWarningDirectory.removeCalls.slice()
    }));
    assert.match(result.status, /有1个未完成或空归档文件无法验证，未将其当作可恢复备份。/);
    assert.match(result.status, /有1个无法验证的归档文件，未将其当作可恢复备份。/);
    assert.match(result.status, /有1个索引文件无法读取，未将其当作可恢复备份。/);
    assert.doesNotMatch(result.status, /有3个/);
    assert.equal(result.fileNames.length, 3, '所有异常文件均不得被自动删除');
    assert.deepEqual(result.removeCalls, []);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
