import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

async function withPage(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-backup-effects-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>local backup effects</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    for (const file of [
      'backdrop-phase0-record-codec.js',
      'backdrop-phase0-chunk-builder.js',
      'backdrop-phase0-archive-frames.js',
      'backdrop-phase0-cursor-reader.js',
      'backdrop-phase0-archive-restore.js',
      'local-backup-center.js'
    ]) {
      await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/' + file) });
    }
    await run(page);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('effects backup contains only custom effects and effect preferences, with verified framing', { timeout: 60000 }, async () => {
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
          tx.onabort = () => reject(tx.error);
        });
        db.close();
      };
      await seed('douyin_effects_db', 'effects', 'id', [
        { id: 'custom-effect-a', name: '合成特效A', template: 'color:{color};', params: { color: { type: 'color', default: '#123456' } } },
        { id: 'custom-effect-b', name: '合成特效B', template: 'text-shadow:0 1px 2px {color};', params: { color: { type: 'color', default: '#abcdef' } } }
      ]);
      await seed('douyin_backdrops_db', 'backdrops', 'id', [
        { id: 1, name: 'DO_NOT_BACKUP_BACKDROP_SENTINEL', dataUrl: 'data:image/png;base64,AAAA', isMask: false }
      ]);
      await seed('douyin_assets_db', 'assets', 'id', [
        { id: 'sticker-sentinel', type: 'sticker', name: 'DO_NOT_BACKUP_STICKER_SENTINEL', data: 'synthetic-only' },
        { id: 'backdrop-sentinel', type: 'backdrop', name: 'DO_NOT_BACKUP_BACKDROP_ASSET_SENTINEL', data: 'synthetic-only' }
      ]);
      await seed('douyin_cover_projects_db', 'projects', 'id', [
        { id: 'project-sentinel', title: 'DO_NOT_BACKUP_PROJECT_SENTINEL' }
      ]);
      await seed('douyin_style_packs_db', 'packs', 'id', [
        { id: 'style-pack-sentinel', name: 'DO_NOT_BACKUP_STYLE_PACK_SENTINEL' }
      ]);

      localStorage.setItem('douyin_effects_states_v3', JSON.stringify({ 'custom-effect-a': { hidden: true, pinned: true } }));
      localStorage.setItem('douyin_effect_no_stroke', '1');
      localStorage.setItem('douyin_autosave_project_id', 'DO_NOT_BACKUP_LOCALSTORAGE_SENTINEL');

      const writes = [];
      let closed = false, aborted = false;
      const sink = {
        async write(bytes) { writes.push(bytes.slice()); },
        async close() { closed = true; },
        async abort() { aborted = true; }
      };
      const exported = await LocalBackupCenterCore.exportEffectsTo(sink, {
        storage: localStorage,
        description: '特效合成测试备份'
      });
      const totalBytes = writes.reduce((sum, item) => sum + item.byteLength, 0);
      const archiveBytes = new Uint8Array(totalBytes);
      let offset = 0;
      for (const part of writes) { archiveBytes.set(part, offset); offset += part.byteLength; }
      const file = new File([archiveBytes], 'effects-synthetic.dycbak', { type: 'application/octet-stream' });
      const verified = await BackdropPhase0ArchiveRestore.verify(file);

      const decoded = [];
      let archiveHeader = null;
      const reader = BackdropPhase0ArchiveFrames.createReader(file.stream());
      await reader.read(async chunk => {
        const view = new DataView(chunk.payload.buffer, chunk.payload.byteOffset, chunk.payload.byteLength);
        let at = 0;
        while (at < chunk.payload.byteLength) {
          const length = view.getUint32(at, false);
          at += 4;
          const record = BackdropPhase0RecordCodec.decodeRecord(chunk.payload.slice(at, at + length));
          at += length;
          decoded.push({ databaseName: chunk.header.databaseName, storeName: chunk.header.storeName, ...record });
        }
      }, header => { archiveHeader = header; });
      await reader.cancel();

      const names = archiveHeader.databases.map(db => db.name).sort();
      const visibleText = new TextDecoder().decode(archiveBytes);
      const effectsDb = await new Promise((resolve, reject) => {
        const request = indexedDB.open('douyin_effects_db');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const sourceCount = await new Promise((resolve, reject) => {
        const tx = effectsDb.transaction('effects', 'readonly');
        const request = tx.objectStore('effects').count();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      effectsDb.close();
      const result = {
        closed, aborted, bytes: archiveBytes.byteLength,
        written: exported.written,
        category: exported.category,
        description: exported.description,
        exportedRecords: exported.recordCount,
        verifiedRecords: verified.recordCount,
        headerCategory: archiveHeader.categoryBackup.category,
        headerDescription: archiveHeader.categoryBackup.description,
        databaseNames: names,
        settingsKeys: archiveHeader.categoryBackup.settingsKeys,
        effectIds: decoded.filter(x => x.databaseName === 'douyin_effects_db').map(x => x.primaryKey),
        settingRows: decoded.filter(x => x.databaseName === '__local_backup_center_settings__').map(x => x.value),
        sourceCount,
        unrelatedSentinelsAbsent: ![
          'DO_NOT_BACKUP_BACKDROP_SENTINEL',
          'DO_NOT_BACKUP_STICKER_SENTINEL',
          'DO_NOT_BACKUP_BACKDROP_ASSET_SENTINEL',
          'DO_NOT_BACKUP_PROJECT_SENTINEL',
          'DO_NOT_BACKUP_STYLE_PACK_SENTINEL',
          'DO_NOT_BACKUP_LOCALSTORAGE_SENTINEL'
        ].some(value => visibleText.includes(value))
      };
      await new Promise(resolve => {
        const names = ['douyin_effects_db','douyin_backdrops_db','douyin_assets_db','douyin_cover_projects_db','douyin_style_packs_db'];
        let pending = names.length;
        for (const name of names) {
          const request = indexedDB.deleteDatabase(name);
          request.onsuccess = request.onerror = request.onblocked = () => { if (--pending === 0) resolve(); };
        }
      });
      return result;
    });

    assert.equal(result.closed, true);
    assert.equal(result.aborted, false);
    assert.ok(result.bytes > 0);
    assert.equal(result.written, true);
    assert.equal(result.category, 'effects');
    assert.equal(result.description, '特效合成测试备份');
    assert.equal(result.exportedRecords, 10);
    assert.equal(result.verifiedRecords, 10);
    assert.equal(result.headerCategory, 'effects');
    assert.equal(result.headerDescription, '特效合成测试备份');
    assert.deepEqual(result.databaseNames, ['__local_backup_center_settings__', 'douyin_effects_db']);
    assert.deepEqual(result.effectIds, ['custom-effect-a', 'custom-effect-b']);
    assert.equal(result.settingRows.length, 8);
    assert.ok(result.settingRows.some(x => x.key === 'douyin_effects_states_v3' && x.present));
    assert.ok(result.settingRows.some(x => x.key === 'douyin_effect_no_stroke' && x.value === '1'));
    assert.ok(result.settingRows.some(x => x.key === 'douyin_effects_pinned_order' && !x.present));
    assert.equal(result.sourceCount, 2);
    assert.equal(result.unrelatedSentinelsAbsent, true);
  });
});

