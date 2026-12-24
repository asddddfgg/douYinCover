import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('UI-01: ordinary editor exposes only the local backup center entry while phase 0 capabilities stay loaded', { timeout: 60000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-center-entry-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>entry convergence</title>');
    const page = await browser.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.goto(pathToFileURL(html).href);

    // Mirror index.html load order: phase 0 modules first, then the local backup center UI last.
    const scripts = [
      'backdrop-phase0-record-codec.js',
      'backdrop-phase0-chunk-builder.js',
      'backdrop-phase0-archive-frames.js',
      'backdrop-phase0-cursor-reader.js',
      'backdrop-phase0-archive-exporter.js',
      'backdrop-phase0-archive-restore.js',
      'backdrop-phase0-quarantine.js',
      'backdrop-phase0-audit.js'
    ];
    for (const script of scripts) {
      await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/' + script) });
    }
    await page.evaluate(() => document.dispatchEvent(new Event('DOMContentLoaded')));
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/local-backup-center-ui.js') });

    const state = await page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll('body > button'));
      const byText = text => buttons.find(button => button.textContent.trim() === text) || null;
      const isVisible = button => Boolean(button && button.getClientRects().length > 0 && getComputedStyle(button).display !== 'none');
      const describe = text => {
        const button = byText(text);
        return button ? { exists: true, visible: isVisible(button), hidden: button.hidden, ariaHidden: button.getAttribute('aria-hidden') } : { exists: false };
      };
      return {
        backupCenter: describe('本地备份中心'),
        audit: describe('底衬安全备份'),
        quarantine: describe('隔离数据库管理'),
        visibleLaunchers: buttons.filter(isVisible).map(button => button.textContent.trim()),
        phase0Panels: {
          audit: Boolean(document.querySelector('[role="dialog"][aria-label="底衬阶段0安全盘点与备份"]')),
          quarantine: Boolean(document.querySelector('[role="dialog"][aria-label="隔离数据库管理"]'))
        },
        phase0Globals: {
          quarantine: typeof BackdropPhase0Quarantine === 'object' && typeof BackdropPhase0Quarantine.list === 'function' &&
            typeof BackdropPhase0Quarantine.deleteOne === 'function' && typeof BackdropPhase0Quarantine.isManagedName === 'function',
          archiveExporter: typeof BackdropPhase0ArchiveExporter === 'object' && typeof BackdropPhase0ArchiveExporter.exportTo === 'function',
          archiveRestore: typeof BackdropPhase0ArchiveRestore === 'object' && typeof BackdropPhase0ArchiveRestore.verify === 'function',
          cursorReader: typeof BackdropPhase0CursorReader === 'object'
        }
      };
    });

    assert.deepEqual(state.visibleLaunchers, ['本地备份中心']);
    assert.equal(state.backupCenter.exists, true);
    assert.equal(state.backupCenter.visible, true);
    assert.equal(state.audit.exists, true);
    assert.equal(state.audit.visible, false);
    assert.equal(state.audit.hidden, true);
    assert.equal(state.audit.ariaHidden, 'true');
    assert.equal(state.quarantine.exists, true);
    assert.equal(state.quarantine.visible, false);
    assert.equal(state.quarantine.hidden, true);
    assert.equal(state.quarantine.ariaHidden, 'true');
    assert.equal(state.phase0Panels.audit, true);
    assert.equal(state.phase0Panels.quarantine, true);
    assert.deepEqual(state.phase0Globals, { quarantine: true, archiveExporter: true, archiveRestore: true, cursorReader: true });

    // Local backup center opens and closes normally.
    const backupPanel = page.getByRole('dialog', { name: '本地备份中心' });
    assert.equal(await backupPanel.isVisible(), false);
    await page.getByRole('button', { name: '本地备份中心' }).click();
    assert.equal(await backupPanel.isVisible(), true);
    await backupPanel.getByRole('button', { name: '关闭' }).click();
    assert.equal(await backupPanel.isVisible(), false);

    // Phase 0 panels remain reachable and their original click bindings still work when opened programmatically.
    const phase0Result = await page.evaluate(async () => {
      const auditLauncher = Array.from(document.querySelectorAll('body > button')).find(button => button.textContent.trim() === '底衬安全备份');
      const quarantineLauncher = document.getElementById('backdrop-phase0-quarantine-launcher');
      auditLauncher.click();
      const auditPanel = document.querySelector('[role="dialog"][aria-label="底衬阶段0安全盘点与备份"]');
      const auditOpened = Boolean(auditPanel && auditPanel.style.display === 'block');
      auditPanel.querySelector('button').click();
      quarantineLauncher.click();
      const quarantinePanel = document.querySelector('[role="dialog"][aria-label="隔离数据库管理"]');
      const quarantineOpened = Boolean(quarantinePanel && quarantinePanel.style.display === 'block');
      await new Promise(resolve => setTimeout(resolve, 50));
      const quarantined = await BackdropPhase0Quarantine.list();
      const auditButtons = Array.from(auditPanel.querySelectorAll('button')).map(button => button.textContent.trim());
      return {
        auditOpened,
        quarantineOpened,
        quarantineStatus: document.getElementById('backdrop-phase0-quarantine-status').textContent,
        quarantinedIsArray: Array.isArray(quarantined),
        auditButtons
      };
    });
    assert.equal(phase0Result.auditOpened, true);
    assert.equal(phase0Result.quarantineOpened, true);
    assert.equal(phase0Result.quarantinedIsArray, true);
    assert.match(phase0Result.quarantineStatus, /未发现符合严格命名规则的隔离数据库/);
    assert.ok(phase0Result.auditButtons.includes('只读盘点'));
    assert.ok(phase0Result.auditButtons.includes('选择分块备份保存位置'));
    assert.ok(phase0Result.auditButtons.includes('隔离恢复演练'));
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
