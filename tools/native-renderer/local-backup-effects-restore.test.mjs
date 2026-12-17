import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

async function withPage(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-effects-restore-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>local backup effects restore</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    for (const file of [
      'backdrop-phase0-record-codec.js',
      'backdrop-phase0-chunk-builder.js',
      'backdrop-phase0-archive-frames.js',
      'backdrop-phase0-cursor-reader.js',
      'backdrop-phase0-archive-restore.js',
      'local-backup-center.js',
      'local-backup-center-effects-restore.js'
    ]) {
      await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/' + file) });
    }
    await run(page);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('effects restore restores selected version, preserves current-only effects hidden, and leaves other categories unchanged', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const openDb = (name, storeName, keyPath) => new Promise((resolve, reject) => {
        const request = indexedDB.open(name, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(storeName, { keyPath });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const seed = async (name, storeName, keyPath, rows) => {
        const db = await openDb(name, storeName, keyPath);
        await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite');
          for (const row of rows) tx.objectStore(storeName).put(row);
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      };
      const replaceEffects = async rows => {
        const db = await openDb('douyin_effects_db', 'effects', 'id');
        await new Promise((resolve, reject) => {
          const tx = db.transaction('effects', 'readwrite');
          const store = tx.objectStore('effects');
          store.clear();
          rows.forEach(row => store.put(row));
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      };
      const readAll = async (name, storeName) => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(name);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const rows = await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readonly');
          const request = tx.objectStore(storeName).getAll();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        db.close();
        return rows;
      };

      const original = [
        { id: 'effect-existing', name: '现有特效', template: 'color:#111111;', params: {} },
        { id: 'effect-backup-only', name: '备份中的特效', template: 'color:#222222;', params: {} }
      ];
      await seed('douyin_effects_db', 'effects', 'id', original);
      await seed('douyin_backdrops_db', 'backdrops', 'id', [
        { id: 9, name: 'BACKDROP_SENTINEL', dataUrl: 'synthetic' }
      ]);
      await seed('douyin_assets_db', 'assets', 'id', [
        { id: 'sticker-sentinel', type: 'sticker', name: 'ASSET_SENTINEL', data: 'synthetic' }
      ]);
      await seed('douyin_cover_projects_db', 'projects', 'id', [
        { id: 'project-sentinel', title: 'PROJECT_SENTINEL', layers: [{ effectId: 'effect-existing' }] }
      ]);
      await seed('douyin_style_packs_db', 'packs', 'id', [
        { id: 'style-sentinel', name: 'STYLE_SENTINEL' }
      ]);

      localStorage.setItem('douyin_effects_states_v3', JSON.stringify({
        'effect-existing': { hidden: false, pinned: true },
        'builtin-a': { hidden: false, pinned: true }
      }));
      localStorage.setItem('douyin_effects_pinned_order_text', JSON.stringify(['effect-existing', 'builtin-a']));
      localStorage.setItem('douyin_effect_no_stroke', '1');
      localStorage.setItem('douyin_autosave_project_id', 'UNRELATED_SETTING_SENTINEL');

      const backupWrites = [];
      const backupSink = {
        async write(bytes) { backupWrites.push(bytes.slice()); },
        async close() {},
        async abort() {}
      };
      const backup = await LocalBackupCenterCore.exportEffectsTo(backupSink, {
        storage: localStorage,
        description: '恢复测试的旧版本'
      });
      const backupLength = backupWrites.reduce((sum, part) => sum + part.byteLength, 0);
      const backupBytes = new Uint8Array(backupLength);
      let at = 0;
      for (const part of backupWrites) { backupBytes.set(part, at); at += part.byteLength; }
      const backupFile = new File([backupBytes], 'effects-old-version.dycbak', { type: 'application/octet-stream' });

      await replaceEffects([
        { id: 'effect-existing', name: '现有特效新版', template: 'color:#ff0000;', params: {} },
        { id: 'effect-current-only', name: '后来新增特效', template: 'color:#00ff00;', params: {} }
      ]);
      localStorage.setItem('douyin_effects_states_v3', JSON.stringify({
        'effect-existing': { hidden: false, pinned: false },
        'effect-current-only': { hidden: false, pinned: true },
        'builtin-a': { hidden: true, pinned: false }
      }));
      localStorage.setItem('douyin_effects_pinned_order_text', JSON.stringify(['effect-current-only', 'builtin-a']));
      localStorage.setItem('douyin_effect_no_stroke', '0');

      window.getAllEffectsMaster = () => [
        { id: 'builtin-a', isCustom: false },
        { id: 'effect-existing', isCustom: true },
        { id: 'effect-current-only', isCustom: true }
      ];

      let protectionVerified = false;
      const restored = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(backupFile, {
        storage: localStorage,
        async createProtection() {
          const writes = [];
          const sink = {
            async write(bytes) { writes.push(bytes.slice()); },
            async close() {},
            async abort() {}
          };
          const meta = await LocalBackupCenterCore.exportEffectsTo(sink, {
            storage: localStorage,
            description: '恢复前保护点 · 特效'
          });
          const length = writes.reduce((sum, part) => sum + part.byteLength, 0);
          const bytes = new Uint8Array(length);
          let offset = 0;
          for (const part of writes) { bytes.set(part, offset); offset += part.byteLength; }
          const file = new File([bytes], 'effects-protection.dycbak', { type: 'application/octet-stream' });
          const verify = await BackdropPhase0ArchiveRestore.verify(file);
          protectionVerified = verify.valid === true && meta.category === 'effects';
          return { verified: protectionVerified, backupId: meta.backupId, category: 'effects' };
        }
      });

      const effects = await readAll('douyin_effects_db', 'effects');
      const byId = Object.fromEntries(effects.map(item => [item.id, item]));
      const states = JSON.parse(localStorage.getItem('douyin_effects_states_v3'));
      const order = JSON.parse(localStorage.getItem('douyin_effects_pinned_order_text'));
      const backdrops = await readAll('douyin_backdrops_db', 'backdrops');
      const assets = await readAll('douyin_assets_db', 'assets');
      const projects = await readAll('douyin_cover_projects_db', 'projects');
      const styles = await readAll('douyin_style_packs_db', 'packs');

      const output = {
        restored: restored.restored,
        restoredEffectCount: restored.restoredEffectCount,
        retainedHiddenEffectCount: restored.retainedHiddenEffectCount,
        protectionVerified,
        restoredExistingTemplate: byId['effect-existing']?.template,
        restoredBackupOnlyPresent: Boolean(byId['effect-backup-only']),
        currentOnlyRetained: Boolean(byId['effect-current-only']),
        currentOnlyHidden: byId['effect-current-only']?.hidden,
        currentOnlyState: states['effect-current-only'],
        builtInStateRestored: states['builtin-a'],
        order,
        noStroke: localStorage.getItem('douyin_effect_no_stroke'),
        unrelatedSetting: localStorage.getItem('douyin_autosave_project_id'),
        backdropSentinel: backdrops[0]?.name,
        assetSentinel: assets[0]?.name,
        projectSentinel: projects[0]?.title,
        projectEffectReference: projects[0]?.layers[0]?.effectId,
        styleSentinel: styles[0]?.name
      };

      await new Promise(resolve => {
        const names = ['douyin_effects_db','douyin_backdrops_db','douyin_assets_db','douyin_cover_projects_db','douyin_style_packs_db'];
        let pending = names.length;
        for (const name of names) {
          const request = indexedDB.deleteDatabase(name);
          request.onsuccess = request.onerror = request.onblocked = () => { if (--pending === 0) resolve(); };
        }
      });
      return output;
    });

    assert.equal(result.restored, true);
    assert.equal(result.restoredEffectCount, 2);
    assert.equal(result.retainedHiddenEffectCount, 1);
    assert.equal(result.protectionVerified, true);
    assert.equal(result.restoredExistingTemplate, 'color:#111111;');
    assert.equal(result.restoredBackupOnlyPresent, true);
    assert.equal(result.currentOnlyRetained, true);
    assert.equal(result.currentOnlyHidden, true);
    assert.equal(result.currentOnlyState.hidden, true);
    assert.equal(result.currentOnlyState.deleted, false);
    assert.equal(result.currentOnlyState.pinned, false);
    assert.deepEqual(result.builtInStateRestored, { hidden: false, pinned: true });
    assert.deepEqual(result.order, ['effect-existing', 'builtin-a']);
    assert.equal(result.noStroke, '1');
    assert.equal(result.unrelatedSetting, 'UNRELATED_SETTING_SENTINEL');
    assert.equal(result.backdropSentinel, 'BACKDROP_SENTINEL');
    assert.equal(result.assetSentinel, 'ASSET_SENTINEL');
    assert.equal(result.projectSentinel, 'PROJECT_SENTINEL');
    assert.equal(result.projectEffectReference, 'effect-existing');
    assert.equal(result.styleSentinel, 'STYLE_SENTINEL');
  });
});

