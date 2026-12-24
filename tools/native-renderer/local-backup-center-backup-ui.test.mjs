import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

// UI-04: proactive backup creation flow (category -> folder -> optional note -> 立即备份).
// All data is synthetic: in-memory directory handles, sentinel IndexedDB/localStorage rows,
// and stub archive writers. No real user data or project folder is touched.

const UI_SCRIPT = path.resolve(process.cwd(), '../../js/local-backup-center-ui.js');

async function withBackupPage(fn) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-ui04-'));
  const html = path.join(root, 'fixture.html');
  await writeFile(html, '<!doctype html><meta charset="utf-8"><title>UI-04 backup</title>');
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(pathToFileURL(html).href);
    await page.evaluate(() => {
      const enc = new TextEncoder();
      class FakeWritable {
        constructor(dir, name) { this.dir = dir; this.name = name; this.chunks = []; this.closed = false; }
        async write(chunk) {
          if (this.closed) throw new Error('writable already closed');
          this.chunks.push(typeof chunk === 'string' ? enc.encode(chunk) : new Uint8Array(chunk));
        }
        async close() {
          this.closed = true;
          const total = this.chunks.reduce((sum, part) => sum + part.byteLength, 0);
          const bytes = new Uint8Array(total);
          let at = 0;
          for (const part of this.chunks) { bytes.set(part, at); at += part.byteLength; }
          this.dir.files.set(this.name, bytes);
          this.dir.closedWrites.push(this.name);
        }
        async abort() { this.closed = true; this.chunks = []; }
      }
      class FakeFileHandle {
        constructor(dir, name) { this.kind = 'file'; this.dir = dir; this.name = name; }
        async getFile() {
          const bytes = this.dir.files.get(this.name);
          if (bytes === undefined) throw new DOMException('file not found', 'NotFoundError');
          return new File([bytes], this.name, { type: 'application/octet-stream' });
        }
        async createWritable() { return new FakeWritable(this.dir, this.name); }
      }
      class FakeDirectoryHandle {
        constructor(name) {
          this.kind = 'directory';
          this.name = name;
          this.files = new Map();
          this.closedWrites = [];
          this.removeCalls = [];
          this.entriesCalls = 0;
          this._permission = 'granted';
        }
        async requestPermission() { return this._permission; }
        async *entries() {
          this.entriesCalls++;
          if (window.__failNextEntries) {
            window.__failNextEntries = false;
            throw new Error('synthetic directory scan failure');
          }
          for (const name of Array.from(this.files.keys())) yield [name, new FakeFileHandle(this, name)];
        }
        async getFileHandle(name, opts = {}) {
          if (!this.files.has(name)) {
            if (opts && opts.create) this.files.set(name, new Uint8Array(0));
            else throw new DOMException('file not found: ' + name, 'NotFoundError');
          }
          return new FakeFileHandle(this, name);
        }
        async removeEntry(name) {
          this.removeCalls.push(name);
          if (!this.files.delete(name)) throw new DOMException('file not found', 'NotFoundError');
        }
      }

      window.__dir = new FakeDirectoryHandle('UI04合成备份文件夹');
      window.__deniedDir = new FakeDirectoryHandle('UI04拒绝授权文件夹');
      window.__deniedDir._permission = 'denied';
      window.__nextPickerDir = null;
      window.showDirectoryPicker = async () => {
        const next = window.__nextPickerDir || window.__dir;
        window.__nextPickerDir = null;
        return next;
      };

      // Stub archive writers + verifier so the UI's own create*Backup/sidecar/history code runs unchanged.
      window.__exportCalls = [];
      window.__backupGate = null;
      window.__exportBehavior = null;
      window.__verifyBehavior = null;
      window.__backupCounter = 0;
      const makeArchive = async (category, writable, opts) => {
        const call = {
          category,
          description: opts.description,
          isProtection: Boolean(opts.isProtection),
          storageIsLocalStorage: opts.storage === localStorage
        };
        window.__exportCalls.push(call);
        if (window.__backupGate) await window.__backupGate;
        if (window.__exportBehavior === 'throw') throw new Error('合成写入失败：磁盘已满');
        window.__backupCounter++;
        const suffix = String(window.__backupCounter).padStart(12, '0');
        const backupId = '00000000-0000-4000-8000-' + suffix;
        const createdAt = '2026-12-17T12:00:0' + window.__backupCounter + '.000Z';
        const description = String(opts.description || '').trim().slice(0, 500);
        await writable.write(JSON.stringify({ category, backupId, createdAt, description, isProtection: Boolean(opts.isProtection) }));
        await writable.close();
        return { category, written: true, backupId, createdAt, description };
      };
      window.LocalBackupCenterCore = {
        exportEffectsTo: (writable, opts) => makeArchive('effects', writable, opts),
        exportBackdropsTo: (writable, opts) => makeArchive('backdrops', writable, opts),
        exportStylePacksTo: (writable, opts) => makeArchive('style_packs', writable, opts)
      };
      window.BackdropPhase0ArchiveRestore = {
        async verify(file) {
          if (window.__verifyBehavior === 'invalid') return { valid: false, headerIntegrity: 'none', header: {} };
          const header = JSON.parse(await file.text());
          return {
            valid: true,
            headerIntegrity: 'sha256',
            header: {
              formatVersion: 3,
              categoryBackup: {
                category: header.category,
                backupId: header.backupId,
                description: header.description,
                isProtection: header.isProtection
              }
            },
            recordCount: 1,
            chunkCount: 1
          };
        }
      };

      // Phase 0 entries/globals must survive UI-01 entry convergence and UI-04 untouched.
      window.BackdropPhase0Quarantine = { sentinel: 'phase0-quarantine-global' };
      const auditLauncher = document.createElement('button');
      auditLauncher.type = 'button';
      auditLauncher.textContent = '底衬安全备份';
      const auditPanel = document.createElement('div');
      auditPanel.setAttribute('role', 'dialog');
      auditPanel.setAttribute('aria-label', '底衬阶段0安全盘点与备份');
      const quarantineLauncher = document.createElement('button');
      quarantineLauncher.type = 'button';
      quarantineLauncher.id = 'backdrop-phase0-quarantine-launcher';
      quarantineLauncher.textContent = '隔离数据库管理';
      document.body.append(auditLauncher, auditPanel, quarantineLauncher);

      // Sentinel storage for other categories / project data.
      localStorage.setItem('douyin_ui04_sentinel', 'KEEP_SENTINEL');
      const openDb = (name) => new Promise((resolve, reject) => {
        const request = indexedDB.open(name, 1);
        request.onupgradeneeded = () => request.result.createObjectStore('sentinel', { keyPath: 'id' });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      window.__sentinelDbs = ['douyin_effects_db', 'douyin_backdrops_db', 'douyin_style_packs_db', 'douyin_assets_db', 'douyin_projects_db'];
      window.__sentinelReady = Promise.all(window.__sentinelDbs.map(async name => {
        const db = await openDb(name);
        await new Promise((resolve, reject) => {
          const tx = db.transaction('sentinel', 'readwrite');
          tx.objectStore('sentinel').put({ id: 's1', value: 'KEEP:' + name });
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      }));
    });
    await page.evaluate(() => window.__sentinelReady);
    await page.addScriptTag({ path: UI_SCRIPT });
    await fn(page);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function openPanel(page) {
  await page.getByRole('button', { name: '本地备份中心' }).click();
  const panel = page.getByRole('dialog', { name: '本地备份中心' });
  await panel.waitFor();
  return panel;
}

async function waitForStatus(page, pattern) {
  await page.waitForFunction(text => {
    const node = document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]');
    return Boolean(node) && new RegExp(text).test(node.textContent);
  }, pattern, { timeout: 10000 });
  return await page.getByRole('dialog', { name: '本地备份中心' }).getByRole('status').textContent();
}

const dirFiles = page => page.evaluate(() => Array.from(window.__dir.files.keys()).sort());
const exportCalls = page => page.evaluate(() => window.__exportCalls.map(item => ({ ...item })));
const backupAreaText = page => page.evaluate(() => {
  const panel = document.querySelector('[role="dialog"][aria-label="本地备份中心"]');
  const nodes = Array.from(panel.querySelectorAll('h2, h3, button, p, label, textarea, div'));
  return nodes.map(node => node.innerText || '').join('\n');
});


test('UI-04: backup center exposes only the custom-backdrop workflow', { timeout: 40000 }, async () => {
  await withBackupPage(async page => {
    const panel = await openPanel(page);
    const text = await panel.innerText();
    assert.match(text, /1\. 备份类别：底衬/);
    assert.match(text, /2\. 选择保存位置/);
    assert.match(text, /3\. 填写备份说明（可选）/);
    assert.equal(await panel.getByRole('button', { name: '立即备份底衬', exact: true }).count(), 1);
    assert.equal(await panel.getByRole('button', { name: '立即备份特效', exact: true }).count(), 0);
    assert.equal(await panel.getByRole('button', { name: '特效', exact: true }).count(), 0);
    assert.equal(await panel.locator('select[aria-label="按备份类别筛选历史版本"]').count(), 0);
    assert.equal(await panel.locator('input[aria-label="搜索备份说明关键词"]').count(), 1);
    assert.equal(await panel.locator('select[aria-label="历史版本按时间排序"]').count(), 1);
    assert.equal(await panel.locator('textarea').getAttribute('placeholder'),
      '例如：新增5款渐变底衬，调整遮罩和 CSS 材质');
    assert.equal(await panel.locator('label[for="local-backup-center-note"]').count(), 1);
    assert.equal(await panel.locator('textarea').getAttribute('maxlength'), '500');
    assert.equal(await panel.locator('textarea').getAttribute('required'), null);
    const area = await backupAreaText(page);
    assert.equal(/journal|sidecar|manifest|SHA-256|分段|隔离数据库|隔离暂存库|归档协议|策略基线/.test(area), false);
    assert.equal(await page.locator('#local-backup-center-launcher').count(), 1);
    assert.equal(await page.locator('#backdrop-phase0-quarantine-launcher').isVisible(), false);
    assert.equal(await page.locator('#backdrop-phase0-quarantine-launcher').getAttribute('data-ui01-hidden'), 'true');
    assert.equal(await page.locator('[aria-label="底衬阶段0安全盘点与备份"]').count(), 1);
    assert.equal(await panel.getByRole('button', { name: '立即备份底衬', exact: true }).isDisabled(), true);
    // The button is correctly disabled before a folder is chosen. Force the click
    // to prove that even a forced interaction cannot produce a backup.
    await panel.getByRole('button', { name: '立即备份底衬', exact: true }).click({ force: true });
    assert.deepEqual(await exportCalls(page), []);
    assert.deepEqual(await dirFiles(page), []);
  });
});

test('UI-04: manual custom-backdrop backup stores its note and exposes one history row', { timeout: 60000 }, async () => {
  await withBackupPage(async page => {
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await waitForStatus(page, '历史记录已刷新');
    assert.equal(await panel.getByRole('button', { name: '立即备份底衬', exact: true }).isDisabled(), false);
    await panel.locator('textarea').fill('  渐变底衬合集  ');
    await panel.getByRole('button', { name: '立即备份底衬', exact: true }).click();
    const status = await waitForStatus(page, '底衬备份成功');
    assert.match(status, /^底衬备份成功。\n时间：.+\n说明：渐变底衬合集$/);
    assert.deepEqual((await exportCalls(page)).map(item => item.category), ['backdrops']);
    assert.equal((await exportCalls(page))[0].description, '渐变底衬合集');
    assert.equal(await panel.locator('div[data-file-name]').count(), 1);
    assert.match(await panel.locator('div[data-file-name]').first().innerText(), /渐变底衬合集/);
    const createdRow = panel.locator('div[data-file-name]').first();
    await createdRow.locator('details summary').click();
    assert.match(await createdRow.locator('details').innerText(), /校验状态：已通过验证/);
    const metas = await page.evaluate(() => Array.from(window.__dir.files.entries())
      .filter(([name]) => name.endsWith('.meta.json'))
      .map(([, bytes]) => JSON.parse(new TextDecoder().decode(bytes))));
    assert.equal(metas.length, 1);
    assert.equal(metas[0].category, 'backdrops');
    assert.equal(metas[0].description, '渐变底衬合集');
    assert.equal(await panel.locator('textarea').inputValue(), '');
  });
});

test('UI-04: subsequent manual backups never modify an earlier archive or index', { timeout: 60000 }, async () => {
  await withBackupPage(async page => {
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await waitForStatus(page, '历史记录已刷新');
    await panel.locator('textarea').fill('第一份底衬');
    await panel.getByRole('button', { name: '立即备份底衬', exact: true }).click();
    await waitForStatus(page, '底衬备份成功');
    const first = await page.evaluate(() => {
      const entry = Array.from(window.__dir.files.entries()).find(([name]) => name.endsWith('.meta.json'));
      const meta = JSON.parse(new TextDecoder().decode(entry[1]));
      return {
        fileName: meta.fileName,
        archive: Array.from(window.__dir.files.get(meta.fileName)),
        sidecar: Array.from(entry[1]),
        backupId: meta.backupId
      };
    });
    await panel.locator('textarea').fill('第二份底衬');
    await panel.getByRole('button', { name: '立即备份底衬', exact: true }).click();
    await waitForStatus(page, '底衬备份成功');
    const after = await page.evaluate(firstName => {
      const metaBytes = window.__dir.files.get(firstName + '.meta.json');
      const meta = JSON.parse(new TextDecoder().decode(metaBytes));
      const all = Array.from(window.__dir.files.entries())
        .filter(([name]) => name.endsWith('.meta.json'))
        .map(([, bytes]) => JSON.parse(new TextDecoder().decode(bytes)));
      return {
        archive: Array.from(window.__dir.files.get(firstName)),
        sidecar: Array.from(metaBytes),
        originalId: meta.backupId,
        all
      };
    }, first.fileName);
    assert.deepEqual(after.archive, first.archive);
    assert.deepEqual(after.sidecar, first.sidecar);
    assert.equal(after.originalId, first.backupId);
    assert.equal(after.all.length, 2);
    assert.equal(new Set(after.all.map(item => item.backupId)).size, 2);
    assert.equal(new Set(after.all.map(item => item.fileName)).size, 2);
    assert.equal(await panel.locator('div[data-file-name]').count(), 2);
    const rows = panel.locator('div[data-file-name]');
    assert.match(await rows.nth(0).innerText(), /第二份底衬/);
    const firstRow = panel.locator('div[data-file-name="' + first.fileName + '"]');
    await firstRow.locator('details summary').click();
    assert.match(await firstRow.locator('details').innerText(), /校验状态：备份文件存在，本次刷新未重新验证/);
    assert.doesNotMatch(await firstRow.locator('details').innerText(), /校验状态：已通过验证/);
    await panel.locator('select[aria-label="历史版本按时间排序"]').selectOption('oldest');
    assert.match(await rows.nth(0).innerText(), /第一份底衬/);
    await panel.locator('input[aria-label="搜索备份说明关键词"]').fill('第二份');
    assert.equal(await rows.count(), 1);
    assert.match(await rows.first().innerText(), /第二份底衬/);
  });
});

test('UI-04: legacy effects and style-pack archives remain byte-identical and invisible in backdrop history', { timeout: 40000 }, async () => {
  await withBackupPage(async page => {
    const legacy = await page.evaluate(() => {
      const files = [
        ['20261217-120000-effects-00000000-0000-4000-8000-000000000001.dycbak',
          { category: 'effects', backupId: '00000000-0000-4000-8000-000000000001' }],
        ['20261217-120001-style-packs-00000000-0000-4000-8000-000000000002.dycbak',
          { category: 'style_packs', backupId: '00000000-0000-4000-8000-000000000002' }]
      ];
      const snapshots = [];
      for (const [fileName, data] of files) {
        const bytes = new TextEncoder().encode('legacy-archive:' + data.category);
        const meta = {
          version: 1, category: data.category, backupId: data.backupId,
          createdAt: '2026-12-17T12:00:00.000Z', description: 'legacy sentinel',
          fileName, byteLength: bytes.length, isProtection: false
        };
        const sidecar = new TextEncoder().encode(JSON.stringify(meta));
        window.__dir.files.set(fileName, bytes);
        window.__dir.files.set(fileName + '.meta.json', sidecar);
        snapshots.push({
          fileName,
          archive: Array.from(bytes),
          sidecar: Array.from(sidecar)
        });
      }
      return snapshots;
    });
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await waitForStatus(page, '历史记录已刷新');
    assert.equal(await panel.locator('div[data-file-name]').count(), 0);
    assert.match(await panel.locator('p').filter({ hasText: '备份位置：' }).textContent(), /历史版本：0份$/);
    const after = await page.evaluate(names => names.map(item => ({
      fileName: item.fileName,
      archive: Array.from(window.__dir.files.get(item.fileName)),
      sidecar: Array.from(window.__dir.files.get(item.fileName + '.meta.json'))
    })), legacy);
    assert.deepEqual(after, legacy, '旧类别归档与索引的原始字节必须完全不变');
    assert.deepEqual(await exportCalls(page), [], '读取旧归档不得触发任何类别导出');
  });
});


test('UI-04: denied folder permission writes nothing and allows retry after permission is granted', { timeout: 40000 }, async () => {
  await withBackupPage(async page => {
    const panel = await openPanel(page);
    await page.evaluate(() => { window.__dir._permission = 'denied'; });
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await waitForStatus(page, '选择文件夹失败');
    assert.equal(await panel.getByRole('button', { name: '立即备份底衬', exact: true }).isDisabled(), true);
    assert.deepEqual(await exportCalls(page), []);
    assert.deepEqual(await dirFiles(page), []);
    await page.evaluate(() => { window.__dir._permission = 'granted'; });
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await waitForStatus(page, '历史记录已刷新');
    assert.equal(await panel.getByRole('button', { name: '立即备份底衬', exact: true }).isDisabled(), false);
  });
});

test('UI-04: archive write failure is not reported as success and keeps the note for retry', { timeout: 60000 }, async () => {
  await withBackupPage(async page => {
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await waitForStatus(page, '历史记录已刷新');
    await page.evaluate(() => { window.__exportBehavior = 'throw'; });
    await panel.locator('textarea').fill('失败后重试底衬');
    await panel.getByRole('button', { name: '立即备份底衬', exact: true }).click();
    const failed = await waitForStatus(page, '底衬备份失败');
    assert.match(failed, /合成写入失败：磁盘已满/);
    assert.match(failed, /本次备份没有完成/);
    assert.equal(/备份成功/.test(failed), false);
    assert.deepEqual(await dirFiles(page), []);
    assert.equal(await panel.locator('textarea').inputValue(), '失败后重试底衬');
    await page.evaluate(() => { window.__exportBehavior = null; });
    await panel.getByRole('button', { name: '立即备份底衬', exact: true }).click();
    await waitForStatus(page, '底衬备份成功');
    assert.equal(await panel.locator('textarea').inputValue(), '');
    assert.equal(await panel.locator('div[data-file-name]').count(), 1);
  });
});

test('UI-04: a saved backup remains successful when the following history refresh fails', { timeout: 40000 }, async () => {
  await withBackupPage(async page => {
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await waitForStatus(page, '历史记录已刷新');
    await panel.locator('textarea').fill('刷新失败仍已保存');
    await page.evaluate(() => { window.__failNextEntries = true; });
    await panel.getByRole('button', { name: '立即备份底衬', exact: true }).click();
    const status = await waitForStatus(page, '历史列表刷新失败');
    assert.match(status, /^底衬备份成功。/);
    assert.match(status, /备份已保存，但历史列表刷新失败/);
    assert.equal((await dirFiles(page)).length, 2);
    assert.equal(await panel.locator('textarea').inputValue(), '');
    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    await waitForStatus(page, '历史记录已刷新');
    assert.equal(await panel.locator('div[data-file-name]').count(), 1);
  });
});
