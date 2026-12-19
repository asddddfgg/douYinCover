import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

// UI-03 fix: undo hint must bind to the exact protection point created by THIS restore.
// All fixtures are synthetic files in a temp directory; no real user data is touched.

const UI_SCRIPT = path.resolve(process.cwd(), '../../js/local-backup-center-ui.js');

const NORMAL_A = '20261217-090000-style-packs-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.dycbak';
const NORMAL_B = '20261217-100000-style-packs-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.dycbak';
const PROT_OLD_1 = '20261216-080000-style-packs-11111111-1111-4111-8111-111111111111.dycbak';
const PROT_OLD_2 = '20261217-080000-style-packs-22222222-2222-4222-8222-222222222222.dycbak';
const NORMAL_C = '20261217-070000-effects-cccccccc-cccc-4ccc-8ccc-cccccccccccc.dycbak';
const NORMAL_D = '20261217-110000-backdrops-dddddddd-dddd-4ddd-8ddd-dddddddddddd.dycbak';
const PROT_NEW_3 = '20261217-120000-style-packs-33333333-3333-4333-8333-333333333333.dycbak';
const PROT_NEW_4 = '20261217-130000-style-packs-44444444-4444-4444-8444-444444444444.dycbak';
const PROT_NEW_5 = '20261217-140000-effects-55555555-5555-4555-8555-555555555555.dycbak';
const PROT_NEW_6 = '20261217-150000-style-packs-66666666-6666-4666-8666-666666666666.dycbak';

function baseItems() {
  const item = (overrides) => ({
    version: 1, byteLength: 8, recordCount: 1, verified: true, verifiedAt: '2026-12-17T00:00:00.000Z',
    isProtection: false, ...overrides
  });
  return [
    item({ category: 'style_packs', backupId: 'normal-a', fileName: NORMAL_A, createdAt: '2026-12-17T09:00:00.000Z', description: '备份A' }),
    item({ category: 'style_packs', backupId: 'normal-b', fileName: NORMAL_B, createdAt: '2026-12-17T10:00:00.000Z', description: '备份B' }),
    item({ category: 'style_packs', backupId: 'prot-1', fileName: PROT_OLD_1, createdAt: '2026-12-16T08:00:00.000Z', description: '恢复前保护点 · 样式包', isProtection: true }),
    item({ category: 'style_packs', backupId: 'prot-2', fileName: PROT_OLD_2, createdAt: '2026-12-17T08:00:00.000Z', description: '恢复前保护点 · 样式包', isProtection: true }),
    item({ category: 'effects', backupId: 'normal-c', fileName: NORMAL_C, createdAt: '2026-12-17T07:00:00.000Z', description: '特效备份C' }),
  ];
}

function protectionAction(category, fileName, backupId, createdAt) {
  return { protection: { fileName, backupId, createdAt, description: category === 'effects' ? '恢复前保护点 · 特效' : '恢复前保护点 · 样式包', isProtection: true } };
}

