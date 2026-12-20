import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('AI page replace, append, canvas spec export and long-text split preserve independent whole-layer marks', { timeout: 60000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const editorPath = fileURLToPath(new URL('../../index.html', import.meta.url));
    await page.goto(pathToFileURL(editorPath).href, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() =>
      window.state && typeof window.normalizeSpecLayer === 'function' &&
      typeof window.replaceCurrentPageWithSpecPage === 'function' &&
      typeof window.appendSpecPageAsNewPage === 'function' &&
      typeof window.exportCanvasAsSpec === 'function' &&
      typeof window.autoSplitLongTextLayers === 'function',
      null, { timeout: 30000 });

    const result = await page.evaluate(() => {
      const spec = {
        format: 'douyin-cover-spec',
        version: 1,
        pages: [{
          title: 'legacy replacement',
          layers: [{
            type: 'text', content: 'legacy replacement mark', x: 20, y: 80,
            width: 260, height: 70, color: '#112233',
            backdrop: {
              type: 'mark', markKind: 'circle', markColor: '#123456',
              markWidth: 5, padding: 14, opacity: 0.9, rotate: 2
            }
          }]
        }]
      };

      const replace = window.replaceCurrentPageWithSpecPage(spec, 0);
      if (!replace.ok) throw new Error('replaceCurrentPageWithSpecPage failed');
      let pageNow = window.state.getCurrentPage();
      const replaced = pageNow.layers[0];
      if (!replaced.textMark || replaced.textMark.kind !== 'circle' || replaced.backdrop) {
        throw new Error('replace path did not migrate legacy mark into textMark');
      }

      const appendSpec = {
        format: 'douyin-cover-spec',
        version: 1,
        pages: [{
          title: 'append custom backdrop + mark',
          layers: [{
            type: 'text', content: 'append with both', x: 30, y: 180,
            width: 260, height: 70, color: '#112233',
            backdrop: { type: 'custom', customId: 12345 },
            textMark: { kind: 'marker', color: '#654321', width: 6, padding: 16, opacity: 0.8, rotate: -2 }
          }]
        }]
      };
      const append = window.appendSpecPageAsNewPage(appendSpec, 0);
      if (!append.ok) throw new Error('appendSpecPageAsNewPage failed');
      pageNow = window.state.getCurrentPage();
      const appended = pageNow.layers[0];
      if (!appended.textMark || appended.textMark.kind !== 'marker' ||
          !appended.backdrop || appended.backdrop.type !== 'custom' || appended.backdrop.customId !== 12345) {
        throw new Error('append path did not preserve independent mark and custom backdrop');
      }

      const exported = window.exportCanvasAsSpec();
      const exportedLayer = exported.pages[exported.pages.length - 1].layers[0];
      if (!exportedLayer.textMark || exportedLayer.textMark.kind !== 'marker' ||
          !exportedLayer.backdrop || exportedLayer.backdrop.type !== 'custom') {
        throw new Error('canvas spec export dropped mark or custom backdrop');
      }
      // Capture each lifecycle stage before later split-test mutations change the same live layer.
      const appendedKind = appended.textMark.kind;
      const exportedKind = exportedLayer.textMark.kind;
      exportedLayer.textMark.color = '#FFFFFF';
      if (appended.textMark.color !== '#654321') throw new Error('canvas spec export shared a mutable textMark reference');

      appended.content = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight';
      appended.textMark = { kind: 'underline', color: '#AABBCC', width: 5, padding: 12, opacity: 1, rotate: 0 };
      const split = window.autoSplitLongTextLayers({ maxLines: 3, gapY: 8 });
      if (!split.ok || split.splitCount !== 1) throw new Error('long text split did not run');
      const splitLayers = pageNow.layers.filter(layer => layer.content && /^(one|four|seven)/.test(layer.content));
      if (splitLayers.length !== 3 || splitLayers.some(layer => !layer.textMark || layer.textMark.kind !== 'underline')) {
        throw new Error('split layers did not retain textMark');
      }
      splitLayers[0].textMark.color = '#FFFFFF';
      if (splitLayers[1].textMark.color !== '#AABBCC') throw new Error('split layers share mutable textMark references');

      return {
        replacedKind: replaced.textMark.kind,
        appendedKind,
        exportedKind,
        splitCount: splitLayers.length,
        splitKinds: splitLayers.map(layer => layer.textMark.kind),
        splitColorsIndependent: splitLayers[1].textMark.color === '#AABBCC'
      };
    });

    assert.equal(result.replacedKind, 'circle');
    assert.equal(result.appendedKind, 'marker');
    assert.equal(result.exportedKind, 'marker');
    assert.equal(result.splitCount, 3);
    assert.deepEqual(result.splitKinds, ['underline', 'underline', 'underline']);
    assert.equal(result.splitColorsIndependent, true);
  } finally {
    await browser.close();
  }
});
