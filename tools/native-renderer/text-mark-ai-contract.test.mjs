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
