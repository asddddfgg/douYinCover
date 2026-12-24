import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const require = createRequire(path.join(HERE, 'dummy.js'));
const { chromium } = require('playwright');
const UI = path.join(ROOT, 'js', 'local-backup-center-ui.js');
const MODULES = [
  'js/backdrop-phase0-record-codec.js',
  'js/backdrop-phase0-chunk-builder.js',
  'js/backdrop-phase0-archive-frames.js',
  'js/backdrop-phase0-cursor-reader.js',
  'js/backdrop-phase0-archive-restore.js',
  'js/local-backup-center.js'
].map(file => path.join(ROOT, file));

async function withPage(run, { loadModules = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bd177-ui-journal-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>BD-177 UI journal</title>');
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    await page.goto(pathToFileURL(html).href);
    if (loadModules) {
      for (const file of MODULES) await page.addScriptTag({ path: file });
    }
    await run(page);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}

const HARNESS = String.raw`
(() => {
  const T_ID = '22222222-2222-4222-8222-222222222222';
  const P_ID = '11111111-1111-4111-8111-111111111111';
  const CATEGORY_TOKEN = { effects: 'effects', backdrops: 'backdrops', style_packs: 'style-packs' };
  const CATEGORY_LABEL = { effects: '特效', backdrops: '底衬', style_packs: '样式包' };
  const fileName = (category, id, time = '090000') => time + '-' + CATEGORY_TOKEN[category] + '-' + id + '.dycbak';
  const targetName = fileName('effects', T_ID);
  const protectionName = fileName('effects', P_ID, '100000');
  const makeMeta = (name, id, description, isProtection, category = 'effects') => ({
    version: 1, category, backupId: id,
    createdAt: '2026-12-17T09:00:00.000Z', description,
    fileName: name, byteLength: 8, recordCount: 1, chunkCount: 1,
    verified: true, verifiedAt: new Date().toISOString(), isProtection
  });
  class FakeFileHandle {
    constructor(dir, name) { this.kind = 'file'; this.name = name; this.dir = dir; }
    async getFile() {
      const bytes = this.dir._files.get(this.name);
      if (!bytes) throw new DOMException('not found', 'NotFoundError');
      return new File([bytes], this.name, { type: 'application/octet-stream' });
    }
    async createWritable() {
      const dir = this.dir, name = this.name, parts = [];
      return {
        async write(chunk) { parts.push(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : new Uint8Array(chunk.slice(0))); },
        async close() {
          const all = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
          let at = 0;
          for (const part of parts) { all.set(part, at); at += part.byteLength; }
          dir._files.set(name, all);
        },
        async abort() {}
      };
    }
  }
  class FakeDirectoryHandle {
    constructor() { this.kind = 'directory'; this.name = 'Synthetic backup folder'; this._files = new Map(); this._removeCalls = []; }
    async requestPermission() { return 'granted'; }
    async *entries() {
      for (const name of Array.from(this._files.keys()).sort()) {
        if (name.endsWith('.meta.json')) yield [name, new FakeFileHandle(this, name)];
      }
    }
    async getFileHandle(name, options = {}) {
      if (!this._files.has(name) && !options.create) throw new DOMException('not found', 'NotFoundError');
      if (options.create && !this._files.has(name)) this._files.set(name, new Uint8Array(0));
      return new FakeFileHandle(this, name);
    }
    async removeEntry(name) { this._removeCalls.push(name); this._files.delete(name); }
  }
  const seed = (dir, meta, bytes) => {
    dir._files.set(meta.fileName, bytes || new TextEncoder().encode('synthetic'));
    dir._files.set(meta.fileName + '.meta.json', new TextEncoder().encode(JSON.stringify(meta)));
  };
  window.__bd177 = {
    T_ID, P_ID, CATEGORY_TOKEN, CATEGORY_LABEL, fileName, targetName, protectionName,
    makeMeta, FakeDirectoryHandle, seed
  };
})();
`;

async function seedJournal(page, overrides = {}, category = 'effects') {
  return page.evaluate(({ o, categoryName }) => {
    const H = window.__bd177;
    const operationId = '11111111-1111-4111-8111-111111111111';
    const stageNames = Array.isArray(o.stageDatabaseNames) ? o.stageDatabaseNames : [];
    const journal = {
      version: 1, category: categoryName, operationId, phase: 'applying',
      targetBackupId: H.T_ID,
      targetFileName: H.fileName(categoryName, H.T_ID),
      protectionBackupId: H.P_ID,
      protectionFileName: H.fileName(categoryName, H.P_ID, '100000'),
      protectionDescription: '恢复前保护点 · ' + H.CATEGORY_LABEL[categoryName],
      stageDatabaseNames: [],
      stageOwnership: stageNames.map((name, index) => ({
        name, operationId,
        ownerToken: '22222222-2222-4222-8222-' + String(index + 1).padStart(12, '0'),
        schemaSha256: 'a'.repeat(64)
      })),
      ...(categoryName === 'effects' ? {
        fingerprintAlgorithm: 'sha256:v1',
        dataFingerprint: 'sha256:' + '0'.repeat(64),
        stageOwnership: []
      } : {}),
      startedAt: '2026-12-17T09:30:00.000Z', ...o
    };
    localStorage.setItem('douyin_local_backup_center_pending_restore_v1',
      Object.prototype.hasOwnProperty.call(o, '__raw') ? o.__raw : JSON.stringify(journal));
    return journal;
  }, { o: overrides, categoryName: category });
}

async function openPanel(page, category = 'effects') {
  const label = await page.evaluate(name => window.__bd177.CATEGORY_LABEL[name], category);
  await page.addScriptTag({ path: UI });
  await page.getByRole('button', { name: '本地备份中心' }).click();
  const panel = page.getByRole('dialog', { name: '本地备份中心' });
  await panel.getByRole('button', { name: '选择备份文件夹' }).click();
  await panel.getByText('普通' + label + '版本').waitFor();
  // Current UI is backdrops-only: the old category buttons no longer exist and
  // the history list is already scoped to the active category.
  return panel;
}

async function seedSidecars(page, category = 'effects') {
  await page.evaluate(categoryName => {
    const H = window.__bd177;
    const label = H.CATEGORY_LABEL[categoryName];
    window.__dir = new H.FakeDirectoryHandle();
    H.seed(window.__dir, H.makeMeta(H.fileName(categoryName, H.T_ID), H.T_ID, '普通' + label + '版本', false, categoryName));
    H.seed(window.__dir, H.makeMeta(H.fileName(categoryName, H.P_ID, '100000'), H.P_ID, '恢复前保护点 · ' + label, true, categoryName));
    window.showDirectoryPicker = async () => window.__dir;
    window.__confirmMessages = [];
    window.__confirmResult = false;
    window.confirm = message => { window.__confirmMessages.push(message); return window.__confirmResult; };
    window.LocalBackupCenterEffectsRestore = { async restoreEffectsFrom(file, options) { window.__restoreCalls = (window.__restoreCalls || 0) + 1; window.__restoreOptions = options; } };
    window.LocalBackupCenterBackdropsRestore = { async restoreBackdropsFrom(file, options) { window.__restoreCalls = (window.__restoreCalls || 0) + 1; window.__restoreOptions = options; } };
    window.LocalBackupCenterStylePacksRestore = { async restoreStylePacksFrom(file, options) { window.__restoreCalls = (window.__restoreCalls || 0) + 1; window.__restoreOptions = options; } };
  }, category);
}

test('BD-177 UI: effects journal is recognized as 特效 and gates backup/delete/normal restore, allowing only its matching protection point', { timeout: 60000 }, async () => {
  await withPage(async page => {
    await page.addScriptTag({ content: HARNESS });
    await seedSidecars(page);
    await seedJournal(page);
    const panel = await openPanel(page);
    const banner = await panel.locator('div').filter({ hasText: /检测到上次/ }).last().innerText();
    assert.match(banner, /检测到上次特效恢复未正常结束/);
    assert.equal(/样式包|底衬/.test(banner), false, 'effects journal must not be displayed as another category');
    const targetRow = panel.locator('div[data-file-name="' + (await page.evaluate(() => window.__bd177.targetName)) + '"]');
    const protectionRow = panel.locator('div[data-file-name="' + (await page.evaluate(() => window.__bd177.protectionName)) + '"]');
    assert.equal(await targetRow.getByRole('button', { name: '恢复', exact: true }).isDisabled(), true);
    assert.equal(await targetRow.getByRole('button', { name: '删除备份' }).isDisabled(), true);
    assert.equal(await protectionRow.getByRole('button', { name: '恢复保护点' }).isDisabled(), false);
    assert.equal(await panel.getByRole('button', { name: '立即备份特效' }).isDisabled(), true);
    await protectionRow.getByRole('button', { name: '恢复保护点' }).click();
    const result = await page.evaluate(() => ({ messages: window.__confirmMessages, calls: window.__restoreCalls || 0 }));
    assert.match(result.messages[0], /检测到上次特效恢复中断/);
    assert.match(result.messages[0], /只影响特效/);
    assert.equal(result.calls, 0);
  });
});

test('BD-177 UI: mismatched protection identity, unknown category and corrupted journal fail closed', { timeout: 90000 }, async () => {
  await withPage(async page => {
    await page.addScriptTag({ content: HARNESS });
    await seedSidecars(page);
    await seedJournal(page, { protectionBackupId: '33333333-3333-4333-8333-333333333333' });
    await openPanel(page);
    assert.equal(await page.getByRole('button', { name: '恢复保护点' }).count(), 0, 'mismatched protection ID cannot be recovered');
    assert.equal(await page.getByRole('button', { name: '恢复', exact: true }).isDisabled(), true);
  });
  await withPage(async page => {
    await page.addScriptTag({ content: HARNESS });
    await seedSidecars(page);
    await seedJournal(page, { protectionFileName: '20261217-100000-effects-44444444-4444-4444-8444-444444444444.dycbak' });
    await openPanel(page);
    assert.equal(await page.getByRole('button', { name: '恢复保护点' }).count(), 0, 'mismatched protection filename cannot be recovered');
  });
  await withPage(async page => {
    await page.addScriptTag({ content: HARNESS });
    await seedSidecars(page);
    await seedJournal(page, { category: 'style_packs' });
    const panel = await openPanel(page);
    const banner = await panel.locator('div').filter({ hasText: /检测到上次/ }).last().innerText();
    assert.match(banner, /样式包/, 'other categories keep their original label');
    assert.equal(await panel.getByRole('button', { name: '立即备份特效' }).isDisabled(), true);
    assert.equal(await page.getByRole('button', { name: '恢复保护点' }).count(), 0);
  });
  await withPage(async page => {
    await page.addScriptTag({ content: HARNESS });
    await seedSidecars(page);
    await seedJournal(page, { __raw: '{not-json' });
    const panel = await openPanel(page);
    assert.match(await panel.innerText(), /发现无法读取的恢复操作记录/);
    assert.equal(await panel.getByRole('button', { name: '立即备份特效' }).isDisabled(), true);
    assert.equal(await page.getByRole('button', { name: '恢复', exact: true }).isDisabled(), true);
  });
  await withPage(async page => {
    await page.addScriptTag({ content: HARNESS });
    await seedSidecars(page);
    await seedJournal(page, { category: 'unknown-category' });
    const panel = await openPanel(page);
    assert.match(await panel.innerText(), /发现格式异常的恢复操作记录/);
    assert.equal(await panel.getByRole('button', { name: '立即备份特效' }).isDisabled(), true);
  });
});

test('BD-177 UI: effects protection callback returns a real readable File that passes archive verification', { timeout: 90000 }, async () => {
  await withPage(async page => {
    await page.addScriptTag({ content: HARNESS });
    await page.evaluate(async () => {
      const H = window.__bd177;
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_effects_db', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('effects', { keyPath: 'id' });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('effects', 'readwrite');
        tx.objectStore('effects').put({ id: 'e1', name: '当前特效', template: 'color:red;' });
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
      });
      db.close();
      localStorage.setItem('douyin_custom_effects_v3', JSON.stringify(['current']));
      window.__dir = new H.FakeDirectoryHandle();
      const parts = [];
      const sink = { async write(bytes) { parts.push(bytes.slice()); }, async close() {}, async abort() {} };
      const written = await LocalBackupCenterCore.exportEffectsTo(sink, { storage: localStorage, description: '普通特效版本' });
      const total = parts.reduce((n, p) => n + p.byteLength, 0);
      const bytes = new Uint8Array(total);
      let at = 0;
      for (const part of parts) { bytes.set(part, at); at += part.byteLength; }
      H.seed(window.__dir, H.makeMeta(H.targetName, H.T_ID, '普通特效版本', false), bytes);
      window.showDirectoryPicker = async () => window.__dir;
      window.__confirmMessages = [];
      window.confirm = message => { window.__confirmMessages.push(message); return true; };
      window.LocalBackupCenterEffectsRestore = {
        async restoreEffectsFrom(file, options) {
          window.__restoreOptions = {
            isJournalRecovery: options.isJournalRecovery,
            expectedFileName: options.expectedFileName,
            expectedBackupId: options.expectedBackupId
          };
          const protection = await options.createProtection({ description: '恢复前保护点 · 特效' });
          const verified = await BackdropPhase0ArchiveRestore.verify(protection.file);
          window.__protectionResult = {
            isFile: protection.file instanceof File,
            size: protection.file && protection.file.size,
            fileName: protection.fileName,
            isProtection: protection.isProtection,
            backupIdMatches: verified.header.categoryBackup.backupId === protection.backupId,
            category: verified.header.categoryBackup.category,
            headerProtection: verified.header.categoryBackup.isProtection,
            valid: verified.valid
          };
          return { restored: true, category: 'effects', protection, restoredEffectCount: 1, retainedHiddenEffectCount: 0 };
        }
      };
    }, null);
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: '恢复', exact: true }).first().click();
    await page.waitForFunction(() => {
      const status = document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]');
      return Boolean(window.__protectionResult) && Boolean(status && /特效恢复成功/.test(status.textContent));
    });
    const state = await page.evaluate(() => ({
      protection: window.__protectionResult,
      options: window.__restoreOptions,
      status: document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]').textContent,
      journal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1')
    }));
    assert.deepEqual(state.options, { isJournalRecovery: false, expectedFileName: await page.evaluate(() => window.__bd177.targetName), expectedBackupId: await page.evaluate(() => window.__bd177.T_ID) });
    assert.equal(state.protection.isFile, true);
    assert.ok(state.protection.size > 0);
    assert.equal(state.protection.isProtection, true);
    assert.equal(state.protection.headerProtection, true);
    assert.equal(state.protection.backupIdMatches, true);
    assert.equal(state.protection.category, 'effects');
    assert.equal(state.protection.valid, true);
    assert.match(state.status, /特效恢复成功/);
    assert.equal(state.status.includes('文件：' + state.protection.fileName), true);
    assert.equal(state.journal, null);
  }, { loadModules: true });
});

