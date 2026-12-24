import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const source = await readFile(new URL('../../js/backdrop-workshop.js', import.meta.url), 'utf8');
const semanticSource = await readFile(new URL('../../js/backdrop-semantic.js', import.meta.url), 'utf8');

test('底衬工坊样例、AI 提示词和 CSS 校验在真实 Chromium 中保持一致', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<!doctype html><html><head></head><body></body></html>');
    await page.addScriptTag({ content: source });
    // The sample contains semanticProfile, so mirror the production dependency graph:
    // load the local semantic contract before validating/importing that sample.
    await page.addScriptTag({ content: semanticSource });
    const result = await page.evaluate(() => {
      const workshop = window.CustomBackdropWorkshop;
      const sample = workshop.getSample();
      const prompt = workshop.getAiPrompt();
      const valid = [
        sample,
        JSON.stringify({
          format: 'douyin-custom-backdrop', version: 1, name: '渐变圆角卡片',
          css: 'background:linear-gradient(135deg,#f6d365,#fda085);border-radius:24px;border:2px solid rgba(255,255,255,.8);box-shadow:0 8px 24px rgba(0,0,0,.18)'
        }),
        JSON.stringify({
          format: 'douyin-custom-backdrop', version: 1, name: '撕纸纹理',
          css: 'background:radial-gradient(circle at 20% 20%,#fff8e8,#e6c99a);clip-path:polygon(0 5%,8% 0,20% 4%,35% 0,50% 5%,70% 0,100% 4%,96% 100%,0 96%)',
          before: 'inset:0;background:repeating-linear-gradient(0deg,transparent 0,rgba(255,255,255,.2) 1px,transparent 3px)'
        }),
        JSON.stringify({
          format: 'douyin-custom-backdrop', version: 1, name: '伪元素装饰',
          css: 'background:#202a44;border-radius:16px',
          after: 'content:"";inset:4px;border:1px solid rgba(255,255,255,.35);border-radius:12px;opacity:.8'
        })
      ];
      const batch = JSON.stringify({
        format: 'douyin-custom-backdrop', version: 1,
        backdrops: [
          { name: '批量一', css: 'background:linear-gradient(90deg,#f00,#00f)' },
          { name: '批量二', css: 'background:#fff;border-radius:12px' }
        ]
      });
      const accepted = valid.map(value => workshop.validatePayload(value));
      const fenced = workshop.validatePayload('```json\n' + valid[1] + '\n```');
      const batchResult = workshop.validatePayload(batch);
      const rejected = [
        '{"format":"douyin-custom-backdrop","version":1,"name":"未知属性","css":"position:absolute;background:red"}',
        '{"format":"douyin-custom-backdrop","version":1,"name":"外链","css":"background-image:url(https://example.com/a.png)"}',
        '{"format":"douyin-custom-backdrop","version":1,"name":"image-set","css":"background-image:image-set(\\"https://example.com/a.png\\" 1x)"}',
        '{"format":"douyin-custom-backdrop","version":1,"name":"自定义属性","css":"--x:red;background:red"}',
        '{"format":"douyin-custom-backdrop","version":1,"name":"env 函数","css":"background:env(safe-area-inset-top)"}',
        '{"format":"douyin-custom-backdrop","version":1,"name":"未知字段","css":"background:red","html":"<b>x</b>"}',
        '{"format":"douyin-custom-backdrop","version":1,"name":"无效值","css":"background:not-a-real-color"}',
        '{"format":"douyin-custom-backdrop","version":1,"name":"重复属性","css":"background:red;background:blue"}'
      ].map(value => {
        try { workshop.validatePayload(value); return null; }
        catch (error) { return error.message; }
      });
      return {
        sample, prompt, acceptedCounts: accepted.map(x => x.length),
        fencedCount: fenced.length, batchCount: batchResult.length,
        rejected, normalizedSample: accepted[0][0]
      };
    });
    assert.deepEqual(result.acceptedCounts, [1, 1, 1, 1]);
    assert.equal(result.fencedCount, 1);
    assert.equal(result.batchCount, 2);
    assert.ok(result.rejected.every(Boolean), '所有危险或不支持的输入都必须被拒绝');
    assert.match(result.rejected[0], /不允许的 CSS 属性：position/);
    assert.match(result.rejected[1], /不允许的 CSS 语法/);
    assert.match(result.rejected[2], /不允许的 CSS 语法/);
    assert.match(result.rejected[3], /不允许的 CSS 属性/);
    assert.match(result.rejected[4], /不允许的 CSS 语法/);
    assert.match(result.rejected[5], /不支持的字段：html/);
    assert.match(result.rejected[6], /CSS 属性值无效/);
    assert.match(result.rejected[7], /属性重复/);
    assert.match(result.prompt, /【css 主体允许属性】/);
    assert.match(result.prompt, /【禁止】/);
    assert.match(result.prompt, /background-position-x/);
    assert.match(result.prompt, /background-repeat-y/);
    assert.match(result.prompt, /每款输出一个完整合法 JSON 对象/);
    assert.match(result.prompt, /可连续输出多个对象/);
    assert.ok(result.prompt.includes('\\n') === false, '提示词必须使用真实换行而不是字面量反斜杠 n');
    assert.ok(result.prompt.includes('\n'), '提示词必须分行，方便直接复制给 AI');
    assert.equal(result.normalizedSample.name, '自然撕边牛皮纸');
  } finally {
    await browser.close();
  }
});

