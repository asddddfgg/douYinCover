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