test('BD-177 UI: journal recovery of effects refreshes banner, uses protection identity and reports diagnostics', { timeout: 90000 }, async () => {
  await withPage(async page => {
    await page.addScriptTag({ content: HARNESS });
    await seedSidecars(page);
    await seedJournal(page);
    await page.evaluate(() => {
      window.__confirmResult = true;
      window.__warnings = [];
      const originalWarn = console.warn;
      console.warn = (...args) => { window.__warnings.push(args); originalWarn.apply(console, args); };
      window.LocalBackupCenterEffectsRestore = {
        async restoreEffectsFrom(file, options) {
          window.__recoveryOptions = { isJournalRecovery: options.isJournalRecovery, expectedFileName: options.expectedFileName };
          localStorage.removeItem('douyin_local_backup_center_pending_restore_v1');
          return {
            restored: true, recovery: true, category: 'effects',
            protection: { fileName: window.__bd177.protectionName },
            cleanupWarnings: ['synthetic stage warning'],
            uiWarning: 'synthetic ui warning',
            journalWarning: 'synthetic journal warning'
          };
        }
      };
    });
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: '恢复保护点' }).click();
    await page.waitForFunction(() => document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]').textContent.includes('上次中断的特效恢复已安全回到保护版本'));
    const state = await page.evaluate(() => ({
      options: window.__recoveryOptions,
      status: document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]').textContent,
      banner: document.querySelector('[role="dialog"][aria-label="本地备份中心"] div[style*="display: block"]') ? document.querySelector('[role="dialog"][aria-label="本地备份中心"]').innerText : '',
      journal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1'),
      warnings: window.__warnings
    }));
    assert.deepEqual(state.options, { isJournalRecovery: true, expectedFileName: await page.evaluate(() => window.__bd177.protectionName) });
    assert.match(state.status, /上次中断的特效恢复已安全回到保护版本/);
    assert.equal(/样式包/.test(state.status), false);
    assert.equal(state.journal, null);
    assert.equal(/检测到上次特效恢复未正常结束/.test(state.banner), false);
    assert.equal(await panel.getByRole('button', { name: '立即备份特效' }).isDisabled(), false);
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).first().isDisabled(), false);
    assert.ok(state.warnings.some(args => args[0] && String(args[0]).includes('恢复完成后的诊断信息')));
  });
});

