import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Real-UI E2E: a user uploads a backdrop image, selects a text layer, clicks the
// backdrop card, sees it applied + highlighted, and deletes it from the library.
// Regression for the canonical-ID vs raw-ID mix-up (image:image:N double prefix)
// that made uploaded backdrops impossible to apply/delete through the real panel.
test('Chromium backdrop panel: upload, click-to-apply, active highlight and safe delete via real UI', { timeout: 90000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'backdrop-panel-ui-'));
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const alerts = [];
    page.on('dialog', async d => { alerts.push(d.message()); await d.accept(); });

    const editorPath = fileURLToPath(new URL('../../index.html', import.meta.url));
    await page.goto(pathToFileURL(editorPath).href, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => window.state && window.ASSET && typeof window.ASSET.setupBackdropPanel === 'function' &&
      window.BackdropLibrary && document.getElementById('backdrop-grid'), null, { timeout: 30000 });

    // Start from a clean backdrop store via real IndexedDB (test isolation only).
    await page.evaluate(() => new Promise(res => {
      const r = indexedDB.open('douyin_backdrops_db');
      r.onsuccess = () => {
        const db = r.result;
        if (db.objectStoreNames.contains('backdrops')) {
          const tx = db.transaction('backdrops', 'readwrite');
          tx.objectStore('backdrops').clear();
          tx.oncomplete = () => { db.close(); res(); };
        } else { db.close(); res(); }
      };
      r.onerror = () => res();
    }));
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => window.state && window.BackdropLibrary &&
      document.getElementById('backdrop-file-input'), null, { timeout: 30000 });

    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/S7sAAAAASUVORK5CYII=', 'base64');
    const imageFile = path.join(tmp, 'ui-backdrop.png');
    await writeFile(imageFile, png);

    // 1) Real file selection through the actual upload input.
    await page.locator('#backdrop-file-input').setInputFiles(imageFile);
    await page.waitForFunction(() => document.querySelectorAll('#backdrop-grid .backdrop-card[data-custom-id]').length >= 1, null, { timeout: 10000 });
    assert.ok(alerts.some(m => /添加成功/.test(m)), 'upload must confirm success to the user');

    // 2) Select a real text layer (as the editor does).
    const layerId = await page.evaluate(() => {
      const layer = window.state.pages.flatMap(p => p.layers || []).find(l => l && l.type === 'text');
      if (!layer) throw new Error('fixture has no text layer');
      window.state.selectedLayerId = layer.id;
      window.state.selectedLayerIds = [layer.id];
      return layer.id;
    });

    // The card must carry the raw numeric ID, not the canonical "image:N" ID.
    const cardId = await page.locator('#backdrop-grid .backdrop-card[data-custom-id]').first().getAttribute('data-custom-id');
    assert.match(cardId, /^\d+$/, 'backdrop card must expose the raw numeric source ID');

    // 2b) Register this uploaded asset in the local semantic registry and resolve it
    // from intent only. The model-facing intent contains no local asset identity.
    const semanticCheck = await page.evaluate(async rawId => {
      const profile = {
        status: 'active', profileVersion: 1,
        purposes: ['emphasize_conclusion'], semanticTags: ['education', 'key-point'],
        contentTypes: ['knowledge'], audiences: ['general'],
        visualTone: ['professional', 'warm'], decorationDensity: 'low',
        readability: { minFontSize: 16, maxTextLength: 40, allowsMultiLine: true, minContrast: 4.5, backgroundModes: [] },
        compatibility: {
          roles: ['headline', 'body'], blockedRoles: [], allowedEffectFamilies: [], blockedEffectFamilies: [],
          renderers: ['editor', 'preview', 'chromium'], brandModes: ['balanced', 'strict']
        },
        geometry: { minWidth: 1, maxWidth: 360, minHeight: 1, maxHeight: 640, maxAreaRatio: 1, allowsRotation: true },
        renderCost: 1
      };
      const manifest = await window.BackdropLibrary.getSemanticManifest();
      if (manifest.entries.some(item => Object.prototype.hasOwnProperty.call(item, 'id') ||
          Object.prototype.hasOwnProperty.call(item, 'dataUrl') ||
          Object.prototype.hasOwnProperty.call(item, 'css'))) {
        throw new Error('semantic manifest must not expose local IDs or resource payloads');
      }
      const target = manifest.entries.find(item => item.kind === 'image' && item.name === 'ui-backdrop.png');
      if (!target) throw new Error('uploaded image is missing from the full-library semantic manifest');
      target.semanticProfile = profile;
      const registration = await window.BackdropLibrary.setSemanticProfiles([target]);
      if (!registration.ok || registration.updated.length !== 1) throw new Error('bulk semantic registration failed');
      const coverage = await window.BackdropLibrary.getSemanticCoverage();
      const intent = {
        use: 'optional', purpose: 'emphasize_conclusion',
        semanticTags: ['education', 'key-point'], visualTone: ['professional', 'warm'],
        decorationDensity: 'low', priority: 'high'
      };
      const resolved = await window.BackdropSemantic.resolve(intent, {
        role: 'headline', text: '核心观点', fontSize: 32, width: 300, height: 100,
        renderer: 'editor', brandMode: 'balanced', backgroundMode: 'solid',
        canvasWidth: 360, canvasHeight: 640
      });
      const layer = window.state.pages.flatMap(p => p.layers || []).find(l => l && l.type === 'text');
      window.state.selectedLayerId = layer.id;
      window.state.selectedLayerIds = [layer.id];
      const applied = resolved && resolved.decision === 'use'
        ? await window.BackdropLibrary.applyBackdropToAttachedLayer(layer, resolved.id) : false;
      return { coverage, resolved, applied, layerBackdrop: layer.backdrop };
    }, cardId);
    assert.equal(semanticCheck.coverage.active, 1, 'the uploaded image must become an active local semantic candidate');
    assert.equal(semanticCheck.coverage.total, 1, 'coverage must include the entire current catalogue');
    assert.equal(semanticCheck.resolved.decision, 'use', 'semantic intent must resolve to the uploaded asset');
    assert.equal(semanticCheck.resolved.id, 'image:' + cardId, 'the local resolver, not the model, must choose the asset ID');
    assert.equal(semanticCheck.applied, true, 'the resolved semantic candidate must apply through the unified attached-layer API');
    assert.equal(semanticCheck.layerBackdrop.customId, Number(cardId));

    // 3) Real click on the backdrop card must apply the backdrop to the layer.
    alerts.length = 0;
    await page.locator('#backdrop-grid .backdrop-card[data-custom-id]').first().click();
    await page.waitForFunction(id => {
      const layer = window.state.pages.flatMap(p => p.layers || []).find(x => x.id === id);
      const card = document.querySelector('#backdrop-grid .backdrop-card[data-custom-id]');
      return layer && layer.backdrop && layer.backdrop.type === 'custom' &&
        card && card.classList.contains('active');
    }, layerId, { timeout: 10000 });
    assert.ok(!alerts.some(m => /找不到|失败/.test(m)), 'clicking a freshly uploaded backdrop must not report "not found"');

    const applied = await page.evaluate(id => {
      const layer = window.state.pages.flatMap(p => p.layers || []).find(x => x.id === id);
      const card = document.querySelector('#backdrop-grid .backdrop-card[data-custom-id]');
      return {
        backdrop: layer.backdrop,
        cardActive: card.classList.contains('active'),
        cacheKeyedByRawId: Number.isSafeInteger(Number(card.dataset.customId))
      };
    }, layerId);
    assert.equal(applied.backdrop.customId, Number(cardId), 'applied layer must reference the raw numeric backdrop ID');
    assert.equal(applied.backdrop.type, 'custom');
    assert.equal(applied.cardActive, true, 'the applied backdrop card must be highlighted as active');

    // 4) Save + reload: the applied backdrop must survive.
    await page.evaluate(async () => { await window.ProjectManager.save(true); });
    const projectId = await page.evaluate(() => window.ProjectManager.getCurrentId());
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => window.state && ProjectDB && window.BackdropLibrary, null, { timeout: 30000 });
    const reopened = await page.evaluate(async ({ id, layerId }) => {
      const project = await ProjectDB.get(id);
      const layer = project.data.pages.flatMap(p => p.layers || []).find(x => x.id === layerId);
      const item = await window.BackdropLibrary.getBackdropById('image:' + layer.backdrop.customId, { includeHidden: true });
      return { customId: layer.backdrop.customId, resolvable: !!item && !!item.dataUrl };
    }, { id: projectId, layerId });
    assert.equal(reopened.customId, Number(cardId), 'applied backdrop must survive save + reload');
    assert.equal(reopened.resolvable, true, 'reopened project backdrop reference must still resolve to its payload');

    // 5) Real delete button must soft-delete the correct raw-ID record, leaving
    // the historical project reference intact (no silent fallback).
    const cardCountBeforeDelete = await page.locator('#backdrop-grid .backdrop-card[data-custom-id]').count();
    alerts.length = 0;
    const delCard = page.locator('#backdrop-grid .backdrop-card[data-custom-id]').first();
    await delCard.hover();
    await delCard.locator('.bd-del').click({ force: true });
    await page.waitForFunction(count => document.querySelectorAll('#backdrop-grid .backdrop-card[data-custom-id]').length < count,
      cardCountBeforeDelete, { timeout: 10000 });
    const afterDelete = await page.evaluate(async ({ rawId, projectId, layerId }) => {
      const rows = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_backdrops_db');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction('backdrops', 'readonly');
          const getAll = tx.objectStore('backdrops').getAll();
          getAll.onsuccess = () => { resolve(getAll.result); db.close(); };
          getAll.onerror = () => { reject(getAll.error); db.close(); };
        };
      });
      const project = await ProjectDB.get(projectId);
      const layer = project && project.data && project.data.pages.flatMap(p => p.layers || []).find(item => item.id === layerId);
      return {
        recordPurged: !rows.some(item => String(item.id) === String(rawId)),
        historicalReferenceCleared: !!layer && !(layer.backdrop && layer.backdrop.type === 'custom' &&
          String(layer.backdrop.customId) === String(rawId)),
        catalogueResolves: !!(await window.BackdropLibrary.getBackdropById('image:' + rawId, { includeHidden: true }))
      };
    }, { rawId: cardId, projectId, layerId });
    assert.equal(afterDelete.recordPurged, true, 'permanent delete must physically remove the raw-ID record');
    assert.equal(afterDelete.historicalReferenceCleared, true, 'permanent delete must clear historical project references before removing the asset');
    assert.equal(afterDelete.catalogueResolves, false, 'a permanently deleted asset must no longer resolve');
  } finally {
    await browser.close();
    await rm(tmp, { recursive: true, force: true });
  }
});


