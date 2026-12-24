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


test('项目保存必须等待底衬删除锁，并在锁释放后重新序列化当前状态', async () => {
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
      const oldProject = {
        id: 'project-existing', name: '已有项目', createdAt: 1, updatedAt: 1,
        data: { pages: [{ id: 'page-1', layers: [
          { id: 'layer-1', type: 'text', content: '保留文字', backdrop: { type: 'custom', customId: 7 } }
        ] }] }
      };
      await ProjectDB.put(oldProject);
      window.state = {
        background: {}, pages: [{ id: 'page-1', layers: [
          { id: 'layer-1', type: 'text', content: '当前画布文字', backdrop: { type: 'custom', customId: 7 } }
        ] }], currentPageId: 'page-1', guides: [], snapEnabled: true
      };

      let releasePurge;
      let enteredPurge;
      const purgeEntered = new Promise(resolve => { enteredPurge = resolve; });
      const purgeGate = new Promise(resolve => { releasePurge = resolve; });
      const purge = ProjectDB.withWriteLock(async () => {
        enteredPurge();
        await purgeGate;
        delete window.state.pages[0].layers[0].backdrop;
        const projects = await ProjectDB.getAll();
        for (const project of projects) {
          for (const page of project.data.pages || []) {
            for (const layer of page.layers || []) {
              if (layer.backdrop && layer.backdrop.type === 'custom' &&
                  String(layer.backdrop.customId) === '7') delete layer.backdrop;
            }
          }
          await ProjectDB.putUnlocked(project);
        }
      });
      await purgeEntered;
      const save = ProjectManager.save(true);
      await new Promise(resolve => setTimeout(resolve, 0));
      releasePurge();
      await Promise.all([purge, save]);

      const projects = await ProjectDB.getAll();
      const residual = projects.flatMap(project => project.data.pages || [])
        .flatMap(page => page.layers || [])
        .filter(layer => layer.backdrop && layer.backdrop.type === 'custom' &&
          String(layer.backdrop.customId) === '7').length;
      return { residual, savedProjectCount: projects.length };
    });
    assert.equal(result.residual, 0, 'queued save must serialize the post-purge state, not its pre-lock snapshot');
    assert.ok(result.savedProjectCount >= 2, 'existing project and current-project save should both remain present');
  } finally {
    await browser.close();
  }
});


test('不同浏览器标签页的项目保存与底衬删除共享 Web Lock', async () => {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  try {
    const first = await context.newPage();
    const second = await context.newPage();
    const route = page => page.route('http://127.0.0.1:4173/**', request => request.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><html><head></head><body></body></html>'
    }));
    await Promise.all([route(first), route(second)]);
    await Promise.all([
      first.goto('http://127.0.0.1:4173/test.html'),
      second.goto('http://127.0.0.1:4173/test.html')
    ]);
    await Promise.all([
      first.addScriptTag({ content: projectSource }),
      second.addScriptTag({ content: projectSource })
    ]);
    const supported = await first.evaluate(() => !!(navigator.locks && navigator.locks.request));
    assert.equal(supported, true, 'supported Chromium runtime must provide cross-tab Web Locks');

    await first.evaluate(() => {
      window.__lockEntered = false;
      window.__releaseWriteLock = null;
      window.__heldLock = ProjectDB.withWriteLock(async () => {
        window.__lockEntered = true;
        await new Promise(resolve => { window.__releaseWriteLock = resolve; });
      });
    });
    await first.waitForFunction(() => window.__lockEntered === true);
    await second.evaluate(() => {
      window.state = {
        background: {}, pages: [{ id: 'page-1', layers: [
          { id: 'layer-1', type: 'text', content: '跨标签页保存' }
        ] }], currentPageId: 'page-1', guides: [], snapEnabled: true
      };
      window.__saveFinished = false;
      ProjectManager.save(true).then(() => { window.__saveFinished = true; });
    });
    await new Promise(resolve => setTimeout(resolve, 80));
    const savedBeforeRelease = await second.evaluate(() => window.__saveFinished);
    await first.evaluate(() => window.__releaseWriteLock());
    await first.waitForFunction(() => window.__heldLock);
    await second.waitForFunction(() => window.__saveFinished === true);
    assert.equal(savedBeforeRelease, false, 'a second tab must not write while the destructive-operation lock is held');
  } finally {
    await context.close();
    await browser.close();
  }
});


test('关闭页面保存 saveSync 同样等待永久删除锁后再采集状态', async () => {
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
      window.state = {
        background: {}, pages: [{ id: 'page-1', layers: [
          { id: 'layer-1', type: 'text', content: '关闭前文字', backdrop: { type: 'custom', customId: 7 } }
        ] }], currentPageId: 'page-1', guides: [], snapEnabled: true
      };
      let release;
      let entered;
      const lockEntered = new Promise(resolve => { entered = resolve; });
      const gate = new Promise(resolve => { release = resolve; });
      const purge = ProjectDB.withWriteLock(async () => {
        entered();
        await gate;
        delete window.state.pages[0].layers[0].backdrop;
      });
      await lockEntered;
      const closeSave = ProjectManager.saveSync();
      await new Promise(resolve => setTimeout(resolve, 0));
      release();
      await Promise.all([purge, closeSave]);
      const projects = await ProjectDB.getAll();
      return {
        count: projects.length,
        hasBackdrop: projects.some(project => (project.data.pages || [])
          .some(page => (page.layers || []).some(layer => layer.backdrop &&
            layer.backdrop.type === 'custom' && String(layer.backdrop.customId) === '7')))
      };
    });
    assert.equal(result.count, 1);
    assert.equal(result.hasBackdrop, false, 'beforeunload save must serialize after the destructive lock');
  } finally {
    await browser.close();
  }
});
