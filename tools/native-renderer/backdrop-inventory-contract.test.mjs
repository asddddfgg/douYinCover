import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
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
  assert.match(source, /const backupButton = button\('生成分块备份文件',\s*beginBackup/);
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
  assert.match(source, /button\('生成分块备份文件',\s*beginBackup/);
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
  assert.match(source, /const backupButton = button\\('选择分块备份保存位置',\\s*beginBackup/);
  assert.match(source, /const confirmBackupButton = button\\('确认并开始备份',\\s*startBackup/);
  assert.match(source, /const cancelBackupButton = button\\('取消本次备份',\\s*cancelPendingBackup/);
  assert.match(source, /const closeButton = button\\('关闭',\\s*\\(\\)\\s*=>\\s*\\{\\s*cancelPendingBackup\\(\\);\\s*panel\\.style\\.display\\s*=\\s*'none'/);
});

test('write permission is requested only after a second explicit click and before async work', () => {
  const start = source.indexOf('function startBackup()');
  const end = source.indexOf('function chooseArchive(mode)', start);
  assert.ok(start >= 0 && end > start);
  const handler = source.slice(start, end);
  const writeCall = handler.indexOf('pendingBackupHandle.createWritable()');
  assert.ok(writeCall >= 0);
  assert.ok(writeCall < handler.indexOf('Promise.resolve(writablePromise)'));
  assert.match(handler, /BackdropPhase0ArchiveExporter\\.exportTo/);
  assert.match(handler, /freezeBackground\\(true\\)/);
  assert.match(handler, /freezeBackground\\(false\\)/);
  assert.match(handler, /clearPendingBackup\\(\\)/);
  assert.doesNotMatch(handler, /new Blob\\s*\\(/);
});
