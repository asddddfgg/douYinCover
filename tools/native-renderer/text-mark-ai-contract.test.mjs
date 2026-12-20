import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

test('AI V1 prompt documents independent whole-layer textMark contract', async () => {
  const sourcePath = fileURLToPath(new URL('../../js/ai-spec-generator.js', import.meta.url));
  const source = await readFile(sourcePath, 'utf8');
  const palette = ['#112233', '#445566'];
  const backdropLibrary = { getAllBackdropsMaster: async () => [] };
  const effectPrefs = { getNoStroke: () => false };
  const brandManager = {
    getActiveColors: () => palette,
    getAllColors: () => palette,
    getActiveBgPresets: () => [],
    isStrictColors: () => true,
    isStrictFonts: () => false,
    data: { fonts: [] }
  };
  const window = {
    BackdropLibrary: backdropLibrary,
    EffectPrefs: effectPrefs,
    BrandManager: brandManager,
    BG_PRESETS: [],
    AppSelfTest: null
  };
  const context = {
    window,
    BackdropLibrary: backdropLibrary,
    EffectPrefs: effectPrefs,
    BrandManager: brandManager
  };

  vm.runInNewContext(source, context, { filename: sourcePath });
  const markdown = await window.generateAiSpecMarkdown();

  assert.match(markdown, /## 5a\. 六种整层文字标记（textMark，可选）/);
  for (const kind of ['circle', 'box', 'underline', 'highlight', 'block', 'marker']) {
    assert.ok(markdown.includes(kind), `prompt should document ${kind}`);
  }
  assert.match(markdown, /"textMark": \{ "kind": "circle", "color": "#263B32"/);
  assert.match(markdown, /width 范围 1–20/);
  assert.match(markdown, /padding 范围 0–80/);
  assert.match(markdown, /opacity 范围 0–1/);
  assert.match(markdown, /rotate 范围 -15–15/);
  assert.match(markdown, /textMark 与自定义底衬可共存/);
  assert.match(markdown, /严禁输出 backdrop\.type="mark"/);
  assert.match(markdown, /AI V2 的 style\.emphasis 是行内区间强调，不是整层标记/);
  assert.match(markdown, /严格色彩模式开启时，textMark\.color 必须从当前品牌色板中选择/);
  assert.match(markdown, /严格模式只约束颜色，不限制上述六种 kind/);
});


test('AI V1 prompt keeps strict color and strict font switches independent', async () => {
  const sourcePath = fileURLToPath(new URL('../../js/ai-spec-generator.js', import.meta.url));
  const source = await readFile(sourcePath, 'utf8');
  const backdropLibrary = { getAllBackdropsMaster: async () => [] };
  const effectPrefs = { getNoStroke: () => false };
  let strictColors = false;
  let strictFonts = false;
  const brandManager = {
    getActiveColors: () => ['#112233', '#445566'],
    getAllColors: () => ['#112233', '#445566'],
    getActiveBgPresets: () => [],
    isStrictColors: () => strictColors,
    isStrictFonts: () => strictFonts,
    data: { fonts: [{ name: 'Brand Sans' }] }
  };
  const window = {
    BackdropLibrary: backdropLibrary,
    EffectPrefs: effectPrefs,
    BrandManager: brandManager,
    BG_PRESETS: [],
    AppSelfTest: null
  };
  const context = { window, BackdropLibrary: backdropLibrary, EffectPrefs: effectPrefs, BrandManager: brandManager };
  vm.runInNewContext(source, context, { filename: sourcePath });

  const cases = [
    { colors: true, fonts: true, colorLocked: true, fontLocked: true },
    { colors: true, fonts: false, colorLocked: true, fontLocked: false },
    { colors: false, fonts: true, colorLocked: false, fontLocked: true },
    { colors: false, fonts: false, colorLocked: false, fontLocked: false }
  ];

  for (const item of cases) {
    strictColors = item.colors;
    strictFonts = item.fonts;
    const prompt = await window.generateAiSpecMarkdown();
    const label = `strictColors=${item.colors}, strictFonts=${item.fonts}`;

    if (item.colorLocked) {
      assert.match(prompt, /严格色彩模式已开启：所有颜色值必须从以下品牌色中选/ , label);
      assert.match(prompt, /严格色彩模式开启：effectParams、行内 span 和所有可见颜色必须来自品牌色板/ , label);
      assert.match(prompt, /严格色彩模式开启：bgColor 必须从当前品牌色板里选/ , label);
      assert.doesNotMatch(prompt, /严格色彩模式未开启：不得把品牌色板当作颜色白名单/ , label);
    } else {
      assert.match(prompt, /严格色彩模式未开启：不得把品牌色板当作颜色白名单/ , label);
      assert.match(prompt, /严格色彩模式关闭：不得对白名单之外的颜色进行替换或归一化/ , label);
      assert.match(prompt, /严格色彩模式关闭：bgColor 不受品牌色板白名单限制/ , label);
      assert.doesNotMatch(prompt, /严格色彩模式开启：effectParams、行内 span 和所有可见颜色必须来自品牌色板/ , label);
      assert.doesNotMatch(prompt, /严格色彩模式开启：bgColor 必须从当前品牌色板里选/ , label);
    }

    if (item.fontLocked) {
      assert.match(prompt, /严格字体模式已开启：所有 fontFamily 必须从以下品牌字体中选/ , label);
      assert.match(prompt, /严格字体模式开启：所有文字图层使用品牌字体列表中的字体/ , label);
      assert.doesNotMatch(prompt, /严格字体模式未开启：字体不受品牌字体白名单限制/ , label);
    } else {
      assert.match(prompt, /严格字体模式未开启：字体不受品牌字体白名单限制/ , label);
      assert.match(prompt, /严格字体模式关闭：不限制字体白名单/ , label);
      assert.doesNotMatch(prompt, /严格字体模式已开启：所有 fontFamily 必须从以下品牌字体中选/ , label);
      assert.doesNotMatch(prompt, /严格字体模式开启：所有文字图层使用品牌字体列表中的字体/ , label);
    }

    if (item.colors || item.fonts) {
      assert.match(prompt, /画布安全区（重要）/ , label);
    } else {
      assert.doesNotMatch(prompt, /画布安全区（重要）/ , label);
    }
    assert.match(prompt, /特效 id \/ 底衬 \/ 贴纸可以自由选/ , label);
    assert.match(prompt, /素材可用性不受严格色彩模式影响/ , label);
  }
});


test('AI V1 strict color mode allows every available background preset and constrains only its colors', async () => {
  const sourcePath = fileURLToPath(new URL('../../js/ai-spec-generator.js', import.meta.url));
  const source = await readFile(sourcePath, 'utf8');
  const backdropLibrary = { getAllBackdropsMaster: async () => [] };
  const effectPrefs = { getNoStroke: () => false };
  const availableBackgrounds = [
    { id: 'hot-01', cat: 'hot', name: '通用暖红', type: 'gradient', color1: '#FF2442', color2: '#FFAA22', angle: 135, texture: 'none' },
    { id: 'brand-custom-1', cat: 'brand', name: '品牌自定义', type: 'solid', color1: '#112233', color2: '#112233', angle: 0, texture: 'none' }
  ];
  const brandManager = {
    getActiveColors: () => ['#112233', '#445566'],
    getAllColors: () => ['#112233', '#445566'],
    getActiveBgPresets: () => [],
    isStrictColors: () => true,
    isStrictFonts: () => false,
    data: { fonts: [] }
  };
  const window = {
    BackdropLibrary: backdropLibrary,
    EffectPrefs: effectPrefs,
    BrandManager: brandManager,
    BG_PRESETS: availableBackgrounds,
    getAllBgPresets: () => availableBackgrounds,
    AppSelfTest: null
  };
  const context = { window, BackdropLibrary: backdropLibrary, EffectPrefs: effectPrefs, BrandManager: brandManager };
  vm.runInNewContext(source, context, { filename: sourcePath });
  const markdown = await window.generateAiSpecMarkdown();

  assert.match(markdown, /背景 presetId 只用于选择背景样式，不是品牌色白名单/);
  assert.match(markdown, /严格色彩模式已开启：预设背景和自定义背景都允许使用/);
  assert.match(markdown, /最终 color1\/color2\/overlayColor\/overlayStops\[\]\.color 由本地按品牌色板或中性色归一化/);
  assert.match(markdown, /hot-01/);
  assert.match(markdown, /brand-custom-1/);
  assert.doesNotMatch(markdown, /不允许用其他 presetId/);
  assert.doesNotMatch(markdown, /所有页的 bg 必须从下面 .* presetId 里选一个/);
});

test('AI V1 generator defaults strict colors on when BrandManager lacks the strict-color API', async () => {
  const sourcePath = fileURLToPath(new URL('../../js/ai-spec-generator.js', import.meta.url));
  const source = await readFile(sourcePath, 'utf8');
  const backdropLibrary = { getAllBackdropsMaster: async () => [] };
  const effectPrefs = { getNoStroke: () => false };
  const brandManager = {
    getActiveColors: () => ['#112233'],
    getAllColors: () => ['#112233'],
    getActiveBgPresets: () => [],
    isStrictFonts: () => false,
    data: { fonts: [] }
  };
  const window = {
    BackdropLibrary: backdropLibrary,
    EffectPrefs: effectPrefs,
    BrandManager: brandManager,
    BG_PRESETS: [],
    getAllBgPresets: () => [],
    AppSelfTest: null
  };
  const context = { window, BackdropLibrary: backdropLibrary, EffectPrefs: effectPrefs, BrandManager: brandManager };
  vm.runInNewContext(source, context, { filename: sourcePath });
  const markdown = await window.generateAiSpecMarkdown();
  assert.match(markdown, /严格色彩模式已开启：所有颜色值必须从以下品牌色中选/);
  assert.match(markdown, /背景 presetId 只用于选择背景样式，不是品牌色白名单/);
});


test('AI V1 strict color mode never excludes effects by brandSafe metadata or fixed colors', async () => {
  const sourcePath = fileURLToPath(new URL('../../js/ai-spec-generator.js', import.meta.url));
  const source = await readFile(sourcePath, 'utf8');
  const backdropLibrary = { getAllBackdropsMaster: async () => [] };
  const effectPrefs = { getNoStroke: () => false };
  const brandManager = {
    getActiveColors: () => ['#112233'],
    getAllColors: () => ['#112233'],
    getActiveBgPresets: () => [],
    isStrictColors: () => true,
    isStrictFonts: () => false,
    data: { fonts: [] }
  };
  const window = {
    BackdropLibrary: backdropLibrary,
    EffectPrefs: effectPrefs,
    BrandManager: brandManager,
    BG_PRESETS: [],
    getAllBgPresets: () => [],
    AppSelfTest: null
  };
  const context = { window, BackdropLibrary: backdropLibrary, EffectPrefs: effectPrefs, BrandManager: brandManager };
  vm.runInNewContext(source, context, { filename: sourcePath });
  const markdown = await window.generateAiSpecMarkdown();

  assert.match(markdown, /特效从第 3 节列出的全部真实可渲染候选中选择/);
  assert.match(markdown, /不得因固定颜色或 brandSafe 元数据排除任何特效/);
  assert.match(markdown, /严格色彩模式只归一化特效颜色，不限制特效 ID/);
  assert.doesNotMatch(markdown, /不要用 effect-viral \/ effect-fire \/ effect-ice/);
});
