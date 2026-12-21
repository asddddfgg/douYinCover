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

test('UI-04: backup creation follows category -> folder -> optional note -> 立即备份 and blocks backup without a folder', { timeout: 40000 }, async () => {
  await withBackupPage(async page => {
    const panel = await openPanel(page);
    const text = await panel.innerText();

    // 1) Plain sequence and no leftover internal roadmap / jargon in the backup creation area.
    const order = ['1. 选择备份类别', '2. 选择保存位置', '3. 填写备份说明（可选）', '立即备份特效', '历史版本'];
    let last = -1;
    for (const marker of order) {
      const at = text.indexOf(marker, last + 1);
      assert.ok(at > last, '备份创建流程顺序错误或缺少：' + marker);
      last = at;
    }
    assert.equal(text.includes('后续接入'), false, '内部路线图说明不得出现在普通界面');
    assert.equal(text.includes('主要备份'), false, '旧标题“主要备份”应替换为明确的步骤标题');
    const area = await backupAreaText(page);
    assert.equal(/journal|sidecar|manifest|SHA-256|分段|隔离数据库|隔离暂存库|归档协议|归档文件|策略基线|ID冲突|改写引用|整包Blob/.test(area), false, '备份创建区不得出现内部实现术语');
    assert.equal(await panel.locator('label[for="local-backup-center-note"]').count(), 1, '说明标签必须与输入框关联');
    assert.equal(await panel.locator('textarea').count(), 1);
    assert.equal(await panel.locator('textarea').getAttribute('maxlength'), '500');
    assert.equal(await panel.locator('textarea').getAttribute('required'), null, '说明不得设为必填');

    // 2) Only the two supported categories are selectable with plain labels and update the action button.
    const expectations = [
      ['特效', '立即备份特效', /自定义的特效/, /不包含作品、底衬或其他类别数据/],
      ['底衬', '立即备份底衬', /图片底衬、形状遮罩和自定义 CSS 底衬/, /不包含作品和其他类别数据/],
    ];
    for (const [tabName, buttonName, descRe, extraRe] of expectations) {
      await panel.getByRole('button', { name: tabName, exact: true }).click();
      assert.equal(await panel.getByRole('button', { name: buttonName, exact: true }).count(), 1);
      assert.equal(await panel.getByRole('button', { name: tabName, exact: true }).getAttribute('aria-pressed'), 'true');
      const box = await panel.locator('div').filter({ hasText: descRe }).last().innerText();
      assert.match(box, descRe);
      assert.match(box, extraRe);
    }
    await panel.getByRole('button', { name: '特效', exact: true }).click();

    // 3) Without a folder: clear status, disabled backup, forced click performs no write.
    assert.match(await panel.getByRole('status').innerText(), /请先选择保存位置，再点击“立即备份”/);
    assert.equal(await panel.locator('p').filter({ hasText: '尚未选择本机备份文件夹。' }).count(), 1);
    assert.equal(await panel.getByRole('button', { name: '立即备份特效', exact: true }).isDisabled(), true);
    await page.evaluate(() => {
      const button = Array.from(document.querySelectorAll('[role="dialog"] button')).find(item => item.textContent === '立即备份特效');
      button.click();
    });
    assert.deepEqual(await exportCalls(page), []);
    assert.deepEqual(await dirFiles(page), []);
    assert.equal(await panel.locator('div[data-file-name]').count(), 0);

    // 4) UI-01 + phase 0: single visible entry; phase 0 launchers stay in DOM but hidden; global intact.
    assert.equal(await page.locator('#local-backup-center-launcher').count(), 1);
    assert.equal(await page.locator('#local-backup-center-launcher').isVisible(), true);
    assert.equal(await page.locator('#backdrop-phase0-quarantine-launcher').count(), 1);
    assert.equal(await page.locator('#backdrop-phase0-quarantine-launcher').isVisible(), false);
    assert.equal(await page.locator('#backdrop-phase0-quarantine-launcher').getAttribute('data-ui01-hidden'), 'true');
    const phase0 = await page.evaluate(() => ({
      global: window.BackdropPhase0Quarantine && window.BackdropPhase0Quarantine.sentinel,
      auditHidden: Array.from(document.querySelectorAll('button')).find(item => item.textContent === '底衬安全备份').hidden,
      auditPanel: Boolean(document.querySelector('[role="dialog"][aria-label="底衬阶段0安全盘点与备份"]'))
    }));
    assert.deepEqual(phase0, { global: 'phase0-quarantine-global', auditHidden: true, auditPanel: true });
  });
});

