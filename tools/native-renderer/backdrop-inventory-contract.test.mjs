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

test('unsafe full JSON backup remains disabled until streaming archive exists', () => {
  assert.match(source, /backupButton\.disabled\s*=\s*true/);
  assert.match(source, /verifyButton\.disabled\s*=\s*true/);
  assert.match(source, /restoreButton\.disabled\s*=\s*true/);
  assert.match(source, /完整备份暂不可用（等待分块归档）/);
  assert.match(source, /验证功能暂不可用（等待流式归档）/);
  assert.match(source, /隔离恢复暂不可用（等待流式归档）/);
  assert.doesNotMatch(source, /async function createBackup\s*\(/);
});
