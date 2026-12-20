import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Real-browser E2E for the custom-effects portable JSON file-import button.
// This drives the actual editor page, the real <input type=file> via Playwright's
// setInputFiles, the real change handler (file.text -> textarea -> batch upload
// click) and the real EffectsDB.addEffectsBatch IndexedDB write. No helper is
// called directly and no database is mocked.
test('Chromium imports effects JSON through the real file input button without overwriting or partial writes', { timeout: 90000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  const root = await mkdtemp(path.join(os.tmpdir(), 'effects-file-import-'));
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const alerts = [];
    page.on('dialog', async dialog => { alerts.push(dialog.message()); await dialog.accept(); });

    const editorPath = fileURLToPath(new URL('../../index.html', import.meta.url));
    await page.goto(pathToFileURL(editorPath).href, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => {
      return window.EffectsDB && typeof window.EffectsDB.addEffectsBatch === 'function' &&
        document.getElementById('ce-effects-json-file') &&
        document.getElementById('btn-batch-upload') &&
        document.getElementById('ce-batch-json') &&
        typeof window.digestEffectsBackup === 'function';
    }, null, { timeout: 30000 });

    // Isolate: start from an empty custom-effects store.
    await page.evaluate(async () => { await window.EffectsDB.clearAll(); });

    // Instrument the real textarea and the real batch-upload button so the test
    // proves the UI handler chain actually ran (not just that a DB row exists).
    // The file change handler assigns textarea.value then calls btn.click().
    await page.evaluate(() => {
      window.__importTrace = { textareaSet: false, uploadClicked: 0 };
      const ta = document.getElementById('ce-batch-json');
      let stored = '';
      Object.defineProperty(ta, 'value', {
        configurable: true,
        get() { return stored; },
        set(v) {
          stored = String(v);
          if (stored.includes('douyin-custom-effects-backup')) window.__importTrace.textareaSet = true;
        }
      });
      document.getElementById('btn-batch-upload').addEventListener('click', () => {
        window.__importTrace.uploadClicked++;
      });
    });

    const waitForClicks = n => page.waitForFunction(
      count => window.__importTrace.uploadClicked >= count, n, { timeout: 10000 });

    const makeEnvelope = async (records, description) => page.evaluate(async ({ records, description }) => {
      const unsigned = {
        format: 'douyin-custom-effects-backup', version: 2, category: 'effects',
        createdAt: new Date().toISOString(), description: description || '',
        count: records.length, manifest: { effects: records.length, dependencies: 0 },
        dependencies: [], effects: records
      };
      const sha256 = await window.digestEffectsBackup(unsigned);
      return { ...unsigned, sha256 };
    }, { records, description });

    const baseEffect = {
      id: 'file-import-glow', name: '文件导入发光', template: 'color:{color};',
      params: { color: { type: 'color', label: '颜色', default: '#ff00de' } }
    };

    // --- Step 1: real file selection + real import button handler ---
    const envelope = await makeEnvelope([baseEffect], '通过文件导入');
    const validFile = path.join(root, 'effects-valid.json');
    await writeFile(validFile, JSON.stringify(envelope), 'utf8');
    await page.locator('#ce-effects-json-file').setInputFiles(validFile);
    await page.waitForFunction(async () => {
      const all = await window.EffectsDB.getAllEffects();
      return all.some(item => item.id === 'file-import-glow');
    }, null, { timeout: 15000 });
    const traceAfterFirst = await page.evaluate(() => ({ ...window.__importTrace }));
    assert.equal(traceAfterFirst.textareaSet, true, 'the real file change handler must fill the batch textarea with the selected JSON');
    assert.ok(traceAfterFirst.uploadClicked >= 1, 'the real file change handler must trigger the batch upload button click');

    const afterFirst = await page.evaluate(async () => {
      const all = await window.EffectsDB.getAllEffects();
      return {
        persisted: all.find(item => item.id === 'file-import-glow'),
        cardVisible: !!document.querySelector('#effects-grid .effect-card[data-effect-id="file-import-glow"]'),
        textareaCleared: document.getElementById('ce-batch-json').value === ''
      };
    });
    assert.ok(afterFirst.persisted, 'imported effect must be written to real IndexedDB');
    assert.equal(afterFirst.persisted.template, baseEffect.template, 'full effect definition must persist');
    assert.equal(afterFirst.cardVisible, true, 'imported effect must appear in the real effect list');
    assert.equal(afterFirst.textareaCleared, true, 'successful import must clear the batch textarea');

    // --- Step 2: same ID with a different definition must NOT overwrite ---
    const changed = { ...baseEffect, name: '文件导入发光-改', template: 'color:{color}; opacity:0.5;' };
    const conflictEnvelope = await makeEnvelope([changed], '冲突版本');
    const conflictFile = path.join(root, 'effects-conflict.json');
    await writeFile(conflictFile, JSON.stringify(conflictEnvelope), 'utf8');
    const clicksBeforeConflict = await page.evaluate(() => window.__importTrace.uploadClicked);
    await page.locator('#ce-effects-json-file').setInputFiles(conflictFile);
    await waitForClicks(clicksBeforeConflict + 1);
    await page.waitForFunction(async () => {
      const all = await window.EffectsDB.getAllEffects();
      return all.some(item => item.id === 'file-import-glow_v2');
    }, null, { timeout: 10000 });

    const afterConflict = await page.evaluate(async () => {
      const all = await window.EffectsDB.getAllEffects();
      return {
        original: all.find(item => item.id === 'file-import-glow'),
        versioned: all.find(item => item.id === 'file-import-glow_v2'),
        count: all.filter(item => item.id.startsWith('file-import-glow')).length
      };
    });
    assert.equal(afterConflict.original.template, baseEffect.template, 'conflicting import must not overwrite the existing effect');
    assert.equal(afterConflict.original.name, baseEffect.name, 'conflicting import must not overwrite the existing effect name');
    assert.ok(afterConflict.versioned, 'conflicting import must be saved under a new version ID');
    assert.equal(afterConflict.versioned.template, changed.template, 'the new version must carry the incoming definition');
    assert.equal(afterConflict.count, 2, 'both the original and the versioned effect must coexist');

    // --- Step 3: corrupt JSON (tampered SHA) must not produce a partial import ---
    const corrupt = JSON.parse(JSON.stringify(envelope));
    corrupt.effects[0].name = '被篡改';
    const corruptFile = path.join(root, 'effects-corrupt.json');
    await writeFile(corruptFile, JSON.stringify(corrupt), 'utf8');
    const beforeCorrupt = await page.evaluate(async () => (await window.EffectsDB.getAllEffects()).map(i => i.id).sort());
    const clicksBeforeCorrupt = await page.evaluate(() => window.__importTrace.uploadClicked);
    const alertsBeforeCorrupt = alerts.length;
    await page.locator('#ce-effects-json-file').setInputFiles(corruptFile);
    await waitForClicks(clicksBeforeCorrupt + 1);
    await page.waitForFunction(() => document.getElementById('ce-batch-json').value.length > 0, null, { timeout: 10000 });
    const afterCorrupt = await page.evaluate(async () => (await window.EffectsDB.getAllEffects()).map(i => i.id).sort());
    assert.deepEqual(afterCorrupt, beforeCorrupt, 'a SHA-tampered archive must leave the effects store completely unchanged');
    assert.ok(alerts.slice(alertsBeforeCorrupt).some(msg => /导入失败/.test(msg)), 'corrupt import must surface an explicit failure to the user');

    // --- Step 4: malformed JSON text must not produce a partial import ---
    const malformedFile = path.join(root, 'effects-malformed.json');
    await writeFile(malformedFile, '{ this is not valid json', 'utf8');
    const clicksBeforeMalformed = await page.evaluate(() => window.__importTrace.uploadClicked);
    const alertsBeforeMalformed = alerts.length;
    await page.locator('#ce-effects-json-file').setInputFiles(malformedFile);
    await waitForClicks(clicksBeforeMalformed + 1);
    await page.waitForFunction(() => document.getElementById('ce-batch-json').value.length > 0, null, { timeout: 10000 });
    const afterMalformed = await page.evaluate(async () => (await window.EffectsDB.getAllEffects()).map(i => i.id).sort());
    assert.deepEqual(afterMalformed, beforeCorrupt, 'malformed JSON must leave the effects store completely unchanged');
    assert.ok(alerts.slice(alertsBeforeMalformed).some(msg => /导入失败/.test(msg)), 'malformed import must surface an explicit failure to the user');

    // --- Step 5: imported effect survives reload and remains visible ---
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => {
      return window.EffectsDB && window.__effectsLibraryReady &&
        document.querySelector('#effects-grid .effect-card[data-effect-id="file-import-glow"]');
    }, null, { timeout: 30000 });
    const afterReload = await page.evaluate(async () => {
      const all = await window.EffectsDB.getAllEffects();
      return {
        original: all.find(item => item.id === 'file-import-glow')?.template,
        versioned: all.find(item => item.id === 'file-import-glow_v2')?.template,
        cardVisible: !!document.querySelector('#effects-grid .effect-card[data-effect-id="file-import-glow"]')
      };
    });
    assert.equal(afterReload.original, baseEffect.template, 'imported effect must survive a full page reload');
    assert.equal(afterReload.versioned, changed.template, 'versioned effect must survive a full page reload');
    assert.equal(afterReload.cardVisible, true, 'imported effect must remain visible after reload');
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