test('UI-04: granted folder enables backup, empty/filled notes are handled correctly and history refreshes', { timeout: 60000 }, async () => {
  await withBackupPage(async page => {
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await waitForStatus(page, '历史记录已刷新');
    assert.equal(await panel.locator('p').filter({ hasText: '备份位置：UI04合成备份文件夹' }).count(), 1);
    assert.equal(await panel.getByRole('button', { name: '立即备份特效', exact: true }).isDisabled(), false);

    // 5) Empty note: allowed, saved as empty, reported as 未填写, history refreshed.
    await panel.getByRole('button', { name: '底衬', exact: true }).click();
    await panel.getByRole('button', { name: '立即备份底衬', exact: true }).click();
    const backdropEmptyStatus = await waitForStatus(page, '底衬备份成功');
    assert.match(backdropEmptyStatus, /^底衬备份成功。\n时间：.+\n说明：（未填写）$/);
    assert.equal(/分段|记录：|归档|SHA|sidecar|journal/.test(backdropEmptyStatus), false, '备份成功提示不得出现内部术语');
    assert.equal(await panel.locator('textarea').inputValue(), '', '备份成功后清空说明输入框');
    const afterEmpty = await page.evaluate(async () => {
      const metas = [];
      for (const [name, bytes] of window.__dir.files) {
        if (name.endsWith('.meta.json')) metas.push(JSON.parse(new TextDecoder().decode(bytes)));
      }
      return { metas, files: Array.from(window.__dir.files.keys()).sort() };
    });
    assert.equal(afterEmpty.metas.length, 1);
    assert.equal(afterEmpty.metas[0].category, 'backdrops');
    assert.equal(afterEmpty.metas[0].description, '');
    assert.equal(afterEmpty.metas[0].isProtection, false);
    const firstBackdropSnapshot = await page.evaluate(() => {
      const meta = Array.from(window.__dir.files.entries())
        .filter(([name]) => name.endsWith('.meta.json'))
        .map(([name, bytes]) => JSON.parse(new TextDecoder().decode(bytes)))
        .find(item => item.category === 'backdrops');
      return {
        fileName: meta.fileName,
        backupId: meta.backupId,
        archiveBytes: Array.from(window.__dir.files.get(meta.fileName)),
        sidecarBytes: Array.from(window.__dir.files.get(meta.fileName + '.meta.json'))
      };
    });
    assert.equal(afterEmpty.files.length, 2, '一次备份只生成一个归档与一个索引');
    const rows = panel.locator('div[data-file-name]');
    assert.equal(await rows.count(), 1);
    assert.match(await rows.first().innerText(), /（未填写备份说明）/);

    // 6) Filled note: trimmed and stored exactly, visible in history; note cleared afterwards.
    await panel.getByRole('button', { name: '特效', exact: true }).click();
    await panel.locator('textarea').fill('  金色描边特效 批次1  ');
    await panel.getByRole('button', { name: '立即备份特效', exact: true }).click();
    const effectsStatus = await waitForStatus(page, '特效备份成功');
    assert.match(effectsStatus, /^特效备份成功。\n时间：.+\n说明：金色描边特效 批次1$/);
    assert.equal(await panel.locator('textarea').inputValue(), '');
    const calls = await exportCalls(page);
    assert.deepEqual(calls.map(item => item.category), ['backdrops', 'effects']);
    assert.equal(calls.every(item => item.isProtection === false), true);
    assert.equal(calls.every(item => item.storageIsLocalStorage === true), true);
    assert.equal(await rows.count(), 2);
    assert.equal(await rows.filter({ hasText: '金色描边特效 批次1' }).count(), 1);

    // 7) A second backdrops backup succeeds and refreshes history.
    await panel.getByRole('button', { name: '底衬', exact: true }).click();
    await panel.locator('textarea').fill('渐变底衬合集');
    await panel.getByRole('button', { name: '立即备份底衬', exact: true }).click();
    const backdropStatus = await waitForStatus(page, '底衬备份成功');
    assert.match(backdropStatus, /^底衬备份成功。\n时间：.+\n说明：渐变底衬合集$/);
    assert.equal(/分段|记录：/.test(backdropStatus), false);
    assert.equal(await rows.count(), 3);
    const metas = await page.evaluate(() => {
      const result = [];
      for (const [name, bytes] of window.__dir.files) {
        if (name.endsWith('.meta.json')) result.push(JSON.parse(new TextDecoder().decode(bytes)));
      }
      return result;
    });
    assert.deepEqual(metas.map(item => item.category).sort(), ['backdrops', 'backdrops', 'effects']);
    assert.equal(metas.find(item => item.category === 'effects').description, '金色描边特效 批次1');
    const persistedSnapshots = await page.evaluate(({ firstFileName, firstBackupId }) => {
      const firstMeta = JSON.parse(new TextDecoder().decode(window.__dir.files.get(firstFileName + '.meta.json')));
      const secondMeta = Array.from(window.__dir.files.entries())
        .filter(([name]) => name.endsWith('.meta.json'))
        .map(([name, bytes]) => JSON.parse(new TextDecoder().decode(bytes)))
        .find(item => item.category === 'backdrops' && item.backupId !== firstBackupId);
      return {
        firstExists: window.__dir.files.has(firstFileName),
        firstBackupId: firstMeta.backupId,
        firstArchiveBytes: Array.from(window.__dir.files.get(firstFileName)),
        firstSidecarBytes: Array.from(window.__dir.files.get(firstFileName + '.meta.json')),
        secondFileName: secondMeta.fileName,
        secondBackupId: secondMeta.backupId,
        secondArchiveBytes: Array.from(window.__dir.files.get(secondMeta.fileName))
      };
    }, { firstFileName: firstBackdropSnapshot.fileName, firstBackupId: firstBackdropSnapshot.backupId });
    assert.equal(persistedSnapshots.firstExists, true, '创建后续备份不得删除第一份历史归档');
    assert.equal(persistedSnapshots.firstBackupId, firstBackdropSnapshot.backupId);
    assert.deepEqual(persistedSnapshots.firstArchiveBytes, firstBackdropSnapshot.archiveBytes,
      '第二次手动备份后，磁盘中的第一份归档字节必须保持不变');
    assert.deepEqual(persistedSnapshots.firstSidecarBytes, firstBackdropSnapshot.sidecarBytes,
      '第二次手动备份后，第一份历史索引必须保持不变');
    assert.notEqual(persistedSnapshots.secondFileName, firstBackdropSnapshot.fileName,
      '每次手动备份必须创建独立归档文件');
    assert.notEqual(persistedSnapshots.secondBackupId, firstBackdropSnapshot.backupId,
      '每次手动备份必须拥有独立备份身份');
    assert.notDeepEqual(persistedSnapshots.secondArchiveBytes, firstBackdropSnapshot.archiveBytes,
      '后续备份必须写入新的归档内容而不是覆盖历史文件');

    // UI-02: filter / search / sort keep working on the refreshed history.
    const filter = panel.locator('select[aria-label="按备份类别筛选历史版本"]');
    await filter.selectOption('backdrops');
    assert.equal(await rows.count(), 2);
    assert.match(await rows.first().innerText(), /渐变底衬合集/);
    await filter.selectOption('all');
    const search = panel.locator('input[aria-label="搜索备份说明关键词"]');
    await search.fill('金色');
    assert.equal(await rows.count(), 1);
    assert.match(await rows.first().innerText(), /金色描边特效 批次1/);
    await search.fill('');
    await panel.locator('select[aria-label="历史版本按时间排序"]').selectOption('oldest');
    assert.match(await rows.first().innerText(), /（未填写备份说明）/);
    await panel.locator('select[aria-label="历史版本按时间排序"]').selectOption('newest');
    assert.match(await rows.first().innerText(), /渐变底衬合集/);

    // UI-03: history rows stay collapsed with three actions; details still hold the file name.
    for (let index = 0; index < 3; index++) {
      const row = rows.nth(index);
      assert.equal(await row.locator('details').evaluate(node => node.open), false);
      assert.equal(await row.locator('button').count(), 3);
      const mainText = await row.innerText();
      assert.equal(mainText.includes('文件：'), false);
    }
    const newest = rows.first();
    await newest.locator('summary').click();
    const detailsText = await newest.locator('details').innerText();
    const newestFile = await newest.getAttribute('data-file-name');
    assert.equal(detailsText.includes('文件：' + newestFile), true);
    assert.match(detailsText, /类型：普通备份/);

    // 12) Other categories and project data are untouched.
    const sentinel = await page.evaluate(async () => {
      const result = { local: localStorage.getItem('douyin_ui04_sentinel'), dbs: {} };
      for (const name of window.__sentinelDbs) {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(name, 1);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        result.dbs[name] = await new Promise((resolve, reject) => {
          const tx = db.transaction('sentinel', 'readonly');
          const request = tx.objectStore('sentinel').get('s1');
          request.onsuccess = () => resolve(request.result && request.result.value);
          request.onerror = () => reject(request.error);
        });
        db.close();
      }
      return result;
    });
    assert.equal(sentinel.local, 'KEEP_SENTINEL');
    for (const name of Object.keys(sentinel.dbs)) assert.equal(sentinel.dbs[name], 'KEEP:' + name);
  });
});

