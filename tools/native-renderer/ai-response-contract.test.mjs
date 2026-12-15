import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../../js/ai-response-contract.js', import.meta.url), 'utf8');
const window = {};
vm.runInNewContext(source, { window });
const validate = window.AiResponseContract.validateThreePlanEnvelope;
function spec(id) {
  return { format: 'douyin-cover-spec', version: 1, titleCandidates: [id + '1', id + '2', id + '3'],
    pages: [{ title: '封面', layers: [{ type: 'text', content: id }] }] };
}
const envelope = plans => JSON.stringify({ plans });
test('accepts exactly three complete independent cover specs', () => {
  const result = validate(envelope([spec('A'), spec('B'), spec('C')]));
  assert.equal(result.ok, true); assert.equal(result.count, 3);
});
test('rejects malformed or truncated JSON', () => { assert.equal(validate('{"plans":[').ok, false); });
test('rejects fewer or more than three plans', () => {
  assert.match(validate(envelope([spec('A'), spec('B')])).reason, /必须恰好为 3/);
  assert.match(validate(envelope([spec('A'), spec('B'), spec('C'), spec('D')])).reason, /必须恰好为 3/);
});
test('rejects duplicate plans', () => { assert.match(validate(envelope([spec('A'), spec('A'), spec('C')])).reason, /完全重复/); });
test('rejects plans missing required title or page layers', () => {
  const badTitle = spec('B'); badTitle.titleCandidates = ['only one'];
  assert.match(validate(envelope([spec('A'), badTitle, spec('C')])).reason, /结构不完整/);
  const badPage = spec('B'); badPage.pages[0].layers = [];
  assert.match(validate(envelope([spec('A'), badPage, spec('C')])).reason, /结构不完整/);
});

test('modified browser scripts remain syntactically valid JavaScript', async () => {
  const paths = [
    '../../js/ai-sources.js',
    '../../js/ai-spec-generator.js',
    '../../js/ai-spec.js',
    '../../js/ai-import-ui.js',
    '../../js/ai-response-contract.js'
  ];
  for (const relativePath of paths) {
    const code = await readFile(new URL(relativePath, import.meta.url), 'utf8');
    assert.doesNotThrow(() => new vm.Script(code), relativePath);
  }
});
