import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const backup = await readFile(new URL('../../js/project-backup.js', import.meta.url), 'utf8');
const bundle = await readFile(new URL('../../js/native-export-bundle.js', import.meta.url), 'utf8');
const stickers = await readFile(new URL('../../js/stickers.js', import.meta.url), 'utf8');
const db = await readFile(new URL('../../js/db.js', import.meta.url), 'utf8');
const projects = await readFile(new URL('../../js/projects.js', import.meta.url), 'utf8');
const html = await readFile(new URL('../../index.html', import.meta.url), 'utf8');

const exportStart = backup.indexOf('async function exportCurrentProject()');
const importStart = backup.indexOf('async function importBackupFile(file)');
const initStart = backup.indexOf('function init()');
const exportFn = backup.slice(exportStart, importStart);
const importFn = backup.slice(importStart, initStart);

test('all changed browser and renderer JavaScript files pass Node syntax validation', () => {
  const files = [
    '../../js/ai-import-ui.js',
    '../../js/ai-sources.js',
    '../../js/ai-v2-orchestrator.js',
    '../../js/auto-design-ui.js',
    '../../js/brand-manager.js',
    '../../js/db.js',
    '../../js/font-manager.js',
    '../../js/native-export-bundle.js',
    '../../js/native-export-client.js',
    '../../js/project-backup.js',
    '../../js/projects.js',
    '../../js/stickers.js',
    './ai-secret-store.mjs',
    './server.mjs'
  ];
  for (const relativePath of files) {
    const sourcePath = fileURLToPath(new URL(relativePath, import.meta.url));
    const result = spawnSync(process.execPath, ['--check', sourcePath], { encoding: 'utf8' });
    assert.equal(result.status, 0, relativePath + ': ' + (result.stderr || result.stdout || 'syntax check failed'));
  }
});

test('backup exports the saved project and collects resources from that exact snapshot', () => {
  assert.match(exportFn, /await w\.ProjectManager\.save\(true\)/);
  assert.match(exportFn, /w\.ProjectManager\.isDirty\(\)/);
  assert.match(exportFn, /stateSnapshot/);
  assert.match(bundle, /options\.stateSnapshot/);
  assert.match(exportFn, /buildNativeExportBundle/);
  assert.match(exportFn, /bundle\.missing\.length/);
  assert.match(exportFn, /resources:/);
  assert.match(exportFn, /assets,/);
  assert.match(exportFn, /fonts,/);
  assert.match(exportFn, /backdrops: bundle\.backdrops/);
  assert.match(exportFn, /customBackdropStyles: bundle\.customBackdropStyles/);
  assert.match(exportFn, /backgroundImages: bundle\.backgroundImages/);
  assert.match(exportFn, /effects: bundle\.effects/);
});

test('backup integrity is checked before preflight or any database write', () => {
  const digestAt = importFn.indexOf('const actual = await sha256(payload)');
  const compareAt = importFn.indexOf('if (actual !== checksum.value)');
  const preflightAt = importFn.indexOf('await preflight(payload');
  const writeAt = importFn.indexOf('AssetRegistry.restoreExact');
  assert.ok(digestAt >= 0 && compareAt > digestAt && preflightAt > compareAt && writeAt > preflightAt);
  assert.match(importFn, /SHA-256/);
});

test('restore never overwrites an existing project and restores resources before creating a new project', () => {
  assert.match(importFn, /AssetRegistry\.restoreExact/);
  assert.match(importFn, /BackdropDB\.restoreBackdrop/);
  assert.match(importFn, /CustomBackdropStyleDB\.put/);
  assert.match(importFn, /EffectsDB\.restoreEffect/);
  const resourceWrite = importFn.indexOf('AssetRegistry.restoreExact');
  const projectWrite = importFn.indexOf('await ProjectDB.add({');
  assert.ok(projectWrite > resourceWrite);
  assert.match(importFn, /proj-restore-/);
  assert.match(importFn, /ProjectDB\.remove\(newProjectId\)/);
});

test('restore checks resource ID conflicts and rolls back resources added by a failed import', () => {
  assert.match(backup, /素材 ID 冲突，拒绝覆盖/);
  assert.match(backup, /底衬 ID 冲突，拒绝覆盖/);
  assert.match(backup, /特效 ID 冲突，拒绝覆盖/);
  assert.match(importFn, /for \(const id of addedEffects\)/);
  assert.match(importFn, /for \(const id of addedStyles\)/);
  assert.match(importFn, /for \(const id of addedBackdrops\)/);
  assert.match(importFn, /for \(const id of addedAssets\)/);
});

