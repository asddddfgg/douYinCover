import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const source = await readFile(fileURLToPath(new URL('../../js/auto-design-core.js', import.meta.url)), 'utf8');

function loadCore() {
  const module = { exports: {} };
  const context = vm.createContext({ module, exports: module.exports, globalThis: {} });
  vm.runInContext(source, context, { filename: 'auto-design-core.js' });
  return module.exports;
}

function plansWithNonBrandColors() {
  const plans = {};
  for (const id of ['A', 'B', 'C']) {
    plans[id] = {
      pages: [{
        layers: [
          {
            id: id + '-text',
            type: 'text',
            content: '测试文字',
            x: 30,
            y: 50,
            width: 180,
            height: 40,
            fontSize: '24px',
            color: '#FF0000',
            bgColor: '#00FF00'
          },
          {
            id: id + '-shape',
            type: 'shape',
            x: 30,
            y: 100,
            width: 80,
            height: 30,
            fill: '#0000FF'
          }
        ]
      }]
    };
  }
  return plans;
}

test('auto design accepts non-palette text, background and shape colors when strict color mode is off', () => {
  const core = loadCore();
  const result = core.validatePlans(plansWithNonBrandColors(), {
    colors: ['#112233'],
    strictColors: false,
    sentences: []
  });
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(result.errors)), []);
});

test('auto design still enforces palette colors when strict color mode is on', () => {
  const core = loadCore();
  const result = core.validatePlans(plansWithNonBrandColors(), {
    colors: ['#112233'],
    strictColors: true,
    sentences: []
  });
  assert.equal(result.ok, false);
  const codes = result.errors.map(error => error.code);
  assert.equal(codes.filter(code => code === 'E_COLOR_NOT_IN_PALETTE').length, 3);
  assert.equal(codes.filter(code => code === 'E_BG_COLOR_NOT_IN_PALETTE').length, 3);
  assert.equal(codes.filter(code => code === 'E_SHAPE_FILL_NOT_IN_PALETTE').length, 3);
});

test('auto design keeps strict color validation as the default for older callers', () => {
  const core = loadCore();
  const result = core.validatePlans(plansWithNonBrandColors(), {
    colors: ['#112233'],
    sentences: []
  });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(error => error.code === 'E_COLOR_NOT_IN_PALETTE'));
});
