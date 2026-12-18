import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

// UI-07: delete confirmation must show which record is being deleted (time, category,
// description, file name), clearly state that the backup cannot be recovered after deletion,
// keep the protection-point warning separated by a blank line, and keep the single-confirm
// cancel/confirm semantics and delete backend unchanged.
// All fixtures are synthetic files and stubs inside an isolated temp page; no real user data,
// real backup directory or original project database is touched.

const UI_SCRIPT = path.resolve(process.cwd(), '../../js/local-backup-center-ui.js');

const EFFECTS_A = '20261217-100000-effects-11111111-1111-4111-8111-111111111111.dycbak';
const BACKDROPS_B = '20261217-110000-backdrops-22222222-2222-4222-8222-222222222222.dycbak';
const STYLE_C = '20261217-120000-style-packs-33333333-3333-4333-8333-333333333333.dycbak';
const EMPTY_D = '20261217-130000-effects-44444444-4444-4444-8444-444444444444.dycbak';
const RAW_E = '20261217-150000-effects-66666666-6666-4666-8666-666666666666.dycbak';
const PROTECTION_F = '20261217-140000-style-packs-55555555-5555-4555-8555-555555555555.dycbak';

const CATEGORY_LABELS = Object.freeze({ effects: '特效', backdrops: '底衬', style_packs: '样式包' });
const PROTECTION_WARNING = '注意：这是恢复前保护点。删除后，将无法通过它撤销对应的恢复操作。';

function makeMeta(item) {
  return {
    version: 1,
    category: item.category,
    backupId: 'ui07-' + item.fileName,
    createdAt: item.createdAt,
    description: item.description,
    fileName: item.fileName,
    byteLength: 64,
    recordCount: 2,
    chunkCount: 1,
    verified: true,
    verifiedAt: '2026-12-17T10:05:00.000Z',
    isProtection: Boolean(item.isProtection)
  };
}

function buildFixtureItems() {
  return [
    { category: 'effects', fileName: EFFECTS_A, createdAt: '2026-12-17T10:00:00.000Z', description: '特效正常说明' },
    { category: 'backdrops', fileName: BACKDROPS_B, createdAt: '2026-12-17T11:00:00.000Z', description: '底衬正常说明' },
    { category: 'style_packs', fileName: STYLE_C, createdAt: '2026-12-17T12:00:00.000Z', description: '样式包正常说明' },
    { category: 'effects', fileName: EMPTY_D, createdAt: '2026-12-17T13:00:00.000Z', description: '   ' },
    { category: 'effects', fileName: RAW_E, createdAt: '2026-12-17T15:00:00.000Z', description: '  保留首尾空格与符号 100% & "引号" 的说明  ' },
    { category: 'style_packs', fileName: PROTECTION_F, createdAt: '2026-12-17T14:00:00.000Z', description: '恢复前保护点 · 样式包', isProtection: true }
  ];
}

function pickItems(fileNames) {
  const all = buildFixtureItems();
  return fileNames.map(fileName => {
    const item = all.find(candidate => candidate.fileName === fileName);
    assert.ok(item, 'missing fixture item ' + fileName);
    return item;
  });
}

function expectedMessage(meta) {
  const categoryLabel = CATEGORY_LABELS[meta.category];
  const description = meta.description.trim() ? meta.description : '（未填写备份说明）';
  return '永久删除这份本机' + categoryLabel + '备份？\n' +
    '备份时间：' + meta.timeText + '\n' +
    '备份类别：' + categoryLabel + '\n' +
    '备份说明：' + description + '\n' +
    '文件：' + meta.fileName + '\n' +
    '删除后无法恢复这份备份。不会删除当前项目数据，也不会影响其他备份。' +
    (meta.isProtection ? '\n\n' + PROTECTION_WARNING : '');
}

function assertNoInternalTerms(message, label) {
  assert.equal(/journal|sidecar|SHA-256|隔离库|隔离暂存库|manifest|归档格式/i.test(message), false,
    label + ' 不得显示内部术语');
}

function assertRealNewlines(message, label) {
  assert.ok(message.includes('\n'), label + ' 必须包含真实换行');
  assert.equal(message.includes('\\n'), false, label + ' 不得包含字面量反斜杠n');
}

