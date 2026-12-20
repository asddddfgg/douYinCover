import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const effectsSource = await readFile(fileURLToPath(new URL('../../js/effects.js', import.meta.url)), 'utf8');
const guardSource = await readFile(fileURLToPath(new URL('../../js/effect-brand-guard.js', import.meta.url)), 'utf8');
const stackSource = await readFile(fileURLToPath(new URL('../../js/effect-stack.js', import.meta.url)), 'utf8');

function loadEffectRenderer(strictColors) {
  const effect = {
    id: 'effect-fire',
    name: '烈火熔岩',
    params: {
      c1: { type: 'color', default: '#ff4500' },
      c2: { type: 'color', default: '#ff8c00' },
      c3: { type: 'color', default: '#ffff00' }
    },
    template: 'background-image: linear-gradient(to bottom, {c1} 0%, {c2} 50%, {c3} 100%); text-shadow: 0 0 10px rgba(255,69,0,0.6);'
  };
  const window = {
    BrandManager: {
      isStrictColors: () => strictColors,
      getActiveColors: () => ['#00AAFF']
    },
    getAllEffectsMaster: () => [effect],
    getEffectParamsDef: () => effect.params
  };
  const context = vm.createContext({ window, console });
  vm.runInContext(guardSource, context, { filename: 'effect-brand-guard.js' });
  const start = effectsSource.indexOf('function renderTemplate(');
  const end = effectsSource.indexOf('window.renderTemplate = renderTemplate;', start);
  assert.ok(start >= 0 && end > start, 'effect renderer functions must remain present');
  vm.runInContext(
    effectsSource.slice(start, end) + '\nwindow.renderEffectCss = renderEffectCss;',
    context,
    { filename: 'effects-renderer.js' }
  );
  return window;
}

test('strict color mode rewrites effect CSS colors but preserves the effect mechanism', () => {
  const window = loadEffectRenderer(true);
  const css = window.renderEffectCss('effect-fire', {});
  assert.match(css, /linear-gradient/);
  assert.match(css, /text-shadow/);
  assert.match(css, /#00AAFF/);
  assert.match(css, /rgba\(0,170,255,0\.6\)/);
  assert.doesNotMatch(css, /#ff4500|#ff8c00|#ffff00|255,69,0/i);
});

test('disabling strict color mode preserves the effect original colors', () => {
  const window = loadEffectRenderer(false);
  const css = window.renderEffectCss('effect-fire', {});
  assert.match(css, /#ff4500/);
  assert.match(css, /#ff8c00/);
  assert.match(css, /#ffff00/);
});

test('effect stack keeps renderable effects even when their color metadata is not brand-safe', () => {
  const window = {
    VisualRegistry: {
      getSnapshot: () => ({
        presets: [{ id: 'effect-fire', name: '烈火熔岩', family: 'gradient', preset: 'fire-gradient',
          category: 'glyph', status: 'renderable', brandSafe: false, params: {} }]
      })
    }
  };
  const context = vm.createContext({ window });
  vm.runInContext(stackSource, context, { filename: 'effect-stack.js' });
  assert.deepEqual(window.EffectStack.listPresets().map(item => item.id), ['effect-fire']);
});
