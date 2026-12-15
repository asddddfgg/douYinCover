import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../../js/auto-design-ui.js', import.meta.url), 'utf8');
const start = source.indexOf('    async function apply() {');
const end = source.indexOf('\n    async function exportPNG()', start);
const apply = source.slice(start, end);

test('AI apply requires explicit confirmation before replacing canvas pages', () => {
  assert.ok(start >= 0 && end > start);
  const confirmAt = apply.indexOf('w.confirm(');
  const mutationAt = apply.indexOf('st.pages = pages;');
  assert.ok(confirmAt >= 0 && mutationAt > confirmAt);
  assert.match(apply, /已取消应用，当前画布保持不变/);
  assert.match(apply, /建议先保存项目/);
});

test('AI apply captures rollback state and restores canvas and history after failure', () => {
  assert.match(apply, /historyStack:\s*st\.history/);
  assert.match(apply, /historyPointer:\s*st\.history/);
  assert.match(apply, /st\.pages = rollback\.pages/);
  assert.match(apply, /st\.background = rollback\.background/);
  assert.match(apply, /st\.history\.stack = rollback\.historyStack/);
  assert.match(apply, /state\.appliedCache = rollback\.appliedCache/);
  assert.match(apply, /已恢复应用前的画布与历史记录/);
});

test('AI apply rejects invalid or empty plans before touching the current canvas', () => {
  const invalidPlanAt = apply.indexOf('当前方案数据无效');
  const confirmAt = apply.indexOf('w.confirm(');
  const mutationAt = apply.indexOf('st.pages = pages;');
  assert.ok(invalidPlanAt >= 0 && confirmAt > invalidPlanAt && mutationAt > confirmAt);
  assert.match(apply, /方案没有可应用的页面/);
});

const aiSources = await readFile(new URL('../../js/ai-sources.js', import.meta.url), 'utf8');

test('DeepSeek API key test uses connectivity-probe mode and does not require generated text', () => {
  const start = aiSources.indexOf('function testApiKey() {');
  const end = aiSources.indexOf(String.fromCharCode(10) + '  }', start);
  assert.ok(start >= 0 && end > start, 'testApiKey implementation should exist');
  const testApiKey = aiSources.slice(start, end);
  assert.ok(testApiKey.includes('probe: true'));
  assert.ok(aiSources.includes('probe: options.probe === true'));
  assert.ok(aiSources.includes('diagnostics: error && error.diagnostics || null'));
});
