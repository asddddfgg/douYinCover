import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const QUARANTINE_PATH = path.resolve(process.cwd(), '../../js/backdrop-phase0-quarantine.js');
const REGISTRY_DB = '__phase0_restore_ownership_registry_v1';

async function withPage(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'phase0-quarantine-ownership-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>quarantine ownership</title><body></body>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    await page.addScriptTag({ path: QUARANTINE_PATH });
    await run(page);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}

const SCHEMA = {
  version: 1,
  stores: [{
    name: 'records',
    keyPath: 'id',
    autoIncrement: false,
    indexes: [{ name: 'byKind', keyPath: 'kind', unique: false, multiEntry: false }]
  }]
};

async function seedStage(page, name, schema = SCHEMA) {
  return page.evaluate(async ({ name, schema }) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open(name, schema.version);
      request.onupgradeneeded = () => {
        for (const spec of schema.stores) {
          const store = request.result.createObjectStore(spec.name, {
            keyPath: spec.keyPath, autoIncrement: spec.autoIncrement
          });
          for (const index of spec.indexes) {
            store.createIndex(index.name, index.keyPath, {
              unique: index.unique, multiEntry: index.multiEntry
            });
          }
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
  }, { name, schema });
}

async function register(page, name, schema = SCHEMA) {
  return page.evaluate(({ name, schema }) =>
    BackdropPhase0Quarantine.registerOwnership(name, {
      operationId: 'ownership-test-operation',
      sourceName: 'synthetic_source_db',
      schema
    }), { name, schema });
}

async function exists(page, name) {
  return page.evaluate(async name =>
    (await indexedDB.databases()).some(item => item.name === name), name);
}

test('quarantine ownership: exact existence probe detects a stage omitted by namespace enumeration', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const name = '__phase0_restore__enumhidden__00000000-0000-4000-8000-000000000021';
    await seedStage(page, name);
    const outcome = await page.evaluate(async name => {
      const original = indexedDB.databases.bind(indexedDB);
      Object.defineProperty(indexedDB, 'databases', {
        configurable: true,
        value: async () => (await original()).filter(item => item.name !== name)
      });
      try {
        return {
          listed: (await BackdropPhase0Quarantine.list()).includes(name),
          exact: await BackdropPhase0Quarantine.existsExact(name)
        };
      } finally {
        Object.defineProperty(indexedDB, 'databases', { configurable: true, value: original });
      }
    }, name);
    assert.equal(outcome.listed, false, 'fixture hides the database from enumeration');
    assert.equal(outcome.exact, true, 'exact open must still detect the existing database');
  });
});

test('quarantine ownership: valid proof deletes only its matching staged database and registry record', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const name = '__phase0_restore__ownership__00000000-0000-4000-8000-000000000001';
    await seedStage(page, name);
    const proof = await register(page, name);
    assert.equal(await exists(page, name), true);
    const result = await page.evaluate(({ name, proof }) =>
      BackdropPhase0Quarantine.deleteOwned(name, name, proof), { name, proof });
    assert.equal(result.deleted, true);
    assert.equal(await exists(page, name), false);
    assert.equal(await page.evaluate(name => BackdropPhase0Quarantine.readOwnershipRecord(name), name), null);
  });
});

test('quarantine ownership: mismatched operation or token fails closed and preserves database', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const name = '__phase0_restore__ownership__00000000-0000-4000-8000-000000000002';
    await seedStage(page, name);
    const proof = await register(page, name);
    const altered = { ...proof, ownerToken: '00000000-0000-4000-8000-000000000000' };
    await assert.rejects(page.evaluate(({ name, proof }) =>
      BackdropPhase0Quarantine.deleteOwned(name, name, proof), { name, proof: altered }), /不匹配/);
    assert.equal(await exists(page, name), true);
    assert.ok(await page.evaluate(name => BackdropPhase0Quarantine.readOwnershipRecord(name), name));
  });
});

