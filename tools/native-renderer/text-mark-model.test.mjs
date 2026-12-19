import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
const here = dirname(fileURLToPath(import.meta.url));
const window = {};
vm.runInNewContext(await readFile(resolve(here, '../../js/text-mark-model.js'), 'utf8'), { window, Set, Number, Math, Object, String });
test('six whole-layer mark kinds normalize', () => {
  for (const kind of ['circle','box','underline','highlight','block','marker']) assert.equal(window.TextMarkModel.normalize({kind}).kind, kind);
});
test('legacy mark migrates without touching custom backdrop', () => {
  const old = {backdrop:{type:'mark',markKind:'circle',markColor:'#123456',markWidth:5,padding:12,opacity:1,rotate:0}};
  assert.equal(window.TextMarkModel.migrateLegacyLayer(old), true);
  assert.deepEqual(JSON.parse(JSON.stringify(old.textMark)), {kind:'circle',color:'#123456',width:5,padding:12,opacity:1,rotate:0});
  assert.equal('backdrop' in old, false);
  const custom = {backdrop:{type:'custom',customId:42}};
  assert.equal(window.TextMarkModel.migrateLegacyLayer(custom), false);
  assert.deepEqual(JSON.parse(JSON.stringify(custom.backdrop)), {type:'custom',customId:42});
});
test('new textMark wins over stale legacy mark and AI spec migrates', () => {
  const layer = {backdrop:{type:'mark',markKind:'box'},textMark:{kind:'circle',color:'#010203'}};
  window.TextMarkModel.migrateLegacyLayer(layer);
  assert.equal(layer.textMark.kind, 'circle'); assert.equal(layer.backdrop, undefined);
  const spec = {pages:[{layers:[{backdrop:{type:'mark',markKind:'marker',markColor:'#aabbcc'}}]}]};
  assert.equal(window.TextMarkModel.migrateSpec(spec), true);
  assert.equal(spec.pages[0].layers[0].textMark.kind, 'marker');
});