test('effects restore rolls back database and settings if localStorage write fails', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_effects_db', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('effects', { keyPath: 'id' });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('effects', 'readwrite');
        tx.objectStore('effects').put({ id: 'effect-one', name: '旧特效', template: 'color:#111111;' });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      localStorage.setItem('douyin_effects_states_v3', 'snapshot-state');
      const writes = [];
      const sink = {
        async write(bytes) { writes.push(bytes.slice()); },
        async close() {},
        async abort() {}
      };
      await LocalBackupCenterCore.exportEffectsTo(sink, { storage: localStorage, description: 'rollback target' });
      const length = writes.reduce((sum, part) => sum + part.byteLength, 0);
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const part of writes) { bytes.set(part, offset); offset += part.byteLength; }
      const file = new File([bytes], 'rollback-target.dycbak', { type: 'application/octet-stream' });

      const liveDb = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_effects_db');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = liveDb.transaction('effects', 'readwrite');
        tx.objectStore('effects').put({ id: 'effect-one', name: '当前特效', template: 'color:#ff0000;' });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      liveDb.close();
      localStorage.setItem('douyin_effects_states_v3', 'current-state');

      let failOnce = true;
      const storage = {
        getItem(key) { return localStorage.getItem(key); },
        setItem(key, value) {
          if (key === 'douyin_effects_states_v3' && failOnce) {
            failOnce = false;
            throw new Error('synthetic quota failure');
          }
          localStorage.setItem(key, value);
        },
        removeItem(key) { localStorage.removeItem(key); }
      };
      let message = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(file, {
          storage,
          async createProtection() { return { verified: true, category: 'effects', backupId: 'synthetic-protection' }; }
        });
      } catch (error) { message = error.message; }

      const finalDb = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_effects_db');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const finalRow = await new Promise((resolve, reject) => {
        const tx = finalDb.transaction('effects', 'readonly');
        const request = tx.objectStore('effects').get('effect-one');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      finalDb.close();
      const finalState = localStorage.getItem('douyin_effects_states_v3');
      await new Promise(resolve => {
        const request = indexedDB.deleteDatabase('douyin_effects_db');
        request.onsuccess = request.onerror = request.onblocked = resolve;
      });
      return { message, template: finalRow?.template, name: finalRow?.name, finalState };
    });

    assert.match(result.message, /当前数据已回滚/);
    assert.equal(result.template, 'color:#ff0000;');
    assert.equal(result.name, '当前特效');
    assert.equal(result.finalState, 'current-state');
  });
});


