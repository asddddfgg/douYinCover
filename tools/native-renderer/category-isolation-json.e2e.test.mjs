import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

// Real Chromium + IndexedDB E2E for JSON-import category isolation.
// A portable archive of one category must be rejected by the other category's
// importer, and a rejected import must not pollute either live store.
test('Chromium JSON import keeps effects and backdrops isolated: cross-category archives are rejected without writes', { timeout: 90000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const editorPath = fileURLToPath(new URL('../../index.html', import.meta.url));
    await page.goto(pathToFileURL(editorPath).href, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => {
      return window.BackdropPortableJson && window.EffectsDB &&
        typeof window.parseCustomEffectsImport === 'function' &&
        typeof window.digestEffectsBackup === 'function';
    }, null, { timeout: 30000 });

    const baseline = await page.evaluate(async () => {
      await window.EffectsDB.clearAll();
      return {
        effects: (await window.EffectsDB.getAllEffects()).length,
        images: (await window.BackdropDB.getAllBackdrops()).length,
        css: window.CustomBackdropWorkshop.getAll().length
      };
    });

    // Build a valid effects v2 archive, then hand it to the BACKDROP importer.
    const effectsArchive = await page.evaluate(async () => {
      const effects = [{ id: 'iso-effect', name: '隔离特效', template: 'color:{c};', params: { c: { type: 'color', default: '#fff' } } }];
      const unsigned = {
        format: 'douyin-custom-effects-backup', version: 2, category: 'effects',
        createdAt: new Date().toISOString(), description: '', count: effects.length,
        manifest: { effects: effects.length, dependencies: 0 }, dependencies: [], effects
      };
      return { ...unsigned, sha256: await window.digestEffectsBackup(unsigned) };
    });
    const effectsToBackdropRejected = await page.evaluate(async text => {
      try { await window.BackdropPortableJson.importJson(text); return false; }
      catch (error) { return /格式|类别|category|验证|校验/i.test(error.message || ''); }
    }, JSON.stringify(effectsArchive));
    assert.ok(effectsToBackdropRejected, 'the backdrop importer must reject an effects-category archive');

    // Build a valid backdrop archive, then hand it to the EFFECTS importer.
    // Construct a structurally valid backdrop archive with zero payloads via the module's own digest rules.
    const backdropToEffects = await page.evaluate(async () => {
      const canonical = value => {
        if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
        if (value && typeof value === 'object') return '{' + Object.keys(value).sort()
          .map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
        return JSON.stringify(value);
      };
      const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest(
        'SHA-256', new TextEncoder().encode(canonical(value))
      )), b => b.toString(16).padStart(2, '0')).join('');
      const payload = { images: [], css: [] };
      const unsigned = {
        format: 'douyin-custom-backdrops-portable', version: 1, category: 'backdrops',
        exportedAt: new Date().toISOString(), count: 0,
        manifest: { images: 0, css: 0 }, payload
      };
      const sha256 = await digest({
        format: unsigned.format, version: unsigned.version, category: unsigned.category,
        count: unsigned.count, manifest: unsigned.manifest,
        imageDigests: [], cssDigests: []
      });
      return { ...unsigned, sha256 };
    });
    const backdropToEffectsRejected = await page.evaluate(async text => {
      try { await window.parseCustomEffectsImport(text); return false; }
      catch (error) { return /格式|类别|category|版本|支持/i.test(error.message || ''); }
    }, JSON.stringify(backdropToEffects));
    assert.ok(backdropToEffectsRejected, 'the effects importer must reject a backdrops-category archive');

    // Neither rejected import may pollute either live store.
    const after = await page.evaluate(async () => ({
      effects: (await window.EffectsDB.getAllEffects()).length,
      images: (await window.BackdropDB.getAllBackdrops()).length,
      css: window.CustomBackdropWorkshop.getAll().length
    }));
    assert.deepEqual(after, baseline, 'rejected cross-category imports must leave both stores untouched');
  } finally {
    await browser.close();
  }
});
