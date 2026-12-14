import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../../js/projects.js', import.meta.url), 'utf8');
const openStart = source.indexOf('    async function openProject(id) {');
const duplicateStart = source.indexOf('    async function duplicateProject(id) {', openStart);
const openProject = source.slice(openStart, duplicateStart);
const saveAsStart = source.indexOf('    async function saveAs() {');
const newProjectStart = source.indexOf('    async function newProject() {', saveAsStart);
const saveAs = source.slice(saveAsStart, newProjectStart);
const newProjectEnd = source.indexOf('    async function openProject(id) {', newProjectStart);
const newProject = source.slice(newProjectStart, newProjectEnd);

test('project switching offers save, explicit discard, or cancel; cancel stays in current project', () => {
  assert.ok(openStart >= 0 && duplicateStart > openStart);
  const firstConfirm = openProject.indexOf('const saveFirst = confirm(');
  const secondConfirm = openProject.indexOf('const discard = confirm(');
  const switchAt = openProject.indexOf('suspendAutosave = true;');
  assert.ok(firstConfirm >= 0 && secondConfirm > firstConfirm && switchAt > secondConfirm);
  assert.match(openProject, /if \(!discard\)[\s\S]*?return false/);
  assert.match(openProject, /const saved = await save\(true\)/);
  assert.match(openProject, /if \(saved !== true\)[\s\S]*?return false/);
  assert.match(openProject, /保存未能确认完成，已取消切换/);
});

test('new project is blocked when saving the current project fails', () => {
  assert.match(newProject, /const saved = await save\(true\)/);
  assert.match(newProject, /if \(saved !== true\)[\s\S]*?return false/);
  assert.match(newProject, /catch \(error\)[\s\S]*?已取消新建/);
});

test('Save As writes the new record before changing the active project identity', () => {
  const putAt = saveAs.indexOf('await ProjectDB.add({');
  const idAt = saveAs.indexOf('currentProjectId = newId');
  const nameAt = saveAs.indexOf('currentProjectName = name');
  assert.ok(putAt >= 0 && idAt > putAt && nameAt > putAt);
  assert.match(saveAs, /另存失败，当前项目未切换/);
});

