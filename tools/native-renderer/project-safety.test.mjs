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
  assert.match(openProject, /保存失败，已取消切换/);
  assert.match(openProject, /保存未能确认完成，已取消切换/);
});

test('new project is blocked when saving the current project fails', () => {
  assert.match(newProject, /const saved = await save\(true\)/);
  assert.match(newProject, /if \(saved !== true\)[\s\S]*?return false/);
  assert.match(newProject, /catch \(error\)[\s\S]*?已取消新建/);
});

test('Save As writes the new record before changing the active project identity', () => {
  const putAt = saveAs.indexOf('await ProjectDB.put(record)');
  const idAt = saveAs.indexOf('currentProjectId = newId');
  const nameAt = saveAs.indexOf('currentProjectName = name');
  assert.ok(putAt >= 0 && idAt > putAt && nameAt > putAt);
  assert.match(saveAs, /另存失败，当前项目未切换/);
});