test('effects restore refuses to write when the pre-restore protection point is not verified', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const openDb = () => new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_effects_db', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('effects', { keyPath: 'id' });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const writeRow = async value => {
        const db = await openDb();
        await new Promise((resolve, reject) => {
          const tx = db.transaction('effects', 'readwrite');
          tx.objectStore('effects').put(value);
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      };
      const readRow = async () => {
        const db = await openDb();
        const row = await new Promise((resolve, reject) => {
          const tx = db.transaction('effects', 'readonly');
          const request = tx.objectStore('effects').get('effect-one');
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        db.close();
        return row;
      };

      await writeRow({ id: 'effect-one', name: '备份版本', template: 'color:#111111;' });
      localStorage.setItem('douyin_effects_states_v3', 'backup-state');
      const writes = [];
      const sink = {
        async write(bytes) { writes.push(bytes.slice()); },
        async close() {},
        async abort() {}
      };
      await LocalBackupCenterCore.exportEffectsTo(sink, {
        storage: localStorage,
        description: 'protection gate'
      });
      const length = writes.reduce((sum, part) => sum + part.byteLength, 0);
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const part of writes) { bytes.set(part, offset); offset += part.byteLength; }
      const file = new File([bytes], 'protection-gate.dycbak', { type: 'application/octet-stream' });

      await writeRow({ id: 'effect-one', name: '当前版本', template: 'color:#ff0000;' });
      localStorage.setItem('douyin_effects_states_v3', 'current-state');
      let protectionCalls = 0;
      let message = '';
      try {
        await LocalBackupCenterEffectsRestore.restoreEffectsFrom(file, {
          storage: localStorage,
          async createProtection() {
            protectionCalls++;
            return { verified: false, category: 'effects', backupId: 'unverified' };
          }
        });
      } catch (error) {
        message = error.message;
      }

      const finalRow = await readRow();
      const finalState = localStorage.getItem('douyin_effects_states_v3');
      await new Promise(resolve => {
        const request = indexedDB.deleteDatabase('douyin_effects_db');
        request.onsuccess = request.onerror = request.onblocked = resolve;
      });
      return { message, protectionCalls, name: finalRow?.name, template: finalRow?.template, finalState };
    });

    assert.match(result.message, /保护备份未通过验证/);
    assert.equal(result.protectionCalls, 1);
    assert.equal(result.name, '当前版本');
    assert.equal(result.template, 'color:#ff0000;');
    assert.equal(result.finalState, 'current-state');
  });
});