test('Chromium AI semantic backdrop loop: image, mask and CSS resolve, apply, save and reopen', { timeout: 120000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'backdrop-semantic-all-types-'));
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.on('dialog', dialog => dialog.accept());
    const editorPath = fileURLToPath(new URL('../../index.html', import.meta.url));
    await page.goto(pathToFileURL(editorPath).href, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => window.state && window.BackdropLibrary &&
      window.BackdropSemantic && window.CustomBackdropStyleDB && window.CustomBackdropWorkshop &&
      document.getElementById('backdrop-file-input'), null, { timeout: 30000 });

    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/S7sAAAAASUVORK5CYII=', 'base64');
    const imagePath = path.join(tmp, 'ui-backdrop.png');
    await writeFile(imagePath, png);
    await page.locator('#backdrop-file-input').setInputFiles(imagePath);
    await page.waitForFunction(() => window.BackdropLibrary &&
      document.querySelectorAll('#backdrop-grid .backdrop-card[data-custom-id]').length >= 1, null, { timeout: 15000 });

    const dataUrl = 'data:image/png;base64,' + png.toString('base64');
    const setup = await page.evaluate(async ({ dataUrl }) => {
      const maskId = await BackdropDB.addBackdrop('ui-mask.png', dataUrl, true);
      await BackdropDB.addBackdrop('ui-draft.png', dataUrl, false);
      await BackdropDB.addBackdrop('ui-unregistered.png', dataUrl, false);
      const cssId = 'bcs-semantic-e2e-0001';
      await CustomBackdropStyleDB.put({
        id: cssId, format: 'douyin-custom-backdrop', version: 1, revision: 1,
        name: 'ui-css-backdrop', css: 'background:#123456', before: '', after: '',
        createdAt: Date.now(), updatedAt: Date.now()
      });
      await CustomBackdropWorkshop.load();

      const makeProfile = (purpose, tag, status = 'active') => ({
        status, profileVersion: 1,
        purposes: [purpose], semanticTags: [tag], contentTypes: [], audiences: [],
        visualTone: ['professional'], decorationDensity: 'low',
        readability: { minFontSize: 12, maxTextLength: 120, allowsMultiLine: true, minContrast: 4.5, backgroundModes: [] },
        compatibility: {
          roles: ['headline', 'body'], blockedRoles: [], allowedEffectFamilies: [],
          blockedEffectFamilies: [], renderers: ['editor'], brandModes: ['balanced', 'strict']
        },
        geometry: { minWidth: 1, maxWidth: 360, minHeight: 1, maxHeight: 640, maxAreaRatio: 1, allowsRotation: true },
        renderCost: 1
      });
      const manifest = await BackdropLibrary.getSemanticManifest();
      const image = manifest.entries.find(item => item.kind === 'image' && item.name === 'ui-backdrop.png');
      const mask = manifest.entries.find(item => item.kind === 'mask' && item.name === 'ui-mask.png');
      const css = manifest.entries.find(item => item.kind === 'css' && item.name === 'ui-css-backdrop');
      const draft = manifest.entries.find(item => item.kind === 'image' && item.name === 'ui-draft.png');
      if (!image || !mask || !css || !draft) throw new Error('全量清单未同时发现图片、蒙版、CSS 和 draft 素材');
      const registration = await BackdropLibrary.setSemanticProfiles([
        { ...image, semanticProfile: makeProfile('emphasize_conclusion', 'image-only') },
        { ...mask, semanticProfile: makeProfile('highlight_concept', 'mask-only') },
        { ...css, semanticProfile: makeProfile('frame_quote', 'css-only') },
        { ...draft, semanticProfile: makeProfile('support_theme', 'draft-only', 'draft') }
      ]);
      if (!registration.ok || registration.updated.length !== 4) throw new Error('全类型批量语义登记失败');
      const catalogue = await BackdropLibrary.getAllBackdropsMaster();
      const coverage = await BackdropLibrary.getSemanticCoverage(catalogue);
      const imageCandidate = catalogue.find(item => item.kind === 'image' && item.name === 'ui-backdrop.png');
      const maskCandidate = catalogue.find(item => item.kind === 'mask' && item.name === 'ui-mask.png');
      const cssCandidate = catalogue.find(item => item.kind === 'css' && item.name === 'ui-css-backdrop');
      if (!imageCandidate || !maskCandidate || !cssCandidate) throw new Error('图片/蒙版/CSS 未全部进入当前候选目录');

      const intents = [
        { use: 'optional', purpose: 'emphasize_conclusion', semanticTags: ['image-only'], visualTone: ['professional'], decorationDensity: 'low', priority: 'high' },
        { use: 'optional', purpose: 'highlight_concept', semanticTags: ['mask-only'], visualTone: ['professional'], decorationDensity: 'low', priority: 'medium' },
        { use: 'optional', purpose: 'frame_quote', semanticTags: ['css-only'], visualTone: ['professional'], decorationDensity: 'low', priority: 'medium' }
      ];
      const basePage = state.pages.find(item => item && item.id === state.currentPageId) || state.pages[0];
      const template = basePage && (basePage.layers || []).find(layer => layer && layer.type === 'text');
      if (!basePage || !template) throw new Error('真实编辑器没有可用文字图层夹具');
      const kinds = ['image', 'mask', 'css'];
      const targetLayers = intents.map((intent, index) => {
        const layer = JSON.parse(JSON.stringify(template));
        layer.id = 'semantic-e2e-' + kinds[index];
        layer.type = 'text';
        layer.role = 'headline';
        layer.content = ['图片语义闭环', '蒙版语义闭环', 'CSS 语义闭环'][index];
        layer.fontSize = '28px';
        layer.width = 260;
        layer.height = 80;
        delete layer.backdrop;
        return layer;
      });
      // PAGE_BACKDROP_BUDGET is one per page: exercise each material type on
      // its own page rather than constructing an invalid three-backdrop page.
      const testPages = targetLayers.map((layer, index) =>
        Object.assign({}, basePage, { id: 'semantic-e2e-page-' + kinds[index], layers: [layer] }));
      const spec = {
        format: 'douyin-cover-spec', version: 1, contentType: 'knowledge', audience: 'general',
        pages: targetLayers.map((layer, index) => ({
          bg: testPages[index].bg || { mode: 'solid' },
          layers: [{
            type: 'text', role: 'headline', content: layer.content, fontSize: layer.fontSize,
            width: layer.width, height: layer.height, backdropIntent: intents[index]
          }]
        }))
      };
      const errors = await prepareSpecBackdropRefs(spec, testPages);
      if (errors.length) throw new Error('AI 意图到本地引用应用失败：' + errors.join('；'));
      state.pages.push(...testPages);
      state.currentPageId = basePage.id;
      if (typeof renderCanvas === 'function') renderCanvas();
      for (const testPage of testPages) {
        state.currentPageId = testPage.id;
        if (typeof renderCanvas === 'function') renderCanvas();
      }
      if (!targetLayers.every(layer => layer.backdrop)) throw new Error('切换页面后底衬引用丢失');

      const draftCatalogue = catalogue.filter(item => item.semanticProfile && item.semanticProfile.status === 'draft');
      const draftResult = await BackdropSemantic.resolve({
        use: 'optional', purpose: 'support_theme', semanticTags: ['draft-only'],
        visualTone: ['professional'], decorationDensity: 'low', priority: 'low'
      }, { role: 'headline', text: '草稿不应被调用', fontSize: 28, renderer: 'editor', brandMode: 'balanced' }, draftCatalogue);
      const legacyCatalogue = catalogue.filter(item => !item.semanticProfile);
      const legacyAsset = await BackdropLibrary.getBackdropById(legacyCatalogue[0].id);
      const legacyVisual = await BackdropSemantic.inferVisualMetadata(legacyAsset);
      const unregisteredResult = await BackdropSemantic.resolve({
        use: 'optional', purpose: 'other', semanticTags: [],
        visualTone: legacyVisual.visualTone, decorationDensity: legacyVisual.decorationDensity, priority: 'low'
      }, { role: 'headline', text: '旧素材低可信视觉匹配', fontSize: 28, renderer: 'editor', brandMode: 'balanced' }, legacyCatalogue);

      return {
        maskId, cssId, coverage,
        catalogueKinds: catalogue.map(item => item.kind + ':' + item.name),
        refs: targetLayers.map(layer => layer.backdrop),
        draftDecision: draftResult.decision,
        unregisteredDecision: unregisteredResult.decision,
        unregisteredProfileSource: unregisteredResult.profileSource
      };
    }, { dataUrl });

    assert.deepEqual(setup.coverage, {
      total: 5, active: 3, draft: 1, unclassified: 1, invalid: 0,
      byKind: { image: 3, mask: 1, css: 1 }
    });
    assert.ok(setup.catalogueKinds.includes('image:ui-backdrop.png'));
    assert.ok(setup.catalogueKinds.includes('mask:ui-mask.png'));
    assert.ok(setup.catalogueKinds.includes('css:ui-css-backdrop'));
    assert.deepEqual(setup.refs.map(ref => ref.type), ['custom', 'custom', 'custom-css']);
    assert.equal(setup.refs[1].isMask, true, 'mask candidate must retain its mask rendering identity');
    assert.equal(setup.refs[2].customStyleId, setup.cssId);
    assert.equal(setup.draftDecision, 'none', 'draft profiles must not participate in AI matching');
    assert.equal(setup.unregisteredDecision, 'use', 'unclassified legacy assets with matching local visual evidence must remain callable');
    assert.equal(setup.unregisteredProfileSource, 'inferred');

    await page.evaluate(async () => { await window.ProjectManager.save(true); });
    const projectId = await page.evaluate(() => window.ProjectManager.getCurrentId());
    const reloadErrors = [];
    page.on('pageerror', error => reloadErrors.push(String(error && error.stack || error)));
    page.on('console', message => { if (message.type() === 'error') reloadErrors.push(message.text()); });
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    try {
      await page.waitForFunction(() => window.state && window.ProjectManager && typeof ProjectDB !== 'undefined' && window.BackdropLibrary,
        null, { timeout: 30000 });
    } catch (error) {
      const boot = await page.evaluate(() => ({
        href: location.href, readyState: document.readyState,
        hasState: !!window.state, hasProjectManager: !!window.ProjectManager,
        hasProjectDB: typeof ProjectDB !== 'undefined', hasBackdropLibrary: !!window.BackdropLibrary,
        title: document.title
      })).catch(e => ({ evaluateError: String(e) }));
      throw new Error('保存后重新打开应用初始化失败：' + JSON.stringify(boot) +
        '；pageErrors=' + JSON.stringify(reloadErrors.slice(-12)) +
        '；cause=' + (error && error.message ? error.message : String(error)));
    }
    const reopened = await page.evaluate(async ({ projectId }) => {
      const project = await ProjectDB.get(projectId);
      const savedPages = ['image', 'mask', 'css'].map(kind =>
        project.data.pages.find(item => item.id === 'semantic-e2e-page-' + kind)).filter(Boolean);
      if (savedPages.length !== 3) throw new Error('保存后重新打开未找到全部三类 AI 底衬测试页面');
      const layers = savedPages.flatMap(savedPage => savedPage.layers || []);
      const lookups = await Promise.all(layers.map(async layer => {
        const bd = layer.backdrop;
        const id = bd.type === 'custom-css' ? 'css:' + bd.customStyleId : 'image:' + bd.customId;
        const item = await BackdropLibrary.getBackdropById(id, { includeHidden: true });
        return { type: bd.type, isMask: !!bd.isMask, exists: !!item, kind: item && item.kind, hasPayload: !!(item && (item.dataUrl || item.css)) };
      }));
      return { refs: layers.map(layer => layer.backdrop), lookups };
    }, { projectId });
    assert.deepEqual(reopened.refs.map(ref => ref.type), ['custom', 'custom', 'custom-css']);
    assert.equal(reopened.refs[1].isMask, true);
    assert.deepEqual(reopened.lookups.map(item => item.kind), ['image', 'mask', 'css']);
    assert.ok(reopened.lookups.every(item => item.exists && item.hasPayload), 'all three payloads must resolve after save/reopen');

    const afterDelete = await page.evaluate(async maskId => {
      const deletedCandidate = (await BackdropLibrary.getAllBackdropsMaster())
        .find(item => item.id === 'image:' + maskId);
      if (!deletedCandidate) throw new Error('删除前的蒙版候选快照不存在');
      await BackdropDB.markBackdropDeleted(maskId);
      const intent = {
        use: 'optional', purpose: 'highlight_concept', semanticTags: ['mask-only'],
        visualTone: ['professional'], decorationDensity: 'low', priority: 'medium'
      };
      const fresh = await BackdropSemantic.resolve(intent, {
        role: 'headline', text: '删除后的蒙版', fontSize: 28, renderer: 'editor', brandMode: 'balanced'
      }, [deletedCandidate]);
      const historical = await BackdropLibrary.getBackdropById('image:' + maskId, { includeHidden: true });
      const visible = await BackdropLibrary.getBackdropById('image:' + maskId);
      return { freshDecision: fresh.decision, freshOk: fresh.ok, historicalKind: historical && historical.kind, visible };
    }, setup.maskId);
    assert.equal(afterDelete.freshDecision, 'none', 'soft-deleted mask must not enter new AI matches');
    assert.equal(afterDelete.historicalKind, 'mask', 'historical project references must still resolve the deleted mask');
    assert.equal(afterDelete.visible, null, 'soft-deleted mask must disappear from the active catalogue');
  } finally {
    await browser.close();
    await rm(tmp, { recursive: true, force: true });
  }
});
