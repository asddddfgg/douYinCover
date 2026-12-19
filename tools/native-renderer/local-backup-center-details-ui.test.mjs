import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

// UI-03: history row simplification, collapsed technical details, simplified restore confirm/success text.
// All fixtures are synthetic files in a temp directory; nothing here touches real user data.

const UI_SCRIPT = path.resolve(process.cwd(), '../../js/local-backup-center-ui.js');

function buildFixtureItems() {
  return [
    {
      category: 'effects', backupId: 'ui03-effects-normal',
      fileName: '20261217-100000-effects-11111111-1111-4111-8111-111111111111.dycbak',
      createdAt: '2026-12-17T10:00:00.000Z', description: '主视图精简验证',
      byteLength: 2 * 1024 * 1024, recordCount: 12, verified: true,
      verifiedAt: '2026-12-17T10:05:00.000Z', isProtection: false
    },
    {
      category: 'style_packs', backupId: 'ui03-style-protection',
      fileName: '20261217-110000-style-packs-22222222-2222-4222-8222-222222222222.dycbak',
      createdAt: '2026-12-17T11:00:00.000Z', description: '恢复前保护点 · 样式包',
      byteLength: 1024 * 1024, recordCount: 3, verified: true,
      verifiedAt: '2026-12-17T11:01:00.000Z', isProtection: true
    },
    {
      category: 'style_packs', backupId: 'ui03-orphan',
      fileName: 'copy-style-packs-orphan-ui03.dycbak',
      createdAt: '2026-12-16T09:00:00.000Z', description: '自动找回的孤儿备份',
      byteLength: 512, recordCount: 1, verified: true,
      verifiedAt: '2026-12-16T09:30:00.000Z', isProtection: false,
      origin: 'auto-recovered', recoveredAt: '2026-12-16T09:30:00.000Z'
    },
    {
      category: 'backdrops', backupId: 'ui03-legacy',
      fileName: 'legacy-backdrops-no-origin-ui03.dycbak',
      createdAt: '2026-12-15T08:00:00.000Z', description: '旧版无来源记录备份',
      byteLength: 2048, recordCount: 4, verified: true,
      verifiedAt: '2026-12-15T08:10:00.000Z', isProtection: false
    },
    {
      category: 'effects', backupId: 'ui03-unverified',
      // Deliberately carries "auto-recovered" in the file name: provenance must never be inferred from names.
      fileName: 'manual-auto-recovered-effects-55555555-5555-4555-8555-555555555555.dycbak',
      createdAt: '2026-12-14T07:00:00.000Z', description: '来源未记录且未校验备份',
      byteLength: 0, recordCount: 0, verified: false, isProtection: false
    }
  ];
}