test('UI-04: denied folder permission shows clear guidance, never writes, and allows retry after granting', { timeout: 40000 }, async () => {
  await withBackupPage(async page => {
    const panel = await openPanel(page);
    await page.evaluate(() => { window.__nextPickerDir = window.__deniedDir; });
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    const deniedStatus = await waitForStatus(page, '选择文件夹失败');
    assert.match(deniedStatus, /选择文件夹失败：没有获得文件夹读写权限。/);
    assert.match(deniedStatus, /请重新点击“选择备份文件夹”并允许访问该文件夹。/);
    assert.equal(await panel.locator('p').filter({ hasText: '尚未选择本机备份文件夹。' }).count(), 1);
    assert.equal(await panel.getByRole('button', { name: '立即备份特效', exact: true }).isDisabled(), true);
    assert.deepEqual(await dirFiles(page), []);
    const prefs = await page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_local_backup_center_prefs_db', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('prefs', { keyPath: 'id' });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const record = await new Promise((resolve, reject) => {
        const tx = db.transaction('prefs', 'readonly');
        const request = tx.objectStore('prefs').get('backupDirectory');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      db.close();
      return record === undefined ? null : record.name;
    });
    assert.equal(prefs, null, '拒绝授权时不得记住目录偏好');

    // Grant -> folder is accepted and backup becomes available.
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await waitForStatus(page, '历史记录已刷新');
    assert.equal(await panel.getByRole('button', { name: '立即备份特效', exact: true }).isDisabled(), false);

    // Permission revoked after folder selection -> backup fails clearly and writes nothing.
    await page.evaluate(() => { window.__dir._permission = 'denied'; });
    await panel.getByRole('button', { name: '立即备份特效', exact: true }).click();
    const failedStatus = await waitForStatus(page, '特效备份失败');
    assert.match(failedStatus, /特效备份失败：没有获得备份文件夹读写权限。/);
    assert.match(failedStatus, /请重新点击“选择备份文件夹”并允许访问该文件夹。/);
    assert.match(failedStatus, /本次备份没有完成。/);
    assert.equal(/备份成功/.test(failedStatus), false, '权限失败不得显示任何成功字样');
    assert.deepEqual(await dirFiles(page), []);
    assert.equal(await panel.locator('div[data-file-name]').count(), 0);
    assert.equal(await panel.getByRole('button', { name: '立即备份特效', exact: true }).isDisabled(), false);

    // Re-grant -> retry succeeds.
    await page.evaluate(() => { window.__dir._permission = 'granted'; });
    await panel.getByRole('button', { name: '立即备份特效', exact: true }).click();
    const retried = await waitForStatus(page, '特效备份成功');
    assert.match(retried, /^特效备份成功。/);
    assert.equal(await panel.locator('div[data-file-name]').count(), 1);
  });
});

