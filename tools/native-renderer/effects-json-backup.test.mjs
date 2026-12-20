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
  const dbSource = await readFile(path.resolve(process.cwd(), '../../js/db.js'), 'utf8');
  const start = source.indexOf('// 版本化自定义特效备份：');
  const end = source.indexOf('function showCopyableFormatModal()', start);
  const migrationStart = source.indexOf('function autoExtractParamsFromCss(');
  // Stop before the trailing `window.* =` assignments: they reference helpers
  // (e.g. migrateLegacyEffectsToParametric) defined outside this slice, which
  // would throw at load time and abort evaluation of the whole injected script.
  const migrationEnd = source.indexOf('\nwindow.migrateLegacyEffectsToParametric =', migrationStart);
  assert.ok(start >= 0 && end > start && migrationStart >= 0 && migrationEnd > migrationStart,
    'backup and CSS migration helpers must remain present in effects.js');
  const helpers = source.slice(migrationStart, migrationEnd) + source.slice(start, end);
  const dbStart = dbSource.indexOf('const EffectsDB = (function () {');
  const dbEndMarker = 'window.EffectsDB = EffectsDB;';
  const dbEnd = dbSource.indexOf(dbEndMarker, dbStart) + dbEndMarker.length;
  assert.ok(dbStart >= 0 && dbEnd > dbStart, 'real EffectsDB implementation must remain available');
  const effectsDbModule = dbSource.slice(dbStart, dbEnd);
  const root = await mkdtemp(path.join(os.tmpdir(), 'effects-json-backup-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>effects JSON backup</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    await page.addScriptTag({ content: 'async function withEffectsWriteLock(task) { return task(); }\n' + effectsDbModule });
    await page.addScriptTag({ content: helpers });
    const result = await page.evaluate(async () => {
      const effects = [{
        id: 'custom-glow', name: 'Glow', template: 'color:{color};',
        params: { color: { type: 'color', default: '#fff' } },
        semantics: { family: 'glow' }, tags: ['light', 'custom'],
        compatibility: { renderer: 2 }, extension: { preserved: true }
      }];
      async function makeEnvelope(records) {
        const unsigned = {
          format: 'douyin-custom-effects-backup', version: 2, category: 'effects',
          createdAt: new Date().toISOString(), description: 'portable effect fixture',
          count: records.length, manifest: { effects: records.length, dependencies: 0 },
          dependencies: [], effects: records
        };
        return { ...unsigned, sha256: await digestEffectsBackup(unsigned) };
      }
      const envelope = await makeEnvelope(effects);
      const sha256 = envelope.sha256;
      const valid = await parseCustomEffectsImport(JSON.stringify(envelope));
      const builtByExportHelper = await buildCustomEffectsBackupEnvelope(effects, 'created by export helper');
      const exportHelperValid = await parseCustomEffectsImport(JSON.stringify(builtByExportHelper));
      let longDescriptionRejected = false;
      try { await buildCustomEffectsBackupEnvelope(effects, 'x'.repeat(501)); }
      catch (_) { longDescriptionRejected = true; }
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
      const v1Envelope = { format: 'douyin-custom-effects-backup', version: 1, exportedAt: new Date().toISOString(), count: effects.length, effects, sha256: await digestEffectsBackup(effects) };
      const v1Compatible = await parseCustomEffectsImport(JSON.stringify(v1Envelope));
      const metadataTamper = { ...envelope, description: 'tampered description' };
      let metadataTamperRejected = false;
      try { await parseCustomEffectsImport(JSON.stringify(metadataTamper)); }
      catch (error) { metadataTamperRejected = /SHA-256/.test(error.message); }
      const wrongCategory = { ...envelope, category: 'backdrops' };
      let categoryRejected = false;
      try { await parseCustomEffectsImport(JSON.stringify(wrongCategory)); }
      catch (_) { categoryRejected = true; }
      async function rejectsRecord(record) {
        const records = [record];
        const candidate = await makeEnvelope(records);
        try { await parseCustomEffectsImport(JSON.stringify(candidate)); return false; }
        catch (_) { return true; }
      }
      const missingTemplateRejected = await rejectsRecord({
        ...effects[0], template: '', css: ''
      });
      const invalidParamsRejected = await rejectsRecord({
        ...effects[0], params: ['not', 'an', 'object']
      });
      const invalidTagsRejected = await rejectsRecord({
        ...effects[0], tags: 'not-an-array'
      });
      const duplicateIdRecords = [
        effects[0],
        { ...effects[0], name: 'Glow duplicate', template: 'color:{color}; opacity:0.5;' }
      ];
      const duplicateIdEnvelope = await makeEnvelope(duplicateIdRecords);
      const duplicateIdsValidated = (await parseCustomEffectsImport(JSON.stringify(duplicateIdEnvelope))).effects.length;
      const cssOnlyEnvelope = await makeEnvelope([{
        id: 'legacy-css-effect', name: 'Legacy CSS effect',
        css: 'color:#ffffff;text-shadow:0 2px 4px #000000;'
      }]);
      const parsedCssOnly = await parseCustomEffectsImport(JSON.stringify(cssOnlyEnvelope));
      const migratedCssOnly = prepareCustomEffectsImportBatch(parsedCssOnly.effects, [], false);
      const cssOnlyMigrated = typeof migratedCssOnly.pending[0]?.template === 'string' &&
        migratedCssOnly.pending[0].legacyCss.includes('text-shadow');
      // UTF-8 byte accounting: a CJK char is 1 JS char but 3 UTF-8 bytes.
      const utf8Count = {
        ascii: effectsJsonUtf8ByteLength('abcd'),
        cjk: effectsJsonUtf8ByteLength('中文测试'),
        emoji: effectsJsonUtf8ByteLength('😀'),
        surrogate: effectsJsonUtf8ByteLength('\uD800')
      };
      // The size gate must use UTF-8 bytes, not JS string length. A string whose
      // JS length is far below 64 MiB but whose UTF-8 size exceeds it must be rejected.
      const cjkOverLimit = '中'.repeat(64 * 1024 * 1024 / 3 + 100);
      let utf8OversizeRejected = false;
      try { await parseCustomEffectsImport(cjkOverLimit); }
      catch (error) { utf8OversizeRejected = /UTF-8/.test(error.message); }
      return {
        utf8Count, utf8OversizeRejected, cjkJsLengthBelowLimit: cjkOverLimit.length < 64 * 1024 * 1024,
        validLegacy: valid.legacy,
        schemaVersion: valid.schemaVersion,
        exportHelperDescription: exportHelperValid.description || builtByExportHelper.description,
        exportHelperManifest: builtByExportHelper.manifest,
        longDescriptionRejected,
        v1SchemaVersion: v1Compatible.schemaVersion,
        metadataTamperRejected, categoryRejected,
        validCount: valid.effects.length,
        preservedFields: !!valid.effects[0].semantics && !!valid.effects[0].tags &&
          !!valid.effects[0].compatibility && valid.effects[0].extension.preserved,
        digestLength: sha256.length,
        tamperRejected, countRejected, legacyAccepted: legacy.legacy,
        missingTemplateRejected, invalidParamsRejected, invalidTagsRejected, duplicateIdsValidated, cssOnlyMigrated
      };
    });
    assert.equal(result.validLegacy, false);
    assert.equal(result.validCount, 1);
    assert.equal(result.schemaVersion, 2, 'new portable effect archives must use schema v2');
    assert.equal(result.exportHelperDescription, 'created by export helper', 'actual export builder must retain the user note');
    assert.deepEqual(result.exportHelperManifest, { effects: 1, dependencies: 0 });
    assert.equal(result.longDescriptionRejected, true, 'backup note must have a strict size bound');
    assert.equal(result.v1SchemaVersion, 1, 'previously exported v1 archives must remain importable');
    assert.equal(result.metadataTamperRejected, true, 'archive digest must cover metadata as well as effect records');
    assert.equal(result.categoryRejected, true, 'effect archive category must be explicit and validated');
    assert.equal(result.preservedFields, true, 'full custom effect fields must survive import validation');
    assert.equal(result.digestLength, 64);
    assert.equal(result.tamperRejected, true, 'modified backup must fail SHA-256 verification');
    assert.equal(result.countRejected, true, 'incorrect envelope count must be rejected');
    assert.equal(result.legacyAccepted, true, 'legacy AI array imports remain compatible');
    assert.equal(result.missingTemplateRejected, true, 'versioned backups must reject incomplete definitions instead of silently skipping them');
    assert.equal(result.invalidParamsRejected, true, 'versioned backups must reject malformed parameter metadata');
    assert.equal(result.invalidTagsRejected, true, 'versioned backups must reject malformed tags');
    assert.equal(result.duplicateIdsValidated, 2, 'duplicate source IDs remain available for deterministic conflict versioning during import');
    assert.equal(result.cssOnlyMigrated, true, 'valid legacy CSS-only records in a complete backup must migrate instead of being rejected');
    assert.deepEqual(result.utf8Count, { ascii: 4, cjk: 12, emoji: 4, surrogate: 3 }, 'UTF-8 byte counting must handle ASCII, CJK, emoji and lone surrogates');
    assert.equal(result.cjkJsLengthBelowLimit, true, 'fixture JS length must be below the byte cap to prove the gate is byte-based');
    assert.equal(result.utf8OversizeRejected, true, 'a CJK payload over 64 MiB as UTF-8 must be rejected even when JS length is below the cap');
    const persisted = await page.evaluate(async () => {
      await EffectsDB.clearAll();
      const existing = {
        id: 'custom-glow', name: 'Existing Glow', template: 'color:{color};',
        params: { color: { type: 'color', default: '#fff' } },
        semantics: { family: 'glow' }, tags: ['existing']
      };
      await EffectsDB.putEffect(existing);
      const incoming = [
        { ...existing, name: 'Glow changed', template: 'color:{color}; opacity:0.5;', extension: { source: 'portable' } },
        { ...existing, name: 'Glow changed again', template: 'color:{color}; filter:blur(2px);' },
        { id: 'custom-outline', name: 'Outline', template: 'outline:{width};', params: { width: { type: 'number', default: 2 } }, compatibility: { renderer: 2 } },
        { ...existing },
        { ...existing, params: { color: { type: 'color', default: '#000' } } }
      ];
      const prepared = prepareCustomEffectsImportBatch(incoming, await EffectsDB.getAllEffects(), false);
      await EffectsDB.addEffectsBatch(prepared.pending);
      const afterImport = await EffectsDB.getAllEffects();
      const original = afterImport.find(item => item.id === 'custom-glow');
      const versions = afterImport.filter(item => item.id.startsWith('custom-glow_v')).map(item => item.id).sort();
      const paramConflictRetained = afterImport.find(item => item.id === 'custom-glow_v4')?.params?.color?.default === '#000';
      const importedOutline = afterImport.find(item => item.id === 'custom-outline');
      const racePrepared = prepareCustomEffectsImportBatch([
        { id: 'race-effect', name: 'Raced import', template: 'color:red;' },
        { id: 'race-sidecar', name: 'Must rollback with race', template: 'color:blue;' }
      ], afterImport, false);
      await EffectsDB.putEffect({ id: 'race-effect', name: 'Concurrent writer', template: 'color:green;' });
      let raceRejected = false;
      try { await EffectsDB.addEffectsBatch(racePrepared.pending); }
      catch (_) { raceRejected = true; }
      const afterRace = await EffectsDB.getAllEffects();
      const raceSafe = afterRace.find(item => item.id === 'race-effect')?.template === 'color:green;' &&
        !afterRace.some(item => item.id === 'race-sidecar');
      const beforeFailureIds = afterRace.map(item => item.id).sort();
      const originalAdd = IDBObjectStore.prototype.add;
      let transactionRejected = false;
      IDBObjectStore.prototype.add = function (value, key) {
        if (value && value.id === 'abort-import') throw new DOMException('simulated write failure', 'QuotaExceededError');
        return originalAdd.call(this, value, key);
      };
      try {
        await EffectsDB.addEffectsBatch([
          { id: 'must-rollback', name: 'Must rollback', template: 'x:{};' },
          { id: 'abort-import', name: 'Abort', template: 'x:{};' }
        ]);
      } catch (_) { transactionRejected = true; }
      finally { IDBObjectStore.prototype.add = originalAdd; }
      const afterFailure = await EffectsDB.getAllEffects();
      return {
        prepared: { added: prepared.countAdded, renamed: prepared.countRenamed, skipped: prepared.countSkipped, pending: prepared.pending.length },
        originalUnchanged: original.template === existing.template && original.name === existing.name,
        versions, importedOutline: !!importedOutline && importedOutline.compatibility.renderer === 2,
        extensionPreserved: afterImport.find(item => item.id === 'custom-glow_v2')?.extension?.source === 'portable',
        paramConflictRetained,
        raceRejected, raceSafe,
        transactionRejected,
        rollbackClean: beforeFailureIds.join('|') === afterFailure.map(item => item.id).sort().join('|')
      };
    });
    assert.deepEqual(persisted.prepared, { added: 1, renamed: 3, skipped: 1, pending: 4 });
    assert.equal(persisted.originalUnchanged, true, 'conflicting imports must never overwrite existing effects');
    assert.deepEqual(persisted.versions, ['custom-glow_v2', 'custom-glow_v3', 'custom-glow_v4']);
    assert.equal(persisted.importedOutline, true, 'new effect and compatibility metadata must persist');
    assert.equal(persisted.extensionPreserved, true, 'future extension fields must persist');
    assert.equal(persisted.paramConflictRetained, true, 'same template with changed parameter metadata must not be mistaken for a duplicate');
    assert.equal(persisted.raceRejected, true, 'a concurrent ID collision after preflight must reject instead of overwriting');
    assert.equal(persisted.raceSafe, true, 'a raced import must preserve the concurrent effect and roll back every sibling insert');
    assert.equal(persisted.transactionRejected, true, 'a failed IndexedDB write must reject the whole batch');
    assert.equal(persisted.rollbackClean, true, 'failed batch must leave no partial effect records');
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
