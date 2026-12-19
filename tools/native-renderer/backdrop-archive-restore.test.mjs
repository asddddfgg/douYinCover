import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('streaming archive verifier and isolated restore validate every record and retain incomplete databases on footer failure', { timeout: 60000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'backdrop-archive-restore-'));
  const html = path.join(root, 'restore.html');
  const browser = await chromium.launch({ headless: true });
  let page;
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>archive restore</title>');
    page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    for (const file of [
      'backdrop-phase0-record-codec.js',
      'backdrop-phase0-chunk-builder.js',
      'backdrop-phase0-archive-frames.js',
      'backdrop-phase0-quarantine.js',
      'backdrop-phase0-archive-restore.js'
    ]) await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/' + file) });

    const result = await page.evaluate(async () => {
      const dbName = 'restore-fixture-' + crypto.randomUUID();
      const header = {
        format: 'douyin-backdrop-archive', formatVersion: 2, encodingVersion: 1,
        exporterVersion: 'test', createdAt: new Date().toISOString(),
        databases: [{ name: dbName, version: 1, stores: [
          { name: 'records', count: 70, keyPath: 'id', autoIncrement: false,
            indexes: [{ name: 'byLabel', keyPath: 'label', unique: false, multiEntry: false }] },
          { name: 'external', count: 2, keyPath: null, autoIncrement: false, indexes: [] }
        ] }],
        localStorage: [],
        limits: { chunkTargetBytes: 1048576, maxRecordBytes: 16777216, oversizeSingleRecord: true },
        consistency: 'operational-freeze-non-atomic-cross-database'
      };
      const parts = [];
      const sink = { async write(bytes) { parts.push(bytes.slice()); }, async close() {}, async abort() {} };
      const writer = BackdropPhase0ArchiveFrames.createWriter(sink, header);
      let sequence = 0, chain = BackdropPhase0ChunkBuilder.zeroChain, chunks = 0, records = 0;
      async function addStore(storeName, items) {
        const builder = BackdropPhase0ChunkBuilder.create({ databaseName: dbName, storeName, firstSequence: sequence, previousChain: chain });
        for (const item of items) {
          const encoded = await BackdropPhase0RecordCodec.encodeRecord(item.value, item.key);
          for (const chunk of await builder.push(item.key, encoded)) {
            await writer.writeChunk(chunk); sequence++; chain = chunk.header.chainSha256; chunks++;
          }
          records++;
        }
        const tail = await builder.finish();
        if (tail) { await writer.writeChunk(tail); sequence++; chain = tail.header.chainSha256; chunks++; }
      }
      await addStore('records', Array.from({ length: 70 }, (_, id) => ({ key: id, value: { id, label: 'label-' + id, payload: new Uint8Array([id % 255, 9, 4]) } })));
      await addStore('external', [{ key: 'alpha', value: { name: 'alpha', when: new Date('2025-01-01T00:00:00Z') } }, { key: 'omega', value: { name: 'omega', blob: new Blob(['local bytes'], { type: 'text/plain' }) } }]);
      await writer.finish({ complete: true, chunkCount: chunks, totalRecords: records, finalChain: chain, endCounts: [
        { databaseName: dbName, storeName: 'records', count: 70 },
        { databaseName: dbName, storeName: 'external', count: 2 }
      ] });
      const size = parts.reduce((n, b) => n + b.length, 0), archive = new Uint8Array(size);
      let offset = 0; for (const part of parts) { archive.set(part, offset); offset += part.length; }
      const file = new File([archive], 'valid.dycbak', { type: 'application/octet-stream' });
      const verified = await BackdropPhase0ArchiveRestore.verify(file);
      const restored = await BackdropPhase0ArchiveRestore.restore(file, { confirm: async () => true });
      const dbNames = restored.databases.map(x => x.name);
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(dbNames[0]);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const check = await new Promise((resolve, reject) => {
        const tx = db.transaction(['records', 'external'], 'readonly');
        const recordsCount = tx.objectStore('records').count();
        const externalCount = tx.objectStore('external').count();
        tx.oncomplete = () => resolve({ records: recordsCount.result, external: externalCount.result });
        tx.onerror = () => reject(tx.error);
      });
      db.close();

      // Simulate a race: a database appears after the initial name listing.
      // indexedDB.databases() is made to omit it, forcing open() to detect it.
      const safeName = dbName.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 36) || 'database';
      const collisionName = '__phase0_restore__' + safeName + '__collision-fixed';
      const collisionDb = await new Promise((resolve, reject) => {
        const request = indexedDB.open(collisionName, 1);
        request.onupgradeneeded = () => request.result.createObjectStore('records', { keyPath: 'id' });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = collisionDb.transaction('records', 'readwrite');
        tx.objectStore('records').put({ id: 999, marker: 'must-survive' });
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
      });
      collisionDb.close();
      const databasesDescriptor = Object.getOwnPropertyDescriptor(indexedDB, 'databases');
      const uuidDescriptor = Object.getOwnPropertyDescriptor(crypto, 'randomUUID');
      let collisionFailure = '';
      try {
        Object.defineProperty(indexedDB, 'databases', { configurable: true, value: async () => [] });
        Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: () => 'collision-fixed' });
        try { await BackdropPhase0ArchiveRestore.restore(file, { confirm: async () => true }); }
        catch (error) { collisionFailure = error.message; }
      } finally {
        if (databasesDescriptor) Object.defineProperty(indexedDB, 'databases', databasesDescriptor);
        else delete indexedDB.databases;
        if (uuidDescriptor) Object.defineProperty(crypto, 'randomUUID', uuidDescriptor);
        else delete crypto.randomUUID;
      }
      const collisionCheckDb = await new Promise((resolve, reject) => {
        const request = indexedDB.open(collisionName);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const collisionCheck = await new Promise((resolve, reject) => {
        const tx = collisionCheckDb.transaction('records', 'readonly');
        const request = tx.objectStore('records').get(999);
        request.onsuccess = () => resolve(request.result?.marker);
        request.onerror = () => reject(request.error);
      });
      collisionCheckDb.close();

      // Damage the Footer after all valid chunks. The restore must keep its isolated
      // database but report it incomplete; the original fixture is never modified.
      const damaged = archive.slice();
      damaged[damaged.length - 6] ^= 0x01;
      let failure = null;
      try {
        await BackdropPhase0ArchiveRestore.restore(new File([damaged], 'damaged.dycbak'), { confirm: async () => true });
      } catch (error) {
        failure = { message: error.message, incomplete: error.restoreDatabases || [] };
      }
      const incompleteExists = failure?.incomplete?.length
        ? (await indexedDB.databases()).some(item => item.name === failure.incomplete[0].name)
        : false;
      return {
        verified: { valid: verified.valid, records: verified.recordCount, chunks: verified.chunkCount, stores: verified.storeCount },
        restored: { records: restored.recordCount, dbCount: restored.databases.length, check, ownership: restored.databases[0]?.ownership },
        failure: { present: !!failure, incomplete: failure?.incomplete?.length || 0, incompleteExists, incompleteHasOwnership: !!failure?.incomplete?.[0]?.ownership?.ownerToken, message: failure?.message || '' },
        collision: { rejected: /名称已存在|拒绝覆盖/.test(collisionFailure), message: collisionFailure, dataPreserved: collisionCheck === 'must-survive' },
        created: [...dbNames, collisionName, ...(failure?.incomplete || []).map(x => x.name)]
      };
    });
    assert.equal(result.verified.valid, true);
    assert.equal(result.verified.records, 72);
    assert.equal(result.verified.stores, 2);
    assert.equal(result.restored.records, 72);
    assert.equal(result.restored.dbCount, 1);
    assert.equal(typeof result.restored.ownership?.ownerToken, 'string');
    assert.equal(typeof result.restored.ownership?.schemaSha256, 'string');
    assert.equal(result.restored.ownership?.operationId.length > 0, true);
    assert.deepEqual(result.restored.check, { records: 70, external: 2 });
    assert.equal(result.failure.present, true);
    assert.equal(result.failure.incomplete, 1);
    assert.equal(result.failure.incompleteExists, true);
    assert.equal(result.failure.incompleteHasOwnership, true);
    assert.match(result.failure.message, /归档格式错误|Footer|截断/);
    assert.equal(result.collision.rejected, true);
    assert.equal(result.collision.dataPreserved, true);
    for (const name of result.created) {
      await page.evaluate(name => new Promise(resolve => {
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = request.onerror = request.onblocked = () => resolve();
      }), name);
    }
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