async function openFixture(page, items, options = {}) {
  await page.evaluate(({ items, options }) => {
    const files = [];
    for (const item of items) {
      const meta = { version: 1, ...item };
      if (meta.byteLength === 0) {
        // Existence is decided by the archive file being present and non-empty.
        files.push([meta.fileName + '.meta.json', new File([JSON.stringify(meta)], meta.fileName + '.meta.json', { type: 'application/json' })]);
        continue;
      }
      files.push([meta.fileName + '.meta.json', new File([JSON.stringify(meta)], meta.fileName + '.meta.json', { type: 'application/json' })]);
      const archiveBytes = new Uint8Array(meta.byteLength);
      files.push([meta.fileName, new File([archiveBytes], meta.fileName, { type: 'application/octet-stream' })]);
    }
    class FakeFileHandle {
      constructor(file) { this.kind = 'file'; this.name = file.name; this.file = file; }
      async getFile() { return this.file; }
      async createWritable() {
        window.__fileWrites.push({ name: this.name, op: 'createWritable' });
        throw new Error('UI-03 test: unexpected write via createWritable');
      }
    }
    class FakeDirectoryHandle {
      constructor() {
        this.kind = 'directory';
        this.name = 'Synthetic UI-03 folder';
        this.handles = new Map(files.map(([name, file]) => [name, new FakeFileHandle(file)]));
        this.removeCalls = [];
        this.entriesCalls = 0;
        this.createCalls = 0;
      }
      async requestPermission() { return 'granted'; }
      async *entries() {
        this.entriesCalls++;
        for (const [name, handle] of this.handles) yield [name, handle];
      }
      async getFileHandle(name, opts) {
        if (opts && opts.create) {
          this.createCalls++;
          window.__fileWrites.push({ name, op: 'getFileHandle:create' });
          throw new Error('UI-03 test: unexpected create');
        }
        const handle = this.handles.get(name);
        if (!handle) throw new Error('synthetic file not found: ' + name);
        return handle;
      }
      async removeEntry(name) {
        this.removeCalls.push(name);
        this.handles.delete(name);
      }
    }
    window.__fileWrites = [];
    window.__syntheticDirectory = new FakeDirectoryHandle();
    window.showDirectoryPicker = async () => window.__syntheticDirectory;
    window.__confirmMessages = [];
    window.__confirmDecision = false;
    window.confirm = message => {
      window.__confirmMessages.push(message);
      return window.__confirmDecision;
    };
    window.__warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => { window.__warnings.push(args); };
    window.__restoreCalls = 0;
    const metaByFileName = new Map(items.map(item => [item.fileName, { version: 1, ...item }]));
    window.BackdropPhase0ArchiveRestore = {
      async verify(file) {
        const meta = metaByFileName.get(file.name);
        if (!meta) throw new Error('UI-03 unexpected history verification: ' + file.name);
        return {
          valid: true,
          headerIntegrity: 'sha256',
          header: { categoryBackup: {
            version: 1, category: meta.category, backupId: meta.backupId,
            createdAt: meta.createdAt, description: meta.description,
            isProtection: Boolean(meta.isProtection)
          } },
          recordCount: meta.recordCount || 0,
          chunkCount: meta.chunkCount || 0
        };
      }
    };
    if (options.pendingJournal) {
      localStorage.setItem('douyin_local_backup_center_pending_restore_v1', JSON.stringify(options.pendingJournal));
    }
    if (options.restoreStubs) {
      window.LocalBackupCenterStylePacksRestore = {
        async restoreStylePacksFrom() { window.__restoreCalls++; return options.restoreStubs.stylePacks; }
      };
      window.LocalBackupCenterBackdropsRestore = {
        async restoreBackdropsFrom() { window.__restoreCalls++; return options.restoreStubs.backdrops; }
      };
      window.LocalBackupCenterEffectsRestore = {
        async restoreEffectsFrom() { window.__restoreCalls++; return options.restoreStubs.effects; }
      };
    } else {
      const block = name => ({ async restoreStylePacksFrom() { window.__restoreCalls++; throw new Error('unexpected ' + name); } });
      window.LocalBackupCenterStylePacksRestore = block('style_packs');
      window.LocalBackupCenterBackdropsRestore = block('backdrops');
      window.LocalBackupCenterEffectsRestore = block('effects');
    }
  }, { items, options });
}

async function openPanel(page) {
  await page.addScriptTag({ path: UI_SCRIPT });
  await page.getByRole('button', { name: '本地备份中心' }).click();
  const panel = page.getByRole('dialog', { name: '本地备份中心' });
  await panel.getByRole('button', { name: '选择备份文件夹' }).click();
  await panel.locator('div[data-file-name]').first().waitFor();
  return panel;
}

function rowByFileName(panel, fileName) {
  return panel.locator('div[data-file-name="' + fileName + '"]');
}