test('BD-177 UI: pending cleanup is not displayed as a fully completed restore', { timeout: 90000 }, async () => {
  await withPage(async page => {
    await page.addScriptTag({ content: HARNESS });
    await seedSidecars(page);
    await seedJournal(page);
    await page.evaluate(() => {
      window.__confirmResult = true;
      window.LocalBackupCenterEffectsRestore = {
        async restoreEffectsFrom() {
          return {
            restored: true, recovery: true, category: 'effects', completed: false,
            pendingCleanup: true, operationId: 'bd177-ui-test-op',
            protection: { fileName: window.__bd177.protectionName },
            cleanupWarnings: ['synthetic stage warning']
          };
        },
        async finishPendingCleanup(options) {
          window.__finishOptions = { expectedOperationId: options.expectedOperationId };
          return { restored: true, completed: false, pendingCleanup: true, cleanupWarnings: ['synthetic stage warning'] };
        }
      };
    });
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: '恢复保护点' }).click();
    await page.waitForFunction(() => document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]').textContent.includes('临时数据尚未清理完成'));
    const state = await page.evaluate(() => ({
      status: document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]').textContent,
      finishOptions: window.__finishOptions
    }));
    assert.match(state.status, /临时数据尚未清理完成/);
    assert.doesNotMatch(state.status, /已安全回到保护版本/);
    assert.match(state.status, /不会重复修改已恢复的数据/);
    assert.deepEqual(state.finishOptions, { expectedOperationId: 'bd177-ui-test-op' });
  });
});

