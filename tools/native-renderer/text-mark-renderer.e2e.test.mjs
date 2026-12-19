import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
test('Chromium applies six independent whole-layer marks without replacing custom backdrops', { timeout: 60000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const editorPath = fileURLToPath(new URL('../../index.html', import.meta.url));
    await page.goto(pathToFileURL(editorPath).href, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => window.state && window.Features && typeof window.renderCanvas === 'function', null, { timeout: 30000 });
    const result = await page.evaluate(() => {
      const layer = window.state.pages[0].layers.find(item => item && item.type === 'text');
      if (!layer) throw new Error('fixture page has no text layer');
      window.state.selectedLayerId = layer.id; window.state.selectedLayerIds = [layer.id];
      const custom = {type:'custom',customId:987654}; layer.backdrop = JSON.parse(JSON.stringify(custom));
      const seen = {};
      for (const kind of ['circle','box','underline','highlight','block','marker']) {
        window.Features.applyMark(kind);
        if (!layer.textMark || layer.textMark.kind !== kind) throw new Error('missing textMark: '+kind);
        if (JSON.stringify(layer.backdrop) !== JSON.stringify(custom)) throw new Error('custom backdrop overwritten');
        window.renderCanvas();
        const el = document.querySelector('.canvas-layer[data-id="'+CSS.escape(layer.id)+'"] .layer-text-mark');
        if (!el) throw new Error('missing mark DOM: '+kind);
        const s = getComputedStyle(el);
        seen[kind] = {kind:el.dataset.markKind,top:s.borderTopWidth,bottom:s.borderBottomWidth,bg:s.backgroundColor,image:s.backgroundImage,radius:s.borderRadius};
      }
      window.Features.clearMark();
      return {seen, cleared:!layer.textMark && JSON.stringify(layer.backdrop)===JSON.stringify(custom), layerId:layer.id};
    });
    assert.equal(result.seen.circle.kind,'circle'); assert.equal(result.seen.circle.top,'4px'); assert.equal(result.seen.circle.radius,'999px');
    assert.equal(result.seen.box.radius,'6px'); assert.equal(result.seen.underline.bottom,'4px');
    assert.equal(result.seen.highlight.bg,'rgba(255, 36, 66, 0.35)'); assert.equal(result.seen.block.bg,'rgb(255, 36, 66)');
    assert.ok(result.seen.marker.image.startsWith('linear-gradient(100deg,')); assert.equal(result.cleared,true);

    // Undo must restore the previous independent mark without touching the custom backdrop.
    const saved = await page.evaluate(async layerId => {
      const layer = window.state.findLayerById(layerId);
      layer.textMark = {kind:'marker',color:'#123456',width:4,padding:12,opacity:1,rotate:0};
      window.state.saveState();
      layer.textMark = {kind:'box',color:'#654321',width:4,padding:12,opacity:1,rotate:0};
      window.state.saveState();
      if (!window.state.history.undo()) throw new Error('undo did not run');
      window.renderCanvas();
      const restored = window.state.findLayerById(layerId);
      if (restored.textMark.kind !== 'marker' || restored.backdrop.customId !== 987654) throw new Error('undo lost mark or custom backdrop');
      await window.ProjectManager.save(true);
      return {projectId:window.ProjectManager.getCurrentId(),layerId};
    }, result.layerId);
    await page.reload({waitUntil:'load'});
    await page.waitForFunction(({layerId}) => {
      const layer = window.state && window.state.findLayerById(layerId);
      return layer && layer.textMark && layer.textMark.kind === 'marker' &&
        layer.backdrop && layer.backdrop.type === 'custom' && layer.backdrop.customId === 987654;
    }, saved, {timeout:15000});
    await context.close();
  } finally { await browser.close(); }
});

test('startup autosave migrates legacy whole-layer marks and persists the migration', { timeout: 60000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const editorPath = fileURLToPath(new URL('../../index.html', import.meta.url));
    await page.goto(pathToFileURL(editorPath).href, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => window.state && window.ProjectManager, null, {timeout:30000});
    const legacyId = await page.evaluate(async () => {
      const id = 'text-mark-legacy-startup-test';
      const layer = {id:'legacy-mark-layer',type:'text',content:'legacy mark',x:30,y:100,width:260,height:80,
        backdrop:{type:'mark',markKind:'circle',markColor:'#123456',markWidth:5,padding:15,opacity:1,rotate:0}};
      await ProjectDB.put({id,name:'legacy mark migration test',thumbnail:'',createdAt:1,updatedAt:1,
        data:{background:window.state.background,pages:[{id:'legacy-page',title:'legacy',layers:[layer]}],currentPageId:'legacy-page',guides:[],snapEnabled:true}});
      localStorage.setItem('douyin_autosave_project_id',id);
      return id;
    });
    await page.reload({waitUntil:'load'});
    await page.waitForFunction(() => {
      const layer = window.state && window.state.findLayerById('legacy-mark-layer');
      return layer && layer.textMark && layer.textMark.kind === 'circle' && !layer.backdrop;
    }, null, {timeout:15000});
    // Startup migration schedules the normal autosave path after its loading guard expires.
    await page.waitForTimeout(6500);
    const persisted = await page.evaluate(async id => {
      const project = await ProjectDB.get(id);
      const layer = project && project.data.pages[0].layers[0];
      return !!(layer && layer.textMark && layer.textMark.kind === 'circle' && !layer.backdrop);
    }, legacyId);
    assert.equal(persisted,true,'startup migration was not persisted to the autosave project');
    await context.close();
  } finally { await browser.close(); }
});