test('quarantine ownership: changed staged database schema fails closed', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const name = '__phase0_restore__ownership__00000000-0000-4000-8000-000000000003';
    await seedStage(page, name);
    const proof = await register(page, name);
    await page.evaluate(async name => {
      await new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = resolve; request.onerror = () => reject(request.error);
      });
    }, name);
    await seedStage(page, name, {
      version: 1,
      stores: [{ name: 'records', keyPath: 'id', autoIncrement: false, indexes: [] }]
    });
    await assert.rejects(page.evaluate(({ name, proof }) =>
      BackdropPhase0Quarantine.deleteOwned(name, name, proof), { name, proof }), /Schema与所有权登记不一致/);
    assert.equal(await exists(page, name), true);
  });
});

test('quarantine ownership: missing registry record cannot authorize deleting an existing database', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const name = '__phase0_restore__ownership__00000000-0000-4000-8000-000000000004';
    await seedStage(page, name);
    const proof = await register(page, name);
    await page.evaluate(async registryName => {
      await new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase(registryName);
        request.onsuccess = resolve; request.onerror = () => reject(request.error);
      });
    }, REGISTRY_DB);
    await assert.rejects(page.evaluate(({ name, proof }) =>
      BackdropPhase0Quarantine.deleteOwned(name, name, proof), { name, proof }), /缺少所有权登记记录/);
    assert.equal(await exists(page, name), true);
  });
});

test('quarantine ownership: corrupted registry schema digest fails closed', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const name = '__phase0_restore__ownership__00000000-0000-4000-8000-000000000005';
    await seedStage(page, name);
    const proof = await register(page, name);
    await page.evaluate(async ({ name }) => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('__phase0_restore_ownership_registry_v1', 1);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('owners', 'readwrite');
        const store = tx.objectStore('owners');
        const request = store.get(name);
        request.onsuccess = () => {
          const record = request.result;
          record.schemaSha256 = '0'.repeat(64);
          store.put(record);
        };
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
      });
      db.close();
    }, { name });
    await assert.rejects(page.evaluate(({ name, proof }) =>
      BackdropPhase0Quarantine.deleteOwned(name, name, proof), { name, proof }), /不匹配/);
    assert.equal(await exists(page, name), true);
  });
});

test('quarantine ownership: SHA-256 digest failure blocks registration and deletion without fallback', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const registerName = '__phase0_restore__digestfail__00000000-0000-4000-8000-000000000021';
    const deleteName = '__phase0_restore__digestfail__00000000-0000-4000-8000-000000000022';
    await seedStage(page, registerName);
    await seedStage(page, deleteName);

    const result = await page.evaluate(async ({ registerName, deleteName, schema }) => {
      const proto = Object.getPrototypeOf(crypto.subtle);
      const original = Object.getOwnPropertyDescriptor(proto, 'digest');
      if (!original || !original.configurable) throw new Error('SubtleCrypto.digest cannot be safely fault-injected');
      const failDigest = () => Promise.reject(new Error('synthetic SHA-256 digest failure'));
      const metadata = name => ({ operationId: 'ownership-digest-failure', sourceName: 'synthetic_source_db', schema });

      let registerError = '';
      Object.defineProperty(proto, 'digest', { ...original, value: failDigest });
      try {
        await BackdropPhase0Quarantine.registerOwnership(registerName, metadata(registerName));
      } catch (error) {
        registerError = error.message;
      } finally {
        Object.defineProperty(proto, 'digest', original);
      }

      const proof = await BackdropPhase0Quarantine.registerOwnership(deleteName, metadata(deleteName));
      let deleteError = '';
      Object.defineProperty(proto, 'digest', { ...original, value: failDigest });
      try {
        await BackdropPhase0Quarantine.deleteOwned(deleteName, deleteName, proof);
      } catch (error) {
        deleteError = error.message;
      } finally {
        Object.defineProperty(proto, 'digest', original);
      }

      const names = (await indexedDB.databases()).map(item => item.name);
      return {
        registerError,
        deleteError,
        registerStageExists: names.includes(registerName),
        deleteStageExists: names.includes(deleteName),
        registerRecord: await BackdropPhase0Quarantine.readOwnershipRecord(registerName),
        deleteRecord: await BackdropPhase0Quarantine.readOwnershipRecord(deleteName)
      };
    }, { registerName, deleteName, schema: SCHEMA });

    assert.match(result.registerError, /synthetic SHA-256 digest failure/);
    assert.match(result.deleteError, /synthetic SHA-256 digest failure/);
    assert.equal(result.registerStageExists, true, 'digest failure must not guess-delete an unregistered stage');
    assert.equal(result.deleteStageExists, true, 'digest failure must not authorize deleting a registered stage');
    assert.equal(result.registerRecord, null, 'failed digest must not create an ownership record');
    assert.ok(result.deleteRecord, 'failed delete digest must preserve the ownership record for retry');
  });
});