async function preparePage(page, items) {
  await page.evaluate(({ items }) => {
    const files = new Map();
    const metaByName = {};
    for (const item of items) {
      const meta = { version: 1, ...item };
      metaByName[meta.fileName] = meta;
      files.set(meta.fileName + '.meta.json', new File([JSON.stringify(meta)], meta.fileName + '.meta.json', { type: 'application/json' }));
      files.set(meta.fileName, new File(['synthetic-archive:' + meta.fileName], meta.fileName, { type: 'application/octet-stream' }));
    }
    window.__metaByName = metaByName;
    window.__fileWrites = [];
    window.__deleteCalls = [];
    window.__deleteFail = false;
    window.__confirmMessages = [];
    window.__confirmDecision = false;
    window.__warnings = [];
    try { window.localStorage.setItem('ui07_live_sentinel', 'unchanged'); } catch (_) {}

    class FakeFileHandle {
      constructor(dir, name) { this.kind = 'file'; this.dir = dir; this.name = name; }
      async getFile() {
        const file = this.dir._files.get(this.name);
        if (!file) throw new DOMException('file not found', 'NotFoundError');
        return file;
      }
      async createWritable() {
        const dir = this.dir;
        const name = this.name;
        window.__fileWrites.push(name);
        let content = '';
        return {
          async write(chunk) { content += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk); },
          async close() { dir._files.set(name, new File([content], name, { type: 'application/json' })); },
          async abort() { content = ''; }
        };
      }
    }

    class FakeDirectoryHandle {
      constructor() {
        this.kind = 'directory';
        this.name = 'Synthetic UI-07 folder';
        this._files = files;
        this.entriesCalls = 0;
        this.createCalls = 0;
        this.removeCalls = [];
      }
      async requestPermission() { return 'granted'; }
      async *entries() {
        this.entriesCalls++;
        for (const [name] of Array.from(this._files.entries())) {
          yield [name, new FakeFileHandle(this, name)];
        }
      }
      async getFileHandle(name, opts) {
        if (!this._files.has(name)) {
          if (!(opts && opts.create)) throw new DOMException('file not found', 'NotFoundError');
          this.createCalls++;
          this._files.set(name, new File([], name, { type: 'application/json' }));
        }
        return new FakeFileHandle(this, name);
      }
      async removeEntry(name) {
        this.removeCalls.push(name);
        if (!this._files.delete(name)) throw new DOMException('file not found', 'NotFoundError');
      }
    }

    window.__dir = new FakeDirectoryHandle();
    window.showDirectoryPicker = async () => window.__dir;
    window.confirm = message => {
      window.__confirmMessages.push(message);
      return window.__confirmDecision;
    };
    window.console.warn = (...args) => { window.__warnings.push(args); };
    window.BackdropPhase0ArchiveRestore = {
      async verify(file) { throw new Error('unexpected archive verify for synthetic UI-07 fixture: ' + file.name); }
    };
    window.LocalBackupCenterDelete = {
      async deleteBackupFiles(directory, meta) {
        window.__deleteCalls.push(meta.fileName);
        if (window.__deleteFail) throw new Error('synthetic delete failure');
        await directory.removeEntry(meta.metaFileName || (meta.fileName + '.meta.json'));
        await directory.removeEntry(meta.fileName);
      }
    };
  }, { items: items.map(makeMeta) });
}

async function withPage(items, run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-ui07-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>UI-07 delete confirmation</title>');
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(pathToFileURL(html).href);
    await preparePage(page, items);
    await page.addScriptTag({ path: UI_SCRIPT });
    await page.getByRole('button', { name: '本地备份中心' }).click();
    const panel = page.getByRole('dialog', { name: '本地备份中心' });
    await panel.getByRole('button', { name: '选择备份文件夹' }).click();
    await page.waitForFunction(() => {
      const node = document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]');
      return Boolean(node) && node.textContent.includes('历史记录已刷新');
    });
    await run({ page, panel });
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}

function rowByFileName(panel, fileName) {
  return panel.locator('div[data-file-name="' + fileName + '"]');
}