async function openFixture(page, items, options = {}) {
  await page.evaluate(({ items, options }) => {
    const files = [];
    for (const meta of items) {
      files.push([meta.fileName + '.meta.json', new File([JSON.stringify(meta)], meta.fileName + '.meta.json', { type: 'application/json' })]);
      files.push([meta.fileName, new File(['synthetic'], meta.fileName, { type: 'application/octet-stream' })]);
    }
    class FakeFileHandle {
      constructor(file) { this.kind = 'file'; this.name = file.name; this.file = file; }
      async getFile() { return this.file; }
    }
    class FakeDirectoryHandle {
      constructor() {
        this.kind = 'directory';
        this.name = 'Synthetic undo-hint folder';
        this.handles = new Map(files.map(([name, file]) => [name, new FakeFileHandle(file)]));
        this.removeCalls = [];
      }
      async requestPermission() { return 'granted'; }
      async *entries() { for (const [name, handle] of this.handles) yield [name, handle]; }
      async getFileHandle(name) {
        const handle = this.handles.get(name);
        if (!handle) throw new Error('synthetic file not found: ' + name);
        return handle;
      }
      async removeEntry(name) { this.removeCalls.push(name); this.handles.delete(name); }
    }
    window.__syntheticDirectory = new FakeDirectoryHandle();
    window.showDirectoryPicker = async () => window.__syntheticDirectory;
    window.__confirmMessages = [];
    window.__confirmDecision = true;
    window.confirm = message => { window.__confirmMessages.push(message); return window.__confirmDecision; };
    window.__restoreCalls = [];
    window.__restoreQueue = (options.queue || []).slice();
    const runStub = async category => {
      window.__restoreCalls.push(category);
      const next = window.__restoreQueue.shift();
      if (!next) throw new Error('unexpected restore call for ' + category);
      if (next.error) throw new Error(next.error);
      if (next.recovery) {
        // Mirror the real restore module: a completed interrupted-recovery clears the pending record.
        try { localStorage.removeItem('douyin_local_backup_center_pending_restore_v1'); } catch (_) {}
      }
      if (next.protection) {
        const meta = {
          version: 1, category, isProtection: true, verified: true, verifiedAt: next.protection.createdAt,
          byteLength: 8, recordCount: 1, ...next.protection
        };
        const directory = window.__syntheticDirectory;
        directory.handles.set(meta.fileName + '.meta.json',
          new FakeFileHandle(new File([JSON.stringify(meta)], meta.fileName + '.meta.json', { type: 'application/json' })));
        directory.handles.set(meta.fileName,
          new FakeFileHandle(new File(['synthetic'], meta.fileName, { type: 'application/octet-stream' })));
        return { restored: true, recovery: false, category, protection: meta, ...(next.resultExtra || {}) };
      }
      return {
        restored: true,
        recovery: Boolean(next.recovery),
        category,
        protection: next.recoveryProtection || next.emptyProtection || {},
        ...(next.resultExtra || {})
      };
    };
    window.LocalBackupCenterStylePacksRestore = { async restoreStylePacksFrom() { return await runStub('style_packs'); } };
    window.LocalBackupCenterBackdropsRestore = { async restoreBackdropsFrom() { return await runStub('backdrops'); } };
    window.LocalBackupCenterEffectsRestore = { async restoreEffectsFrom() { return await runStub('effects'); } };
    if (options.pendingJournal) {
      localStorage.setItem('douyin_local_backup_center_pending_restore_v1', JSON.stringify(options.pendingJournal));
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

const rowByFileName = (panel, fileName) => panel.locator('div[data-file-name="' + fileName + '"]');

async function waitForStatus(page, panel, pattern) {
  await page.waitForFunction(text => {
    const node = document.querySelector('[role="dialog"][aria-label="本地备份中心"] [role="status"]');
    return Boolean(node) && new RegExp(text).test(node.textContent);
  }, pattern, { timeout: 10000 });
  return await panel.getByRole('status').textContent();
}

const normalHint = fileName => '如需撤销本次恢复，请在历史记录中展开“详情”，找到“文件：' + fileName + '”的记录，点击“撤销恢复”。';
const undoHint = fileName => '本次撤销前的状态已保存为新的保护点。如需回到撤销前的状态，请在历史记录中展开“详情”，找到“文件：' + fileName + '”的记录，点击“撤销恢复”。';

test('UI-03 fix: undo hint binds to this restore\'s protection across same-name protections, repeated restores and sort orders', { timeout: 40000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-undo-hint-multi-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>undo hint multi</title>');
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(pathToFileURL(html).href);
    await openFixture(page, baseItems(), {
      queue: [
        protectionAction('style_packs', PROT_NEW_3, 'prot-3', '2026-12-17T12:00:00.000Z'),
        protectionAction('style_packs', PROT_NEW_4, 'prot-4', '2026-12-17T13:00:00.000Z'),
        protectionAction('style_packs', PROT_NEW_6, 'prot-6', '2026-12-17T15:00:00.000Z'),
        protectionAction('effects', PROT_NEW_5, 'prot-5', '2026-12-17T14:00:00.000Z')
      ]
    });
    const panel = await openPanel(page);
    const visibleFileNames = () => page.evaluate(() => Array.from(
      document.querySelectorAll('[role="dialog"][aria-label="本地备份中心"] div[data-file-name]')
    ).map(node => node.getAttribute('data-file-name')));

    // Two same-description protection points already coexist before any restore.
    assert.equal(await rowByFileName(panel, PROT_OLD_1).count(), 1);
    assert.equal(await rowByFileName(panel, PROT_OLD_2).count(), 1);
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).count(), 2);
    const sameName = await page.evaluate(names => names.map(name => {
      const row = document.querySelector('[role="dialog"][aria-label="本地备份中心"] div[data-file-name="' + name + '"]');
      return { description: row.querySelector('strong').nextElementSibling.textContent, buttons: Array.from(row.querySelectorAll('button')).map(b => b.textContent.trim()) };
    }), [PROT_OLD_1, PROT_OLD_2]);
    assert.deepEqual(sameName, [
      { description: '恢复前保护点 · 样式包', buttons: ['验证', '撤销恢复', '删除备份'] },
      { description: '恢复前保护点 · 样式包', buttons: ['验证', '撤销恢复', '删除备份'] }
    ]);

    // 1) First restore (B) must point to P3, never to the older same-name protections or the restored backup itself.
    await rowByFileName(panel, NORMAL_B).getByRole('button', { name: '恢复', exact: true }).click();
    const firstStatus = await waitForStatus(page, panel, '样式包恢复成功');
    assert.equal(firstStatus.includes(normalHint(PROT_NEW_3)), true, '成功提示必须精确指向本次生成的保护点 P3');
    for (const other of [PROT_OLD_1, PROT_OLD_2, NORMAL_B, NORMAL_A]) {
      assert.equal(firstStatus.includes('“文件：' + other + '”'), false, '撤销指引不得指向其他记录：' + other);
    }
    assert.equal(firstStatus.includes('找到说明为'), false, '不得仅凭同名说明文字定位保护点');
    assert.equal(firstStatus.includes('提示：当前有类别筛选或搜索条件'), false, '没有筛选或搜索时不应出现额外提示');
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).count(), 3);
    assert.equal(await rowByFileName(panel, PROT_NEW_3).getByRole('button', { name: '撤销恢复' }).count(), 1);
    // The protection's unique file name is visible in its own details area for manual lookup.
    await rowByFileName(panel, PROT_NEW_3).locator('summary').click();
    const detailsText = await rowByFileName(panel, PROT_NEW_3).locator('details').innerText();
    assert.equal(detailsText.includes('文件：' + PROT_NEW_3), true);
    assert.match(detailsText, /类型：恢复前保护点/);
    await rowByFileName(panel, PROT_NEW_3).locator('summary').click();

    // 2) Sorting oldest-first changes row order but never the identity the hint points at.
    const sort = panel.locator('select[aria-label="历史版本按时间排序"]');
    await sort.selectOption('oldest');
    const oldestOrder = await visibleFileNames();
    assert.equal(oldestOrder[0], PROT_OLD_1, '最早在前时旧保护点排在首位');
    assert.equal(oldestOrder[oldestOrder.length - 1], PROT_NEW_3);
    assert.equal(await rowByFileName(panel, PROT_NEW_3).count(), 1);
    assert.equal(await panel.getByRole('status').textContent(), firstStatus, '切换排序不得改变已显示的撤销指引');

    // 3) Restoring A while sorted oldest-first still points to the new protection P4, not P3/P2/P1.
    await rowByFileName(panel, NORMAL_A).getByRole('button', { name: '恢复', exact: true }).click();
    const secondStatus = await waitForStatus(page, panel, '样式包恢复成功');
    assert.equal(secondStatus.includes(normalHint(PROT_NEW_4)), true, '连续恢复后必须指向本次生成的 P4');
    for (const other of [PROT_NEW_3, PROT_OLD_2, PROT_OLD_1, NORMAL_A, NORMAL_B]) {
      assert.equal(secondStatus.includes('“文件：' + other + '”'), false, '连续恢复后不得指向旧记录：' + other);
    }
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).count(), 4);
    await sort.selectOption('newest');
    assert.equal((await visibleFileNames())[0], PROT_NEW_4, '最新在前时本次保护点排在首位');
    assert.equal(await rowByFileName(panel, PROT_NEW_4).count(), 1);

    // 4) Category filter active: hint still names the exact protection and adds the plain-language note.
    const filter = panel.locator('select[aria-label="按备份类别筛选历史版本"]');
    await filter.selectOption('style_packs');
    await rowByFileName(panel, NORMAL_B).getByRole('button', { name: '恢复', exact: true }).click();
    const thirdStatus = await waitForStatus(page, panel, '样式包恢复成功');
    assert.equal(thirdStatus.includes(normalHint(PROT_NEW_6)), true, '类别筛选下仍必须指向本次生成的 P6');
    for (const other of [PROT_NEW_4, PROT_NEW_3, PROT_OLD_2, PROT_OLD_1]) {
      assert.equal(thirdStatus.includes('“文件：' + other + '”'), false);
    }
    assert.equal(thirdStatus.includes('提示：当前有类别筛选或搜索条件，如果历史记录里看不到该保护点，请先把类别切回“全部”并清空搜索关键词。'), true);
    await filter.selectOption('all');

    // 5) Effects restore also binds to its own protection point (per-category protection file name).
    await rowByFileName(panel, NORMAL_C).getByRole('button', { name: '恢复', exact: true }).click();
    const effectsStatus = await waitForStatus(page, panel, '特效恢复成功');
    assert.equal(effectsStatus.includes(normalHint(PROT_NEW_5)), true, '特效恢复提示必须指向本次生成的特效保护点');
    assert.equal(effectsStatus.includes('“文件：' + PROT_NEW_6 + '”'), false);
    assert.equal(effectsStatus.includes('找到说明为'), false);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('UI-03 fix: hint identifies the protection even when search hides it, and undo restore points to the new protection', { timeout: 40000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-undo-hint-filter-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>undo hint filter</title>');
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(pathToFileURL(html).href);
    await openFixture(page, baseItems(), {
      queue: [
        protectionAction('style_packs', PROT_NEW_3, 'prot-3', '2026-12-17T12:00:00.000Z'),
        protectionAction('style_packs', PROT_NEW_4, 'prot-4', '2026-12-17T13:00:00.000Z')
      ]
    });
    const panel = await openPanel(page);
    const search = panel.locator('input[aria-label="搜索备份说明关键词"]');

    // Search shows only backup A; the protection points (different description) are hidden.
    await search.fill('备份A');
    assert.equal(await rowByFileName(panel, NORMAL_A).count(), 1);
    assert.equal(await rowByFileName(panel, PROT_OLD_1).count(), 0);
    assert.equal(await rowByFileName(panel, PROT_OLD_2).count(), 0);

    await rowByFileName(panel, NORMAL_A).getByRole('button', { name: '恢复', exact: true }).click();
    const hiddenStatus = await waitForStatus(page, panel, '样式包恢复成功');
    // 6) Target record is currently filtered out, yet the hint still identifies it uniquely by file name.
    assert.equal(hiddenStatus.includes(normalHint(PROT_NEW_3)), true);
    assert.equal(hiddenStatus.includes('“文件：' + PROT_OLD_1 + '”'), false);
    assert.equal(hiddenStatus.includes('“文件：' + PROT_OLD_2 + '”'), false);
    assert.equal(hiddenStatus.includes('找到说明为'), false);
    assert.equal(hiddenStatus.includes('提示：当前有类别筛选或搜索条件，如果历史记录里看不到该保护点，请先把类别切回“全部”并清空搜索关键词。'), true);
    assert.equal(await rowByFileName(panel, PROT_NEW_3).count(), 0, '当前搜索条件下保护点行确实不可见');

    // Clearing search reveals the exact row named by the hint.
    await search.fill('');
    assert.equal(await rowByFileName(panel, PROT_NEW_3).count(), 1);
    assert.equal(await rowByFileName(panel, PROT_NEW_3).getByRole('button', { name: '撤销恢复' }).count(), 1);

    // 7) Undo restore (restoring a protection point) creates yet another protection P4 and must point to P4 only.
    await rowByFileName(panel, PROT_NEW_3).getByRole('button', { name: '撤销恢复' }).click();
    const undoStatus = await waitForStatus(page, panel, '样式包恢复成功');
    assert.equal(undoStatus.includes(undoHint(PROT_NEW_4)), true, '撤销恢复后必须指向本次新生成的保护点 P4');
    assert.equal(undoStatus.includes('“文件：' + PROT_NEW_3 + '”'), false, '撤销恢复后不得再指向刚被恢复的旧保护点');
    assert.equal(undoStatus.includes('找到说明为'), false, '撤销恢复后不得出现基于同名说明的泛化指引');
    assert.equal(undoStatus.includes('可在历史版本中找到说明为'), false);
    assert.equal(undoStatus.includes('可在历史版本中'), false, '不得给出无法区分多个保护点的泛化位置描述');
    assert.equal(await panel.getByRole('button', { name: '撤销恢复' }).count(), 4);
    assert.equal(await rowByFileName(panel, PROT_NEW_4).getByRole('button', { name: '撤销恢复' }).count(), 1);
    const undoDetails = await page.evaluate(name => {
      const row = document.querySelector('[role="dialog"][aria-label="本地备份中心"] div[data-file-name="' + name + '"]');
      return row.querySelector('details').textContent;
    }, PROT_NEW_4);
    assert.equal(undoDetails.includes('文件：' + PROT_NEW_4), true);
    assert.match(undoDetails, /类型：恢复前保护点/);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('UI-03 fix: missing protection identity falls back safely and failures/recovery never show success or undo guidance', { timeout: 40000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-undo-hint-fallback-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>undo hint fallback</title>');
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(pathToFileURL(html).href);
    await openFixture(page, baseItems(), {
      queue: [
        { emptyProtection: true },
        { error: '恢复前样式包保护备份未通过验证，已取消恢复。' },
        { error: '合成保护点写入失败，已取消恢复。' }
      ]
    });
    const panel = await openPanel(page);

    // 8) Restore succeeded but the protection identity is missing: no vague target, only a safe details-based check.
    await rowByFileName(panel, NORMAL_B).getByRole('button', { name: '恢复', exact: true }).click();
    const fallbackStatus = await waitForStatus(page, panel, '样式包恢复成功');
    assert.equal(fallbackStatus.includes('本次恢复已生成恢复前保护点，但未能取得它的唯一标识。请在历史记录中展开“详情”，核对“类型：恢复前保护点”和“文件：”一栏，确认本次生成的保护版本后再点击“撤销恢复”。'), true);
    assert.equal(fallbackStatus.includes('找到说明为'), false, '不得退化为基于同名说明的指引');
    assert.equal(/“文件：[^”]+”/.test(fallbackStatus), false, '不得展示任何可能错误的保护点标识');
    for (const name of [NORMAL_A, NORMAL_B, PROT_OLD_1, PROT_OLD_2, NORMAL_C]) {
      assert.equal(fallbackStatus.includes(name), false);
    }

    // 9) Protection verification failure: restore fails, no success text and no undo guidance.
    await rowByFileName(panel, NORMAL_B).getByRole('button', { name: '恢复', exact: true }).click();
    const verifyFailedStatus = await waitForStatus(page, panel, '样式包恢复未完成');
    assert.equal(verifyFailedStatus.startsWith('样式包恢复未完成：恢复前样式包保护备份未通过验证，已取消恢复。'), true);
    assert.equal(/样式包恢复成功|撤销恢复|保护点已保存/.test(verifyFailedStatus), false);
    assert.equal(/“文件：[^”]+”/.test(verifyFailedStatus), false);

    // 10) Protection creation failure: same fail-closed presentation.
    await rowByFileName(panel, NORMAL_B).getByRole('button', { name: '恢复', exact: true }).click();
    const createFailedStatus = await waitForStatus(page, panel, '样式包恢复未完成');
    assert.equal(createFailedStatus.startsWith('样式包恢复未完成：合成保护点写入失败，已取消恢复。'), true);
    assert.equal(/样式包恢复成功|撤销恢复|保护点已保存/.test(createFailedStatus), false);
    assert.equal(/“文件：[^”]+”/.test(createFailedStatus), false);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('UI-03 fix: interrupted recovery success never shows a normal restore success or undo guidance', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-undo-hint-recovery-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>undo hint recovery</title>');
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(pathToFileURL(html).href);
    await openFixture(page, baseItems(), {
      pendingJournal: {
        version: 1,
        category: 'style_packs',
        operationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        phase: 'applying',
        protectionBackupId: 'prot-1',
        protectionFileName: PROT_OLD_1,
        protectionDescription: '恢复前保护点 · 样式包',
        stageDatabaseNames: [],
        stageOwnership: []
      },
      queue: [{ recovery: true, recoveryProtection: { fileName: PROT_OLD_1 } }]
    });
    const panel = await openPanel(page);

    // Pending journal gate: only the matching protection point is restorable.
    assert.equal(await panel.getByRole('button', { name: '恢复保护点' }).count(), 1);
    assert.equal(await rowByFileName(panel, PROT_OLD_1).getByRole('button', { name: '恢复保护点' }).count(), 1);
    assert.equal(await rowByFileName(panel, PROT_OLD_2).getByRole('button', { name: '撤销恢复' }).isDisabled(), true);

    await rowByFileName(panel, PROT_OLD_1).getByRole('button', { name: '恢复保护点' }).click();
    const recoveryStatus = await waitForStatus(page, panel, '上次中断的样式包恢复已安全回到保护版本');
    assert.equal(recoveryStatus.startsWith('上次中断的样式包恢复已安全回到保护版本。\n恢复版本：'), true);
    assert.match(recoveryStatus, /恢复版本：.+恢复前保护点 · 样式包/);
    assert.equal(/样式包恢复成功|撤销恢复|如需撤销|保护点已保存/.test(recoveryStatus), false, '中断恢复不得显示普通恢复成功或撤销指引');
    assert.equal(/“文件：[^”]+”/.test(recoveryStatus), false, '中断恢复不展示保护点标识指引');
    const state = await page.evaluate(() => ({
      journal: localStorage.getItem('douyin_local_backup_center_pending_restore_v1'),
      calls: window.__restoreCalls.slice()
    }));
    assert.equal(state.journal, null);
    assert.deepEqual(state.calls, ['style_packs']);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});


test('UI: restore-not-applied and rollback status use the selected category label for all restore categories', { timeout: 40000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-category-status-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>category restore status</title>');
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(pathToFileURL(html).href);
    const cases = [
      { file: NORMAL_C, label: '特效', flag: 'restoreNotApplied' },
      { file: NORMAL_D, label: '底衬', flag: 'restoreNotApplied' },
      { file: NORMAL_B, label: '样式包', flag: 'restoreNotApplied' },
      { file: NORMAL_C, label: '特效', flag: 'rolledBack' },
      { file: NORMAL_D, label: '底衬', flag: 'rolledBack' },
      { file: NORMAL_B, label: '样式包', flag: 'rolledBack' }
    ];
    const items = baseItems().concat({
      version: 1, byteLength: 8, recordCount: 1, verified: true,
      verifiedAt: '2026-12-17T00:00:00.000Z', isProtection: false,
      category: 'backdrops', backupId: 'normal-d', fileName: NORMAL_D,
      createdAt: '2026-12-17T11:00:00.000Z', description: '底衬备份D'
    });
    await openFixture(page, items, {
      queue: cases.map(item => ({ resultExtra: { [item.flag]: true } }))
    });
    const panel = await openPanel(page);
    for (const item of cases) {
      await rowByFileName(panel, item.file).getByRole('button', { name: '恢复', exact: true }).click();
      const expectedOutcome = item.flag === 'restoreNotApplied' ? '在写入实时数据前已安全停止' : '已回滚到恢复前保护点';
      const status = await waitForStatus(page, panel, expectedOutcome);
      assert.match(status, new RegExp('^' + item.label + '恢复'));
      assert.equal(status.includes('特效恢复') && item.label !== '特效', false, '不得把其他类别误报为特效');
      assert.equal(status.includes('底衬恢复') && item.label !== '底衬', false, '不得把其他类别误报为底衬');
      assert.equal(status.includes('样式包恢复') && item.label !== '样式包', false, '不得把其他类别误报为样式包');
      assert.equal(status.includes('ownership'), false);
      assert.equal(status.includes('Journal'), false);
    }
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
