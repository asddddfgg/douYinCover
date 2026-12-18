import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('UI-02: history list supports category filter, description search and time sort without changing backups', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-history-search-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>history search</title>');
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(pathToFileURL(html).href);
    await page.evaluate(() => {
      const items = [
        { category: 'effects', fileName: '20261215-100000-effects-11111111-1111-4111-8111-111111111111.dycbak', createdAt: '2026-12-15T10:00:00.000Z', description: '金色描边特效调整', backupId: 'synthetic-effects-a' },
        { category: 'effects', fileName: '20261217-100000-effects-22222222-2222-4222-8222-222222222222.dycbak', createdAt: '2026-12-17T10:00:00.000Z', description: '新增20款特效 Gold', backupId: 'synthetic-effects-b' },
        { category: 'backdrops', fileName: '20261216-100000-backdrops-33333333-3333-4333-8333-333333333333.dycbak', createdAt: '2026-12-16T10:00:00.000Z', description: '底衬水彩风格', backupId: 'synthetic-backdrops-c' },
        { category: 'style_packs', fileName: '20261214-100000-style-packs-44444444-4444-4444-8444-444444444444.dycbak', createdAt: '2026-12-14T10:00:00.000Z', description: '风格包金色系列', backupId: 'synthetic-style-packs-d' }
      ];
      const files = [];
      for (const item of items) {
        const meta = {
          version: 1,
          category: item.category,
          backupId: item.backupId,
          createdAt: item.createdAt,
          description: item.description,
          fileName: item.fileName,
          byteLength: 8,
          recordCount: 1,
          verified: true,
          isProtection: false
        };
        files.push([item.fileName + '.meta.json', new File([JSON.stringify(meta)], item.fileName + '.meta.json', { type: 'application/json' })]);
        files.push([item.fileName, new File(['synthetic'], item.fileName, { type: 'application/octet-stream' })]);
      }
      class FakeFileHandle {
        constructor(file) { this.kind = 'file'; this.name = file.name; this.file = file; }
        async getFile() { return this.file; }
      }
      class FakeDirectoryHandle {
        constructor() {
          this.kind = 'directory';
          this.name = 'Synthetic history folder';
          this.handles = new Map(files.map(([name, file]) => [name, new FakeFileHandle(file)]));
          this.removeCalls = 0;
        }
        async requestPermission() { return 'granted'; }
        async *entries() {
          for (const [name, handle] of this.handles) yield [name, handle];
        }
        async getFileHandle(name) {
          const handle = this.handles.get(name);
          if (!handle) throw new Error('synthetic file not found: ' + name);
          return handle;
        }
        async removeEntry() { this.removeCalls++; throw new Error('synthetic remove not expected'); }
      }
      window.__syntheticDirectory = new FakeDirectoryHandle();
      window.__syntheticSnapshot = files.map(([name, file]) => [name, file.name]);
      window.showDirectoryPicker = async () => window.__syntheticDirectory;
    });
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/local-backup-center-ui.js') });
    await page.getByRole('button', { name: '本地备份中心' }).click();
    const panel = page.getByRole('dialog', { name: '本地备份中心' });
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await panel.getByText('新增20款特效 Gold').waitFor();

    const visibleRows = () => page.evaluate(() => Array.from(document.querySelectorAll('[role="dialog"][aria-label="本地备份中心"] strong'))
      .filter(node => node.textContent.includes(' · '))
      .map(node => node.nextElementSibling ? node.nextElementSibling.textContent : ''));

    assert.deepEqual(await visibleRows(), ['新增20款特效 Gold', '底衬水彩风格', '金色描边特效调整', '风格包金色系列']);

    const filter = panel.locator('select[aria-label="按备份类别筛选历史版本"]');
    const search = panel.locator('input[aria-label="搜索备份说明关键词"]');
    const sort = panel.locator('select[aria-label="历史版本按时间排序"]');

    await filter.selectOption('effects');
    assert.deepEqual(await visibleRows(), ['新增20款特效 Gold', '金色描边特效调整']);
    await filter.selectOption('backdrops');
    assert.deepEqual(await visibleRows(), ['底衬水彩风格']);
    await filter.selectOption('style_packs');
    assert.deepEqual(await visibleRows(), ['风格包金色系列']);
    await filter.selectOption('all');
    assert.deepEqual(await visibleRows(), ['新增20款特效 Gold', '底衬水彩风格', '金色描边特效调整', '风格包金色系列']);

    await search.fill('金色');
    assert.deepEqual(await visibleRows(), ['金色描边特效调整', '风格包金色系列']);
    await search.fill('gold');
    assert.deepEqual(await visibleRows(), ['新增20款特效 Gold']);
    await filter.selectOption('effects');
    await search.fill('金色');
    assert.deepEqual(await visibleRows(), ['金色描边特效调整']);

    await search.fill('不存在的关键词');
    assert.deepEqual(await visibleRows(), []);
    assert.equal(await panel.getByText('没有符合当前筛选或搜索条件的备份记录。').isVisible(), true);

    await search.fill('');
    await filter.selectOption('all');
    await sort.selectOption('oldest');
    assert.deepEqual(await visibleRows(), ['风格包金色系列', '金色描边特效调整', '底衬水彩风格', '新增20款特效 Gold']);
    await sort.selectOption('newest');
    assert.deepEqual(await visibleRows(), ['新增20款特效 Gold', '底衬水彩风格', '金色描边特效调整', '风格包金色系列']);

    const result = await page.evaluate(async () => {
      const directory = window.__syntheticDirectory;
      const names = Array.from(directory.handles.keys()).sort();
      const snapshotNames = window.__syntheticSnapshot.map(([name]) => name).sort();
      return {
        removeCalls: directory.removeCalls,
        namesUnchanged: JSON.stringify(names) === JSON.stringify(snapshotNames),
        rowActionButtons: Array.from(document.querySelectorAll('[role="dialog"][aria-label="本地备份中心"] button'))
          .map(button => button.textContent.trim())
          .filter(text => ['恢复', '删除备份', '验证'].includes(text)).length,
        databaseNames: (await indexedDB.databases()).map(item => item.name).sort()
      };
    });
    assert.equal(result.removeCalls, 0);
    assert.equal(result.namesUnchanged, true);
    assert.equal(result.rowActionButtons, 12);
    assert.deepEqual(result.databaseNames, ['douyin_local_backup_center_prefs_db']);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
