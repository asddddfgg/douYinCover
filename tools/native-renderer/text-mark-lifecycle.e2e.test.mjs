import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('page duplication and undo preserve independent whole-layer marks alongside custom backdrops', { timeout: 60000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const editorPath = fileURLToPath(new URL('../../index.html', import.meta.url));
    await page.goto(pathToFileURL(editorPath).href, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => window.state && window.state.history && window.PageNumbers, null, { timeout: 30000 });

    const result = await page.evaluate(() => {
      const source = {
        id: 'text-mark-lifecycle-source-page',
        title: '标记生命周期测试',
        _autoPageNumbers: false,
        layers: [{
          id: 'text-mark-lifecycle-source-layer',
          type: 'text',
          content: 'marked source',
          x: 30, y: 80, width: 260, height: 80,
          textMark: { kind: 'marker', color: '#123456', width: 5, padding: 11, opacity: 0.75, rotate: 3 },
          backdrop: { type: 'custom', customId: 'lifecycle-backdrop', css: 'background:#F0E0D0' }
        }]
      };
      state.pages = [source];
      state.currentPageId = source.id;
      state.selectedLayerId = source.layers[0].id;
      state.selectedLayerIds = [source.layers[0].id];
      state.history.stack = [];
      state.history.pointer = -1;
      state.history.record();

      const duplicated = state.duplicatePage(source.id);
      if (!duplicated.ok) throw new Error('page duplication failed: ' + duplicated.reason);
      const clone = state.pages.find(item => item.id === duplicated.newPageId);
      const cloneLayer = clone && clone.layers.find(item => item.type === 'text');
      if (!cloneLayer) throw new Error('duplicated page has no text layer');
      const cloneSnapshot = {
        mark: JSON.parse(JSON.stringify(cloneLayer.textMark)),
        backdrop: JSON.parse(JSON.stringify(cloneLayer.backdrop)),
        layerIdChanged: cloneLayer.id !== source.layers[0].id,
        pageCountAfterDuplicate: state.pages.length
      };
      cloneLayer.textMark.color = '#ABCDEF';
      cloneLayer.backdrop.css = 'background:#000000';
      const sourceUnaffected = source.layers[0].textMark.color === '#123456' &&
        source.layers[0].backdrop.css === 'background:#F0E0D0';

      const undoDuplicate = state.history.undo();
      const afterUndoDuplicate = {
        ok: undoDuplicate,
        pageCount: state.pages.length,
        sourceMark: state.pages[0].layers[0].textMark && state.pages[0].layers[0].textMark.color,
        sourceBackdrop: state.pages[0].layers[0].backdrop && state.pages[0].layers[0].backdrop.css
      };

      // Independently verify the HistoryManager snapshot/restore path for a mark edit.
      state.history.stack = [];
      state.history.pointer = -1;
      state.history.record();
      state.pages[0].layers[0].textMark.color = '#654321';
      state.saveState();
      const undoMarkEdit = state.history.undo();
      const afterUndoMarkEdit = {
        ok: undoMarkEdit,
        mark: state.pages[0].layers[0].textMark && state.pages[0].layers[0].textMark.color,
        backdrop: state.pages[0].layers[0].backdrop && state.pages[0].layers[0].backdrop.css
      };
      return { cloneSnapshot, sourceUnaffected, afterUndoDuplicate, afterUndoMarkEdit };
    });

    assert.deepEqual(result.cloneSnapshot.mark, {
      kind: 'marker', color: '#123456', width: 5, padding: 11, opacity: 0.75, rotate: 3
    });
    assert.deepEqual(result.cloneSnapshot.backdrop, {
      type: 'custom', customId: 'lifecycle-backdrop', css: 'background:#F0E0D0'
    });
    assert.equal(result.cloneSnapshot.layerIdChanged, true, 'duplicated layer must receive a new ID');
    assert.equal(result.cloneSnapshot.pageCountAfterDuplicate, 2);
    assert.equal(result.sourceUnaffected, true, 'editing duplicated mark/backdrop must not mutate the source page');
    assert.deepEqual(result.afterUndoDuplicate, {
      ok: true, pageCount: 1, sourceMark: '#123456', sourceBackdrop: 'background:#F0E0D0'
    });
    assert.deepEqual(result.afterUndoMarkEdit, {
      ok: true, mark: '#123456', backdrop: 'background:#F0E0D0'
    });
  } finally {
    await browser.close();
  }
});
