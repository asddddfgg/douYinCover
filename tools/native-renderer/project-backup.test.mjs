import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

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
  assert.match(importFn, /EffectsDB\.putEffect/);
  const resourceWrite = importFn.indexOf('AssetRegistry.restoreExact');
  const projectWrite = importFn.indexOf('await ProjectDB.put({');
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
