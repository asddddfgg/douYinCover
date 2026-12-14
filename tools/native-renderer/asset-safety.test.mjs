import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const stickers = await readFile(new URL('../../js/stickers.js', import.meta.url), 'utf8');
const brand = await readFile(new URL('../../js/brand-manager.js', import.meta.url), 'utf8');
const start = stickers.indexOf('  async function collectAllReferencedAssetIds() {');
const end = stickers.indexOf('  // 清理孤儿资产', start);
const scan = stickers.slice(start, end);
const removeStart = stickers.indexOf('  async function remove(id) {', stickers.indexOf('const AssetRegistry'));
const removeEnd = stickers.indexOf('function toSrc', removeStart);
const remove = stickers.slice(removeStart, removeEnd);
const cleanupStart = stickers.indexOf('  async function cleanupUnused(opts) {');
const cleanupEnd = stickers.indexOf('\n\n\n  return {', cleanupStart);
const cleanup = stickers.slice(cleanupStart, cleanupEnd);

test('asset reference scan covers all saved projects, active canvas, brand kit, and templates', () => {
  assert.match(scan, /ProjectDB\.getAll\(\)/);
  assert.match(scan, /addProjectReferences\(project, refs\)/);
  assert.match(scan, /state\.pages/);
  assert.match(scan, /state\.background/);
  assert.match(scan, /BrandManager\.data/);
  assert.match(scan, /douyin_brand_templates_v1/);
  assert.match(scan, /douyin_bgimage_asset_map/);
  assert.match(scan, /douyin_backdrop_asset_map/);
});

test('unknown project or brand state fails closed instead of returning a partial reference set', () => {
  assert.match(scan, /无法安全检查素材引用；已停止清理/);
  assert.match(scan, /发现结构不完整的已保存项目/);
  assert.match(scan, /品牌资产状态不可用/);
});

test('all direct asset deletion checks project references and protects built-in assets', () => {
  assert.match(remove, /collectAllReferencedAssetIds\(\)/);
  assert.match(remove, /refs\.ids\.has\(id\)/);
  assert.match(remove, /refs\.fontNames\.has\(asset\.name\)/);
  assert.match(remove, /内置或系统素材受保护/);
});

test('cleanup rechecks references for each deletion and does not bypass guarded remove', () => {
  assert.match(cleanup, /await collectAllReferencedAssetIds\(\)/);
  assert.match(cleanup, /await remove\(a\.id\)/);
  assert.doesNotMatch(cleanup, /objectStore\(STORE\)\.delete/);
});

test('asset database cache load failures reject instead of appearing as an empty cache', () => {
  assert.match(stickers, /req\.onerror = \(\) => reject\(req\.error/);
  assert.match(stickers, /try \{\s*await loadAllIntoCache\(\)/);
  assert.doesNotMatch(stickers, /try \{ await loadAllIntoCache\(\); \} catch \(err\) \{\}/);
});

test('brand font and logo removal updates metadata before guarded asset deletion', () => {
  const fontStart = brand.indexOf('async removeBrandFont(f)');
  const logoStart = brand.indexOf('async removeBrandLogo(logo)', fontStart);
  const font = brand.slice(fontStart, logoStart);
  const logoEnd = brand.indexOf('// ===== 快捷色条注入', logoStart);
  const logo = brand.slice(logoStart, logoEnd);
  assert.ok(font.indexOf('this.data.fonts = this.data.fonts.filter') < font.indexOf('await AssetRegistry.remove'));
  assert.ok(logo.indexOf('this.data.logos = this.data.logos.filter') < logo.indexOf('await AssetRegistry.remove'));
  assert.match(brand, /旧字体资产不在替换流程中直接删除/);
});
