import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('local backup center UI writes, verifies, restores, and offers one-click undo using local files', { timeout: 90000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-opfs-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>backup center opfs</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    const supported = await page.evaluate(async () => {
      if (!navigator.storage || typeof navigator.storage.getDirectory !== 'function') return false;
      try {
        const root = await navigator.storage.getDirectory();
        const directory = await root.getDirectoryHandle('local-backup-center-test', { create: true });
        return directory.kind === 'directory' && typeof directory.requestPermission === 'function';
      } catch (_) { return false; }
    });
    if (!supported) {
      t.skip('当前Chromium环境不支持可测试的OPFS目录句柄。');
      return;
    }

    await page.evaluate(() => {
      window.showDirectoryPicker = async () => {
        const root = await navigator.storage.getDirectory();
        const directory = await root.getDirectoryHandle('local-backup-center-test', { create: true });
        window.__testBackupDirectory = directory;
        return directory;
      };
    });

    for (const file of [
      'backdrop-phase0-record-codec.js',
      'backdrop-phase0-chunk-builder.js',
      'backdrop-phase0-archive-frames.js',
      'backdrop-phase0-cursor-reader.js',
      'backdrop-phase0-archive-exporter.js',
      'backdrop-phase0-archive-restore.js',
      'local-backup-center.js',
      'local-backup-center-effects-restore.js',
      'local-backup-center-ui.js'
    ]) {
      await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/' + file) });
    }

    await page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_effects_db', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('effects', { keyPath: 'id' });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('effects', 'readwrite');
        tx.objectStore('effects').put({ id: 'effect-opfs', name: 'OPFS合成特效', template: 'color:#123456;', params: {} });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    });

    const panel = page.getByRole('dialog', { name: '本地备份中心' });
    await page.getByRole('button', { name: '本地备份中心' }).waitFor();
    await page.getByRole('button', { name: '本地备份中心' }).click();
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await page.waitForFunction(() => document.body.innerText.includes('备份位置：local-backup-center-test'));
    const note = panel.locator('textarea');
    await note.fill('OPFS集成测试版本');
    const backupButton = panel.getByRole('button', { name: '立即备份特效' });
    await page.waitForFunction(() => {
      const button = Array.from(document.querySelectorAll('button')).find(item => item.textContent === '立即备份特效');
      return button && !button.disabled;
    });
    await backupButton.click();
    await page.waitForFunction(() => document.body.innerText.includes('特效备份成功并通过完整性验证'));
    assert.equal(await panel.getByText('OPFS集成测试版本').count(), 1);
    assert.equal(await panel.getByRole('button', { name: '验证' }).count(), 1);

    await panel.getByRole('button', { name: '验证' }).click();
    await page.waitForFunction(() => document.body.innerText.includes('验证通过：'));

    await page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_effects_db');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('effects', 'readwrite');
        tx.objectStore('effects').put({ id: 'effect-opfs', name: '后来修改的特效', template: 'color:#ff0000;', params: {} });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    });

    page.on('dialog', dialog => dialog.accept());
    await panel.getByRole('button', { name: '恢复' }).click();
    await page.waitForFunction(() => document.body.innerText.includes('特效恢复成功。'));
    let template = await page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_effects_db');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const value = await new Promise((resolve, reject) => {
        const tx = db.transaction('effects', 'readonly');
        const request = tx.objectStore('effects').get('effect-opfs');
        request.onsuccess = () => resolve(request.result.template);
        request.onerror = () => reject(request.error);
      });
      db.close();
      return value;
    });
    assert.equal(template, 'color:#123456;');
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).count(), 1);

    await panel.getByRole('button', { name: '撤销恢复' }).click();
    await page.waitForFunction(() => document.body.innerText.includes('特效恢复成功。'));
    template = await page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_effects_db');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const value = await new Promise((resolve, reject) => {
        const tx = db.transaction('effects', 'readonly');
        const request = tx.objectStore('effects').get('effect-opfs');
        request.onsuccess = () => resolve(request.result.template);
        request.onerror = () => reject(request.error);
      });
      db.close();
      return value;
    });
    assert.equal(template, 'color:#ff0000;');

    const fileCount = await page.evaluate(async () => {
      const directory = window.__testBackupDirectory;
      let count = 0;
      for await (const [name] of directory.entries()) if (name.endsWith('.dycbak')) count++;
      return count;
    });
    assert.equal(fileCount, 3);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