test('effects backup aborts when category preferences change during backup', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const request = indexedDB.open('douyin_effects_db', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('effects', { keyPath: 'id' });
      const db = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('effects', 'readwrite');
        tx.objectStore('effects').put({ id: 'effect-one', name: '合成特效' });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      localStorage.setItem('douyin_effects_states_v3', 'before');
      const writes = [];
      let closed = false, aborted = false, changed = false;
      const sink = {
        async write(bytes) { writes.push(bytes.slice()); },
        async close() { closed = true; },
        async abort() { aborted = true; }
      };
      let error = '';
      try {
        await LocalBackupCenterCore.exportEffectsTo(sink, {
          storage: localStorage,
          onProgress() {
            if (!changed) {
              changed = true;
              localStorage.setItem('douyin_effects_states_v3', 'after');
            }
          }
        });
      } catch (e) { error = e.message; }
      const names = ['douyin_effects_db'];
      await new Promise(resolve => {
        const req = indexedDB.deleteDatabase(names[0]);
        req.onsuccess = req.onerror = req.onblocked = resolve;
      });
      return { rejected: Boolean(error), error, closed, aborted, changed, wroteHeader: writes.length > 0 };
    });
    assert.equal(result.rejected, true);
    assert.match(result.error, /特效设置在备份期间发生变化/);
    assert.equal(result.closed, false);
    assert.equal(result.aborted, true);
    assert.equal(result.changed, true);
    assert.equal(result.wroteHeader, true);
  });
});