test('BD-178 UI: non-effects pending cleanup stays with its category module and is not reported as complete', { timeout: 90000 }, async () => {
  await withPage(async page => {
    await page.addScriptTag({ content: HARNESS });
    await seedSidecars(page, 'backdrops');
    await seedJournal(page, {}, 'backdrops');
    await page.evaluate(() => {
      window.__confirmResult = true;
      window.__effectsCleanupCalls = 0;
      window.LocalBackupCenterEffectsRestore = {
        async finishPendingCleanup() {
          window.__effectsCleanupCalls++;
          throw new Error('effects cleanup must not handle backdrops');
        }
      };
      window.LocalBackupCenterBackdropsRestore = {
        async restoreBackdropsFrom() {
          return {
            restored: true, category: 'backdrops',
            pendingCleanup: true, operationId: 'bd178-backdrops-cleanup',
            protection: { fileName: window.__bd177.protectionName }
          };
        }
      };
    });
    const panel = await openPanel(page, 'backdrops');
    await panel.getByRole('button', { name: '恢复保护点' }).click();
    await page.waitForFunction(() =>
      document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]').textContent.includes('底衬数据已恢复，但临时隔离库尚未清理完成'));
    const state = await page.evaluate(() => ({
      status: document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]').textContent,
      effectsCleanupCalls: window.__effectsCleanupCalls
    }));
    assert.match(state.status, /保护记录已保留/);
    assert.doesNotMatch(state.status, /底衬恢复成功/);
    assert.equal(state.effectsCleanupCalls, 0, 'effects follow-up must never be called for backdrops');
  });
});