test('quarantine ownership: batch preflight prevents partial deletion when any proof is invalid', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const names = [
      '__phase0_restore__batch__00000000-0000-4000-8000-000000000008',
      '__phase0_restore__batch__00000000-0000-4000-8000-000000000009'
    ];
    for (const name of names) await seedStage(page, name);
    const proofs = [];
    for (const name of names) proofs.push(await register(page, name));
    const invalid = { ...proofs[1], ownerToken: '00000000-0000-4000-8000-000000000000' };
    await assert.rejects(page.evaluate(({ names, proofs, invalid }) =>
      BackdropPhase0Quarantine.deleteOwnedBatch([
        { name: names[0], proof: proofs[0] },
        { name: names[1], proof: invalid }
      ]), { names, proofs, invalid }), /整批清理已停止/);
    assert.equal(await exists(page, names[0]), true);
    assert.equal(await exists(page, names[1]), true);
  });
});

test('quarantine ownership: valid empty-string IndexedDB key paths remain compatible with archive schemas', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const name = '__phase0_restore__emptykey__00000000-0000-4000-8000-000000000007';
    const schema = {
      version: 1,
      stores: [{
        name: 'records', keyPath: '', autoIncrement: false,
        indexes: [{ name: 'byEmptyPath', keyPath: '', unique: false, multiEntry: false }]
      }]
    };
    await seedStage(page, name, schema);
    const proof = await register(page, name, schema);
    const result = await page.evaluate(({ name, proof }) =>
      BackdropPhase0Quarantine.deleteOwned(name, name, proof), { name, proof });
    assert.equal(result.deleted, true);
    assert.equal(await exists(page, name), false);
  });
});

test('quarantine ownership: explicit manual deletion remains available for unreferenced legacy stages', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const name = '__phase0_restore__legacy__00000000-0000-4000-8000-000000000006';
    await seedStage(page, name);
    const rawJournal = JSON.stringify({
      version: 1, category: 'backdrops', operationId: 'legacy-unregistered-stage',
      phase: 'completed', stageDatabaseNames: []
      // Deliberately no stageOwnership: legacy stages require typed-name confirmation.
    });
    await page.evaluate(raw => localStorage.setItem('douyin_local_backup_center_pending_restore_v1', raw), rawJournal);
    const result = await page.evaluate(name => BackdropPhase0Quarantine.deleteOne(name, name), name);
    assert.equal(result.deleted, true);
    assert.equal(await exists(page, name), false);
    assert.equal(await page.evaluate(() => localStorage.getItem('douyin_local_backup_center_pending_restore_v1')), rawJournal,
      'manual legacy deletion must not rewrite or erase the legacy journal');
  });
});

