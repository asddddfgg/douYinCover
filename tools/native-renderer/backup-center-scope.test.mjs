import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

function extractFunction(source, name) {
  const start = source.indexOf('function ' + name + '(');
  assert.notEqual(start, -1, name + ' must exist');
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error('Unclosed function: ' + name);
}

test('legacy style-pack backups cannot be restored normally but pending protection recovery remains enabled', async () => {
  const source = await readFile(new URL('../../js/local-backup-center-ui.js', import.meta.url), 'utf8');
  const state = { activeOperation: null, busy: false, pendingJournal: null };
  const apply = vm.runInNewContext('(' + extractFunction(source, 'applyHistoryRowButtonState') + ')', { state });
  const button = () => ({ textContent: '', disabled: false });
  const verify = button(), restore = button(), remove = button();

  apply({ category:'style_packs', exists:true, isProtection:false }, verify, restore, remove);
  assert.equal(restore.disabled, true, 'ordinary legacy style-pack restore must be disabled');

  state.pendingJournal = { category:'style_packs', protectionBackupId:'legacy-protection-1' };
  apply({ category:'style_packs', exists:true, isProtection:true, backupId:'legacy-protection-1' }, verify, restore, remove);
  assert.equal(restore.disabled, false, 'matching legacy protection point must remain recoverable');

  state.pendingJournal = null;
  apply({ category:'effects', exists:true, isProtection:false }, verify, restore, remove);
  assert.equal(restore.disabled, false, 'effects restore remains available');

  apply({ category:'backdrops', exists:true, isProtection:false }, verify, restore, remove);
  assert.equal(restore.disabled, false, 'backdrop restore remains available');

  assert.match(source, /if \(meta\.category === 'style_packs' && !isJournalRecovery\)/,
    'restore handler must reject direct invocation of an ordinary legacy style-pack restore');
  assert.match(source, /categoryTabs\.append\(effectsTab, backdropsTab\)/,
    'only effects and backdrops may appear as new backup categories');
});
