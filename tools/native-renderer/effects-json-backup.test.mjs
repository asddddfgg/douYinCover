import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('versioned custom-effects JSON backup verifies SHA-256 and rejects tampering', { timeout: 60000 }, async () => {
  const source = await readFile(path.resolve(process.cwd(), '../../js/effects.js'), 'utf8');
  const start = source.indexOf('// 版本化自定义特效备份：');
  const end = source.indexOf('function showCopyableFormatModal()', start);
  assert.ok(start >= 0 && end > start, 'backup helpers must remain present in effects.js');
  const helpers = source.slice(start, end);
  const root = await mkdtemp(path.join(os.tmpdir(), 'effects-json-backup-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>effects JSON backup</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    await page.addScriptTag({ content: helpers });
    const result = await page.evaluate(async () => {
      const effects = [{
        id: 'custom-glow', name: 'Glow', template: 'color:{color};',
        params: { color: { type: 'color', default: '#fff' } },
        semantics: { family: 'glow' }, tags: ['light', 'custom'],
        compatibility: { renderer: 2 }, extension: { preserved: true }
      }];
      const sha256 = await digestEffectsBackup(effects);
      const envelope = {
        format: 'douyin-custom-effects-backup', version: 1,
        exportedAt: new Date().toISOString(), count: effects.length, effects, sha256
      };
      const valid = await parseCustomEffectsImport(JSON.stringify(envelope));
      const changed = JSON.parse(JSON.stringify(envelope));
      changed.effects[0].extension.preserved = false;
      let tamperRejected = false;
      try { await parseCustomEffectsImport(JSON.stringify(changed)); }
      catch (error) { tamperRejected = /SHA-256/.test(error.message); }
      const wrongCount = { ...envelope, count: 2 };
      let countRejected = false;
      try { await parseCustomEffectsImport(JSON.stringify(wrongCount)); }
      catch (_) { countRejected = true; }
      const legacy = await parseCustomEffectsImport(JSON.stringify(effects));
      return {
        validLegacy: valid.legacy,
        validCount: valid.effects.length,
        preservedFields: !!valid.effects[0].semantics && !!valid.effects[0].tags &&
          !!valid.effects[0].compatibility && valid.effects[0].extension.preserved,
        digestLength: sha256.length,
        tamperRejected, countRejected, legacyAccepted: legacy.legacy
      };
    });
    assert.equal(result.validLegacy, false);
    assert.equal(result.validCount, 1);
    assert.equal(result.preservedFields, true, 'full custom effect fields must survive import validation');
    assert.equal(result.digestLength, 64);
    assert.equal(result.tamperRejected, true, 'modified backup must fail SHA-256 verification');
    assert.equal(result.countRejected, true, 'incorrect envelope count must be rejected');
    assert.equal(result.legacyAccepted, true, 'legacy AI array imports remain compatible');
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
