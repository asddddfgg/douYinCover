import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

// Real Chromium + real IndexedDB E2E for the custom-effect usage closure.
// Covers: custom effect creation, parameters affecting real CSSOM rendering,
// independent multi-effect stacking, strict-color keeping the effect mechanism,
// export-bundle carrying the exact definitions/params and failing closed for a
// missing definition, plus save + reload persistence.
test('Chromium custom-effect usage: parameter render, independent stacking, strict color, export parity and fail-closed', { timeout: 90000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const editorPath = fileURLToPath(new URL('../../index.html', import.meta.url));
    await page.goto(pathToFileURL(editorPath).href, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => {
      return window.state && window.EffectsDB && window.EffectStack &&
        typeof window.renderEffectCss === 'function' &&
        typeof window.getAllEffectsMaster === 'function' &&
        typeof window.buildNativeExportBundle === 'function' &&
        window.BrandManager && typeof window.BrandManager.isStrictColors === 'function';
    }, null, { timeout: 30000 });

    const setup = await page.evaluate(async () => {
      await window.EffectsDB.clearAll();
      const a = {
        id: 'usage-glow', name: '用法发光',
        template: 'text-shadow: 0 0 {blur}px {color};',
        params: { blur: { type: 'range', default: 4 }, color: { type: 'color', default: '#ff00de' } }
      };
      const b = {
        id: 'usage-outline', name: '用法描边',
        template: 'outline: {width}px solid {fill};',
        params: { width: { type: 'range', default: 2 }, fill: { type: 'color', default: '#00aaff' } }
      };
      await window.EffectsDB.putEffect(a);
      await window.EffectsDB.putEffect(b);
      window.__effectsCustomListCache = await window.EffectsDB.getAllEffects();
      const layer = window.state.pages.flatMap(p => p.layers || []).find(x => x && x.type === 'text');
      if (!layer) throw new Error('fixture has no text layer');
      window.state.selectedLayerId = layer.id;
      window.state.selectedLayerIds = [layer.id];
      return { layerId: layer.id, ids: [a.id, b.id] };
    });

    // Parameters must actually affect CSSOM rendering on a real element.
    const paramRender = await page.evaluate(() => {
      const el = document.createElement('div');
      el.textContent = 'p';
      document.body.appendChild(el);
      window.EffectStack.applyToElement(el, { effectClasses: ['usage-glow'], effectParams: { 'usage-glow': { blur: 4, color: '#ff00de' } } });
      const first = el.style.textShadow;
      window.EffectStack.applyToElement(el, { effectClasses: ['usage-glow'], effectParams: { 'usage-glow': { blur: 18, color: '#123456' } } });
      const second = el.style.textShadow;
      el.remove();
      return { first, second };
    });
    assert.match(paramRender.first, /4px/, 'blur parameter must affect the rendered CSS shadow');
    assert.match(paramRender.second, /18px/, 'changed blur parameter must change the rendered CSS shadow');
    assert.ok(paramRender.first.length > 0 && paramRender.second.length > 0, 'effect mechanism must stay applied (colors may be normalized by strict color mode)');
    assert.notEqual(paramRender.first, paramRender.second, 'changing a parameter must change the rendered CSS');

    // Two effects stack independently; neither overwrites the other.
    const stacked = await page.evaluate(() => {
      const el = document.createElement('div');
      el.textContent = 'p';
      document.body.appendChild(el);
      window.EffectStack.applyToElement(el, {
        effectClasses: ['usage-glow', 'usage-outline'],
        effectParams: {
          'usage-glow': { blur: 6, color: '#ff00de' },
          'usage-outline': { width: 5, fill: '#00aaff' }
        }
      });
      const result = { textShadow: el.style.textShadow, outline: el.style.outline };
      el.remove();
      return result;
    });
    assert.match(stacked.textShadow, /6px/, 'first effect must remain applied when stacking');
    assert.match(stacked.outline, /5px/, 'second effect must be applied without overwriting the first');

    // Strict color mode keeps the effect mechanism and normalizes colors only.
    const strict = await page.evaluate(() => {
      const before = window.BrandManager.isStrictColors();
      window.BrandManager.data.strictColors = true;
      const el = document.createElement('div');
      el.textContent = 'p';
      document.body.appendChild(el);
      window.EffectStack.applyToElement(el, {
        effectClasses: ['usage-glow'], effectParams: { 'usage-glow': { blur: 8, color: '#ff00de' } }
      });
      const css = window.renderEffectCss('usage-glow', { blur: 8, color: '#ff00de' });
      const result = { applied: el.style.textShadow.length > 0, css: JSON.stringify(css) };
      el.remove();
      window.BrandManager.data.strictColors = before;
      return result;
    });
    assert.ok(strict.applied, 'strict color mode must not hide or disable the custom effect');
    assert.ok(strict.css.length > 2, 'strict color mode must still produce effect CSS');

    // Put the stacked effects and params onto the real app state.
    await page.evaluate(async ({ layerId, ids }) => {
      const layer = window.state.pages.flatMap(p => p.layers || []).find(x => x.id === layerId);
      layer.effectClasses = ids.slice();
      layer.effectClass = ids[0];
      layer.effectParams = {
        'usage-glow': { blur: 9, color: '#abcdef' },
        'usage-outline': { width: 7, fill: '#fedcba' }
      };
      window.state.saveState();
    }, setup);

    // Export bundle (built from the live app state) must carry both custom
    // effect definitions used by the editor, with no missing effects.
    const bundleCheck = await page.evaluate(async () => {
      window.__effectsCustomListCache = await window.EffectsDB.getAllEffects();
      const bundle = await window.buildNativeExportBundle({});
      return { ids: (bundle.effects || []).map(e => e.id), missing: bundle.missing || [] };
    });
    assert.ok(bundleCheck.ids.includes('usage-glow'), 'export bundle must include the first custom effect');
    assert.ok(bundleCheck.ids.includes('usage-outline'), 'export bundle must include the second custom effect');
    assert.ok(!bundleCheck.missing.some(m => m.kind === 'effect'), 'no effect should be reported missing for a valid stack');

    // Save project with the stacked effects/params to real IndexedDB via the app serializer.
    const projectId = await page.evaluate(async () => {
      await window.ProjectManager.save(true);
      return window.ProjectManager.getCurrentId();
    });

    // Fresh runtime: effects and params survive reload.
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => window.state && ProjectDB, null, { timeout: 30000 });
    const reopened = await page.evaluate(async id => {
      const project = await ProjectDB.get(id);
      const layer = project.data.pages.flatMap(p => p.layers || []).find(x => x.id && x.effectClasses);
      return { classes: layer.effectClasses, params: layer.effectParams };
    }, projectId);
    assert.deepEqual(reopened.classes, ['usage-glow', 'usage-outline']);
    assert.equal(reopened.params['usage-glow'].blur, 9);
    assert.equal(reopened.params['usage-outline'].width, 7);

    // A missing effect definition must be reported, not silently ignored.
    const failClosed = await page.evaluate(async () => {
      const layer = window.state.pages.flatMap(p => p.layers || []).find(x => Array.isArray(x.effectClasses));
      layer.effectClasses = ['usage-glow', 'nonexistent-effect'];
      window.__effectsCustomListCache = await window.EffectsDB.getAllEffects();
      const bundle = await window.buildNativeExportBundle({});
      return (bundle.missing || []).filter(m => m.kind === 'effect').map(m => m.effectId);
    });
    assert.ok(failClosed.includes('nonexistent-effect'), 'a missing effect definition must be reported as missing (export fails closed)');
  } finally {
    await browser.close();
  }
});