test('底衬工坊界面支持批量粘贴、逐款跳过错误项和多 JSON 文件导入', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<!doctype html><html><head></head><body><button id="btn-backdrop-json"></button><div id="backdrop-grid"></div></body></html>');
    await page.evaluate(() => {
      window.__storedBackdrops = [];
      window.CustomBackdropStyleDB = {
        getAll: async () => window.__storedBackdrops.slice(),
        put: async item => { window.__storedBackdrops.push(item); },
        delete: async id => { window.__storedBackdrops = window.__storedBackdrops.filter(x => x.id !== id); }
      };
      window.currentBackdropCategory = 'custom';
      window.state = { pages: [], getSelectedLayer: () => null };
      window.renderCanvas = () => {};
    });
    await page.addScriptTag({ content: source });
    await page.evaluate(async () => { await window.CustomBackdropWorkshop.init(); });
    await page.locator('#btn-backdrop-json').click();
    const batch = {
      format: 'douyin-custom-backdrop', version: 1,
      backdrops: [
        { name: '批量导入甲', css: 'background:linear-gradient(90deg,#f00,#00f)' },
        { name: '错误项目', css: 'position:absolute;background:red' },
        { name: '批量导入乙', css: 'background:#fff;border-radius:12px' }
      ]
    };
    await page.locator('.backdrop-workshop-code').fill(JSON.stringify(batch));
    await page.locator('[data-parse]').click();
    assert.equal(await page.locator('[data-batch-index]').count(), 2);
    assert.equal(await page.locator('.backdrop-workshop-batch-row.is-error').count(), 1);
    await page.locator('[data-save]').click();
    await page.waitForFunction(() => window.__storedBackdrops.length === 2);
    assert.deepEqual(await page.evaluate(() => window.__storedBackdrops.map(x => x.name)), ['批量导入甲', '批量导入乙']);

    // One physical file / paste buffer may contain multiple independent JSON roots.
    const rootA = JSON.stringify({ format: 'douyin-custom-backdrop', version: 1, name: '连续对象甲', css: 'background:#123456' });
    const rootBad = JSON.stringify({ format: 'douyin-custom-backdrop', version: 1, name: '连续对象错误项', css: 'position:absolute;background:red' });
    const rootWrongFormat = JSON.stringify({ format: 'wrong-format', version: 1, name: '错误格式', css: 'background:red' });
    const rootMalformed = '{"format":"douyin-custom-backdrop","version":1,"name":"语法错误","css": }';
    const rootB = JSON.stringify({ format: 'douyin-custom-backdrop', version: 1, name: '连续对象乙', css: 'background:#abcdef' });
    await page.locator('.backdrop-workshop-code').fill([rootA, rootBad, rootWrongFormat, rootMalformed, rootB].join('\n'));
    await page.locator('[data-parse]').click();
    assert.equal(await page.locator('[data-batch-index]').count(), 2);
    assert.equal(await page.locator('.backdrop-workshop-batch-row.is-error').count(), 3);
    await page.locator('[data-save]').click();
    await page.waitForFunction(() => window.__storedBackdrops.length === 4);
    assert.deepEqual(await page.evaluate(() => window.__storedBackdrops.slice(2).map(x => x.name)), ['连续对象甲', '连续对象乙']);

    const fileA = JSON.stringify({ format: 'douyin-custom-backdrop', version: 1, name: '文件导入丙', css: 'background:#123456' });
    const fileB = JSON.stringify({ format: 'douyin-custom-backdrop', version: 1, backdrops: [
      { name: '文件导入丁', css: 'background:#abcdef' }
    ] });
    await page.locator('[data-files]').setInputFiles([
      { name: 'a.json', mimeType: 'application/json', buffer: Buffer.from(fileA) },
      { name: 'b.json', mimeType: 'application/json', buffer: Buffer.from(fileB) }
    ]);
    await page.waitForFunction(() => document.querySelectorAll('[data-batch-index]').length === 2);
    await page.locator('[data-save]').click();
    await page.waitForFunction(() => window.__storedBackdrops.length === 6);
    assert.deepEqual(await page.evaluate(() => window.__storedBackdrops.map(x => x.name)), [
      '批量导入甲', '批量导入乙', '连续对象甲', '连续对象乙', '文件导入丙', '文件导入丁'
    ]);
  } finally {
    await browser.close();
  }
});