async function snapshot(page) {
  return await page.evaluate(async () => {
    const panel = document.querySelector('[role="dialog"][aria-label="本地备份中心"]');
    const files = [];
    for (const [name, file] of window.__dir._files.entries()) {
      files.push({ name, text: await file.text() });
    }
    files.sort((a, b) => a.name.localeCompare(b.name));
    let storage = null;
    try {
      storage = Object.entries(window.localStorage).sort(([a], [b]) => a.localeCompare(b));
    } catch (_) {}
    return {
      status: panel.querySelector('[role="status"]').textContent,
      rows: Array.from(panel.querySelectorAll('div[data-file-name]')).map(row => ({
        fileName: row.getAttribute('data-file-name'),
        title: row.querySelector('strong').textContent,
        deleteDisabled: row.querySelector('button[data-action="delete"]').disabled,
        deleteText: row.querySelector('button[data-action="delete"]').textContent
      })),
      files,
      storage,
      removeCalls: window.__dir.removeCalls.slice(),
      entriesCalls: window.__dir.entriesCalls,
      deleteCalls: window.__deleteCalls.slice(),
      writes: window.__fileWrites.slice(),
      confirmMessages: window.__confirmMessages.slice()
    };
  });
}

async function clickDelete(panel, fileName) {
  await rowByFileName(panel, fileName).getByRole('button', { name: '删除备份' }).click();
}

function titleTimeOf(ui, fileName) {
  const row = ui.rows.find(item => item.fileName === fileName);
  assert.ok(row, 'missing row ' + fileName);
  const parts = row.title.split(' · ');
  assert.equal(parts.length, 2, 'row title must be 时间 · 类别: ' + row.title);
  return parts[0];
}

test('UI-07: delete confirmation shows time, category, description, file name and irreversibility for all categories', { timeout: 30000 }, async () => {
  const items = pickItems([EFFECTS_A, BACKDROPS_B, STYLE_C]);
  await withPage(items, async ({ page, panel }) => {
    const before = await snapshot(page);
    const metas = items.map(makeMeta);
    for (let index = 0; index < metas.length; index++) {
      const meta = metas[index];
      await page.evaluate(() => { window.__confirmDecision = false; });
      await clickDelete(panel, meta.fileName);
      const ui = await snapshot(page);
      const categoryLabel = CATEGORY_LABELS[meta.category];
      const timeText = titleTimeOf(ui, meta.fileName);
      assert.equal(ui.confirmMessages.length, index + 1, '每次删除只能弹出一次确认');
      const message = ui.confirmMessages[ui.confirmMessages.length - 1];
      assert.equal(message, expectedMessage({ ...meta, timeText }), categoryLabel + ' 删除确认完整文案不正确');
      assert.match(message, new RegExp('^永久删除这份本机' + categoryLabel + '备份？\\n备份时间：'));
      assert.ok(message.includes('备份时间：' + timeText), categoryLabel + ' 备份时间必须与历史列表显示一致');
      assert.ok(message.includes('备份类别：' + categoryLabel), categoryLabel + ' 必须显示正确类别');
      assert.ok(message.includes('备份说明：' + meta.description), categoryLabel + ' 必须显示备份说明');
      assert.ok(message.includes('文件：' + meta.fileName), categoryLabel + ' 必须显示正确文件名');
      assert.ok(message.includes('删除后无法恢复这份备份。'), categoryLabel + ' 必须明确删除后无法恢复');
      assert.ok(message.includes('不会删除当前项目数据，也不会影响其他备份。'));
      assert.equal(message.includes('恢复前保护点'), false, '普通备份确认不得出现保护点警告');
      assertRealNewlines(message, categoryLabel);
      assertNoInternalTerms(message, categoryLabel);
      assert.deepEqual(ui.removeCalls, [], '取消删除不得删除任何文件');
      assert.deepEqual(ui.deleteCalls, [], '取消删除不得调用删除模块');
      assert.deepEqual(ui.writes, [], '取消删除不得写入任何文件');
    }
    const after = await snapshot(page);
    assert.deepEqual(after.files, before.files, '取消删除后目录文件必须完全不变');
    assert.deepEqual(after.storage, before.storage, '取消删除后实时存储必须不变');
    assert.deepEqual(after.rows.map(row => row.fileName).sort(), items.map(item => item.fileName).sort());
  });
});

