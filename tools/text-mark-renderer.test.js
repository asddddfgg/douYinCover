'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const window = { document: { createElement(tag) { return { tagName:tag, style:{}, dataset:{} }; } } };
vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../js/text-mark-renderer.js'),'utf8'),{window,Set,Number,Math,Object,String,parseInt});
for (const kind of ['circle','box','underline','highlight','block','marker']) {
  const el=window.TextMarkRenderer.createElement({textMark:{kind,color:'#123456',width:5,padding:12}});
  assert.ok(el); assert.equal(el.className,'layer-text-mark'); assert.equal(el.dataset.markKind,kind);
}
assert.equal(window.TextMarkRenderer.createElement({textMark:{kind:'unknown'}}),null);
assert.equal(window.TextMarkRenderer.createElement({backdrop:{type:'mark',markKind:'circle'}}),null);
assert.equal(window.TextMarkRenderer.createElement({backdrop:{type:'custom',customId:1}}),null);
const app=fs.readFileSync(path.join(__dirname,'../js/app.js'),'utf8');
const index=fs.readFileSync(path.join(__dirname,'../index.html'),'utf8');
assert.match(app,/TextMarkRenderer\.createElement\(layer\)/); assert.doesNotMatch(app,/backdrop\.type === 'mark'/);
assert.match(index,/js\/text-mark-model\.js[\s\S]*?js\/text-mark-renderer\.js[\s\S]*?js\/app\.js/);
console.log('PASS independent text mark renderer');