test('quarantine ownership: malformed ownership list blocks manual deletion of legacy stages', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const name = '__phase0_restore__legacymalformed__00000000-0000-4000-8000-000000000008';
    await seedStage(page, name);
    await page.evaluate(() => localStorage.setItem('douyin_local_backup_center_pending_restore_v1', JSON.stringify({
      version: 1, category: 'backdrops', operationId: 'legacy-malformed-stage',
      phase: 'completed', stageDatabaseNames: [], stageOwnership: { malformed: true }
    })));
    await assert.rejects(page.evaluate(name => BackdropPhase0Quarantine.deleteOne(name, name), name), /恢复操作记录格式异常/);
    assert.equal(await exists(page, name), true);
  });
});


test('quarantine ownership: manual deletion cannot remove an unregistered legacy stage referenced by a pending journal', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const name = '__phase0_restore__legacyreferenced__00000000-0000-4000-8000-000000000007';
    await seedStage(page, name);
    const rawJournal = JSON.stringify({
      version: 1, category: 'backdrops', operationId: 'legacy-referenced-stage',
      phase: 'completed', stageDatabaseNames: [name]
      // Legacy journal has no stageOwnership, but the explicit name reference still blocks deletion.
    });
    await page.evaluate(raw => localStorage.setItem('douyin_local_backup_center_pending_restore_v1', raw), rawJournal);
    await assert.rejects(page.evaluate(name => BackdropPhase0Quarantine.deleteOne(name, name), name), /仍被恢复操作记录引用/);
    assert.equal(await exists(page, name), true);
    assert.equal(await page.evaluate(() => localStorage.getItem('douyin_local_backup_center_pending_restore_v1')), rawJournal);
  });
});





test('quarantine ownership: resumes cleanup when database deletion succeeded but registry removal was interrupted', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const name = '__phase0_restore__resume__00000000-0000-4000-8000-000000000010';
    await seedStage(page, name);
    const proof = await register(page, name);
    await page.evaluate(async name => {
      await new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = resolve; request.onerror = () => reject(request.error);
      });
    }, name);
    assert.equal(await exists(page, name), false);
    assert.ok(await page.evaluate(name => BackdropPhase0Quarantine.readOwnershipRecord(name), name));
    const result = await page.evaluate(({ name, proof }) =>
      BackdropPhase0Quarantine.deleteOwnedBatch([{ name, proof }]), { name, proof });
    assert.equal(result[0].alreadyAbsent, true);
    assert.equal(await page.evaluate(name => BackdropPhase0Quarantine.readOwnershipRecord(name), name), null);
  });
});

test('quarantine ownership: absent database and absent registry entry are idempotently complete', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const name = '__phase0_restore__absent__00000000-0000-4000-8000-000000000011';
    await seedStage(page, name);
    const proof = await register(page, name);
    await page.evaluate(async name => {
      await new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = resolve; request.onerror = () => reject(request.error);
      });
    }, name);
    await page.evaluate(async () => {
      await new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase('__phase0_restore_ownership_registry_v1');
        request.onsuccess = resolve; request.onerror = () => reject(request.error);
      });
    });
    const result = await page.evaluate(({ name, proof }) =>
      BackdropPhase0Quarantine.deleteOwnedBatch([{ name, proof }]), { name, proof });
    assert.equal(result[0].alreadyAbsent, true);
    assert.equal(await exists(page, name), false);
  });
});


test('quarantine ownership: batch preflight stops before deleting any stage when a later registry record is missing', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const names = [
      '__phase0_restore__batchmissing__00000000-0000-4000-8000-000000000012',
      '__phase0_restore__batchmissing__00000000-0000-4000-8000-000000000013'
    ];
    for (const name of names) await seedStage(page, name);
    const proofs = [];
    for (const name of names) proofs.push(await register(page, name));
    await page.evaluate(async name => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('__phase0_restore_ownership_registry_v1', 1);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('owners', 'readwrite');
        tx.objectStore('owners').delete(name);
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
      });
      db.close();
    }, names[1]);
    await assert.rejects(page.evaluate(({ names, proofs }) =>
      BackdropPhase0Quarantine.deleteOwnedBatch(names.map((name, index) => ({ name, proof: proofs[index] }))),
    { names, proofs }), /整批清理已停止/);
    assert.equal(await exists(page, names[0]), true, 'first valid stage must remain because preflight is whole-batch');
    assert.equal(await exists(page, names[1]), true, 'stage without registry proof must remain');
  });
});