test('UI-04: repeated clicks produce one backup and failures never report success', { timeout: 60000 }, async () => {
  await withBackupPage(async page => {
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await waitForStatus(page, '历史记录已刷新');

    // 7) Double click while the first backup is still running: locked controls + single export.
    await page.evaluate(() => {
      window.__backupGate = new Promise(resolve => { window.__releaseBackup = resolve; });
    });
    await panel.locator('textarea').fill('并发点击测试');
    await page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll('[role="dialog"] button'));
      const button = buttons.find(item => item.textContent === '立即备份特效');
      button.click();
      button.click();
    });
    await page.waitForFunction(() => window.__exportCalls.length === 1);
    const during = await page.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"][aria-label="本地备份中心"]');
      const byText = text => Array.from(dialog.querySelectorAll('button')).find(item => item.textContent === text);
      return {
        backupDisabled: byText('立即备份特效').disabled,
        folderDisabled: byText('选择备份文件夹').disabled,
        refreshDisabled: byText('刷新历史记录').disabled,
        noteDisabled: dialog.querySelector('textarea').disabled,
        status: dialog.querySelector('[role="status"]').textContent
      };
    });
    assert.deepEqual(during, {
      backupDisabled: true,
      folderDisabled: true,
      refreshDisabled: true,
      noteDisabled: true,
      status: '正在备份特效……请暂时不要在其他设计器窗口修改特效。'
    });
    await page.evaluate(() => {
      const button = Array.from(document.querySelectorAll('[role="dialog"] button')).find(item => item.textContent === '立即备份特效');
      button.click();
      window.__releaseBackup();
      window.__backupGate = null;
    });
    await waitForStatus(page, '特效备份成功');
    assert.equal((await exportCalls(page)).length, 1, '连续点击只能产生一次备份');
    assert.equal((await dirFiles(page)).length, 2, '只生成一个归档与一个索引');
    assert.equal(await panel.locator('div[data-file-name]').count(), 1);

    // 8) Writer failure: real reason shown, no success text, no new files, note preserved for retry.
    await page.evaluate(() => { window.__exportBehavior = 'throw'; });
    await panel.locator('textarea').fill('失败后重试的说明');
    await panel.getByRole('button', { name: '立即备份特效', exact: true }).click();
    const failedStatus = await waitForStatus(page, '特效备份失败');
    assert.match(failedStatus, /特效备份失败：合成写入失败：磁盘已满/);
    assert.match(failedStatus, /本次备份没有完成。/);
    assert.equal(/备份成功|已保存|已加入历史/.test(failedStatus), false, '备份失败不得出现任何成功字样');
    assert.equal((await dirFiles(page)).length, 2, '失败不得留下新归档或索引');
    assert.equal(await panel.locator('div[data-file-name]').count(), 1);
    assert.equal(await panel.locator('textarea').inputValue(), '失败后重试的说明', '失败后保留说明便于重试');
    assert.equal(await panel.getByRole('button', { name: '立即备份特效', exact: true }).isDisabled(), false);

    // Retry succeeds and clears the note.
    await page.evaluate(() => { window.__exportBehavior = null; });
    await panel.getByRole('button', { name: '立即备份特效', exact: true }).click();
    const retried = await waitForStatus(page, '特效备份成功');
    assert.match(retried, /说明：失败后重试的说明/);
    assert.equal(await panel.locator('textarea').inputValue(), '');
    assert.equal(await panel.locator('div[data-file-name]').count(), 2);

    // 9) Integrity verification failure: fail-closed, created archive/sidecar removed, no false success.
    const removeCallsBefore = await page.evaluate(() => window.__dir.removeCalls.length);
    await page.evaluate(() => { window.__verifyBehavior = 'invalid'; });
    await panel.getByRole('button', { name: '立即备份特效', exact: true }).click();
    const verifyFailed = await waitForStatus(page, '特效备份失败');
    assert.match(verifyFailed, /特效备份失败：备份文件写入后完整性验证失败。/);
    assert.equal(/备份成功/.test(verifyFailed), false);
    assert.equal((await dirFiles(page)).length, 4, '验证失败必须清理本次写入的归档与索引');
    assert.equal(await panel.locator('div[data-file-name]').count(), 2);
    assert.equal(await page.evaluate(() => window.__dir.removeCalls.length), removeCallsBefore + 2, '验证失败时必须尝试删除本次创建的归档与索引');
  });
});