test('BD-177 UI: pendingFinalize is not displayed as a fully completed restore', { timeout: 90000 }, async () => {
  await withPage(async page => {
    await page.addScriptTag({ content: HARNESS });
    await seedSidecars(page);
    await seedJournal(page);
    await page.evaluate(() => {
      window.__confirmResult = true;
      window.LocalBackupCenterEffectsRestore = {
        async restoreEffectsFrom() {
          return {
            restored: true, recovery: true, category: 'effects', completed: false,
            pendingFinalize: true, operationId: 'bd177-ui-finalize-op',
            protection: { fileName: window.__bd177.protectionName },
            journalWarning: 'synthetic terminal write failure'
          };
        },
        async finishPendingCleanup(options) {
          window.__finishOptions = { expectedOperationId: options.expectedOperationId };
          return { restored: true, completed: false, pendingFinalize: true, journalWarning: 'synthetic terminal write failure' };
        }
      };
    });
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: '恢复保护点' }).click();
    await page.waitForFunction(() => document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]').textContent.includes('临时数据尚未清理完成'));
    const state = await page.evaluate(() => ({
      status: document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]').textContent,
      finishOptions: window.__finishOptions
    }));
    assert.match(state.status, /临时数据尚未清理完成/);
    assert.doesNotMatch(state.status, /已安全回到保护版本/);
    assert.match(state.status, /不会重复修改已恢复的数据/);
    assert.deepEqual(state.finishOptions, { expectedOperationId: 'bd177-ui-finalize-op' });
  });
});

test('BD-177 UI: effects journal shape validation is strict for required protection identity', { timeout: 90000 }, async () => {
  await withPage(async page => {
    await page.addScriptTag({ content: HARNESS });
    await seedSidecars(page);
    await seedJournal(page);
    const panel = await openPanel(page);
    const banner = await panel.locator('div').filter({ hasText: /检测到上次/ }).last().innerText();
    assert.match(banner, /检测到上次特效恢复未正常结束/);
    assert.equal(await panel.getByRole('button', { name: '立即备份特效' }).isDisabled(), true);
  });
  for (const bad of [{ operationId: '' }, { protectionFileName: '' }, { startedAt: undefined }]) {
    await withPage(async page => {
      await page.addScriptTag({ content: HARNESS });
      await seedSidecars(page);
      await seedJournal(page, bad);
      const panel = await openPanel(page);
      assert.match(await panel.innerText(), /发现格式异常的恢复操作记录/);
      assert.equal(await panel.getByRole('button', { name: '立即备份特效' }).isDisabled(), true);
      assert.equal(await page.getByRole('button', { name: '恢复保护点' }).count(), 0);
    });
  }
});