test('quarantine ownership: manual legacy delete cannot bypass an existing ownership registration', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const name = '__phase0_restore__manualowned__00000000-0000-4000-8000-000000000014';
    await seedStage(page, name);
    const proof = await register(page, name);
    await page.evaluate(({ name, proof }) => {
      localStorage.setItem('douyin_local_backup_center_pending_restore_v1', JSON.stringify({
        version: 1, category: 'backdrops', operationId: proof.operationId, phase: 'applying',
        stageDatabaseNames: [], stageOwnership: [proof]
      }));
    }, { name, proof });
    await assert.rejects(page.evaluate(name =>
      BackdropPhase0Quarantine.deleteOne(name, name), name), /仍被恢复操作记录引用/);
    await page.evaluate(({ name, proof }) => {
      localStorage.setItem('douyin_local_backup_center_pending_restore_v1', JSON.stringify({
        version: 1, category: 'backdrops', operationId: proof.operationId, phase: 'applying',
        stageDatabaseNames: [name], stageOwnership: [proof]
      }));
    }, { name, proof });
    await assert.rejects(page.evaluate(name =>
      BackdropPhase0Quarantine.deleteOne(name, name), name), /仍被恢复操作记录引用/);
    assert.equal(await exists(page, name), true);
    const record = await page.evaluate(name => BackdropPhase0Quarantine.readOwnershipRecord(name), name);
    assert.equal(record.ownerToken, proof.ownerToken);
    await page.evaluate(() => localStorage.removeItem('douyin_local_backup_center_pending_restore_v1'));
    const result = await page.evaluate(name =>
      BackdropPhase0Quarantine.deleteOne(name, name), name);
    assert.equal(result.deleted, true, 'registered orphan without a pending journal is removable only through its ownership proof');
    assert.equal(await exists(page, name), false);
    assert.equal(await page.evaluate(name => BackdropPhase0Quarantine.readOwnershipRecord(name), name), null);
  });
});


test('quarantine ownership: registered orphan cannot be manually deleted when an unrelated journal has no valid ownership proof list', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const name = '__phase0_restore__malformedjournal__00000000-0000-4000-8000-000000000015';
    await seedStage(page, name);
    await register(page, name);
    await page.evaluate(() => {
      localStorage.setItem('douyin_local_backup_center_pending_restore_v1', JSON.stringify({
        version: 1, category: 'backdrops', operationId: '00000000-0000-4000-8000-000000000017',
        phase: 'completed', stageDatabaseNames: []
        // Deliberately omit stageOwnership. The readable name list alone cannot
        // prove that this registered DB is unrelated.
      }));
    });
    await assert.rejects(page.evaluate(name =>
      BackdropPhase0Quarantine.deleteOne(name, name), name), /所有权清单缺失或损坏/);
    assert.equal(await exists(page, name), true, 'malformed unrelated journal must not authorize manual deletion');
  });
});


test('quarantine ownership: unsupported journal version blocks registered-stage manual cleanup', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const name = '__phase0_restore__journalversion__00000000-0000-4000-8000-000000000016';
    await seedStage(page, name);
    const proof = await register(page, name);
    await page.evaluate(({ name, proof }) => {
      localStorage.setItem('douyin_local_backup_center_pending_restore_v1', JSON.stringify({
        version: 2, category: 'backdrops', operationId: proof.operationId, phase: 'applying',
        stageDatabaseNames: [], stageOwnership: []
      }));
    }, { name, proof });
    await assert.rejects(page.evaluate(name =>
      BackdropPhase0Quarantine.deleteOne(name, name), name), /恢复操作记录格式异常/);
    assert.equal(await exists(page, name), true);
  });
});


