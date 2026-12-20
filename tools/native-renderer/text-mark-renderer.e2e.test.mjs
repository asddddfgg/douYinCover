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
      const bundle = await window.NativeExport.buildBundle();
      const bundledLayer = bundle.pages.flatMap(page => page.layers || []).find(item => item.id === layerId);
      if (!bundledLayer || bundledLayer.textMark.kind !== 'marker') throw new Error('native export bundle dropped layer.textMark');
      return {projectId:window.ProjectManager.getCurrentId(),layerId,bundledMark:bundledLayer.textMark.kind};
    }, result.layerId);
    assert.equal(saved.bundledMark,'marker','native export bundle must preserve independent whole-layer mark data');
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


test('manual project open migrates legacy whole-layer marks and persists them', { timeout: 60000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    page.on('dialog', dialog => dialog.accept());
    const editorPath = fileURLToPath(new URL('../../index.html', import.meta.url));
    await page.goto(pathToFileURL(editorPath).href, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => window.state && window.ProjectManager, null, {timeout:30000});
    const projectId = await page.evaluate(async () => {
      const id = 'text-mark-legacy-manual-open-test';
      await ProjectDB.put({
        id, name:'manual legacy mark migration test', thumbnail:'', createdAt:1, updatedAt:1,
        data:{
          background:window.state.background,
          pages:[{id:'manual-legacy-page',title:'legacy',layers:[{
            id:'manual-legacy-mark-layer',type:'text',content:'manual legacy mark',
            x:30,y:100,width:260,height:80,
            backdrop:{type:'mark',markKind:'underline',markColor:'#123456',markWidth:5,padding:15,opacity:1,rotate:0}
          }]}],
          currentPageId:'manual-legacy-page',guides:[],snapEnabled:true
        }
      });
      return id;
    });
    await page.locator('.menu-trigger[data-menu="file"]').click();
    await page.click('#btn-projects');
    const card = page.locator('.project-card').filter({hasText:'manual legacy mark migration test'});
    await card.waitFor({state:'visible',timeout:10000});
    await card.click();
    await page.waitForFunction(() => {
      const layer = window.state && window.state.findLayerById('manual-legacy-mark-layer');
      return layer && layer.textMark && layer.textMark.kind === 'underline' && !layer.backdrop;
    }, null, {timeout:15000});
    await page.waitForTimeout(6500);
    const persisted = await page.evaluate(async id => {
      const project = await ProjectDB.get(id);
      const layer = project && project.data.pages[0].layers[0];
      return !!(layer && layer.textMark && layer.textMark.kind === 'underline' && !layer.backdrop);
    }, projectId);
    assert.equal(persisted,true,'manual open migration was not persisted');
    await context.close();
  } finally { await browser.close(); }
});

test('AI V1 migrates legacy marks before strict color validation and only strict mode rejects off-palette mark colors', { timeout: 60000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const editorPath = fileURLToPath(new URL('../../index.html', import.meta.url));
    await page.goto(pathToFileURL(editorPath).href, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => typeof BrandManager !== 'undefined' && window.validateSpec && window.TextMarkModel, null, {timeout:30000});
    const result = await page.evaluate(async () => {
      const palette = BrandManager.getActivePalette();
      const originalColors = palette.colors;
      const originalStrict = BrandManager.data.strictColors;
      palette.colors = ['#112233'];
      BrandManager.data.strictColors = true;
      const makeSpec = () => ({
        format:'douyin-cover-spec',version:1,
        pages:[{
          bg:{presetId:'brand-warm-cream'},
          layers:[{
            type:'text',content:'legacy AI mark',x:30,y:100,width:260,height:80,
            color:'#112233',fontSize:'28px',
            backdrop:{type:'mark',markKind:'circle',markColor:'#AABBCC',markWidth:4,padding:12,opacity:1,rotate:0}
          }]
        }]
      });
      const strictSpec = makeSpec();
      const strictResult = window.validateSpec(strictSpec);
      const strictLayer = strictSpec.pages[0].layers[0];
      const strict = {
        ok:strictResult.ok,
        errors:strictResult.errors,
        markColor:strictLayer.textMark && strictLayer.textMark.color,
        backdrop:strictLayer.backdrop
      };
      BrandManager.data.strictColors = false;
      const relaxedSpec = makeSpec();
      const relaxedResult = window.validateSpec(relaxedSpec);
      const relaxedLayer = relaxedSpec.pages[0].layers[0];
      const relaxed = {
        ok:relaxedResult.ok,
        errors:relaxedResult.errors,
        markColor:relaxedLayer.textMark && relaxedLayer.textMark.color,
        backdrop:relaxedLayer.backdrop
      };
      const applyResult = await window.applyCoverSpec(relaxedSpec,{autoDecorate:false});
      const appliedLayer = window.state.pages[0] && window.state.pages[0].layers[0];
      const applied = {
        ok:applyResult.ok,
        applied:applyResult.applied,
        kind:appliedLayer && appliedLayer.textMark && appliedLayer.textMark.kind,
        markColor:appliedLayer && appliedLayer.textMark && appliedLayer.textMark.color,
        hasLegacyBackdrop:!!(appliedLayer && appliedLayer.backdrop && appliedLayer.backdrop.type === 'mark'),
        dom:!!document.querySelector('.canvas-layer[data-id="'+(appliedLayer && appliedLayer.id)+'"] .layer-text-mark')
      };
      palette.colors = originalColors;
      BrandManager.data.strictColors = originalStrict;
      return {strict,relaxed,applied};
    });
    assert.equal(result.strict.markColor,'#AABBCC','strict mode must not silently rewrite the submitted mark color');
    assert.equal(result.strict.backdrop,undefined,'legacy mark must migrate out of backdrop before backdrop validation');
    assert.ok(result.strict.errors.some(error => error.includes('文字标记颜色')),'strict mode must report the non-brand mark color');
    assert.equal(result.relaxed.backdrop,undefined,'relaxed mode must still migrate legacy mark');
    assert.equal(result.relaxed.markColor,'#AABBCC','strict color mode off must preserve the original mark color');
    assert.equal(result.applied.ok,true,'AI apply pipeline should accept the migrated legacy mark');
    assert.equal(result.applied.applied,true,'AI apply pipeline should apply the spec');
    assert.equal(result.applied.kind,'circle','AI apply pipeline must retain migrated whole-layer mark');
    assert.equal(result.applied.markColor,'#AABBCC','AI apply pipeline must preserve the original mark color when strict mode is off');
    assert.equal(result.applied.hasLegacyBackdrop,false,'AI apply must not reclassify legacy mark as a backdrop');
    assert.equal(result.applied.dom,true,'AI apply must render the whole-layer mark in the editor DOM');
  } finally { await browser.close(); }
});