test('BD-177 UI: backdrops journal shape validation preserves original semantics', { timeout: 90000 }, async () => {
  await withPage(async page => {
    await page.addScriptTag({ content: HARNESS });
    await seedSidecars(page, 'backdrops');
    await seedJournal(page, {}, 'backdrops');
    const panel = await openPanel(page, 'backdrops');
    const banner = await panel.locator('div').filter({ hasText: /检测到上次/ }).last().innerText();
    assert.match(banner, /检测到上次底衬恢复未正常结束/);
    assert.equal(await panel.getByRole('button', { name: '立即备份底衬' }).isDisabled(), true);
    const protectionName = await page.evaluate(() => window.__bd177.fileName('backdrops', window.__bd177.P_ID, '100000'));
    assert.equal(await panel.locator('div[data-file-name="' + protectionName + '"]').getByRole('button', { name: '恢复保护点' }).isDisabled(), false);
  });
  await withPage(async page => {
    await page.addScriptTag({ content: HARNESS });
    await seedSidecars(page, 'backdrops');
    await seedJournal(page, { stageDatabaseNames: 'not-an-array' }, 'backdrops');
    const panel = await openPanel(page, 'backdrops');
    assert.match(await panel.innerText(), /发现格式异常的恢复操作记录/);
    assert.equal(await panel.getByRole('button', { name: '立即备份底衬' }).isDisabled(), true);
  });
  await withPage(async page => {
    await page.addScriptTag({ content: HARNESS });
    await seedSidecars(page, 'backdrops');
    await seedJournal(page, { protectionBackupId: '', protectionFileName: '' }, 'backdrops');
    const panel = await openPanel(page, 'backdrops');
    const banner = await panel.locator('div').filter({ hasText: /检测到上次/ }).last().innerText();
    assert.match(banner, /检测到上次底衬恢复未正常结束/);
    assert.doesNotMatch(await panel.innerText(), /发现格式异常的恢复操作记录/);
    assert.equal(await panel.getByRole('button', { name: '立即备份底衬' }).isDisabled(), true);
  });
});

test('BD-177 UI: style_packs journal shape validation preserves original semantics', { timeout: 90000 }, async () => {
  await withPage(async page => {
    await page.addScriptTag({ content: HARNESS });
    await seedSidecars(page, 'style_packs');
    await seedJournal(page, {}, 'style_packs');
    const panel = await openPanel(page, 'style_packs');
    const banner = await panel.locator('div').filter({ hasText: /检测到上次/ }).last().innerText();
    assert.match(banner, /检测到上次样式包恢复未正常结束/);
    assert.equal(await panel.getByRole('button', { name: '立即备份特效' }).isDisabled(), true);
    const protectionName = await page.evaluate(() => window.__bd177.fileName('style_packs', window.__bd177.P_ID, '100000'));
    assert.equal(await panel.locator('div[data-file-name="' + protectionName + '"]').getByRole('button', { name: '恢复保护点' }).isDisabled(), false);
  });
  await withPage(async page => {
    await page.addScriptTag({ content: HARNESS });
    await seedSidecars(page, 'style_packs');
    await seedJournal(page, { phase: 'finished' }, 'style_packs');
    const panel = await openPanel(page, 'style_packs');
    assert.match(await panel.innerText(), /发现格式异常的恢复操作记录/);
    assert.equal(await panel.getByRole('button', { name: '立即备份特效' }).isDisabled(), true);
  });
  await withPage(async page => {
    await page.addScriptTag({ content: HARNESS });
    await seedSidecars(page, 'style_packs');
    await seedJournal(page, { protectionBackupId: '', protectionFileName: '' }, 'style_packs');
    const panel = await openPanel(page, 'style_packs');
    const banner = await panel.locator('div').filter({ hasText: /检测到上次/ }).last().innerText();
    assert.match(banner, /检测到上次样式包恢复未正常结束/);
    assert.doesNotMatch(await panel.innerText(), /发现格式异常的恢复操作记录/);
    assert.equal(await panel.getByRole('button', { name: '立即备份特效' }).isDisabled(), true);
  });
});

test('BD-177 UI: malformed terminal effects journal is not silently cleared', { timeout: 90000 }, async () => {
  for (const phase of ['completed', 'rolled-back']) {
    await withPage(async page => {
      await page.addScriptTag({ content: HARNESS });
      await seedSidecars(page);
      const raw = await page.evaluate(inputPhase => {
        const H = window.__bd177;
        const value = JSON.stringify({
          version: 1,
          category: 'effects',
          phase: inputPhase,
          protectionBackupId: H.P_ID,
          protectionFileName: H.fileName('effects', H.P_ID, '100000'),
          stageDatabaseNames: [],
          startedAt: '2026-12-17T09:30:00.000Z'
        });
        localStorage.setItem('douyin_local_backup_center_pending_restore_v1', value);
        return value;
      }, phase);
      const panel = await openPanel(page);
      assert.match(await panel.innerText(), /发现格式异常的恢复操作记录/);
      assert.equal(await page.evaluate(() => localStorage.getItem('douyin_local_backup_center_pending_restore_v1')), raw);
      assert.equal(await panel.getByRole('button', { name: '立即备份特效' }).isDisabled(), true);
    });
  }
});