test('quarantine ownership: exact existence probe reports missing without creating a database and propagates open failures', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const missingName = '__phase0_restore__missing__00000000-0000-4000-8000-000000000099';
    const missing = await page.evaluate(async name => {
      const before = (await indexedDB.databases()).map(item => item.name);
      const result = await BackdropPhase0Quarantine.existsExact(name);
      const after = (await indexedDB.databases()).map(item => item.name);
      return { result, before: before.includes(name), after: after.includes(name) };
    }, missingName);
    assert.equal(missing.result, false, 'an absent exact-name probe must report false');
    assert.equal(missing.before, false);
    assert.equal(missing.after, false, 'probing absence must not leave an empty IndexedDB database');

    const failure = await page.evaluate(async name => {
      const ownDescriptor = Object.getOwnPropertyDescriptor(indexedDB, 'open');
      Object.defineProperty(indexedDB, 'open', {
        configurable: true,
        value() { throw new Error('synthetic indexedDB.open failure'); }
      });
      try {
        let message = '';
        try { await BackdropPhase0Quarantine.existsExact(name); }
        catch (error) { message = error && error.message ? error.message : String(error); }
        return message;
      } finally {
        if (ownDescriptor) Object.defineProperty(indexedDB, 'open', ownDescriptor);
        else delete indexedDB.open;
      }
    }, '__phase0_restore__probeerror__00000000-0000-4000-8000-000000000098');
    assert.match(failure, /synthetic indexedDB\.open failure/, 'probe errors must not be converted into absence');
  });
});


test('quarantine ownership: unavailable Web Crypto blocks registration and deletion while preserving both stages', { timeout: 60000 }, async () => {
  await withPage(async page => {
    const registerName = '__phase0_restore__cryptomissing__00000000-0000-4000-8000-000000000031';
    const deleteName = '__phase0_restore__cryptomissing__00000000-0000-4000-8000-000000000032';
    await seedStage(page, registerName);
    await seedStage(page, deleteName);
    const proof = await register(page, deleteName);

    const result = await page.evaluate(async ({ registerName, deleteName, proof, schema }) => {
      const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
      if (!descriptor || !descriptor.configurable) {
        throw new Error('globalThis.crypto cannot be safely fault-injected');
      }
      let registerError = '';
      let deleteError = '';
      Object.defineProperty(globalThis, 'crypto', { configurable: true, value: undefined });
      try {
        try {
          await BackdropPhase0Quarantine.registerOwnership(registerName, {
            operationId: 'ownership-crypto-unavailable-register',
            sourceName: 'synthetic_source_db',
            schema
          });
        } catch (error) {
          registerError = error && error.message ? error.message : String(error);
        }
        try {
          await BackdropPhase0Quarantine.deleteOwned(deleteName, deleteName, proof);
        } catch (error) {
          deleteError = error && error.message ? error.message : String(error);
        }
      } finally {
        Object.defineProperty(globalThis, 'crypto', descriptor);
      }
      return {
        registerError,
        deleteError,
        registerStageExists: (await indexedDB.databases()).some(item => item.name === registerName),
        deleteStageExists: (await indexedDB.databases()).some(item => item.name === deleteName),
        registerRecord: await BackdropPhase0Quarantine.readOwnershipRecord(registerName),
        deleteRecord: await BackdropPhase0Quarantine.readOwnershipRecord(deleteName)
      };
    }, { registerName, deleteName, proof, schema: SCHEMA });

    assert.match(result.registerError, /缺少安全随机数或SHA-256能力/);
    assert.match(result.deleteError, /缺少安全随机数或SHA-256能力/);
    assert.equal(result.registerStageExists, true, 'missing crypto must not remove the unregistered stage');
    assert.equal(result.deleteStageExists, true, 'missing crypto must not authorize deleting a registered stage');
    assert.equal(result.registerRecord, null, 'missing crypto must not create an ownership record');
    assert.ok(result.deleteRecord, 'missing crypto must preserve the existing ownership record');
  });
});