test('批量导入保存失败后重试成功会清除旧失败状态', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<!doctype html><html><head></head><body><button id="btn-backdrop-json"></button><div id="backdrop-grid"></div></body></html>');
    await page.evaluate(() => {
      window.__storedBackdrops = [];
      window.__putAttempts = 0;
      window.CustomBackdropStyleDB = {
        getAll: async () => window.__storedBackdrops.slice(),
        put: async item => {
          window.__putAttempts++;
          if (window.__putAttempts === 1) throw new Error('模拟一次性写入失败');
          window.__storedBackdrops.push({ ...item });
        }
      };
      window.currentBackdropCategory = 'custom';
      window.state = { pages: [], getSelectedLayer: () => null };
      window.renderCanvas = () => {};
    });
    await page.addScriptTag({ content: source });
    await page.evaluate(async () => { await window.CustomBackdropWorkshop.init(); });
    await page.locator('#btn-backdrop-json').click();
    const payload = { format: 'douyin-custom-backdrop', version: 1, name: '重试闭环底衬', css: 'background:#123456' };
    await page.locator('.backdrop-workshop-code').fill(JSON.stringify(payload));
    await page.locator('[data-parse]').click();
    await page.locator('[data-save]').click();
    await page.waitForFunction(() => document.querySelectorAll('.backdrop-workshop-batch-row.is-error').length === 1);
    assert.equal(await page.locator('[data-batch-index]').count(), 1, 'failed item must remain pending');
    assert.equal(await page.locator('[data-batch-index]').isChecked(), true, 'failed item must remain retryable');
    await page.locator('[data-save]').click();
    await page.waitForFunction(() => window.__storedBackdrops.length === 1);
    assert.equal(await page.locator('.backdrop-workshop-batch-row.is-error').count(), 0,
      'successful retry must clear the stale failure row');
    assert.equal(await page.locator('[data-batch-index]').count(), 0, 'successfully saved item must leave the pending list');
  } finally {
    await browser.close();
  }
});


test('CSS 底衬同名导入创建不可变版本，删除最新版本后历史版本仍可用', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<!doctype html><html><head></head><body><button id="btn-backdrop-json"></button><div id="backdrop-grid"></div></body></html>');
    await page.evaluate(() => {
      window.__storedBackdrops = [];
      window.CustomBackdropStyleDB = {
        getAll: async () => window.__storedBackdrops.slice(),
        put: async item => { window.__storedBackdrops.push({ ...item }); },
        purge: async id => {
          const before = window.__storedBackdrops.length;
          window.__storedBackdrops = window.__storedBackdrops.filter(item => item.id !== id);
          return before !== window.__storedBackdrops.length;
        }
      };
      // The workshop delegates destructive operations to the unified catalogue.
      // This isolated fixture models the production purge contract: physical removal,
      // followed by an in-memory catalogue refresh (not soft-delete/recycle-bin).
      window.BackdropLibrary = {
        purgeBackdrop: async canonicalId => {
          const sourceId = String(canonicalId).replace(/^css:/, '');
          const purged = await window.CustomBackdropStyleDB.purge(sourceId);
          if (purged && window.CustomBackdropWorkshop) window.CustomBackdropWorkshop.purgeLocal(sourceId);
          return { ok: !!purged };
        }
      };
      window.currentBackdropCategory = 'custom';
      window.state = { pages: [], getSelectedLayer: () => null };
      window.renderCanvas = () => {};
    });
    await page.addScriptTag({ content: source });
    await page.evaluate(async () => { await window.CustomBackdropWorkshop.init(); });
    page.on('dialog', dialog => dialog.accept());
    await page.locator('#btn-backdrop-json').click();

    const importCss = async css => {
      const payload = { format: 'douyin-custom-backdrop', version: 1, name: '同名版本底衬', css };
      await page.locator('.backdrop-workshop-code').fill(JSON.stringify(payload));
      await page.locator('[data-parse]').click();
      await page.locator('[data-save]').click();
    };
    await importCss('background:linear-gradient(90deg,#f00,#00f)');
    await page.waitForFunction(() => window.__storedBackdrops.length === 1);
    const first = await page.evaluate(() => ({ ...window.__storedBackdrops[0] }));
    assert.equal(first.revision, 1);
    assert.equal(first.version, 1, 'format/schema version must remain distinct from asset revision');

    await importCss('background:linear-gradient(90deg,#00f,#0f0)');
    await page.waitForFunction(() => window.__storedBackdrops.length === 2);
    const versions = await page.evaluate(() => window.__storedBackdrops.map(x => ({
      id: x.id, revision: x.revision, version: x.version, css: x.css
    })));
    assert.equal(versions[0].id === versions[1].id, false, 'each CSS revision must have a new immutable ID');
    assert.deepEqual(versions.map(x => x.revision), [1, 2]);
    assert.deepEqual(versions.map(x => x.version), [1, 1]);
    assert.equal(versions[0].css.includes('#f00'), true, 'older CSS payload must remain unchanged');
    assert.equal(versions[1].css.includes('#00f'), true);

    const latestId = versions[1].id;
    assert.equal(await page.locator('.custom-css-backdrop-card').count(), 1);
    assert.equal(await page.locator('.custom-css-backdrop-card').getAttribute('data-custom-style-id'), latestId);
    const rulesBeforeDelete = await page.locator('#custom-backdrop-style-rules').textContent();
    assert.ok(rulesBeforeDelete.includes(versions[0].id));
    assert.ok(rulesBeforeDelete.includes(versions[1].id), 'both versions must remain renderable by historical projects');

    await page.locator('.custom-css-backdrop-card .bd-del').click();
    await page.waitForFunction(() => window.__storedBackdrops.length === 1);
    assert.equal(await page.locator('.custom-css-backdrop-card').count(), 1);
    assert.equal(await page.locator('.custom-css-backdrop-card').getAttribute('data-custom-style-id'), versions[0].id,
      'after permanently deleting latest revision, previous available revision returns to the new-material catalogue');
    const rulesAfterDelete = await page.locator('#custom-backdrop-style-rules').textContent();
    assert.ok(rulesAfterDelete.includes(versions[0].id));
    assert.equal(rulesAfterDelete.includes(versions[1].id), false,
      'permanently purged CSS must be removed from active rendering rules');
  } finally {
    await browser.close();
  }
});

