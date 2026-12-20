import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

function extractFunction(source, name) {
  const start = source.indexOf('function ' + name + '(');
  assert.ok(start >= 0, 'missing function ' + name);
  const open = source.indexOf('{', start);
  let depth = 0, quote = null, escaped = false, line = false, block = false;
  for (let i = open; i < source.length; i++) {
    const c = source[i], n = source[i + 1];
    if (line) { if (c === '\n') line = false; continue; }
    if (block) { if (c === '*' && n === '/') { block = false; i++; } continue; }
    if (quote) {
      if (escaped) { escaped = false; continue; }
      if (c === '\\') { escaped = true; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '/' && n === '/') { line = true; i++; continue; }
    if (c === '/' && n === '*') { block = true; i++; continue; }
    if (c === "'" || c === '"' || c === '`') { quote = c; continue; }
    if (c === '{') depth++;
    if (c === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error('unclosed function ' + name);
}

test('effect settings mutations share the restore lock and fail closed', { timeout: 60000 }, async () => {
  const source = await readFile(path.resolve(process.cwd(), '../../js/effects.js'), 'utf8');
  const root = await mkdtemp(path.join(os.tmpdir(), 'effects-settings-lock-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>effects settings lock</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/db.js') });
    const names = [
      'withEffectsSettingsWrite', 'getEffectOrder', 'saveEffectOrder',
      'moveEffectToCategory', 'restoreEffectCategory',
      'toggleEffectHidden', 'toggleEffectPinned', 'movePinnedOrder'
    ];
    const extracted = names.map(name => extractFunction(source, name)).join('\n');
    await page.addScriptTag({ content: `
      const EFFECT_STATE_KEY = 'douyin_effects_states_v3';
      const EFFECT_PINNED_TEXT_KEY = 'douyin_effects_pinned_order_text';
      const EFFECT_PINNED_WHOLE_KEY = 'douyin_effects_pinned_order_whole';
      const EFFECT_NORMAL_TEXT_KEY = 'douyin_effects_normal_order_text';
      const EFFECT_NORMAL_WHOLE_KEY = 'douyin_effects_normal_order_whole';
      const EFFECT_CATEGORY_OVERRIDES_KEY = 'douyin_effects_category_overrides';
      const state = () => JSON.parse(localStorage.getItem(EFFECT_STATE_KEY) || '{}');
      function getEffectCategory(eff) {
        const overrides = JSON.parse(localStorage.getItem(EFFECT_CATEGORY_OVERRIDES_KEY) || '{}');
        return overrides[eff.id] || eff.category || 'text';
      }
      function getAllEffectsMaster() {
        const s = state();
        return ['e1','e2'].map(id => ({ id, pinned: !!(s[id] && s[id].pinned), hidden: !!(s[id] && s[id].hidden) }));
      }
      function sortByOrder(list, cat, area) {
        const order = getEffectOrder(cat, area), map = new Map(list.map(item => [item.id,item]));
        const result = [];
        order.forEach(id => { if (map.has(id)) { result.push(map.get(id)); map.delete(id); } });
        list.forEach(item => { if (map.has(item.id)) { result.push(item); map.delete(item.id); } });
        return result;
      }
      function renderEffectsGrid() {}
      function showBgToast(message) { window.__lastToast = message; }
      ${extracted}
      window.__settingsFns = { moveEffectToCategory, restoreEffectCategory, toggleEffectHidden, toggleEffectPinned, movePinnedOrder };
    `});
    const result = await page.evaluate(async () => {
      const originalDescriptor = Object.getOwnPropertyDescriptor(navigator, 'locks');
      let mode = 'available', lockCalls = 0;
      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        value: { async request(name, options, callback) {
          lockCalls++;
          if (name !== 'local-backup-center-restore-v1' || options.mode !== 'exclusive' || options.ifAvailable !== true) {
            throw new Error('unexpected lock contract');
          }
          return callback(mode === 'busy' ? null : {});
        }}
      });
      const api = window.__settingsFns;
      const key = 'douyin_local_backup_center_pending_restore_v1';
      localStorage.setItem(key, JSON.stringify({version:1,category:'effects',phase:'applying'}));
      mode = 'available';
      await api.toggleEffectHidden('e1');
      const blockedDuringRestore = localStorage.getItem('douyin_effects_states_v3');
      localStorage.removeItem(key);
      localStorage.setItem(key, JSON.stringify({version:1,category:'style_packs',phase:'applying'}));
      mode = 'available';
      await api.toggleEffectHidden('e2');
      const blockedDuringLegacyRecovery = localStorage.getItem('douyin_effects_states_v3') === null;
      localStorage.removeItem(key);
      mode = 'busy';
      await api.toggleEffectHidden('e1');
      const blockedByOtherTab = localStorage.getItem('douyin_effects_states_v3');
      mode = 'available';
      await api.toggleEffectHidden('e1');
      await api.toggleEffectPinned('e1');
      await api.moveEffectToCategory('e1','whole');
      await api.restoreEffectCategory('e1');
      const finalState = JSON.parse(localStorage.getItem('douyin_effects_states_v3') || '{}');
      const finalOverrides = JSON.parse(localStorage.getItem('douyin_effects_category_overrides') || '{}');
      const descriptor = originalDescriptor;
      if (descriptor) Object.defineProperty(navigator, 'locks', descriptor);
      else delete navigator.locks;
      return { blockedDuringRestore, blockedDuringLegacyRecovery, blockedByOtherTab, finalState, finalOverrides, lockCalls, toast: window.__lastToast };
    });
    assert.equal(result.blockedDuringRestore, null, 'pending restore must block settings writes');
    assert.equal(result.blockedDuringLegacyRecovery, true, 'legacy dependency recovery must block effect settings writes');
    assert.equal(result.blockedByOtherTab, null, 'another tab holding the restore lock must block settings writes');
    assert.equal(result.finalState.e1.hidden, true, 'hidden state should persist after restore is terminal');
    assert.equal(result.finalState.e1.pinned, true, 'pinned state should persist through the shared lock');
    assert.deepEqual(result.finalOverrides, {}, 'restoring default category should clear the override');
    assert.ok(result.lockCalls >= 7, 'each settings mutation must acquire the shared lock');
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
