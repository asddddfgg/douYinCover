/* Safe deletion for one local backup archive and its sidecar index. */
(() => {
  'use strict';

  const CATEGORY_TOKEN = Object.freeze({
    effects: 'effects',
    backdrops: 'backdrops',
    style_packs: 'style-packs'
  });

  function fail(message) { throw new Error(message); }

  function validateSelection(meta) {
    if (!meta || typeof meta !== 'object' || !CATEGORY_TOKEN[meta.category]) {
      fail('备份类别无效，拒绝删除。');
    }
    const token = CATEGORY_TOKEN[meta.category];
    const pattern = new RegExp('^\\d{8}-\\d{6}-' + token +
      '-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.dycbak$', 'i');
    if (typeof meta.fileName !== 'string' || !pattern.test(meta.fileName)) {
      fail('备份文件名与类别不匹配，拒绝删除。');
    }
    const expectedSidecar = meta.fileName + '.meta.json';
    if (meta.metaFileName !== expectedSidecar) {
      fail('备份索引文件名不匹配，请刷新历史记录后重试。');
    }
    if (typeof meta.backupId !== 'string' || typeof meta.createdAt !== 'string' ||
        typeof meta.description !== 'string') {
      fail('备份身份信息不完整，拒绝删除。');
    }
    return expectedSidecar;
  }

  function sameIdentity(actual, expected) {
    return actual && actual.version === 1 &&
      actual.category === expected.category &&
      actual.backupId === expected.backupId &&
      actual.createdAt === expected.createdAt &&
      actual.description === expected.description &&
      actual.fileName === expected.fileName;
  }

  async function deleteBackupFiles(directory, meta) {
    if (!directory || typeof directory.getFileHandle !== 'function' ||
        typeof directory.removeEntry !== 'function') {
      fail('备份文件夹不可用，拒绝删除。');
    }
    const sidecarName = validateSelection(meta);
    let sidecar;
    try {
      const handle = await directory.getFileHandle(sidecarName);
      const file = await handle.getFile();
      sidecar = JSON.parse(await file.text());
    } catch (error) {
      fail('备份索引已不存在或无法读取；请刷新历史记录后重试。原因：' + error.message);
    }
    if (!sameIdentity(sidecar, meta)) {
      fail('备份索引与当前选中记录不一致，拒绝删除；请刷新历史记录。');
    }

    // Remove the index first. If archive deletion then fails, the history scanner
    // can rediscover and re-index the still-present archive after full verification.
    await directory.removeEntry(sidecarName);
    try {
      await directory.removeEntry(meta.fileName);
    } catch (error) {
      if (!error || error.name !== 'NotFoundError') throw error;
    }
    return Object.freeze({
      deleted: true,
      fileName: meta.fileName,
      sidecarFileName: sidecarName
    });
  }

  globalThis.LocalBackupCenterDelete = Object.freeze({ deleteBackupFiles });
})();