test('底衬语义管理覆盖 CSS 工坊素材，而不只管理图片和蒙版', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<!doctype html><html><head></head><body><button id="btn-backdrop-json"></button><div id="backdrop-grid"></div></body></html>');
    await page.evaluate(() => {
      window.__semanticWrites = [];
      window.CustomBackdropStyleDB = { getAll: async () => [], put: async () => {}, delete: async () => {} };
      window.currentBackdropCategory = 'custom';
      window.state = { pages: [], getSelectedLayer: () => null };
      window.renderCanvas = () => {};
      const css = { id: 'css:bcs-education-card-0001', kind: 'css', name: '教育重点卡片', semanticProfile: null };
      const image = { id: 'image:7', kind: 'image', name: '重点图片底衬', semanticProfile: null };
      window.BackdropLibrary = {
        getAllBackdropsMaster: async () => [css, image],
        getSemanticCoverage: async () => ({
          total: 2, active: 0, draft: 0, unclassified: 2, invalid: 0,
          byKind: { image: 1, mask: 0, css: 1 }
        }),
        getCatalogueDiagnostics: async () => ({
          image: { stored: 1, available: 1, invalid: 0 },
          css: { stored: 1, visible: 1, available: 1, invalid: 0 },
          catalogue: { total: 2, byKind: { image: 1, mask: 0, css: 1 } }
        }),
        getBackdropById: async id => id === css.id ? { ...css } : { ...image },
        setSemanticProfile: async (id, profile) => { window.__semanticWrites.push({ id, profile }); }
      };
      window.prompt = (message, initial) => { window.__semanticPromptInitial = JSON.parse(initial); return JSON.stringify({ status: 'active', profileVersion: 1 }); };
    });
    await page.addScriptTag({ content: source });
    await page.evaluate(async () => { await window.CustomBackdropWorkshop.init(); });
    await page.locator('#btn-backdrop-json').click();
    await page.locator('[data-image-semantic]').click();
    assert.match(await page.locator('[data-image-semantic-panel]').innerText(), /CSS · 教育重点卡片 · 未登记/);
    assert.match(await page.locator('[data-image-semantic-panel]').innerText(), /图片 · 重点图片底衬 · 未登记/);
    const cssRow = page.locator('.backdrop-workshop-batch-row').filter({ hasText: 'CSS · 教育重点卡片' });
    await cssRow.locator('button').click();
    await page.waitForFunction(() => window.__semanticWrites.length === 1);
    assert.equal(await page.evaluate(() => window.__semanticWrites[0].id), 'css:bcs-education-card-0001');
    assert.equal(await page.evaluate(() => window.__semanticPromptInitial.geometry.maxHeight), 640,
      'new CSS semantic profiles must support full-height text layers instead of the old 240px cap');
    assert.equal(await page.evaluate(() => window.__semanticPromptInitial.geometry.maxAreaRatio), 1,
      'new CSS semantic profiles must not reject otherwise compatible full-area text layers by the old 35% default');
  } finally {
    await browser.close();
  }
});