test('UI-07: empty description falls back and normal description is shown verbatim', { timeout: 30000 }, async () => {
  const items = pickItems([EMPTY_D, RAW_E]);
  await withPage(items, async ({ page, panel }) => {
    const before = await snapshot(page);

    await clickDelete(panel, EMPTY_D);
    let ui = await snapshot(page);
    let timeText = titleTimeOf(ui, EMPTY_D);
    let message = ui.confirmMessages[0];
    assert.equal(message, expectedMessage({ ...makeMeta(items[0]), timeText }), '空说明回退文案不正确');
    assert.ok(message.includes('备份说明：（未填写备份说明）'), '空白说明必须回退为未填写提示');
    assert.equal(message.includes('备份说明：   \n'), false);
    assertRealNewlines(message, '空说明');
    assertNoInternalTerms(message, '空说明');

    await clickDelete(panel, RAW_E);
    ui = await snapshot(page);
    timeText = titleTimeOf(ui, RAW_E);
    message = ui.confirmMessages[1];
    assert.equal(message, expectedMessage({ ...makeMeta(items[1]), timeText }), '正常说明必须原样显示');
    assert.ok(message.includes('备份说明：' + items[1].description + '\n'), '正常说明不得被裁剪或改写');
    assertRealNewlines(message, '正常说明');
    assertNoInternalTerms(message, '正常说明');

    const after = await snapshot(page);
    assert.deepEqual(after.files, before.files);
    assert.deepEqual(after.storage, before.storage);
    assert.deepEqual(after.removeCalls, []);
    assert.deepEqual(after.writes, []);
  });
});

test('UI-07: protection point warning stays complete and blank-line separated, and cancel has no side effects', { timeout: 30000 }, async () => {
  const items = pickItems([STYLE_C, PROTECTION_F]);
  await withPage(items, async ({ page, panel }) => {
    const before = await snapshot(page);

    await clickDelete(panel, PROTECTION_F);
    const ui = await snapshot(page);
    assert.equal(ui.confirmMessages.length, 1, '删除保护点仍只确认一次');
    const timeText = titleTimeOf(ui, PROTECTION_F);
    const message = ui.confirmMessages[0];
    assert.equal(message, expectedMessage({ ...makeMeta(items[1]), timeText }), '保护点删除确认文案不正确');
    assert.equal(message.endsWith('\n\n' + PROTECTION_WARNING), true, '保护点警告必须完整保留并以空行分隔');
    assert.equal(message.includes('恢复前保护点。删除后，将无法通过它撤销对应的恢复操作。'), true);
    assert.equal(message.includes('删除后无法恢复这份备份。'), true);
    assertRealNewlines(message, '保护点');
    assertNoInternalTerms(message, '保护点');

    await clickDelete(panel, STYLE_C);
    const normalMessage = (await snapshot(page)).confirmMessages[1];
    assert.equal(normalMessage.includes(PROTECTION_WARNING), false, '普通备份不得出现保护点警告');

    const after = await snapshot(page);
    assert.deepEqual(after.files, before.files, '取消删除不得改动任何文件');
    assert.deepEqual(after.storage, before.storage, '取消删除不得改动实时存储');
    assert.deepEqual(after.removeCalls, [], '取消删除不得删除任何文件或索引');
    assert.deepEqual(after.deleteCalls, [], '取消删除不得调用删除模块');
    assert.deepEqual(after.writes, [], '取消删除不得写入任何文件');
    assert.deepEqual(after.rows.map(row => row.fileName).sort(), items.map(item => item.fileName).sort());
  });
});

