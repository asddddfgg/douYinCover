import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('BD-RISK-180: revoked permission and incomplete scans retain history but lock every operation until a full refresh', { timeout: 40000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'backup-permission-lock-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>permission lock</title>');
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(pathToFileURL(html).href);
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/backdrop-phase0-archive-frames.js') });
    const streamErrorName = await page.evaluate(async () => {
      const reader = BackdropPhase0ArchiveFrames.createReader(new ReadableStream({ pull() { throw new Error('synthetic source stream interruption'); } }));
      try { await reader.read(); return 'NO_ERROR'; }
      catch (error) { return error.name; }
      finally { try { await reader.cancel(); } catch (_) {} }
    });
    assert.equal(streamErrorName, 'ArchiveStreamReadError', 'source stream failures must be distinguishable from malformed archive bytes');
    const tailStreamErrorName = await page.evaluate(async () => {
      const chunks = [];
      const writer = BackdropPhase0ArchiveFrames.createWriter({
        async write(bytes) { chunks.push(bytes.slice()); },
        async close() {}
      }, {
        format: 'douyin-backdrop-archive',
        formatVersion: 2,
        encodingVersion: 1,
        exporterVersion: 'synthetic-test',
        createdAt: '2026-12-19T00:00:00.000Z',
        databases: [],
        limits: { chunkTargetBytes: 1048576, maxRecordBytes: 16777216, oversizeSingleRecord: true },
        consistency: 'operational-freeze-non-atomic-cross-database'
      });
      await writer.start();
      await writer.finish({ complete: true, chunkCount: 0, totalRecords: 0, finalChain: '0'.repeat(64), endCounts: [] });
      const bytes = new Uint8Array(chunks.reduce((n, part) => n + part.length, 0));
      let offset = 0;
      for (const part of chunks) { bytes.set(part, offset); offset += part.length; }
      const stream = new ReadableStream({
        start(controller) { controller.enqueue(bytes); },
        pull() { throw new Error('synthetic failure while checking bytes after EOF'); }
      });
      const reader = BackdropPhase0ArchiveFrames.createReader(stream);
      try { await reader.read(); return 'NO_ERROR'; }
      catch (error) { return error.name; }
      finally { try { await reader.cancel(); } catch (_) {} }
    });
    assert.equal(tailStreamErrorName, 'ArchiveStreamReadError', 'the final read after EOF must classify stream I/O failures separately from malformed trailing bytes');
    await page.evaluate(() => {
      const meta = {
        version: 1,
        category: 'effects',
        backupId: 'synthetic-permission-lock-backup',
        createdAt: '2026-12-19T00:00:00.000Z',
        description: '权限锁定合成记录',
        fileName: '20261219-000001-effects-11111111-1111-4111-8111-111111111111.dycbak',
        byteLength: 9,
        recordCount: 1,
        chunkCount: 1,
        verified: true,
        isProtection: false
      };
      const sidecarName = meta.fileName + '.meta.json';
      const sidecarFile = new File([JSON.stringify(meta)], sidecarName, { type: 'application/json' });
      const archiveFile = new File(['synthetic'], meta.fileName, { type: 'application/octet-stream' });
      class FakeFileHandle {
        constructor(file) { this.kind = 'file'; this.name = file.name; this.file = file; this.failAccess = null; this.failText = false; }
        async getFile() {
          if (this.failAccess) throw this.failAccess;
          if (this.failText) return { size: this.file.size, async text() { throw new Error('synthetic file.text I/O failure'); } };
          return this.file;
        }
      }
      class FakeDirectoryHandle {
        constructor() {
          this.kind = 'directory';
          this.name = 'Synthetic permission folder';
          this.permission = 'granted';
          this.failEntries = false;
          this.includeOrphan = false;
          this.entriesCalls = 0;
          this.sidecarHandle = new FakeFileHandle(sidecarFile);
          this.archiveHandle = new FakeFileHandle(archiveFile);
          this.orphanFile = new File(['orphan'], '20261219-000002-effects-22222222-2222-4222-8222-222222222222.dycbak', { type: 'application/octet-stream' });
          this.orphanHandle = new FakeFileHandle(this.orphanFile);
        }
        async requestPermission() { return this.permission; }
        async queryPermission() { return this.permission; }
        async *entries() {
          this.entriesCalls++;
          if (this.failEntries) throw new DOMException('directory scan became unreadable', 'NotReadableError');
          yield [sidecarName, this.sidecarHandle];
          yield [meta.fileName, this.archiveHandle];
          if (this.includeOrphan) yield [this.orphanFile.name, this.orphanHandle];
        }
        async getFileHandle(name) {
          if (name === meta.fileName) return this.archiveHandle;
          if (name === sidecarName) return this.sidecarHandle;
          throw new DOMException('file not found', 'NotFoundError');
        }
      }
      window.__permissionMeta = meta;
      window.__permissionDirectory = new FakeDirectoryHandle();
      window.__verifyCalls = 0;
      window.__restoreCalls = 0;
      window.__deleteCalls = 0;
      window.__confirmCalls = 0;
      window.confirm = () => { window.__confirmCalls++; return true; };
      window.LocalBackupCenterEffectsRestore = { async restoreEffectsFrom() { window.__restoreCalls++; } };
      window.LocalBackupCenterDelete = { async deleteBackupFiles() { window.__deleteCalls++; } };
      window.BackdropPhase0ArchiveRestore = {
        async verify(file) {
          window.__verifyCalls++;
          if (file.name === window.__permissionDirectory.orphanFile.name && window.__orphanVerifyFailure === 'stream') {
            const error = new Error('synthetic orphan archive stream interrupted'); error.name = 'ArchiveStreamReadError'; throw error;
          }
          if (file.name === window.__permissionDirectory.orphanFile.name && window.__orphanVerifyFailure === 'format') throw new Error('归档格式错误：synthetic malformed archive');
          return { valid: true, headerIntegrity: 'sha256', recordCount: 1, chunkCount: 1, header: { categoryBackup: { category: 'effects', backupId: meta.backupId, description: meta.description } } };
        }
      };
      window.showDirectoryPicker = async () => window.__permissionDirectory;
    });
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/local-backup-center-ui.js') });
    await page.getByRole('button', { name: '本地备份中心' }).click();
    const panel = page.getByRole('dialog', { name: '本地备份中心' });
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await page.getByRole('status').filter({ hasText: '历史记录已刷新' }).waitFor();
    const row = panel.locator('div[data-file-name]');
    assert.equal(await row.count(), 1);
    const verify = row.getByRole('button', { name: '验证' });
    assert.equal(await verify.isDisabled(), false);

    // A permission revocation is detected when the tab regains focus. The stale row remains
    // readable, but all row operations and the new-backup action are locked.
    await page.evaluate(() => {
      window.__permissionDirectory.permission = 'denied';
      window.dispatchEvent(new Event('focus'));
    });
    await page.waitForFunction(() => {
      const panel = document.querySelector('[role="dialog"][aria-label="本地备份中心"]');
      const row = panel?.querySelector('div[data-file-name]');
      return row?.querySelector('[data-action="verify"]')?.disabled === true;
    });
    assert.equal(await row.count(), 1, 'permission loss must not erase the last complete history snapshot');
    assert.equal(await panel.getByRole('button', { name: '立即备份特效' }).isDisabled(), true);
    assert.equal(await row.getByRole('button', { name: '恢复' }).isDisabled(), true);
    assert.equal(await row.getByRole('button', { name: '删除备份' }).isDisabled(), true);

    // Even if a stale handler is invoked directly after removing the disabled attribute,
    // the in-handler guard must stop it before opening or verifying the archive.
    await verify.evaluate(button => { button.disabled = false; });
    await verify.click();
    const restore = row.getByRole('button', { name: '恢复' });
    await restore.evaluate(button => { button.disabled = false; });
    await restore.click();
    const remove = row.getByRole('button', { name: '删除备份' });
    await remove.evaluate(button => { button.disabled = false; });
    await remove.click();
    assert.deepEqual(await page.evaluate(() => ({
      verify: window.__verifyCalls,
      restore: window.__restoreCalls,
      delete: window.__deleteCalls,
      confirm: window.__confirmCalls
    })), { verify: 0, restore: 0, delete: 0, confirm: 0 },
    'all three stale row handlers must independently reject unavailable history');
    const entriesBeforeDeniedRefresh = await page.evaluate(() => window.__permissionDirectory.entriesCalls);
    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    await page.getByRole('status').filter({ hasText: '历史记录暂不可用' }).waitFor();
    assert.equal(await page.evaluate(() => window.__permissionDirectory.entriesCalls), entriesBeforeDeniedRefresh,
      'permission denial must happen before directory enumeration');

    // Reauthorization alone is insufficient: only a complete scan unlocks the UI.
    await page.evaluate(() => { window.__permissionDirectory.permission = 'granted'; });
    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    await page.getByRole('status').filter({ hasText: '历史记录已刷新' }).waitFor();
    assert.equal(await row.count(), 1);
    assert.equal(await row.getByRole('button', { name: '验证' }).isDisabled(), false);

    // A directory enumeration failure must retain the old snapshot and lock all actions.
    await page.evaluate(() => { window.__permissionDirectory.failEntries = true; });
    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    await page.getByRole('status').filter({ hasText: '历史记录暂不可用' }).waitFor();
    assert.equal(await row.count(), 1, 'failed enumeration must preserve the previous complete snapshot');
    assert.equal(await row.getByRole('button', { name: '验证' }).isDisabled(), true);
    assert.equal(await panel.getByRole('button', { name: '立即备份特效' }).isDisabled(), true);

    // A permission exception while reading a sidecar must propagate rather than be counted as corruption.
    await page.evaluate(() => {
      window.__permissionDirectory.failEntries = false;
      window.__permissionDirectory.sidecarHandle.failAccess = new DOMException('permission revoked during file read', 'NotAllowedError');
    });
    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    await page.getByRole('status').filter({ hasText: '历史记录暂不可用' }).waitFor();
    assert.equal(await row.count(), 1, 'sidecar access failure must preserve the previous complete snapshot');
    assert.equal(await row.getByRole('button', { name: '验证' }).isDisabled(), true);
    assert.equal(await panel.getByRole('button', { name: '立即备份特效' }).isDisabled(), true);
    assert.equal(await page.evaluate(() => window.__verifyCalls), 0);

    // Generic I/O errors from getFile/text are not malformed JSON. They must abort the scan,
    // preserve the prior snapshot, and keep all operations locked.
    await page.evaluate(() => {
      window.__permissionDirectory.sidecarHandle.failAccess = new Error('synthetic filesystem read failure');
    });
    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    await page.getByRole('status').filter({ hasText: '历史记录暂不可用' }).waitFor();
    assert.equal(await row.count(), 1, 'generic getFile I/O failure must preserve the previous snapshot');
    assert.equal(await row.getByRole('button', { name: '验证' }).isDisabled(), true);

    await page.evaluate(() => {
      window.__permissionDirectory.sidecarHandle.failAccess = null;
      window.__permissionDirectory.sidecarHandle.failText = true;
    });
    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    await page.getByRole('status').filter({ hasText: '历史记录暂不可用' }).waitFor();
    assert.equal(await row.count(), 1, 'file.text I/O failure must preserve the previous snapshot');
    assert.equal(await row.getByRole('button', { name: '验证' }).isDisabled(), true);
    assert.equal(await panel.getByRole('button', { name: '立即备份特效' }).isDisabled(), true);

    // A source-stream interruption while validating an orphan archive is an incomplete scan,
    // not proof that the archive is merely corrupt. Keep the old snapshot and lock operations.
    await page.evaluate(() => {
      window.__permissionDirectory.sidecarHandle.failText = false;
      window.__permissionDirectory.includeOrphan = true;
      window.__orphanVerifyFailure = 'stream';
    });
    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    await page.getByRole('status').filter({ hasText: '历史记录暂不可用' }).waitFor();
    assert.equal(await row.count(), 1, 'orphan stream I/O failure must preserve the last complete history snapshot');
    assert.equal(await row.getByRole('button', { name: '验证' }).isDisabled(), true);
    assert.equal(await panel.getByRole('button', { name: '立即备份特效' }).isDisabled(), true);

    // A genuine malformed archive is still classified as invalid data and does not lock an
    // otherwise complete directory scan.
    await page.evaluate(() => { window.__orphanVerifyFailure = 'format'; });
    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    await page.getByRole('status').filter({ hasText: '历史记录已刷新' }).waitFor();
    assert.equal(await row.count(), 1);
    assert.equal(await row.getByRole('button', { name: '验证' }).isDisabled(), false);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
