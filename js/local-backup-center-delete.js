/* Safe deletion for one local backup archive and its sidecar index. */
(() => {
  'use strict';

  const CATEGORY_TOKEN = Object.freeze({
    effects: 'effects',
    backdrops: 'backdrops',
    style_packs: 'style-packs'
  });

  function fail(message) { throw new Error(message); }

  function isSafeBasename(fileName) {
    if (typeof fileName !== 'string' || !fileName || fileName.length > 244) return false;
    if (!fileName.endsWith('.dycbak')) return false;
    if (/[\/\\\u0000-\u001f]/.test(fileName)) return false;
    if (fileName === '.' || fileName === '..' || fileName.includes('..')) return false;
    return true;
  }

  function validateSelection(meta) {
    if (!meta || typeof meta !== 'object' || !CATEGORY_TOKEN[meta.category]) {
      fail('备份类别无效，拒绝删除。');
    }
    const token = CATEGORY_TOKEN[meta.category];
    const fileName = meta.fileName;
    if (!isSafeBasename(fileName)) {
      fail('备份文件名不安全，拒绝删除。');
    }
    const pattern = new RegExp('^\\d{8}-\\d{6}-' + token +
      '-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.dycbak$', 'i');
    if (!pattern.test(fileName)) {
      if (!fileName.includes('-' + token + '-')) {
        fail('备份文件名与类别不匹配，拒绝删除。');
      }
      const hasOrigin = meta.origin !== undefined && meta.origin !== null && meta.origin !== '';
      const recovered = meta.origin === 'auto-recovered' &&
        typeof meta.recoveredAt === 'string' && meta.recoveredAt.length > 0 &&
        Number.isFinite(Date.parse(meta.recoveredAt));
      const legacyRecovered = !hasOrigin && meta.verified === true &&
        typeof meta.verifiedAt === 'string' && meta.verifiedAt.length > 0;
      if (!recovered && !legacyRecovered) {
        fail('备份文件名与类别不匹配，拒绝删除。');
      }
    }
    const expectedSidecar = fileName + '.meta.json';
    if (meta.metaFileName !== expectedSidecar) {
      fail('备份索引文件名不匹配，请刷新历史记录后重试。');
    }
    if (typeof meta.backupId !== 'string' || typeof meta.createdAt !== 'string' ||
        typeof meta.description !== 'string') {
      fail('备份身份信息不完整，拒绝删除。');
    }
    return expectedSidecar;
  }

  function normalizedProvenance(value) {
    return value === undefined || value === null || value === '' ? null : value;
  }

  function sameIdentity(actual, expected) {
    return actual && actual.version === 1 &&
      actual.category === expected.category &&
      actual.backupId === expected.backupId &&
      actual.createdAt === expected.createdAt &&
      actual.description === expected.description &&
      actual.fileName === expected.fileName &&
      normalizedProvenance(actual.origin) === normalizedProvenance(expected.origin) &&
      normalizedProvenance(actual.recoveredAt) === normalizedProvenance(expected.recoveredAt);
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
      if (error && error.name === 'NotFoundError') {
        // The archive is already absent; the selected backup is fully deleted.
      } else {
        // The sidecar was removed first. If archive deletion fails, restore the exact
        // previously verified index so the still-present archive remains visible immediately.
        try {
          const restoredHandle = await directory.getFileHandle(sidecarName, { create: true });
          const writable = await restoredHandle.createWritable();
          try {
            await writable.write(JSON.stringify(sidecar, null, 2));
            await writable.close();
          } catch (writeError) {
            try { await writable.abort(writeError); } catch (_) {}
            throw writeError;
          }
        } catch (restoreError) {
          const failure = new Error('归档文件删除失败，且历史索引恢复未能确认；归档文件可能仍保留，请刷新历史记录核对。');
          failure.cause = error;
          failure.restoreError = restoreError;
          throw failure;
        }
        throw error;
      }
    }
    return Object.freeze({
      deleted: true,
      fileName: meta.fileName,
      sidecarFileName: sidecarName
    });
  }

  globalThis.LocalBackupCenterDelete = Object.freeze({ deleteBackupFiles });
})();
