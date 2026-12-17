import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../../js/local-backup-center-delete.js', import.meta.url), 'utf8');
const sandbox = {};
sandbox.globalThis = sandbox;
vm.runInNewContext(source, sandbox);
const { deleteBackupFiles } = sandbox.LocalBackupCenterDelete;

const fileName = '20261217-090000-effects-12345678-1234-1234-1234-123456789abc.dycbak';
const meta = {
  version: 1,
  category: 'effects',
  backupId: 'backup-1',
  createdAt: '2026-12-17T09:00:00.000Z',
  description: '合成测试备份',
  fileName,
  metaFileName: fileName + '.meta.json'
};
const sidecar = { ...meta };
delete sidecar.metaFileName;

function makeDirectory(initial = {}) {
  const files = new Map(Object.entries(initial));
  const removed = [];
  let failRemove = null;
  return {
    files,
    removed,
    setRemoveFailure(name, error) { failRemove = { name, error }; },
    async getFileHandle(name) {
      if (!files.has(name)) {
        const error = new Error('Not found');
        error.name = 'NotFoundError';
        throw error;
      }
      return { async getFile() { return { async text() { return files.get(name); } }; } };
    },
    async removeEntry(name) {
      if (failRemove && failRemove.name === name) throw failRemove.error;
      if (!files.has(name)) {
        const error = new Error('Not found');
        error.name = 'NotFoundError';
        throw error;
      }
      files.delete(name);
      removed.push(name);
    }
  };
}

test('deletes only the selected archive and its matching sidecar', async () => {
  const directory = makeDirectory({
    [fileName]: 'archive-bytes',
    [meta.metaFileName]: JSON.stringify(sidecar),
    'unrelated.dycbak': 'keep-me',
    'unrelated.dycbak.meta.json': 'keep-index'
  });
  const result = await deleteBackupFiles(directory, meta);
  assert.equal(result.deleted, true);
  assert.deepEqual(directory.removed, [meta.metaFileName, fileName]);
  assert.equal(directory.files.has(fileName), false);
  assert.equal(directory.files.has(meta.metaFileName), false);
  assert.equal(directory.files.get('unrelated.dycbak'), 'keep-me');
  assert.equal(directory.files.get('unrelated.dycbak.meta.json'), 'keep-index');
});

test('refuses deletion when the sidecar identity changed after history refresh', async () => {
  const changed = { ...sidecar, backupId: 'different-backup' };
  const directory = makeDirectory({
    [fileName]: 'archive-bytes',
    [meta.metaFileName]: JSON.stringify(changed)
  });
  await assert.rejects(deleteBackupFiles(directory, meta), /不一致/);
  assert.equal(directory.files.has(fileName), true);
  assert.equal(directory.files.has(meta.metaFileName), true);
  assert.deepEqual(directory.removed, []);
});

test('does not remove the archive when sidecar removal fails', async () => {
  const directory = makeDirectory({
    [fileName]: 'archive-bytes',
    [meta.metaFileName]: JSON.stringify(sidecar)
  });
  directory.setRemoveFailure(meta.metaFileName, new Error('permission denied'));
  await assert.rejects(deleteBackupFiles(directory, meta), /permission denied/);
  assert.equal(directory.files.has(fileName), true);
  assert.equal(directory.files.has(meta.metaFileName), true);
});

test('leaves an undeleted archive recoverable when archive removal fails after sidecar removal', async () => {
  const directory = makeDirectory({
    [fileName]: 'archive-bytes',
    [meta.metaFileName]: JSON.stringify(sidecar)
  });
  directory.setRemoveFailure(fileName, new Error('disk failure'));
  await assert.rejects(deleteBackupFiles(directory, meta), /disk failure/);
  assert.equal(directory.files.has(meta.metaFileName), false);
  assert.equal(directory.files.get(fileName), 'archive-bytes');
});

test('rejects path traversal, category mismatch, and a mismatched sidecar name before touching files', async () => {
  const directory = makeDirectory({
    [fileName]: 'archive-bytes',
    [meta.metaFileName]: JSON.stringify(sidecar)
  });
  await assert.rejects(deleteBackupFiles(directory, { ...meta, fileName: '../outside.dycbak' }), /文件名/);
  await assert.rejects(deleteBackupFiles(directory, { ...meta, category: 'backdrops' }), /类别不匹配/);
  await assert.rejects(deleteBackupFiles(directory, { ...meta, metaFileName: 'other.meta.json' }), /索引文件名/);
  assert.deepEqual(directory.removed, []);
});