test('UI-04: backup saved but history refresh failed still reports the backup as saved and can be refreshed later', { timeout: 40000 }, async () => {
  await withBackupPage(async page => {
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await waitForStatus(page, '历史记录已刷新');
    await panel.locator('textarea').fill('刷新失败但仍已保存');

    // Make the post-backup history scan fail once; the archive itself was already written.
    await page.evaluate(() => { window.__failNextEntries = true; });
    await panel.getByRole('button', { name: '立即备份特效', exact: true }).click();
    const status = await waitForStatus(page, '历史列表刷新失败');
    assert.match(status, /^特效备份成功。/);
    assert.match(status, /备份已保存，但历史列表刷新失败：synthetic directory scan failure。请点击“刷新历史记录”查看。/);
    assert.equal(/特效备份失败|本次备份没有完成/.test(status), false, '备份已写入时不得误报为失败');
    assert.equal((await dirFiles(page)).length, 2, '备份文件与索引必须已经写入');
    assert.equal(await panel.locator('textarea').inputValue(), '', '备份成功时说明已随备份保存');

    // Manual refresh picks up the saved backup.
    await panel.getByRole('button', { name: '刷新历史记录' }).click();
    await waitForStatus(page, '历史记录已刷新');
    assert.equal(await panel.locator('div[data-file-name]').count(), 1);
    assert.match(await panel.locator('div[data-file-name]').first().innerText(), /刷新失败但仍已保存/);
  });
});