test('BD-177 UI: legacy rolled-back journal with remaining owned stages stays visible as cleanup-only', { timeout: 60000 }, async () => {
  await withPage(async page => {
    await page.addScriptTag({ content: HARNESS });
    await seedSidecars(page);
    const raw = await page.evaluate(() => {
      const H = window.__bd177;
      const stageName = '__phase0_restore__effects__00000000-0000-4000-8000-000000000001';
      const journal = {
        version: 1,
        category: 'effects',
        phase: 'rolled-back',
        operationId: '11111111-1111-4111-8111-111111111111',
        targetBackupId: H.T_ID,
        targetFileName: H.fileName('effects', H.T_ID, '100000'),
        protectionBackupId: H.P_ID,
        protectionFileName: H.fileName('effects', H.P_ID, '100000'),
        protectionDescription: '恢复前保护点 · 特效',
        startedAt: '2026-12-18T09:30:00.000Z',
        fingerprintAlgorithm: 'sha256:v1',
        dataFingerprint: 'sha256:' + '0'.repeat(64),
        stageDatabaseNames: [stageName],
        stageOwnership: [{
          name: stageName,
          sourceName: 'douyin_effects_db',
          storeName: 'effects',
          fingerprint: 'sha256:' + '1'.repeat(64)
        }]
      };
      const value = JSON.stringify(journal);
      localStorage.setItem('douyin_local_backup_center_pending_restore_v1', value);
      return value;
    });
    const panel = await openPanel(page);
    assert.match(await panel.innerText(), /恢复已回滚，实时数据已回到保护点，仅剩临时隔离库清理/);
    assert.equal(
      await page.evaluate(() => localStorage.getItem('douyin_local_backup_center_pending_restore_v1')),
      raw,
      'UI must not silently clear or rewrite a legacy terminal journal'
    );
    assert.equal(await panel.getByRole('button', { name: '立即备份特效' }).isDisabled(), true);
  });
});

test('BD-177 UI: legacy FNV and unknown effects fingerprint algorithms are treated as malformed journals', { timeout: 60000 }, async () => {
  for (const overrides of [
    { dataFingerprint: 'fnv64:0123456789abcdef' },
    { fingerprintAlgorithm: 'sha512:v1' },
    { dataFingerprintVersion: 3 },
    { restoreCompleted: 'true' },
    { rollbackCompleted: 'true' },
    { restoreNotApplied: 'true' },
    { restoreCompleted: true, rollbackCompleted: true },
    { rollbackCompleted: true, restoreNotApplied: true }
  ]) {
    await withPage(async page => {
      await page.addScriptTag({ content: HARNESS });
      await seedSidecars(page);
      await seedJournal(page, overrides);
      const panel = await openPanel(page);
      assert.match(await panel.innerText(), /发现格式异常的恢复操作记录/);
      assert.equal(await panel.getByRole('button', { name: '立即备份特效' }).isDisabled(), true);
      assert.equal(await page.getByRole('button', { name: '恢复', exact: true }).isDisabled(), true);
    });
  }
});

test('BD-178 UI: finalized non-effects journal with remaining stages survives real UI mount and enters restore module as cleanup-only', { timeout: 60000 }, async () => {
  await withPage(async page => {
    await page.addScriptTag({ content: HARNESS });
    await seedSidecars(page, 'style_packs');
    const stagedName = '__phase0_restore__styles__00000000-0000-4000-8000-00000000000a';
    await seedJournal(page, {
      phase: 'completed',
      dataFinalized: true,
      finalOutcome: 'completed',
      restoreCompleted: true,
      rollbackCompleted: false,
      restoreNotApplied: false,
      finalizedAt: '2026-12-19T03:00:00.000Z',
      stageDatabaseNames: [stagedName]
    }, 'style_packs');
    const raw = await page.evaluate(() => localStorage.getItem('douyin_local_backup_center_pending_restore_v1'));
    const panel = await openPanel(page, 'style_packs');
    const text = await panel.innerText();
    assert.match(text, /恢复的数据部分已完成，仅剩临时隔离库清理/);
    assert.doesNotMatch(text, /检测到上次样式包恢复未正常结束/);
    assert.equal(await page.evaluate(() => localStorage.getItem('douyin_local_backup_center_pending_restore_v1')), raw,
      'UI must not delete a finalized journal with remaining staged databases');

    await page.evaluate(() => { window.__confirmMessages = []; window.__confirmResult = true; });
    await panel.getByRole('button', { name: '恢复保护点' }).click();
    const result = await page.evaluate(() => ({ options: window.__restoreOptions, messages: window.__confirmMessages, calls: window.__restoreCalls || 0 }));
    assert.equal(result.calls, 1);
    assert.equal(result.options.isJournalRecovery, true, 'cleanup continuation must enter the restore module in journal-recovery mode');
    assert.match(result.messages[0], /仅剩临时隔离库清理/);
    assert.doesNotMatch(result.messages[0], /恢复到操作前的保护版本/);
  });
});

