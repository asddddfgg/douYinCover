import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const projectSource = await readFile(new URL('../../js/projects.js', import.meta.url), 'utf8');
const workshopSource = await readFile(new URL('../../js/backdrop-workshop.js', import.meta.url), 'utf8');

test('底衬素材删除不提供改写项目历史引用的接口', async () => {
  assert.doesNotMatch(projectSource, /detachBackdropStyle/,
    'ProjectDB must not expose an API that strips historical project backdrop references');
  assert.doesNotMatch(workshopSource, /detachStyleFromPages|detachStyleFromHistory/,
    'workshop deletion must not retain dead helpers that rewrite project or undo history');

  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.route('http://127.0.0.1:4173/**', route => route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><html><head></head><body></body></html>'
    }));
    await page.goto('http://127.0.0.1:4173/test.html');
    await page.addScriptTag({ content: projectSource });
    const result = await page.evaluate(async () => {
      const makeProject = (id, content, styleId) => ({
        id,
        name: id,
        createdAt: 1,
        updatedAt: 1,
        data: {
          pages: [{
            id: 'page-1',
            layers: [{
              id: 'text-1', type: 'text', content,
              fontSize: '28px', color: '#123456', x: 20, y: 30,
              backdrop: { type: 'custom-css', customStyleId: styleId, opacity: 0.8 }
            }]
          }]
        }
      });
      const expected = [
        makeProject('project-a', '保留这段文字', 'bcs-test-style-0001'),
        makeProject('project-b', '另一项目文字', 'bcs-test-style-0001')
      ];
      for (const project of expected) await ProjectDB.put(project);
      const projects = await ProjectDB.getAll();
      return {
        destructiveApiExposed: typeof ProjectDB.detachBackdropStyle === 'function',
        projects
      };
    });
    assert.equal(result.destructiveApiExposed, false);
    assert.equal(result.projects.length, 2);
    for (const expected of [
      { id: 'project-a', content: '保留这段文字' },
      { id: 'project-b', content: '另一项目文字' }
    ]) {
      const actual = result.projects.find(project => project.id === expected.id);
      assert.ok(actual);
      const layer = actual.data.pages[0].layers[0];
      assert.equal(layer.content, expected.content);
      assert.equal(layer.fontSize, '28px');
      assert.equal(layer.color, '#123456');
      assert.equal(layer.x, 20);
      assert.equal(layer.y, 30);
      assert.deepEqual(layer.backdrop, {
        type: 'custom-css', customStyleId: 'bcs-test-style-0001', opacity: 0.8
      });
    }
  } finally {
    await browser.close();
  }
});