test('UI-03: history main view only shows time, category, description and actions while details start collapsed', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-ui03-main-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>UI-03 main view</title>');
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(pathToFileURL(html).href);
    const items = buildFixtureItems();
    await openFixture(page, items);
    const panel = await openPanel(page);

    for (const item of items) {
      const row = rowByFileName(panel, item.fileName);
      assert.equal(await row.count(), 1, '每条备份应有且仅有一行：' + item.fileName);
      const main = await row.evaluate(node => ({
        children: Array.from(node.children).map(child => child.tagName),
        title: node.querySelector('strong').innerText,
        innerText: node.innerText,
        detailsOpen: node.querySelector('details').open,
        summary: node.querySelector('summary').innerText,
        buttonLabels: Array.from(node.querySelectorAll('button')).map(button => button.innerText.trim()),
        description: node.querySelector('strong').nextElementSibling.innerText
      }));

      // 1) Main view structure: time · category, description, actions, collapsed details only.
      assert.deepEqual(main.children, ['STRONG', 'DIV', 'DIV', 'DETAILS']);
      assert.match(main.title, / · (特效|底衬|样式包)$/);
      assert.equal(main.description, item.description);
      assert.equal(main.summary, '详情');
      assert.equal(main.detailsOpen, false, '详情必须默认收起');
      assert.equal(main.buttonLabels.length, 3, '操作入口必须保留：验证 / 恢复或撤销恢复 / 删除备份');
      assert.equal(main.buttonLabels.includes('验证'), true);
      assert.equal(main.buttonLabels.includes('删除备份'), true);

      // 2) Technical information must not be visible in the collapsed main view.
      assert.equal(main.innerText.includes(item.fileName), false, '主视图不得直接显示归档文件名');
      for (const hidden of ['文件：', '来源：', '记录中保存的上次校验：', '当前文件：', '记录数量：', '文件大小：', '类型：', '技术详情']) {
        assert.equal(main.innerText.includes(hidden), false, '主视图不得直接显示技术字段：' + hidden);
      }
      assert.doesNotMatch(main.title, /自动找回|旧版来源未记录|恢复保护点|已通过验证/);

      // 3) Technical information is not deleted, only collapsed inside <details>.
      const collapsedText = await row.locator('details').textContent();
      assert.equal(collapsedText.includes('文件：' + item.fileName), true, '收起状态下技术信息仍保留在详情区域');
    }
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('UI-03: expanding details preserves every technical field, QA-06 provenance and performs no file writes', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-ui03-details-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>UI-03 details</title>');
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(pathToFileURL(html).href);
    const items = buildFixtureItems();
    await openFixture(page, items);
    const panel = await openPanel(page);

    const before = await page.evaluate(async () => ({
      writes: window.__fileWrites.length,
      removeCalls: window.__syntheticDirectory.removeCalls.length,
      createCalls: window.__syntheticDirectory.createCalls,
      entriesCalls: window.__syntheticDirectory.entriesCalls,
      localStorage: JSON.stringify(Object.entries(localStorage).sort()),
      databases: (await indexedDB.databases()).map(db => db.name).sort(),
      rowOrder: Array.from(document.querySelectorAll('[role="dialog"][aria-label="本地备份中心"] div[data-file-name]')).map(node => node.getAttribute('data-file-name'))
    }));

    // 4) Expand every row through the real summary toggle.
    for (const item of items) {
      const row = rowByFileName(panel, item.fileName);
      await row.locator('summary').click();
      assert.equal(await row.locator('details').evaluate(node => node.open), true, '点击详情应展开');
    }

    const detailsText = async fileName => await rowByFileName(panel, fileName).locator('details').innerText();
    const normal = items[0];
    const normalText = await detailsText(normal.fileName);
    assert.match(normalText, /技术详情/);
    assert.equal(normalText.includes('文件：' + normal.fileName), true, '实际归档文件名必须保留');
    assert.match(normalText, /来源：未记录/);
    assert.match(normalText, /类型：普通备份/);
    assert.match(normalText, /记录中保存的上次校验：已通过/);
    assert.match(normalText, /当前文件：尚未在本次历史刷新中重新验证/);
    assert.match(normalText, /记录数量：12条/);
    assert.match(normalText, /文件大小：2\.00 MB/);
    assert.match(normalText, /记录中的校验时间：/);

    const protectionText = await detailsText(items[1].fileName);
    assert.match(protectionText, /类型：恢复前保护点/);
    assert.match(protectionText, /来源：未记录/);

    // 5) QA-06: auto-recovered provenance and recovery time are fully preserved in details.
    const orphanText = await detailsText(items[2].fileName);
    assert.match(orphanText, /来源：自动找回（缺少索引的完整备份）/);
    assert.match(orphanText, /找回时间：/);

    // 6) Legacy verified record without origin keeps its suspected label, never disguised as manual backup.
    const legacyText = await detailsText(items[3].fileName);
    assert.match(legacyText, /来源：旧版来源未记录（疑似自动找回）/);
    assert.equal(/来源：手动备份/.test(legacyText), false, '不得把来源未记录伪装成手动备份');

    // 7) Unverified record without origin stays "未记录" even when the file name says "auto-recovered".
    const unverifiedText = await detailsText(items[4].fileName);
    assert.match(unverifiedText, /来源：未记录/);
    assert.equal(/自动找回|疑似/.test(unverifiedText), false, '不得根据文件名推测来源');
    assert.match(unverifiedText, /类型：普通备份/);
    assert.match(unverifiedText, /当前文件：备份文件缺失或为空，已禁用恢复/);
    assert.match(unverifiedText, /记录数量：0条/);

    // 8) Collapse again: information stays in the DOM and no writes happened while toggling.
    for (const item of items) {
      const row = rowByFileName(panel, item.fileName);
      await row.locator('summary').click();
      assert.equal(await row.locator('details').evaluate(node => node.open), false, '再次点击详情应收起');
      assert.equal((await row.locator('details').textContent()).includes('文件：' + item.fileName), true);
    }
    // Toggle a few more times to be sure expanding/collapsing never triggers IO.
    for (let i = 0; i < 3; i++) {
      await rowByFileName(panel, normal.fileName).locator('summary').click();
    }
    assert.equal(await rowByFileName(panel, normal.fileName).locator('details').evaluate(node => node.open), true);

    const after = await page.evaluate(async () => ({
      writes: window.__fileWrites.length,
      removeCalls: window.__syntheticDirectory.removeCalls.length,
      createCalls: window.__syntheticDirectory.createCalls,
      entriesCalls: window.__syntheticDirectory.entriesCalls,
      localStorage: JSON.stringify(Object.entries(localStorage).sort()),
      databases: (await indexedDB.databases()).map(db => db.name).sort(),
      rowOrder: Array.from(document.querySelectorAll('[role="dialog"][aria-label="本地备份中心"] div[data-file-name]')).map(node => node.getAttribute('data-file-name'))
    }));
    assert.equal(after.writes, before.writes, '展开/收起不得触发任何文件写入');
    assert.equal(after.removeCalls, before.removeCalls, '展开/收起不得删除任何文件');
    assert.equal(after.createCalls, before.createCalls, '展开/收起不得创建文件');
    assert.equal(after.entriesCalls, before.entriesCalls, '展开/收起不得重新扫描文件夹');
    assert.equal(after.localStorage, before.localStorage, '展开/收起不得写入本地设置');
    assert.deepEqual(after.databases, before.databases, '展开/收起不得新建数据库');
    assert.deepEqual(after.rowOrder, before.rowOrder, '展开/收起不得改变历史记录顺序');
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('UI-03: UI-02 filter, search and sort keep working and rows stay collapsed after re-render', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-ui03-filter-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>UI-03 filter</title>');
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(pathToFileURL(html).href);
    const items = buildFixtureItems();
    await openFixture(page, items);
    const panel = await openPanel(page);

    const visibleFileNames = () => page.evaluate(() => Array.from(
      document.querySelectorAll('[role="dialog"][aria-label="本地备份中心"] div[data-file-name]')
    ).map(node => node.getAttribute('data-file-name')));

    const filter = panel.locator('select[aria-label="按备份类别筛选历史版本"]');
    const search = panel.locator('input[aria-label="搜索备份说明关键词"]');
    const sort = panel.locator('select[aria-label="历史版本按时间排序"]');

    // Default: newest first across all categories (11:00 style pack, then 10:00 effects, ...).
    const newestFirst = [items[1].fileName, items[0].fileName, items[2].fileName, items[3].fileName, items[4].fileName];
    assert.deepEqual(await visibleFileNames(), newestFirst);

    await filter.selectOption('effects');
    assert.deepEqual(await visibleFileNames(), [items[0].fileName, items[4].fileName]);
    await filter.selectOption('style_packs');
    assert.deepEqual(await visibleFileNames(), [items[1].fileName, items[2].fileName]);
    await filter.selectOption('all');

    await search.fill('精简');
    assert.deepEqual(await visibleFileNames(), [items[0].fileName]);
    await search.fill('不存在');
    assert.equal(await panel.getByText('没有符合当前筛选或搜索条件的备份记录。').isVisible(), true);
    await search.fill('');

    await sort.selectOption('oldest');
    assert.deepEqual(await visibleFileNames(), newestFirst.slice().reverse());
    await sort.selectOption('newest');
    assert.deepEqual(await visibleFileNames(), newestFirst);

    // Rows re-rendered by filtering keep the simplified main view and collapsed details.
    const states = await page.evaluate(() => Array.from(
      document.querySelectorAll('[role="dialog"][aria-label="本地备份中心"] div[data-file-name]')
    ).map(node => ({
      open: node.querySelector('details').open,
      hasSummary: Boolean(node.querySelector('summary')),
      buttonCount: node.querySelectorAll('button').length,
      mainText: node.innerText
    })));
    assert.equal(states.length, items.length);
    for (const state of states) {
      assert.equal(state.open, false);
      assert.equal(state.hasSummary, true);
      assert.equal(state.buttonCount, 3);
      assert.equal(state.mainText.includes('文件：'), false);
    }
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('UI-03: restore confirmations describe version, impact and protection without internal terms', { timeout: 40000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-ui03-confirm-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>UI-03 confirm</title>');
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(pathToFileURL(html).href);
    const items = buildFixtureItems();
    await openFixture(page, items);
    const panel = await openPanel(page);

    const banned = /\.dycbak|\.meta\.json|journal|sidecar|分段|隔离暂存库|隔离数据库|manifest|SHA-256|重映射|索引文件/;
    const collectConfirm = async (row, buttonName) => {
      await page.evaluate(() => { window.__confirmMessages = []; window.__confirmDecision = false; });
      await row.getByRole('button', { name: buttonName }).click();
      return await page.evaluate(() => ({
        messages: window.__confirmMessages.slice(),
        restoreCalls: window.__restoreCalls,
        writes: window.__fileWrites.length
      }));
    };

    // Effects
    const effectsResult = await collectConfirm(rowByFileName(panel, items[0].fileName), '恢复');
    assert.equal(effectsResult.messages.length, 1, '每次恢复只确认一次');
    assert.equal(effectsResult.restoreCalls, 0, '取消确认不得启动恢复');
    assert.equal(effectsResult.writes, 0);
    const effectsConfirm = effectsResult.messages[0];
    assert.equal(effectsConfirm.startsWith('确定恢复这份特效备份吗？'), true);
    assert.match(effectsConfirm, /恢复版本：.+主视图精简验证/);
    assert.match(effectsConfirm, /会影响：只恢复特效/);
    assert.match(effectsConfirm, /不会影响：其他类别和作品记录不会被覆盖；当前新增的特效会隐藏保留，不会直接删除/);
    assert.match(effectsConfirm, /恢复前系统会再次完整校验这份备份并建立保护版本/);
    assert.match(effectsConfirm, /如果恢复失败，系统会自动尝试恢复到恢复前的状态，但无法保证在所有情况下都能完全还原/);
    assert.equal(banned.test(effectsConfirm), false, '特效恢复确认不得包含内部术语或内部文件名');
    assert.equal(effectsConfirm.includes(items[0].fileName), false);

    // Backdrops (legacy verified record)
    const backdropsResult = await collectConfirm(rowByFileName(panel, items[3].fileName), '恢复');
    assert.equal(backdropsResult.messages.length, 1);
    assert.equal(backdropsResult.restoreCalls, 0);
    const backdropsConfirm = backdropsResult.messages[0];
    assert.equal(backdropsConfirm.startsWith('确定恢复这份底衬备份吗？'), true);
    assert.match(backdropsConfirm, /恢复版本：.+旧版无来源记录备份/);
    assert.match(backdropsConfirm, /会影响：只恢复底衬图片、形状遮罩和CSS材质到备份时的版本/);
    assert.match(backdropsConfirm, /不会影响：其他类别和作品记录不会被覆盖；当前新增的底衬资源会隐藏保留/);
    assert.match(backdropsConfirm, /恢复前系统会再次完整校验这份备份并建立保护版本/);
    assert.match(backdropsConfirm, /如果恢复失败，系统会自动尝试恢复到恢复前的状态/);
    assert.equal(banned.test(backdropsConfirm), false);
    assert.equal(backdropsConfirm.includes(items[3].fileName), false);

    // Style packs (auto-recovered orphan record)
    const styleResult = await collectConfirm(rowByFileName(panel, items[2].fileName), '恢复');
    assert.equal(styleResult.messages.length, 1);
    assert.equal(styleResult.restoreCalls, 0);
    const styleConfirm = styleResult.messages[0];
    assert.equal(styleConfirm.startsWith('确定恢复这份样式包备份吗？'), true);
    assert.match(styleConfirm, /恢复版本：.+自动找回的孤儿备份/);
    assert.match(styleConfirm, /会影响：恢复备份中的样式包，并补齐这些样式包实际引用的自定义特效、图片\/形状底衬、CSS底衬和背景图片/);
    assert.match(styleConfirm, /不会影响：其他类别和作品数据不会被改动；当前独有的风格包和分类会保留/);
    assert.match(styleConfirm, /同内容资源优先复用/);
    assert.match(styleConfirm, /不会覆盖当前资源/);
    assert.match(styleConfirm, /自动更新样式包引用/);
    assert.match(styleConfirm, /恢复前系统会再次完整校验这份备份并建立保护版本/);
    assert.match(styleConfirm, /如果恢复失败，系统会自动尝试恢复到恢复前的状态/);
    assert.equal(banned.test(styleConfirm), false);
    assert.equal(styleConfirm.includes(items[2].fileName), false);
    assert.equal(/分配新ID|引用ID调整/.test(styleConfirm), false, '恢复确认不得直接展示ID重映射类内部术语');
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('UI-03: interrupted-recovery confirmation keeps dependency warning and hides internal names', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-ui03-journal-confirm-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>UI-03 journal confirm</title>');
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(pathToFileURL(html).href);
    const items = buildFixtureItems();
    await openFixture(page, items, {
      pendingJournal: {
        version: 1,
        category: 'style_packs',
        operationId: 'ui03-pending-operation',
        phase: 'applying',
        protectionBackupId: 'ui03-style-protection',
        protectionFileName: items[1].fileName,
        protectionDescription: items[1].description,
        stageDatabaseNames: []
      }
    });
    const panel = await openPanel(page);

    // Pending journal keeps the target-category gate: only the matching protection point is restorable.
    assert.equal(await panel.getByRole('button', { name: '恢复保护点' }).count(), 1);
    assert.equal(await panel.getByRole('button', { name: '恢复', exact: true }).evaluateAll(nodes => nodes.length > 0 && nodes.every(node => node.disabled)), true);
    assert.deepEqual(await panel.getByRole('button', { name: '删除备份' }).evaluateAll(nodes => nodes.map(node => node.disabled)),
      items.map(() => true));

    const protectionRow = rowByFileName(panel, items[1].fileName);
    await protectionRow.getByRole('button', { name: '恢复保护点' }).click();
    const result = await page.evaluate(() => ({
      messages: window.__confirmMessages.slice(),
      restoreCalls: window.__restoreCalls,
      journal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1')
    }));
    assert.equal(result.messages.length, 1);
    assert.equal(result.restoreCalls, 0);
    assert.ok(result.journal, '取消确认不得清除待恢复记录');
    const message = result.messages[0];
    assert.equal(message.startsWith('检测到上次样式包恢复中断。现在将恢复到操作前的保护版本'), true);
    assert.match(message, /恢复版本：.+恢复前保护点 · 样式包/);
    assert.match(message, /只影响样式包，其他类别数据会保留/);
    assert.match(message, /上次恢复新增的依赖资源可能继续保留，不会自动删除/);
    assert.equal(/\.dycbak|journal|sidecar|分段|隔离暂存库|manifest|SHA-256|重映射/.test(message), false);
    assert.equal(message.includes(items[1].fileName), false);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('UI-03: restore success messages only state category, version, completion and next step while diagnostics go to logs', { timeout: 40000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-ui03-success-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>UI-03 success</title>');
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(pathToFileURL(html).href);
    const items = buildFixtureItems();
    await openFixture(page, items, {
      restoreStubs: {
        stylePacks: {
          restored: true,
          category: 'style_packs',
          protection: { fileName: '20261217-120000-style-packs-99999999-9999-4999-8999-999999999999.dycbak' },
          restoredPackCount: 2,
          retainedCurrentOnlyPackCount: 1,
          dependencySummary: { addedCount: 3, reusedCount: 1, remappedCount: 2 },
          cleanupWarnings: ['__phase0_restore__ui03-stage：合成清理失败'],
          uiWarning: '合成界面刷新提示',
          journalWarning: '合成操作记录清理提示'
        },
        effects: {
          restored: true,
          category: 'effects',
          protection: { fileName: '20261217-120000-effects-88888888-8888-4888-8888-888888888888.dycbak' },
          restoredEffectCount: 3,
          retainedHiddenEffectCount: 2
        }
      }
    });
    const panel = await openPanel(page);

    const waitForStatus = async pattern => {
      await page.waitForFunction(text => {
        const node = document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]');
        return Boolean(node) && new RegExp(text).test(node.textContent);
      }, pattern, { timeout: 10000 });
      return await panel.getByRole('status').textContent();
    };
    const styleProtectionFileName = '20261217-120000-style-packs-99999999-9999-4999-8999-999999999999.dycbak';
    const effectsProtectionFileName = '20261217-120000-effects-88888888-8888-4888-8888-888888888888.dycbak';
    const banned = /\.meta\.json|恢复风格包：|恢复特效：|当前独有风格包：|依赖资源：|引用ID调整|恢复前保护点：|隐藏保留|隔离暂存库|隔离数据库|__phase0_restore__|journal|sidecar|分段|记录数量/;

    // Style-pack success: simplified text, undo hint bound to the exact protection file name, diagnostics only in console log.
    await page.evaluate(() => { window.__confirmDecision = true; });
    await rowByFileName(panel, items[2].fileName).getByRole('button', { name: '恢复' }).click();
    const styleStatus = await waitForStatus('样式包恢复成功');
    assert.equal(styleStatus.startsWith('样式包恢复成功。\n恢复版本：'), true);
    assert.match(styleStatus, /恢复版本：.+自动找回的孤儿备份/);
    assert.equal(styleStatus.includes('如需撤销本次恢复，请在历史记录中展开“详情”，找到“文件：' + styleProtectionFileName + '”的记录，点击“撤销恢复”。'), true,
      '撤销指引必须绑定本次恢复生成的保护点文件名');
    assert.equal(styleStatus.includes('“文件：' + items[2].fileName + '”'), false, '撤销指引不得指向被恢复的普通备份自身');
    assert.equal(banned.test(styleStatus), false, '成功提示不得展示内部数量、隔离库或journal/sidecar状态');
    assert.equal(styleStatus.includes(items[2].fileName), false);
    assert.match(styleStatus, /仍有临时恢复数据未能自动清理/);
    assert.match(styleStatus, /界面刷新提示：合成界面刷新提示/);
    assert.match(styleStatus, /恢复操作记录尚未清理/);

    const diagnostics = await page.evaluate(() => ({
      warnings: window.__warnings,
      restoreCalls: window.__restoreCalls
    }));
    assert.equal(diagnostics.restoreCalls, 1);
    assert.equal(diagnostics.warnings.length, 1, '底层诊断信息必须保留到日志');
    const logged = diagnostics.warnings[0][1];
    assert.equal(logged.category, 'style_packs');
    assert.equal(logged.backupId, 'ui03-orphan');
    assert.deepEqual(logged.cleanupWarnings, ['__phase0_restore__ui03-stage：合成清理失败']);
    assert.equal(logged.uiWarning, '合成界面刷新提示');
    assert.equal(logged.journalWarning, '合成操作记录清理提示');

    // Effects success: also simplified, undo hint bound to the exact protection file name.
    await rowByFileName(panel, items[0].fileName).getByRole('button', { name: '恢复' }).click();
    const effectsStatus = await waitForStatus('特效恢复成功');
    assert.equal(effectsStatus.startsWith('特效恢复成功。\n恢复版本：'), true);
    assert.match(effectsStatus, /恢复版本：.+主视图精简验证/);
    assert.equal(effectsStatus.includes('如需撤销本次恢复，请在历史记录中展开“详情”，找到“文件：' + effectsProtectionFileName + '”的记录，点击“撤销恢复”。'), true);
    assert.equal(banned.test(effectsStatus), false);
    assert.equal(effectsStatus.includes(items[0].fileName), false);
    assert.equal(/恢复特效：|新增特效：|隐藏保留/.test(effectsStatus), false);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('UI-03: delete confirmations keep second confirmation, protection warning and controlled deletion after details expansion', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-ui03-delete-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>UI-03 delete</title>');
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(pathToFileURL(html).href);
    const items = buildFixtureItems();
    await openFixture(page, items);
    await page.evaluate(() => {
      window.LocalBackupCenterDelete = {
        async deleteBackupFiles(directory, meta) {
          directory.removeCalls.push(meta.fileName + '.meta.json');
          directory.handles.delete(meta.fileName + '.meta.json');
          directory.removeCalls.push(meta.fileName);
          directory.handles.delete(meta.fileName);
        }
      };
    });
    const panel = await openPanel(page);

    // Expanding details must not hide or weaken the protection-point deletion warning.
    const protectionRow = rowByFileName(panel, items[1].fileName);
    await protectionRow.locator('summary').click();
    assert.equal(await protectionRow.locator('details').evaluate(node => node.open), true);

    const protectionTime = (await protectionRow.locator('strong').innerText()).split(' · ')[0];
    await protectionRow.getByRole('button', { name: '删除备份' }).click();
    const cancelState = await page.evaluate(() => ({
      messages: window.__confirmMessages.slice(),
      removeCalls: window.__syntheticDirectory.removeCalls.slice(),
      writes: window.__fileWrites.length
    }));
    assert.equal(cancelState.messages.length, 1, '删除必须二次确认，每次只弹出一次确认');
    assert.equal(cancelState.messages[0],
      '永久删除这份本机样式包备份？\n' +
      '备份时间：' + protectionTime + '\n' +
      '备份类别：样式包\n' +
      '备份说明：' + items[1].description + '\n' +
      '文件：' + items[1].fileName + '\n' +
      '删除后无法恢复这份备份。不会删除当前项目数据，也不会影响其他备份。\n\n' +
      '注意：这是恢复前保护点。删除后，将无法通过它撤销对应的恢复操作。');
    assert.deepEqual(cancelState.removeCalls, [], '取消删除不得删除任何文件');
    assert.equal(cancelState.writes, 0);

    // Normal backup deletion has no protection warning but still requires confirmation.
    const normalRow = rowByFileName(panel, items[0].fileName);
    const normalTime = (await normalRow.locator('strong').innerText()).split(' · ')[0];
    await normalRow.getByRole('button', { name: '删除备份' }).click();
    const normalState = await page.evaluate(() => ({
      messages: window.__confirmMessages.slice(),
      removeCalls: window.__syntheticDirectory.removeCalls.slice()
    }));
    assert.equal(normalState.messages.length, 2);
    assert.equal(normalState.messages[1],
      '永久删除这份本机特效备份？\n' +
      '备份时间：' + normalTime + '\n' +
      '备份类别：特效\n' +
      '备份说明：' + items[0].description + '\n' +
      '文件：' + items[0].fileName + '\n' +
      '删除后无法恢复这份备份。不会删除当前项目数据，也不会影响其他备份。');
    assert.deepEqual(normalState.removeCalls, []);

    // Confirm the protection deletion: only its own archive and sidecar are removed.
    await page.evaluate(() => {
      window.__confirmMessages = [];
      window.__confirmDecision = true;
    });
    await rowByFileName(panel, items[1].fileName).getByRole('button', { name: '删除备份' }).click();
    await page.waitForFunction(() => {
      const node = document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]');
      return Boolean(node) && node.textContent.includes('所选备份及其历史索引已删除');
    });
    const deleted = await page.evaluate(() => ({
      messages: window.__confirmMessages.slice(),
      removeCalls: window.__syntheticDirectory.removeCalls.slice(),
      remaining: Array.from(window.__syntheticDirectory.handles.keys()).sort()
    }));
    assert.equal(deleted.messages.length, 1);
    assert.deepEqual(deleted.removeCalls, [items[1].fileName + '.meta.json', items[1].fileName]);
    assert.equal(deleted.remaining.includes(items[1].fileName), false);
    assert.equal(deleted.remaining.includes(items[1].fileName + '.meta.json'), false);
    for (const item of items.filter((_, index) => index !== 1)) {
      assert.equal(deleted.remaining.includes(item.fileName + '.meta.json'), true, '不得误删其他备份索引：' + item.fileName);
      if (item.byteLength > 0) {
        assert.equal(deleted.remaining.includes(item.fileName), true, '不得误删其他备份：' + item.fileName);
      } else {
        assert.equal(deleted.remaining.includes(item.fileName), false, '未校验记录本身没有归档文件');
      }
    }
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