test('asset and backdrop restore APIs use add semantics and preserve IDs without overwriting', () => {
  const restoreStart = stickers.indexOf('async function restoreExact(asset)');
  const restoreEnd = stickers.indexOf('function toSrc', restoreStart);
  const restore = stickers.slice(restoreStart, restoreEnd);
  assert.match(restore, /existing\.type === asset\.type && existing\.data === asset\.data/);
  assert.match(restore, /objectStore\(STORE\)\.add\(asset\)/);
  assert.match(restore, /素材 ID 冲突，拒绝覆盖/);
  assert.match(db, /async function restoreBackdrop\(item\)/);
  assert.match(db, /objectStore\('backdrops'\)\.add\(/);
  assert.match(db, /window\.BackdropDB = BackdropDB/);
});

test('project panel exposes backup and restore controls', () => {
  assert.match(html, /id="btn-backup-project"/);
  assert.match(html, /id="btn-restore-project"/);
  assert.match(html, /id="project-backup-file"/);
  assert.match(html, /js\/project-backup\.js/);
});

test('project manager exposes dirty state so backups cannot silently capture a stale snapshot', () => {
  assert.match(projects, /isDirty: \(\) => isDirty/);
});

test('restore preserves the active global Brand Kit instead of overwriting unrelated projects', () => {
  assert.match(importFn, /不覆盖现有项目或当前品牌包/);
  assert.doesNotMatch(importFn, /localStorage\.setItem\('douyin_brand_kit_v2'/);
  assert.doesNotMatch(importFn, /BrandManager\.data = clone\(payload\.resources\.brandSnapshot\)/);
  assert.match(exportFn, /brandSnapshot/);
});

test('backup includes a fallback lookup for custom fonts stored in AssetRegistry', () => {
  assert.match(bundle, /AssetRegistry\.list\(\{ type: 'font' \}\)/);
  assert.match(bundle, /allFontAssets\.find/);
});

test('restored custom CSS styles and SVG assets are screened before they are installed', () => {
  assert.match(backup, /validateRestoredBackdropStyle/);
  assert.match(backup, /validateRestoredAsset/);
  assert.match(backup, /<foreignObject/);
  assert.match(importFn, /未通过本机安全校验/);
});

test('project and custom-effect restores use IndexedDB add semantics to prevent overwrites', async () => {
  const [db, projectDb] = await Promise.all([
    readFile(new URL('../../js/db.js', import.meta.url), 'utf8'),
    readFile(new URL('../../js/projects.js', import.meta.url), 'utf8')
  ]);
  assert.match(db, /async function restoreEffect\(effect\)/);
  assert.match(db, /objectStore\(STORE\)\.add\(effect\)/);
  assert.match(projectDb, /async function add\(project\)/);
  assert.match(projectDb, /objectStore\(STORE\)\.add\(project\)/);
  assert.match(importFn, /EffectsDB\.restoreEffect/);
  assert.match(importFn, /ProjectDB\.add/);
});

test('restore merges only project-used font metadata and refuses same-family file conflicts', () => {
  assert.match(backup, /prepareFontMetadata\(payload\)/);
  assert.match(backup, /const sameFamily = merged\.find/);
  assert.match(backup, /字体名称冲突，拒绝覆盖现有字体/);
  assert.match(importFn, /localStorage\.setItem\('douyin_cover_custom_fonts', JSON\.stringify\(mergedFontMetadata\)\)/);
  assert.match(importFn, /TXT\.loadCachedCustomFonts/);
});

test('untrusted backup text, names, SVG, CSS, and effects are validated before import', () => {
  assert.match(backup, /validateProjectContent/);
  assert.match(backup, /sanitizeProjectName/);
  assert.match(backup, /validateSvgDataUri/);
  assert.match(backup, /validateRestoredAsset/);
  assert.match(backup, /validateRestoredBackdropStyle/);
  assert.match(backup, /validateRestoredEffect/);
  assert.match(backup, /项目内容包含不允许的脚本/);
});

test('project restore sanitizes imported names and rejects active HTML or external asset URLs', () => {
  assert.match(backup, /sanitizeProjectName/);
  assert.match(backup, /validateProjectContent/);
  assert.match(backup, /<style\\b|<link\\b|<meta\\b/);
  assert.match(backup, /https\?:\|javascript:/);
  assert.match(backup, /备份素材名称无效/);
});