test('BD-178 UI: ordinary completed journal is removed but malformed finalized journal is blocked', { timeout: 60000 }, async () => {
  await withPage(async page => {
    await page.addScriptTag({ content: HARNESS });
    await seedSidecars(page, 'style_packs');
    await seedJournal(page, { phase: 'completed', stageDatabaseNames: [] }, 'style_packs');
    await openPanel(page, 'style_packs');
    assert.equal(await page.evaluate(() => localStorage.getItem('douyin_local_backup_center_pending_restore_v1')), null,
      'ordinary completed journal with no stages stays removable');
  });
  await withPage(async page => {
    await page.addScriptTag({ content: HARNESS });
    await seedSidecars(page, 'style_packs');
    const stagedName = '__phase0_restore__styles__00000000-0000-4000-8000-00000000000b';
    await seedJournal(page, {
      phase: 'completed',
      dataFinalized: true,
      finalOutcome: 'completed',
      restoreCompleted: false,
      rollbackCompleted: false,
      restoreNotApplied: false,
      finalizedAt: '2026-12-19T03:00:00.000Z',
      stageDatabaseNames: [stagedName]
    }, 'style_packs');
    const raw = await page.evaluate(() => localStorage.getItem('douyin_local_backup_center_pending_restore_v1'));
    const panel = await openPanel(page, 'style_packs');
    assert.match(await panel.innerText(), /发现格式异常的完成终态恢复记录/);
    assert.equal(await page.evaluate(() => localStorage.getItem('douyin_local_backup_center_pending_restore_v1')), raw,
      'malformed finalized journal must not be deleted or granted cleanup permission');
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).isDisabled(), true);
  });
});

test('BD-178 UI: legacy completed journal without ownership proofs is blocked and preserved', { timeout: 60000 }, async () => {
  await withPage(async page => {
    await page.addScriptTag({ content: HARNESS });
    await seedSidecars(page, 'style_packs');
    const stagedName = '__phase0_restore__styles__00000000-0000-4000-8000-00000000000c';
    await seedJournal(page, {
      phase: 'completed',
      stageDatabaseNames: [stagedName],
      stageOwnership: undefined
    }, 'style_packs');
    const raw = await page.evaluate(() => localStorage.getItem('douyin_local_backup_center_pending_restore_v1'));
    const panel = await openPanel(page, 'style_packs');
    assert.match(await panel.innerText(), /发现格式异常的恢复操作记录/);
    assert.equal(await page.evaluate(() => localStorage.getItem('douyin_local_backup_center_pending_restore_v1')), raw,
      'legacy journal without proofs must remain untouched');
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).isDisabled(), true);
  });
});

test('BD-178 UI: finalized journal with no staged databases is finalized on reload without replaying data', { timeout: 60000 }, async () => {
  await withPage(async page => {
    await page.addScriptTag({ content: HARNESS });
    await seedSidecars(page, 'style_packs');
    await seedJournal(page, {
      phase: 'completed',
      dataFinalized: true,
      finalOutcome: 'completed',
      restoreCompleted: true,
      rollbackCompleted: false,
      restoreNotApplied: false,
      finalizedAt: '2026-12-19T03:00:00.000Z',
      stageDatabaseNames: []
    }, 'style_packs');
    await page.evaluate(() => {
      window.__restoreCalls = 0;
      window.confirm = () => true;
    });
    const panel = await openPanel(page, 'style_packs');
    assert.equal(await page.evaluate(() => localStorage.getItem('douyin_local_backup_center_pending_restore_v1')), null,
      'empty finalized journal must be safely removed after reload');
    assert.doesNotMatch(await panel.innerText(), /仅剩临时隔离库清理/);
    assert.equal(await page.evaluate(() => window.__restoreCalls || 0), 0,
      'final journal removal must not invoke any restore entry');
  });
});


test('BD-178 UI: finalized journals with invalid, non-string, or mixed stage names are blocked and preserved', { timeout: 60000 }, async () => {
  const valid = '__phase0_restore__styles__00000000-0000-4000-8000-00000000000d';
  const cases = [['invalid-string', ['not-a-managed-stage']], ['non-string', [7]], ['null-entry', [null]], ['mixed-valid-invalid', [valid, 'not-a-managed-stage']]];
  for (const [label, names] of cases) {
    await withPage(async page => {
      await page.addScriptTag({ content: HARNESS });
      await seedSidecars(page, 'style_packs');
      await seedJournal(page, {
        phase: 'completed', dataFinalized: true, finalOutcome: 'completed',
        restoreCompleted: true, rollbackCompleted: false, restoreNotApplied: false,
        finalizedAt: '2026-12-19T03:00:00.000Z', stageDatabaseNames: names
      }, 'style_packs');
      const raw = await page.evaluate(() => localStorage.getItem('douyin_local_backup_center_pending_restore_v1'));
      const panel = await openPanel(page, 'style_packs');
      assert.match(await panel.innerText(), /发现格式异常的完成终态恢复记录/, label);
      assert.equal(await page.evaluate(() => localStorage.getItem('douyin_local_backup_center_pending_restore_v1')), raw, label);
      assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).isDisabled(), true, label);
    });
  }
});
