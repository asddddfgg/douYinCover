import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const source = await readFile(new URL('../../js/projects.js', import.meta.url), 'utf8');

test('删除自定义底衬会清理所有已保存项目引用且不改动文字和其他样式', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.route('http://127.0.0.1:4173/**', route => route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><html><head></head><body></body></html>'
    }));
    await page.goto('http://127.0.0.1:4173/test.html');
    await page.addScriptTag({ content: source });
    const result = await page.evaluate(async () => {
      const styleId = 'bcs-test-style-0001';
      const makeProject = (id, content) => ({
        id,
        name: id,
        createdAt: 1,
        updatedAt: 1,
        data: {
          pages: [{
            id: 'page-1',
            layers: [
              {
                id: 'text-1', type: 'text', content,
                fontSize: '28px', color: '#123456', x: 20, y: 30,
                backdrop: { type: 'custom-css', customStyleId: styleId, opacity: 0.8 }
              },
              {
                id: 'text-2', type: 'text', content: '不相关图层',
                backdrop: { type: 'custom-css', customStyleId: 'bcs-another-style-0001' }
              }
            ]
          }]
        }
      });
      await ProjectDB.put(makeProject('project-a', '保留这段文字'));
      await ProjectDB.put(makeProject('project-b', '另一项目文字'));
      const changedProjects = await ProjectDB.detachBackdropStyle(styleId);
      const projects = await ProjectDB.getAll();
      return {
        changedProjects,
        projects: projects.map(project => ({
          id: project.id,
          target: project.data.pages[0].layers[0],
          unrelated: project.data.pages[0].layers[1]
        }))
      };
    });
    assert.equal(result.changedProjects, 2);
    assert.equal(result.projects.length, 2);
    for (const project of result.projects) {
      assert.equal(project.target.content, project.id === 'project-a' ? '保留这段文字' : '另一项目文字');
      assert.equal(project.target.fontSize, '28px');
      assert.equal(project.target.color, '#123456');
      assert.equal(project.target.x, 20);
      assert.equal(project.target.y, 30);
      assert.equal(Object.hasOwn(project.target, 'backdrop'), false);
      assert.equal(project.unrelated.backdrop.customStyleId, 'bcs-another-style-0001');
    }
  } finally {
    await browser.close();
  }
});