test('UI-07: confirming deletion removes only the selected record and keeps other backups and protection points', { timeout: 30000 }, async () => {
  const items = pickItems([EFFECTS_A, STYLE_C, PROTECTION_F]);
  await withPage(items, async ({ page, panel }) => {
    const before = await snapshot(page);
    await page.evaluate(() => { window.__confirmDecision = true; });

    await clickDelete(panel, STYLE_C);
    await page.waitForFunction(() => {
      const node = document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]');
      return Boolean(node) && node.textContent.includes('所选备份及其历史索引已删除');
    });
    const after = await snapshot(page);
    assert.equal(after.confirmMessages.length, 1, '确认删除只允许一次确认');
    assert.deepEqual(after.deleteCalls, [STYLE_C], '只允许调用一次删除模块且只删除选中记录');
    assert.deepEqual(after.removeCalls, [STYLE_C + '.meta.json', STYLE_C], '只删除选中记录的索引与归档');
    assert.equal(after.status, '所选备份及其历史索引已删除；当前项目数据和其他备份未修改。');
    assert.equal(after.files.some(entry => entry.name === STYLE_C || entry.name === STYLE_C + '.meta.json'), false);
    for (const keep of [EFFECTS_A, PROTECTION_F]) {
      assert.deepEqual(after.files.find(entry => entry.name === keep), before.files.find(entry => entry.name === keep), '不得改动其他备份归档：' + keep);
      assert.deepEqual(after.files.find(entry => entry.name === keep + '.meta.json'), before.files.find(entry => entry.name === keep + '.meta.json'), '不得改动其他备份索引：' + keep);
    }
    assert.deepEqual(after.storage, before.storage, '删除备份不得改动实时存储');
    assert.deepEqual(after.writes, [], '删除备份不得改写任何备份文件');
    assert.deepEqual(after.rows.map(row => row.fileName).sort(), [EFFECTS_A, PROTECTION_F].sort(), '其他备份与保护点必须仍保留在历史记录中');
    assert.equal(await rowByFileName(panel, PROTECTION_F).getByRole('button', { name: '撤销恢复' }).count(), 1, '保护点必须仍然可用，不得被误删');
  });
});

test('UI-07: delete failure keeps existing failure handling semantics and leaves files unchanged', { timeout: 30000 }, async () => {
  const items = pickItems([EFFECTS_A, PROTECTION_F]);
  await withPage(items, async ({ page, panel }) => {
    const before = await snapshot(page);
    await page.evaluate(() => {
      window.__confirmDecision = true;
      window.__deleteFail = true;
    });

    await clickDelete(panel, EFFECTS_A);
    await page.waitForFunction(() => {
      const node = document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]');
      return Boolean(node) && node.textContent.includes('删除备份未完成');
    });
    const after = await snapshot(page);
    assert.equal(after.confirmMessages.length, 1);
    assert.match(after.confirmMessages[0], /^永久删除这份本机特效备份？\n备份时间：/);
    assert.ok(after.confirmMessages[0].includes('删除后无法恢复这份备份。'));
    assert.deepEqual(after.deleteCalls, [EFFECTS_A], '确认后只调用一次删除模块');
    assert.equal(after.status,
      '删除备份未完成：系统无法确认所有相关文件均已删除。请刷新历史记录核对；仍存在的文件会继续保留，不会误报为已删除。\n' +
      '如果归档文件仍存在，刷新历史记录后会重新核验并找回，不会把未删除文件误报为已删除。');
    assert.equal(/所选备份及其历史索引已删除|当前项目数据和其他备份未修改/.test(after.status), false, '删除失败不得显示成功文案');
    assert.deepEqual(after.removeCalls, [], '删除模块抛错时不得删除任何文件');
    assert.deepEqual(after.files, before.files, '删除失败后文件与索引必须完全不变');
    assert.deepEqual(after.storage, before.storage, '删除失败后实时存储必须不变');
    assert.deepEqual(after.writes, []);
    assert.equal(after.entriesCalls - before.entriesCalls, 2, '删除失败后仍按原逻辑尝试刷新一次历史（一次刷新含两轮目录扫描）');
    assert.deepEqual(after.rows.map(row => row.fileName).sort(), [EFFECTS_A, PROTECTION_F].sort());
    const effectsRow = after.rows.find(row => row.fileName === EFFECTS_A);
    assert.equal(effectsRow.deleteDisabled, false, '失败后必须解除 busy 并恢复删除按钮可用');
    assert.equal(effectsRow.deleteText, '删除备份');
  });
});
