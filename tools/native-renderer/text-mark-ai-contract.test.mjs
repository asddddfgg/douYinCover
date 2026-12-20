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


test('AI V1 prompt follows the strict color toggle for effect and inline colors', async () => {
  const sourcePath = fileURLToPath(new URL('../../js/ai-spec-generator.js', import.meta.url));
  const source = await readFile(sourcePath, 'utf8');
  const backdropLibrary = { getAllBackdropsMaster: async () => [] };
  const effectPrefs = { getNoStroke: () => false };
  let strictColors = true;
  const brandManager = {
    getActiveColors: () => ['#112233', '#445566'],
    getAllColors: () => ['#112233', '#445566'],
    getActiveBgPresets: () => [],
    isStrictColors: () => strictColors,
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
  const context = { window, BackdropLibrary: backdropLibrary, EffectPrefs: effectPrefs, BrandManager: brandManager };
  vm.runInNewContext(source, context, { filename: sourcePath });

  const strictPrompt = await window.generateAiSpecMarkdown();
  assert.match(strictPrompt, /严格色彩模式开启时，effectParams 的颜色与行内 span 颜色必须来自品牌色板/);
  assert.match(strictPrompt, /严格色彩模式开启：锁定所有可见颜色/);
  assert.match(strictPrompt, /素材可用性不受严格色彩模式影响/);

  strictColors = false;
  const relaxedPrompt = await window.generateAiSpecMarkdown();
  assert.match(relaxedPrompt, /严格色彩模式关闭时，保留 effectParams、行内 span、文字和底衬颜色原值/);
  assert.doesNotMatch(relaxedPrompt, /严格色彩模式开启时，effectParams 的颜色与行内 span 颜色必须来自品牌色板/);
  assert.doesNotMatch(relaxedPrompt, /锁定所有可见颜色/);
  assert.match(relaxedPrompt, /素材可用性不受严格色彩模式影响/);
});
