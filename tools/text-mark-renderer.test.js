'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const elements = [];
const window = {
  document: {
    createElement(tag) {
      const element = { tagName: tag, style: {}, dataset: {} };
      elements.push(element);
      return element;
    }
  }
};
const source = fs.readFileSync(__dirname + '/../js/text-mark-renderer.js', 'utf8');
vm.runInNewContext(source, { window, Set, Number, Math, Object, String, parseInt });

const kinds = ['circle', 'box', 'underline', 'highlight', 'block', 'marker'];
for (const kind of kinds) {
  const element = window.TextMarkRenderer.createElement({
    type: 'text',
    backdrop: { type: 'mark', markKind: kind, markColor: '#123456', markWidth: 5, padding: 12 }
  });
  assert.ok(element, kind + ' mark should render');
  assert.match(element.className, /layer-backdrop/);
  assert.equal(element.dataset.markKind, kind);
  assert.equal(element.style.pointerEvents, 'none');
  assert.equal(element.style.left, '-12px');
  assert.equal(element.style.opacity, '1');
}
assert.match(window.TextMarkRenderer.createElement({ backdrop: { type: 'mark', markKind: 'circle' } }).style.border, /#FF2442/);
assert.equal(window.TextMarkRenderer.createElement({ backdrop: { type: 'mark', markKind: 'unknown' } }), null);
assert.equal(window.TextMarkRenderer.createElement({ backdrop: { type: 'custom', customId: 1 } }), null);
assert.equal(window.TextMarkRenderer.createElement({ backdrop: { type: 'sticky' } }), null);

const app = fs.readFileSync(__dirname + '/../js/app.js', 'utf8');
const index = fs.readFileSync(__dirname + '/../index.html', 'utf8');
assert.match(app, /backdrop\.type === 'mark'[\s\S]{0,180}TextMarkRenderer\.createElement/);
assert.match(index, /js\/text-mark-renderer\.js[\s\S]*?js\/app\.js/);
console.log('PASS text mark renderer: six annotation kinds, invalid input rejection, app integration and script order');
