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
    async getFileHandle(name, options = {}) {
      if (!files.has(name) && !options.create) {
        const error = new Error('Not found');
        error.name = 'NotFoundError';
        throw error;
      }
      return {
        async getFile() {
          if (!files.has(name)) {
            const error = new Error('Not found');
            error.name = 'NotFoundError';
            throw error;
          }
          return { async text() { return files.get(name); } };
        },
        async createWritable() {
          let pending = '';
          return {
            async write(value) { pending = String(value); },
            async close() { files.set(name, pending); },
            async abort() {}
          };
        }
      };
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

test('restores the verified sidecar when archive removal fails after sidecar removal', async () => {
  const directory = makeDirectory({
    [fileName]: 'archive-bytes',
    [meta.metaFileName]: JSON.stringify(sidecar)
  });
  directory.setRemoveFailure(fileName, new Error('disk failure'));
  await assert.rejects(deleteBackupFiles(directory, meta), /disk failure/);
  assert.equal(directory.files.get(meta.metaFileName), JSON.stringify(sidecar, null, 2));
  assert.equal(directory.files.get(fileName), 'archive-bytes');
  assert.deepEqual(directory.removed, [meta.metaFileName]);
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

const orphanFileName = 'copy-style-packs-orphan-qa06.dycbak';
const recoveredAt = '2026-12-17T10:00:00.000Z';
const recoveredMeta = {
  version: 1,
  category: 'style_packs',
  backupId: 'backup-orphan',
  createdAt: '2026-12-17T09:00:00.000Z',
  description: '自动找回孤儿备份',
  fileName: orphanFileName,
  metaFileName: orphanFileName + '.meta.json',
  byteLength: 16,
  recordCount: 1,
  verified: true,
  verifiedAt: recoveredAt,
  isProtection: false,
  origin: 'auto-recovered',
  recoveredAt
};
const recoveredSidecar = { ...recoveredMeta };
delete recoveredSidecar.metaFileName;

test('deletes an auto-recovered orphan archive only with controlled non-standard filename validation', async () => {
  const directory = makeDirectory({
    [orphanFileName]: 'orphan-archive-bytes',
    [orphanFileName + '.meta.json']: JSON.stringify(recoveredSidecar),
    [fileName]: 'original-archive-bytes',
    [meta.metaFileName]: JSON.stringify(sidecar),
    'keep-me.txt': 'keep'
  });
  const result = await deleteBackupFiles(directory, recoveredMeta);
  assert.equal(result.deleted, true);
  assert.equal(result.fileName, orphanFileName);
  assert.equal(result.sidecarFileName, orphanFileName + '.meta.json');
  assert.deepEqual(directory.removed, [orphanFileName + '.meta.json', orphanFileName]);
  assert.equal(directory.files.has(orphanFileName), false);
  assert.equal(directory.files.has(orphanFileName + '.meta.json'), false);
  assert.equal(directory.files.get(fileName), 'original-archive-bytes');
  assert.equal(directory.files.get(meta.metaFileName), JSON.stringify(sidecar));
  assert.equal(directory.files.get('keep-me.txt'), 'keep');
});

test('rejects unsafe, mismatched, or unverified non-standard names before removing anything', async () => {
  const cases = [
    { label: 'missing category token', meta: { ...recoveredMeta, fileName: 'copy-backdrops-orphan.dycbak', metaFileName: 'copy-backdrops-orphan.dycbak.meta.json' }, pattern: /类别不匹配/ },
    { label: 'wrong extension', meta: { ...recoveredMeta, fileName: 'copy-style-packs-orphan.txt', metaFileName: 'copy-style-packs-orphan.txt.meta.json' }, pattern: /不安全/ },
    { label: 'path traversal', meta: { ...recoveredMeta, fileName: '../outside-style-packs-x.dycbak' }, pattern: /不安全/ },
    { label: 'forward slash', meta: { ...recoveredMeta, fileName: 'dir/copy-style-packs-x.dycbak' }, pattern: /不安全/ },
    { label: 'backslash', meta: { ...recoveredMeta, fileName: 'dir\\copy-style-packs-x.dycbak' }, pattern: /不安全/ },
    { label: 'control character', meta: { ...recoveredMeta, fileName: 'copy-style-packs-\u0001x.dycbak' }, pattern: /不安全/ },
    { label: 'too long', meta: { ...recoveredMeta, fileName: 'a'.repeat(230) + '-style-packs-x.dycbak', metaFileName: 'a'.repeat(230) + '-style-packs-x.dycbak.meta.json' }, pattern: /不安全/ },
    { label: 'non-standard without provenance or verification', meta: { ...recoveredMeta, origin: undefined, recoveredAt: undefined, verified: false, verifiedAt: undefined }, pattern: /类别不匹配/ },
    { label: 'legacy-like record whose sidecar has provenance', meta: { ...recoveredMeta, origin: undefined, recoveredAt: undefined }, pattern: /不一致/ },
    { label: 'unknown origin', meta: { ...recoveredMeta, origin: 'manual', recoveredAt: undefined }, pattern: /类别不匹配/ },
    { label: 'invalid recoveredAt', meta: { ...recoveredMeta, recoveredAt: 'not-a-date' }, pattern: /类别不匹配/ },
    { label: 'mismatched sidecar name', meta: { ...recoveredMeta, metaFileName: 'other.dycbak.meta.json' }, pattern: /索引文件名/ },
    { label: 'missing backup identity', meta: { ...recoveredMeta, backupId: undefined }, pattern: /身份信息/ }
  ];
  for (const item of cases) {
    const directory = makeDirectory({
      [orphanFileName]: 'orphan-archive-bytes',
      [orphanFileName + '.meta.json']: JSON.stringify(recoveredSidecar)
    });
    await assert.rejects(deleteBackupFiles(directory, item.meta), item.pattern, item.label);
    assert.deepEqual(directory.removed, [], item.label + ' 不得删除任何文件');
    assert.equal(directory.files.has(orphanFileName), true);
    assert.equal(directory.files.has(orphanFileName + '.meta.json'), true);
  }
});

test('supports legacy auto-recovered records without origin only through the verified compatibility branch', async () => {
  const legacyName = 'legacy-style-packs-copy.dycbak';
  const legacyMeta = {
    version: 1,
    category: 'style_packs',
    backupId: 'backup-legacy',
    createdAt: '2026-12-17T09:00:00.000Z',
    description: '旧版找回记录',
    fileName: legacyName,
    metaFileName: legacyName + '.meta.json',
    byteLength: 16,
    recordCount: 1,
    verified: true,
    verifiedAt: '2026-12-17T10:00:00.000Z',
    isProtection: false
  };
  const legacySidecar = { ...legacyMeta };
  delete legacySidecar.metaFileName;
  const directory = makeDirectory({
    [legacyName]: 'legacy-archive-bytes',
    [legacyName + '.meta.json']: JSON.stringify(legacySidecar),
    [fileName]: 'original-archive-bytes',
    [meta.metaFileName]: JSON.stringify(sidecar)
  });
  const result = await deleteBackupFiles(directory, legacyMeta);
  assert.equal(result.deleted, true);
  assert.deepEqual(directory.removed, [legacyName + '.meta.json', legacyName]);
  assert.equal(directory.files.has(fileName), true);
  assert.equal(directory.files.has(meta.metaFileName), true);

  for (const invalid of [
    { ...legacyMeta, verified: false },
    { ...legacyMeta, verified: undefined },
    { ...legacyMeta, verifiedAt: undefined },
    { ...legacyMeta, origin: 'auto-recovered' }
  ]) {
    const guard = makeDirectory({
      [legacyName]: 'legacy-archive-bytes',
      [legacyName + '.meta.json']: JSON.stringify(legacySidecar)
    });
    await assert.rejects(deleteBackupFiles(guard, invalid), /类别不匹配|不一致/);
    assert.deepEqual(guard.removed, []);
    assert.equal(guard.files.has(legacyName), true);
    assert.equal(guard.files.has(legacyName + '.meta.json'), true);
  }
});

test('rejects sidecar provenance mismatch for auto-recovered records before removing anything', async () => {
  const variants = [
    { ...recoveredSidecar, recoveredAt: '2026-12-17T10:00:01.000Z' },
    { ...recoveredSidecar, origin: undefined, recoveredAt: undefined },
    { ...recoveredSidecar, backupId: 'different-backup' },
    { ...recoveredSidecar, fileName: 'other-style-packs-copy.dycbak' }
  ];
  for (const sidecarValue of variants) {
    const directory = makeDirectory({
      [orphanFileName]: 'orphan-archive-bytes',
      [orphanFileName + '.meta.json']: JSON.stringify(sidecarValue)
    });
    await assert.rejects(deleteBackupFiles(directory, recoveredMeta), /不一致/);
    assert.deepEqual(directory.removed, []);
    assert.equal(directory.files.has(orphanFileName), true);
    assert.equal(directory.files.has(orphanFileName + '.meta.json'), true);
  }
});

test('keeps sidecar-first deletion order and surfaces failures for auto-recovered records', async () => {
  const sidecarFailDir = makeDirectory({
    [orphanFileName]: 'orphan-archive-bytes',
    [orphanFileName + '.meta.json']: JSON.stringify(recoveredSidecar)
  });
  sidecarFailDir.setRemoveFailure(orphanFileName + '.meta.json', new Error('sidecar permission denied'));
  await assert.rejects(deleteBackupFiles(sidecarFailDir, recoveredMeta), /sidecar permission denied/);
  assert.equal(sidecarFailDir.files.has(orphanFileName), true);
  assert.equal(sidecarFailDir.files.has(orphanFileName + '.meta.json'), true);
  assert.deepEqual(sidecarFailDir.removed, []);

  const archiveFailDir = makeDirectory({
    [orphanFileName]: 'orphan-archive-bytes',
    [orphanFileName + '.meta.json']: JSON.stringify(recoveredSidecar)
  });
  archiveFailDir.setRemoveFailure(orphanFileName, new Error('archive disk failure'));
  await assert.rejects(deleteBackupFiles(archiveFailDir, recoveredMeta), /archive disk failure/);
  assert.equal(archiveFailDir.files.get(orphanFileName + '.meta.json'), JSON.stringify(recoveredSidecar, null, 2));
  assert.equal(archiveFailDir.files.get(orphanFileName), 'orphan-archive-bytes');
});