test('autosave persists project data during runtime without waiting for page unload or thumbnail capture', () => {
  const dataOnlyStart = source.indexOf('    async function saveDataOnly() {');
  const dataOnlyEnd = source.indexOf('    async function save(silent = false)', dataOnlyStart);
  const dataOnly = source.slice(dataOnlyStart, dataOnlyEnd);
  assert.ok(dataOnlyStart >= 0 && dataOnlyEnd > dataOnlyStart);
  assert.match(dataOnly, /serializeState\(\)/);
  assert.match(dataOnly, /await ProjectDB\.put\(/);
  assert.doesNotMatch(dataOnly, /captureThumbnail\(/);
  assert.match(source, /document\.addEventListener\('visibilitychange'/);
  assert.match(source, /window\.addEventListener\('pagehide'/);
  assert.match(source, /window\.addEventListener\('beforeunload'/);
  assert.doesNotMatch(source, /function saveSync\(/);
});

test('autosave only clears dirty state after the IndexedDB write and unchanged revision', () => {
  const dataOnlyStart = source.indexOf('    async function saveDataOnly() {');
  const dataOnlyEnd = source.indexOf('    async function save(silent = false)', dataOnlyStart);
  const dataOnly = source.slice(dataOnlyStart, dataOnlyEnd);
  const putAt = dataOnly.indexOf('await ProjectDB.put(');
  const clearDirtyAt = dataOnly.indexOf('isDirty = false');
  assert.ok(putAt >= 0 && clearDirtyAt > putAt);
  assert.match(dataOnly, /dirtyRevision === revision/);
  assert.match(source, /自动保存失败[\s\S]*?正在等待重试/);
});

test('manual save and project transitions wait for an active autosave before taking new snapshots', () => {
  const saveStart = source.indexOf('    async function save(silent = false) {');
  const saveAsStart = source.indexOf('    async function saveAs() {');
  const newProjectStart = source.indexOf('    async function newProject() {');
  const openStart = source.indexOf('    async function openProject(id) {');
  assert.match(source.slice(saveStart, saveAsStart), /if \(saveInFlight\)[\s\S]*?await saveInFlight/);
  assert.match(source.slice(saveAsStart, newProjectStart), /const revision = dirtyRevision/);
  assert.match(source.slice(saveAsStart, newProjectStart), /isDirty = dirtyRevision !== revision/);
  assert.match(source.slice(newProjectStart, openStart), /if \(saveInFlight\)[\s\S]*?await saveInFlight/);
  assert.match(source.slice(openStart), /if \(saveInFlight\)[\s\S]*?await saveInFlight/);
});

test('project open restores the prior canvas and history if rendering or loading fails', () => {
  assert.match(openProject, /historyStack: JSON\.parse\(JSON\.stringify\(state\.history\.stack/);
  assert.match(openProject, /state\.pages = rollback\.pages/);
  assert.match(openProject, /state\.background = rollback\.background/);
  assert.match(openProject, /state\.history\.stack = rollback\.historyStack/);
  assert.match(openProject, /已恢复切换前的画布/);
});

test('manual saves, autosaves, and Save As are serialized; new project is automatically saved', () => {
  const saveStart = source.indexOf('    async function save(silent = false) {');
  const saveAsStart = source.indexOf('    async function saveAs() {');
  const save = source.slice(saveStart, saveAsStart);
  assert.match(save, /saveInFlight = task/);
  assert.match(saveAs, /saveInFlight = task/);
  assert.match(saveAs, /await ProjectDB\.add\(/);
  assert.match(newProject, /isDirty = true;[\s\S]*?dirtyRevision\+\+;[\s\S]*?scheduleAutosave\(\)/);
});

test('new project IDs are checked for uniqueness and newly created records use add semantics', () => {
  assert.match(source, /async function createUniqueProjectId/);
  assert.match(source, /if \(isNewProject\) await ProjectDB\.add\(record\)/);
  assert.match(saveAs, /await ProjectDB\.add\(/);
  assert.match(source, /await ProjectDB\.add\(copy\)/);
});

test('project open restores the prior canvas and history if rendering or loading fails', () => {
  assert.match(openProject, /historyStack: JSON\.parse\(JSON\.stringify\(state\.history\.stack/);
  assert.match(openProject, /state\.pages = rollback\.pages/);
  assert.match(openProject, /state\.background = rollback\.background/);
  assert.match(openProject, /state\.history\.stack = rollback\.historyStack/);
  assert.match(openProject, /已恢复切换前的画布/);
});

test('manual saves, autosaves, and Save As are serialized; new project is automatically saved', () => {
  const saveStart = source.indexOf('    async function save(silent = false) {');
  const saveAsStart = source.indexOf('    async function saveAs() {');
  const save = source.slice(saveStart, saveAsStart);
  assert.match(save, /saveInFlight = task/);
  assert.match(saveAs, /saveInFlight = task/);
  assert.match(saveAs, /await ProjectDB\.add\(/);
  assert.match(newProject, /isDirty = true;[\s\S]*?dirtyRevision\+\+;[\s\S]*?scheduleAutosave\(\)/);
});

test('new project IDs are checked for uniqueness and new records use add semantics', () => {
  assert.match(source, /async function createUniqueProjectId/);
  assert.match(source, /if \(isNewProject\) await ProjectDB\.add\(record\)/);
  assert.match(saveAs, /await ProjectDB\.add\(/);
  assert.match(source, /await ProjectDB\.add\(copy\)/);
});

test('opening a project checks all referenced resources before prompting or mutating the canvas', () => {
  const resourceCheckAt = openProject.indexOf('window.buildNativeExportBundle');
  const missingBlockAt = openProject.indexOf('if (resourceCheck.missing.length)');
  const promptAt = openProject.indexOf('const saveFirst = confirm(');
  const mutationAt = openProject.indexOf('state.pages = nextPages;');
  assert.ok(resourceCheckAt >= 0 && missingBlockAt > resourceCheckAt);
  assert.ok(promptAt > missingBlockAt && mutationAt > promptAt);
  assert.match(openProject, /目标项目存在缺失素材或字体/);
  assert.match(openProject, /资源检查失败，已阻止切换/);
});

test('startup auto-restore waits for resource modules and preflights the saved project before changing canvas state', () => {
  const restoreStart = source.indexOf('    async function restoreLastProject(lastId) {');
  const initStart = source.indexOf('    function init() {', restoreStart);
  const restore = source.slice(restoreStart, initStart);
  assert.ok(restoreStart >= 0 && initStart > restoreStart);
  assert.match(restore, /window\.__stickersModuleReady/);
  assert.match(restore, /window\.__effectsLibraryReady/);
  assert.match(restore, /window\.__fontManagerReady/);
  assert.match(restore, /window\.__brandManagerReady/);
  assert.match(restore, /await Promise\.all\(readiness\)/);
  assert.ok(source.includes('if (lastId) setTimeout(() => restoreLastProject(lastId), 0);'));
  assert.match(restore, /window\.buildNativeExportBundle/);
  assert.match(restore, /if \(resourceCheck\.missing\.length\)/);
  assert.ok(restore.indexOf('window.buildNativeExportBundle') < restore.indexOf('state.background = normalizeBackground(snapshot.background)'));
  assert.match(restore, /原项目数据未删除/);
  assert.match(restore, /state\.pages = rollback\.pages/);
  assert.match(restore, /currentProjectId = rollback\.currentProjectId/);
  assert.match(restore, /selectedLayerId: state\.selectedLayerId/);
  assert.match(restore, /selectedLayerIds: JSON\.parse\(JSON\.stringify\(state\.selectedLayerIds/);
  assert.match(restore, /state\.selectedLayerId = rollback\.selectedLayerId/);
  assert.match(restore, /state\.selectedLayerIds = rollback\.selectedLayerIds/);
  assert.match(restore, /isDirty = rollback\.isDirty/);
  assert.match(restore, /finally \{\s*suspendAutosave = false/);
});