test('copy-style preserves an independent textMark snapshot and clears a stale target mark', { timeout: 60000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const editorPath = fileURLToPath(new URL('../../index.html', import.meta.url));
    await page.goto(pathToFileURL(editorPath).href, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => window.state && document.getElementById('ctx-copy-style') && document.getElementById('ctx-paste'), null, { timeout: 30000 });
    const result = await page.evaluate(() => {
      window.alert = () => {};
      const current = state.getCurrentPage();
      current.layers = [
        { id: 'style-source-plain', type: 'text', content: 'plain source', x: 10, y: 10, width: 100, height: 40, backdrop: null },
        { id: 'style-target-marked', type: 'text', content: 'marked target', x: 20, y: 20, width: 100, height: 40,
          textMark: { kind: 'circle', color: '#112233', width: 4, padding: 8, opacity: 1, rotate: 0 } },
        { id: 'style-source-marked', type: 'text', content: 'marked source', x: 30, y: 30, width: 100, height: 40,
          textMark: { kind: 'underline', color: '#445566', width: 5, padding: 9, opacity: 0.8, rotate: 2 } },
        { id: 'style-target-plain', type: 'text', content: 'plain target', x: 40, y: 40, width: 100, height: 40 }
      ];
      state.selectedLayerId = 'style-source-plain';
      document.getElementById('ctx-copy-style').click();
      state.selectedLayerId = 'style-target-marked';
      document.getElementById('ctx-paste').click();
      const cleared = Object.prototype.hasOwnProperty.call(current.layers[1], 'textMark');

      state.selectedLayerId = 'style-source-marked';
      document.getElementById('ctx-copy-style').click();
      current.layers[2].textMark.color = '#FFFFFF';
      state.selectedLayerId = 'style-target-plain';
      document.getElementById('ctx-paste').click();
      const copied = current.layers[3].textMark;
      return { cleared, copied, sourceColor: current.layers[2].textMark.color };
    });
    assert.equal(result.cleared, false, 'pasting a style without a whole-layer mark must clear the target mark');
    assert.equal(result.copied.kind, 'underline');
    assert.equal(result.copied.color, '#445566', 'copied mark must be an independent snapshot, not a shared mutable reference');
    assert.equal(result.sourceColor, '#FFFFFF');
  } finally { await browser.close(); }
});


test('AI few-shot export preserves textMark as an independent style snapshot while omitting coordinates', { timeout: 60000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const editorPath = fileURLToPath(new URL('../../index.html', import.meta.url));
    await page.goto(pathToFileURL(editorPath).href, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => typeof window.exportSpecAsFewShot === 'function', null, { timeout: 30000 });
    const result = await page.evaluate(() => {
      const sourceLayer = {
        type: 'text', content: 'few-shot marked text', x: 123, y: 456, width: 280, height: 90,
        textMark: { kind: 'marker', color: '#123456', width: 5, padding: 11, opacity: 0.75, rotate: 3 }
      };
      const spec = { format: 'douyin-cover-spec', version: 1, pages: [{ title: 'sample', layers: [sourceLayer] }] };
      const sample = window.exportSpecAsFewShot(spec);
      sourceLayer.textMark.color = '#FFFFFF';
      return {
        layer: sample.pages[0].layers[0],
        sourceColor: sourceLayer.textMark.color,
        hasX: Object.prototype.hasOwnProperty.call(sample.pages[0].layers[0], 'x'),
        hasY: Object.prototype.hasOwnProperty.call(sample.pages[0].layers[0], 'y')
      };
    });
    assert.equal(result.layer.textMark.kind, 'marker');
    assert.equal(result.layer.textMark.color, '#123456', 'few-shot mark must be a deep snapshot');
    assert.equal(result.sourceColor, '#FFFFFF');
    assert.equal(result.hasX, false, 'few-shot export must omit x coordinate');
    assert.equal(result.hasY, false, 'few-shot export must omit y coordinate');
  } finally { await browser.close(); }
});
