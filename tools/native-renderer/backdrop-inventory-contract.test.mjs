import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { resolve } from 'node:path';

const source = await readFile(resolve(process.cwd(), '../../js/backdrop-phase0-audit.js'), 'utf8');

function section(start, end) {
  const from = source.indexOf(start);
  assert.notEqual(from, -1, `missing source section: ${start}`);
  const to = source.indexOf(end, from);
  assert.notEqual(to, -1, `missing source boundary: ${end}`);
  return source.slice(from, to);
}

test('all phase-zero buttons bind their click handlers', () => {
  const helper = section('const button = (label, action, primary = false)', 'const panel = el(');
  assert.match(helper, /onclick:\s*action/);
  assert.match(source, /const launcher = button\('底衬安全备份',\s*\(\)\s*=>\s*\{\s*panel\.style\.display\s*=\s*'block'/);
  assert.match(source, /const scanButton = button\('只读盘点',\s*scan/);
  assert.match(source, /const backupButton = button\('选择分块备份保存位置',\s*beginBackup/);
  assert.match(source, /key\.startsWith\('on'\).*addEventListener/);
});

test('phase-zero inventory reads metadata and counts only', () => {
  const inspect = section('async function inspectDatabase(name)', 'async function scan()');
  assert.match(inspect, /store\.count\(\)/);
  assert.doesNotMatch(inspect, /getAll\s*\(|getAllKeys\s*\(|openCursor\s*\(/);
  assert.doesNotMatch(inspect, /\b(?:keys|values)\s*:/);
  assert.match(inspect, /keyPath/);
  assert.match(inspect, /autoIncrement/);
  assert.match(inspect, /indexes/);
});

test('scan retains only inventory metadata, never record arrays', () => {
  const scan = section('async function scan()', 'function renderInventory(inventory)');
  assert.match(scan, /state\.databases\s*=\s*found/);
  assert.match(scan, /stores:\s*db\.stores\.map/);
  assert.doesNotMatch(scan, /getAll\s*\(|getAllKeys\s*\(|(?:store|db)\.(?:values|keys)\b/);
});

test('streamed backup, verification and isolated restore are the only enabled archive paths', () => {
  assert.match(source, /button\('选择分块备份保存位置',\s*beginBackup/);
  assert.match(source, /button\('验证归档文件',\s*\(\)\s*=>\s*chooseArchive\('verify'\)\)/);
  assert.match(source, /button\('隔离恢复演练',\s*\(\)\s*=>\s*chooseArchive\('restore'\)(?:,\s*true)?\)/);
  assert.match(source, /verifyButton\.disabled\s*=\s*value/);
  assert.match(source, /restoreButton\.disabled\s*=\s*value/);
  assert.match(source, /BackdropPhase0ArchiveRestore\.verify\(file/);
  assert.match(source, /BackdropPhase0ArchiveRestore\.restore\(file/);
  assert.doesNotMatch(source, /async function createBackup\s*\(/);
  assert.doesNotMatch(source, /完整备份暂不可用（等待分块归档）/);
  assert.doesNotMatch(source, /验证功能暂不可用（等待流式归档）/);
  assert.doesNotMatch(source, /隔离恢复暂不可用（等待流式归档）/);
});

test('archive verification and restore never load a whole archive or materialize whole stores', () => {
  const restore = section('function chooseArchive(mode)', 'function requestResult(request)');
  assert.match(restore, /BackdropPhase0ArchiveRestore\.verify\(file/);
  assert.match(restore, /BackdropPhase0ArchiveRestore\.restore\(file/);
  assert.doesNotMatch(restore, /file\.text\s*\(|JSON\.parse\s*\(|getAll\s*\(|getAllKeys\s*\(/);
  assert.doesNotMatch(source, /readAndVerifyArchive|restoreBackup|verifyBackup|encodeValue|decodeValue|file\.text\s*\(|JSON\.parse\s*\(/);
});

test('save picker is invoked synchronously before any modal or async boundary', () => {
  const start = source.indexOf('function beginBackup()');
  const end = source.indexOf('function startBackup()', start);
  assert.ok(start >= 0 && end > start);
  const handler = source.slice(start, end);
  const pickerCall = handler.indexOf('window.showSaveFilePicker(');
  assert.ok(pickerCall >= 0);
  assert.equal(handler.includes('window.confirm('), false);
  assert.equal(handler.includes('await '), false);
  assert.ok(pickerCall < handler.indexOf('Promise.resolve(picker)'));
  assert.match(source, /const backupButton = button\('选择分块备份保存位置',\s*beginBackup/);
  assert.match(source, /const confirmBackupButton = button\('确认并开始备份',\s*startBackup/);
  assert.match(source, /const cancelBackupButton = button\('取消本次备份',\s*cancelPendingBackup/);
  assert.match(source, /const closeButton = button\('关闭',\s*\(\)\s*=>\s*\{\s*cancelPendingBackup\(\);\s*panel\.style\.display\s*=\s*'none'/);
});

test('write permission is requested only after a second explicit click and before async work', () => {
  const start = source.indexOf('function startBackup()');
  const end = source.indexOf('function chooseArchive(mode)', start);
  assert.ok(start >= 0 && end > start);
  const handler = source.slice(start, end);
  const writeCall = handler.indexOf('pendingBackupHandle.createWritable()');
  assert.ok(writeCall >= 0);
  assert.ok(writeCall < handler.indexOf('Promise.resolve(writablePromise)'));
  assert.match(handler, /BackdropPhase0ArchiveExporter\.exportTo/);
  assert.match(handler, /freezeBackground\(true\)/);
  assert.match(handler, /freezeBackground\(false\)/);
  assert.match(handler, /clearPendingBackup\(\)/);
  assert.doesNotMatch(handler, /new Blob\s*\(/);
});

test('Chromium click flow preserves user activation for picker and write permission', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'backdrop-picker-activation-'));
  const html = path.join(root, 'picker-activation.html');
  const auditScript = pathToFileURL(resolve(process.cwd(), '../../js/backdrop-phase0-audit.js')).href;
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><script src="' + auditScript + '"></script>');
    const page = await browser.newPage();
    await page.addInitScript(() => {
      window.__pickerActivations = [];
      window.__writeActivations = [];
      window.__writeCount = 0;
      window.__exportCount = 0;
      window.__nextPickerAbort = false;
      window.__nextWriteReject = false;
      window.showSaveFilePicker = () => {
        window.__pickerActivations.push(navigator.userActivation.isActive);
        if (window.__nextPickerAbort) {
          window.__nextPickerAbort = false;
          return Promise.reject(new DOMException('picker cancelled', 'AbortError'));
        }
        return Promise.resolve({
          createWritable() {
            window.__writeActivations.push(navigator.userActivation.isActive);
            if (window.__nextWriteReject) {
              window.__nextWriteReject = false;
              return Promise.reject(new DOMException('write permission denied', 'NotAllowedError'));
            }
            return Promise.resolve({
              async write() { window.__writeCount++; },
              async close() {},
              async abort() {}
            });
          }
        });
      };
      window.BackdropPhase0ArchiveExporter = {
        async exportTo(writable) {
          window.__exportCount++;
          await writable.write(new Uint8Array([1, 2, 3]));
          await writable.close();
          return { databaseCount: 0, storeCount: 0, totalRecords: 0, chunkCount: 0, localStorageKeys: [] };
        }
      };
    });
    await page.goto(pathToFileURL(html).href);
    await page.getByRole('button', { name: '底衬安全备份' }).click();
    await page.getByRole('button', { name: '选择分块备份保存位置' }).click();
    await page.getByRole('button', { name: '取消本次备份' }).waitFor({ state: 'visible' });
    await page.getByRole('button', { name: '取消本次备份' }).click();

    const afterCancel = await page.evaluate(() => ({
      picker: window.__pickerActivations.slice(),
      write: window.__writeActivations.slice(),
      writes: window.__writeCount
    }));
    assert.deepEqual(afterCancel.picker, [true]);
    assert.deepEqual(afterCancel.write, []);
    assert.equal(afterCancel.writes, 0);

    await page.evaluate(() => { window.__nextPickerAbort = true; });
    await page.getByRole('button', { name: '选择分块备份保存位置' }).click();
    await page.waitForFunction(() => document.querySelector('[role="status"]').textContent.includes('已取消保存位置选择'));
    await page.evaluate(() => { window.__nextWriteReject = true; });
    await page.getByRole('button', { name: '选择分块备份保存位置' }).click();
    await page.getByRole('button', { name: '确认并开始备份' }).waitFor({ state: 'visible' });
    await page.getByRole('button', { name: '确认并开始备份' }).click();
    await page.waitForFunction(() => document.querySelector('[role="status"]').textContent.includes('无法创建备份文件'));
    const denied = await page.evaluate(() => ({
      picker: window.__pickerActivations.slice(),
      write: window.__writeActivations.slice(),
      writes: window.__writeCount,
      exports: window.__exportCount
    }));
    assert.deepEqual(denied.picker, [true, true, true]);
    assert.deepEqual(denied.write, [true]);
    assert.equal(denied.writes, 0);
    assert.equal(denied.exports, 0);

    await page.getByRole('button', { name: '选择分块备份保存位置' }).click();
    await page.getByRole('button', { name: '确认并开始备份' }).waitFor({ state: 'visible' });
    await page.getByRole('button', { name: '确认并开始备份' }).click();
    await page.waitForFunction(() => document.querySelector('[role="status"]').textContent.includes('备份完成并已关闭文件'));
    const completed = await page.evaluate(() => ({
      picker: window.__pickerActivations.slice(),
      write: window.__writeActivations.slice(),
      writes: window.__writeCount,
      exports: window.__exportCount
    }));
    assert.deepEqual(completed.picker, [true, true, true, true]);
    assert.deepEqual(completed.write, [true, true]);
    assert.equal(completed.writes, 1);
    assert.equal(completed.exports, 1);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
