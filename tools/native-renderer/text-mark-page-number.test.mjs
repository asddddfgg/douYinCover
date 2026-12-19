import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const PageNumbers = require('../../js/page-numbers.js');

test('managed page-number recreation preserves the independent whole-layer textMark', () => {
  const mark = { kind: 'marker', color: '#123456', width: 6, padding: 12, opacity: 0.7, rotate: 3 };
  const pages = [
    { id: 'p1', layers: [{ id: 'pn-1', type: 'text', content: '01 / 02', y: 562, _role: 'footer', _isPageNumber: true, textMark: mark }] },
    { id: 'p2', layers: [] }
  ];
  const style = PageNumbers.styleFromExisting(pages);
  assert.deepEqual(style.textMark, mark);
  assert.notEqual(style.textMark, mark, 'page-number style snapshot must not alias the source mark');
  const generated = PageNumbers.makePageNumberLayer(1, 2, style);
  assert.deepEqual(generated.textMark, mark);
  assert.notEqual(generated.textMark, mark, 'generated page-number mark must be independent');
});

test('refresh keeps an existing marked page number and copies its mark to newly generated page numbers', () => {
  const mark = { kind: 'box', color: '#ABCDEF', width: 3, padding: 10, opacity: 1, rotate: 0 };
  const pages = [
    { id: 'p1', layers: [{ id: 'pn-1', type: 'text', content: '01 / 02', y: 562, _role: 'footer', _isPageNumber: true, textMark: mark }] },
    { id: 'p2', layers: [] }
  ];
  const result = PageNumbers.refresh(pages, { enabled: true });
  assert.equal(result.added, 1);
  assert.deepEqual(pages[0].layers[0].textMark, mark);
  const generated = pages[1].layers.find(layer => layer._isPageNumber);
  assert.ok(generated);
  assert.deepEqual(generated.textMark, mark);
});
