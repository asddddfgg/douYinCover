/* Phase-zero quarantine inventory, explicit cleanup, and ownership registry.
 * Ownership records live in a separate metadata database so archive database schemas
 * remain byte-for-byte compatible with the verified archive header.
 */
(() => {
  'use strict';
  const PREFIX = '__phase0_restore__';
  const NAME_PATTERN = /^__phase0_restore__[A-Za-z0-9_-]{1,36}__[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const REGISTRY_DB = '__phase0_restore_ownership_registry_v1';
  const REGISTRY_STORE = 'owners';
  const fail = message => { throw new Error(message); };
  const stable = value => JSON.stringify(value);

  function assertCrypto() {
    if (!globalThis.crypto || typeof crypto.randomUUID !== 'function' ||
        !crypto.subtle || typeof crypto.subtle.digest !== 'function') {
      fail('当前浏览器缺少安全随机数或SHA-256能力，拒绝登记隔离库所有权。');
    }
  }

  function canonicalKeyPath(value, allowNull) {
    // IndexedDB accepts an empty DOMString key path and an empty sequence.
    // Mirror the platform's keyPath domain instead of narrowing valid archive schemas.
    if (allowNull && value === null) return null;
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && value.every(item => typeof item === 'string')) return value.slice();
    fail('隔离库Schema中的键路径无效。');
  }

  function canonicalSchema(input) {
    if (!input || typeof input !== 'object' || !Number.isSafeInteger(input.version) ||
        input.version < 1 || !Array.isArray(input.stores)) {
      fail('隔离库所有权记录中的Schema无效。');
    }
    const storeNames = new Set();
    const stores = input.stores.map(store => {
      if (!store || typeof store.name !== 'string' || !store.name || storeNames.has(store.name) ||
          typeof store.autoIncrement !== 'boolean' || !Array.isArray(store.indexes)) {
        fail('隔离库所有权记录中的对象仓库定义无效。');
      }
      storeNames.add(store.name);
      const indexNames = new Set();
      const indexes = store.indexes.map(index => {
        if (!index || typeof index.name !== 'string' || !index.name || indexNames.has(index.name) ||
            typeof index.unique !== 'boolean' || typeof index.multiEntry !== 'boolean') {
          fail('隔离库所有权记录中的索引定义无效。');
        }
        indexNames.add(index.name);
        return {
          name: index.name,
          keyPath: canonicalKeyPath(index.keyPath, false),
          unique: index.unique,
          multiEntry: index.multiEntry
        };
      }).sort((a, b) => a.name.localeCompare(b.name));
      return {
        name: store.name,
        keyPath: canonicalKeyPath(store.keyPath, true),
        autoIncrement: store.autoIncrement,
        indexes
      };
    }).sort((a, b) => a.name.localeCompare(b.name));
    return { version: input.version, stores };
  }

  async function sha256(value) {
    assertCrypto();
    const bytes = new TextEncoder().encode(stable(value));
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
      byte => byte.toString(16).padStart(2, '0')).join('');
  }

  async function databaseNames() {
    if (!globalThis.indexedDB || typeof indexedDB.databases !== 'function') {
      fail('当前浏览器不支持安全枚举IndexedDB数据库；为避免误删，已停止。');
    }
    return (await indexedDB.databases()).map(item => item && item.name).filter(name => typeof name === 'string');
  }

  function txDone(tx, label) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error(label + '事务失败。'));
      tx.onabort = () => reject(tx.error || new Error(label + '事务中止。'));
    });
  }

  async function openRegistry(create) {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(REGISTRY_DB, 1);
      let invalidUpgrade = false;
      let missingDuringOpen = false;
      request.onupgradeneeded = event => {
        if (event.oldVersion === 0 && create) {
          request.result.createObjectStore(REGISTRY_STORE, { keyPath: 'name' });
        } else {
          missingDuringOpen = event.oldVersion === 0;
          invalidUpgrade = true;
          try { request.transaction.abort(); } catch (_) {}
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        let valid = !invalidUpgrade && db.version === 1 &&
          db.objectStoreNames.length === 1 && db.objectStoreNames.contains(REGISTRY_STORE);
        if (valid) {
          const tx = db.transaction(REGISTRY_STORE, 'readonly');
          const store = tx.objectStore(REGISTRY_STORE);
          valid = store.keyPath === 'name' && store.autoIncrement === false &&
            store.indexNames.length === 0;
        }
        if (!valid) {
          db.close();
          reject(new Error('隔离库所有权登记库结构异常；已停止自动清理。'));
          return;
        }
        db.onversionchange = () => db.close();
        resolve(db);
      };
      request.onerror = () => {
        if (!create && missingDuringOpen) resolve(null);
        else reject(request.error || new Error('无法打开隔离库所有权登记库。'));
      };
      request.onblocked = () => reject(new Error('隔离库所有权登记库被其他页面阻塞。'));
    });
  }

  async function readOwnershipRecord(name) {
    const db = await openRegistry(false);
    if (!db) return null;
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(REGISTRY_STORE, 'readonly');
        const request = tx.objectStore(REGISTRY_STORE).get(name);
        let value = null;
        request.onsuccess = () => { value = request.result || null; };
        request.onerror = () => reject(request.error || new Error('读取隔离库所有权记录失败。'));
        tx.oncomplete = () => resolve(value);
        tx.onerror = () => reject(tx.error || new Error('读取隔离库所有权记录事务失败。'));
        tx.onabort = () => reject(tx.error || new Error('读取隔离库所有权记录事务中止。'));
      });
    } finally { db.close(); }
  }

  async function listOwnershipRecords() {
    const db = await openRegistry(false);
    if (!db) return [];
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(REGISTRY_STORE, 'readonly');
        const request = tx.objectStore(REGISTRY_STORE).getAll();
        let records = [];
        request.onsuccess = () => { records = request.result || []; };
        request.onerror = () => reject(request.error || new Error('枚举隔离库所有权记录失败。'));
        tx.oncomplete = () => resolve(records);
        tx.onerror = () => reject(tx.error || new Error('枚举隔离库所有权记录事务失败。'));
        tx.onabort = () => reject(tx.error || new Error('枚举隔离库所有权记录事务中止。'));
      });
    } finally { db.close(); }
  }

  async function removeOwnershipRecord(name, ownerToken) {
    const db = await openRegistry(false);
    if (!db) return false;
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(REGISTRY_STORE, 'readwrite');
        const store = tx.objectStore(REGISTRY_STORE);
        const request = store.get(name);
        request.onsuccess = () => {
          const record = request.result;
          if (!record) return;
          if (record.ownerToken !== ownerToken) {
            try { tx.abort(); } catch (_) {}
            reject(new Error('隔离库所有权记录在清理期间发生变化；拒绝删除登记。'));
            return;
          }
          store.delete(name);
        };
        request.onerror = () => reject(request.error || new Error('核对隔离库所有权记录失败。'));
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('删除隔离库所有权记录失败。'));
        tx.onabort = () => reject(tx.error || new Error('删除隔离库所有权记录事务中止。'));
      });
      return true;
    } finally { db.close(); }
  }

  async function openExistingDatabase(name) {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(name);
      let missing = false;
      request.onupgradeneeded = event => {
        if (event.oldVersion === 0) {
          missing = true;
          try { request.transaction.abort(); } catch (_) {}
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        if (missing) { db.close(); resolve(null); return; }
        db.onversionchange = () => db.close();
        resolve(db);
      };
      request.onerror = () => {
        if (missing) resolve(null);
        else reject(request.error || new Error('无法只读打开隔离数据库：' + name));
      };
      request.onblocked = () => reject(new Error('隔离数据库被其他页面阻塞：' + name));
    });
  }

  // Exact-name existence probe independent of indexedDB.databases(). A
  // partial namespace enumeration must never make a live stage look absent.
  async function existsExact(name) {
    if (typeof name !== 'string' || !NAME_PATTERN.test(name)) {
      fail('数据库名称不属于受控隔离库命名空间，无法核对存在性。');
    }
    const db = await openExistingDatabase(name);
    if (!db) return false;
    db.close();
    return true;
  }

  async function actualSchema(name) {
    const db = await openExistingDatabase(name);
    if (!db) return null;
    try {
      const stores = [];
      for (const storeName of Array.from(db.objectStoreNames).sort()) {
        const tx = db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        const indexes = Array.from(store.indexNames).sort().map(indexName => {
          const index = store.index(indexName);
          return {
            name: index.name,
            keyPath: index.keyPath,
            unique: index.unique,
            multiEntry: index.multiEntry
          };
        });
        stores.push({
          name: store.name,
          keyPath: store.keyPath,
          autoIncrement: store.autoIncrement,
          indexes
        });
        await txDone(tx, '读取隔离数据库Schema');
      }
      return canonicalSchema({ version: db.version, stores });
    } finally { db.close(); }
  }

  function validateProof(name, confirmation, proof) {
    if (typeof name !== 'string' || !NAME_PATTERN.test(name)) fail('数据库名称不属于受控隔离库命名空间，拒绝删除。');
    if (confirmation !== name) fail('确认名称不匹配，未删除任何数据库。');
    if (!proof || typeof proof !== 'object' ||
        typeof proof.operationId !== 'string' || !proof.operationId ||
        typeof proof.ownerToken !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(proof.ownerToken) ||
        typeof proof.schemaSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(proof.schemaSha256)) {
      fail('隔离库所有权凭证缺失或格式无效；拒绝自动删除。');
    }
  }

  async function registerOwnership(name, metadata) {
    if (typeof name !== 'string' || !NAME_PATTERN.test(name)) fail('仅允许为受控隔离库登记所有权。');
    if (!metadata || typeof metadata.operationId !== 'string' || !metadata.operationId ||
        metadata.operationId.length > 128 || typeof metadata.sourceName !== 'string' ||
        !metadata.sourceName || metadata.sourceName.length > 128) {
      fail('隔离库所有权登记参数无效。');
    }
    const schema = canonicalSchema(metadata.schema);
    const schemaSha256 = await sha256(schema);
    const actual = await actualSchema(name);
    if (!actual || stable(actual) !== stable(schema)) {
      fail('隔离数据库Schema与归档定义不一致，拒绝登记所有权。');
    }
    const ownerToken = crypto.randomUUID();
    const record = {
      version: 1, name, operationId: metadata.operationId, sourceName: metadata.sourceName,
      ownerToken, schema, schemaSha256, createdAt: new Date().toISOString()
    };
    const db = await openRegistry(true);
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(REGISTRY_STORE, 'readwrite');
        tx.objectStore(REGISTRY_STORE).add(record);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('隔离库所有权登记失败；暂存库保留。'));
        tx.onabort = () => reject(tx.error || new Error('隔离库所有权登记事务中止；暂存库保留。'));
      });
    } finally { db.close(); }
    return Object.freeze({ name, operationId: record.operationId, ownerToken, schemaSha256 });
  }

  async function setStageFingerprint(name, proof, metadata) {
    validateProof(name, name, proof);
    if (!metadata || typeof metadata.operationId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(metadata.operationId) ||
        typeof metadata.sourceName !== 'string' || !metadata.sourceName ||
        typeof metadata.storeName !== 'string' || !metadata.storeName ||
        typeof metadata.fingerprint !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(metadata.fingerprint)) {
      fail('隔离库内容指纹登记参数无效；拒绝写入。');
    }
    const record = await readOwnershipRecord(name);
    if (!record || record.version !== 1 || record.name !== name ||
        record.operationId !== proof.operationId || record.ownerToken !== proof.ownerToken ||
        record.schemaSha256 !== proof.schemaSha256 || record.sourceName !== metadata.sourceName) {
      fail('隔离库内容指纹与所有权登记不匹配；拒绝写入。');
    }
    const schema = canonicalSchema(record.schema);
    if (await sha256(schema) !== record.schemaSha256) {
      fail('隔离库登记Schema摘要损坏；拒绝写入内容指纹。');
    }
    const marker = {
      version: 1,
      databaseName: name,
      sourceName: metadata.sourceName,
      storeName: metadata.storeName,
      operationId: metadata.operationId,
      sha256: metadata.fingerprint
    };
    if (record.stageFingerprint && stable(record.stageFingerprint) !== stable(marker)) {
      fail('隔离库已有内容指纹与本次恢复不一致；拒绝覆盖。');
    }

    const db = await openRegistry(false);
    if (!db) fail('隔离库所有权登记库不存在；拒绝写入内容指纹。');
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(REGISTRY_STORE, 'readwrite');
        const store = tx.objectStore(REGISTRY_STORE);
        const request = store.get(name);
        let failure = null;
        request.onsuccess = () => {
          const current = request.result;
          if (!current || current.version !== record.version || current.name !== record.name ||
              current.operationId !== record.operationId || current.sourceName !== record.sourceName ||
              current.ownerToken !== record.ownerToken || current.schemaSha256 !== record.schemaSha256 ||
              stable(current.schema) !== stable(record.schema) ||
              stable(current.stageFingerprint) !== stable(record.stageFingerprint)) {
            failure = new Error('隔离库所有权登记在内容指纹写入期间发生变化；拒绝覆盖。');
            try { tx.abort(); } catch (_) {}
            return;
          }
          store.put({ ...current, stageFingerprint: marker });
        };
        request.onerror = () => {
          failure = request.error || new Error('读取隔离库所有权登记失败；内容指纹未写入。');
          try { tx.abort(); } catch (_) {}
        };
        tx.oncomplete = resolve;
        tx.onerror = () => reject(failure || tx.error || new Error('隔离库内容指纹登记事务失败。'));
        tx.onabort = () => reject(failure || tx.error || new Error('隔离库内容指纹登记事务中止。'));
      });
    } finally { db.close(); }

    const readBack = await readOwnershipRecord(name);
    if (!readBack || stable(readBack.stageFingerprint) !== stable(marker)) {
      fail('隔离库内容指纹写入后读回不一致；拒绝继续。');
    }
    return readBack;
  }

  async function deleteOwned(name, confirmation, proof) {
    validateProof(name, confirmation, proof);
    const record = await readOwnershipRecord(name);
    const enumeratedNames = await databaseNames();
    // Enumeration is an additional consistency signal, never the sole proof of
    // absence: opening by exact name detects databases omitted by a partial listing.
    const actual = await actualSchema(name);
    const exists = !!actual;
    if (exists && !enumeratedNames.includes(name)) {
      fail('隔离数据库枚举结果与实际打开结果不一致；为保护现场，拒绝删除。');
    }
    if (!record) {
      if (!exists) return Object.freeze({ deleted: false, alreadyAbsent: true, name });
      fail('隔离数据库缺少所有权登记记录；为保护现场，拒绝自动删除。');
    }
    if (record.version !== 1 || record.name !== name ||
        record.operationId !== proof.operationId ||
        record.ownerToken !== proof.ownerToken ||
        record.schemaSha256 !== proof.schemaSha256 ||
        !/^[0-9a-f]{64}$/.test(record.schemaSha256)) {
      fail('隔离数据库所有权凭证与登记记录不匹配；拒绝自动删除。');
    }
    const schema = canonicalSchema(record.schema);
    if (await sha256(schema) !== record.schemaSha256) fail('隔离数据库登记Schema摘要损坏；拒绝自动删除。');
    if (exists && stable(actual) !== stable(schema)) {
      fail('隔离数据库实际Schema与所有权登记不一致；拒绝自动删除。');
    }
    if (exists) {
      await new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name);
        request.onblocked = () => reject(new Error('隔离数据库删除被其他页面阻塞；所有权记录保留。'));
        request.onsuccess = resolve;
        request.onerror = () => reject(request.error || new Error('删除已登记隔离数据库失败。'));
      });
      const after = await actualSchema(name);
      const afterNames = await databaseNames();
      if (after || afterNames.includes(name)) fail('隔离数据库删除后仍能发现；所有权记录保留。');
    }
    await removeOwnershipRecord(name, proof.ownerToken);
    return Object.freeze({ deleted: exists, alreadyAbsent: !exists, name });
  }

  async function deleteOwnedBatch(items) {
    if (!Array.isArray(items)) fail('隔离库批量所有权清理清单无效；未删除任何数据库。');
    const seen = new Set();
    const enumeratedNames = await databaseNames();
    // Complete preflight for the entire set before the first destructive call.
    // If exact-name opening finds a database omitted by enumeration, stop: a
    // partial listing must never be interpreted as proof of absence.
    for (const item of items) {
      if (!item || typeof item.name !== 'string' || seen.has(item.name)) {
        fail('隔离库批量所有权清理清单包含无效或重复名称；未删除任何数据库。');
      }
      seen.add(item.name);
      validateProof(item.name, item.name, item.proof);
      const record = await readOwnershipRecord(item.name);
      const actual = await actualSchema(item.name);
      const exists = !!actual;
      if (exists && !enumeratedNames.includes(item.name)) {
        fail('隔离数据库枚举结果与实际打开结果不一致；整批清理已停止。');
      }
      if (!record) {
        if (exists) fail('隔离数据库缺少所有权登记记录；为保护现场，整批清理已停止。');
        continue;
      }
      if (record.version !== 1 || record.name !== item.name ||
          record.operationId !== item.proof.operationId ||
          record.ownerToken !== item.proof.ownerToken ||
          record.schemaSha256 !== item.proof.schemaSha256 ||
          !/^[0-9a-f]{64}$/.test(record.schemaSha256)) {
        fail('隔离数据库所有权凭证与登记记录不匹配；整批清理已停止。');
      }
      const schema = canonicalSchema(record.schema);
      if (await sha256(schema) !== record.schemaSha256) {
        fail('隔离数据库登记Schema摘要损坏；整批清理已停止。');
      }
      if (exists && stable(actual) !== stable(schema)) {
        fail('隔离数据库实际Schema与所有权登记不一致；整批清理已停止。');
      }
    }
    const results = [];
    const failures = [];
    // The complete set has passed preflight. Attempt every authorized deletion
    // even if one database is blocked, so a later retry only needs the residues.
    for (const item of items) {
      try {
        results.push(await deleteOwned(item.name, item.name, item.proof));
      } catch (error) {
        failures.push({ name: item.name, message: error && error.message ? error.message : String(error) });
      }
    }
    if (failures.length) {
      const error = new Error('隔离库批量清理部分未完成；其余已预检项目已继续处理：' +
        failures.map(item => item.name + '：' + item.message).join('；'));
      error.cleanupFailures = failures;
      throw error;
    }
    return Object.freeze(results);
  }

  async function list() {
    const databases = await indexedDB.databases();
    return databases.filter(item => item && typeof item.name === 'string' &&
      item.name.startsWith(PREFIX) && NAME_PATTERN.test(item.name)).map(item => item.name).sort();
  }

  async function deleteOne(name, confirmation) {
    if (typeof name !== 'string' || !NAME_PATTERN.test(name)) fail('数据库名称不属于受控隔离库命名空间，拒绝删除。');
    if (confirmation !== name) fail('确认名称不匹配，未删除任何数据库。');
    const locks = globalThis.navigator && globalThis.navigator.locks;
    if (!locks || typeof locks.request !== 'function') {
      fail('当前浏览器不支持安全的隔离库人工清理互斥锁；已停止删除。');
    }
    return locks.request('local-backup-center-restore-v1', {
      mode: 'exclusive', ifAvailable: true
    }, async lock => {
      if (!lock) fail('另一个窗口正在执行备份恢复或清理；请等待完成后重试。');
      let pendingJournal = null;
      try {
        const storage = globalThis.localStorage;
        if (!storage || typeof storage.getItem !== 'function') {
          fail('当前浏览器无法读取恢复操作记录；为保护数据，已停止人工删除隔离库。');
        }
        const raw = storage.getItem('douyin_local_backup_center_pending_restore_v1');
        if (raw !== null) {
          pendingJournal = JSON.parse(raw);
          if (!pendingJournal || typeof pendingJournal !== 'object' ||
              !Array.isArray(pendingJournal.stageDatabaseNames) ||
              !pendingJournal.stageDatabaseNames.every(stageName =>
                typeof stageName === 'string' && NAME_PATTERN.test(stageName)) ||
              new Set(pendingJournal.stageDatabaseNames).size !== pendingJournal.stageDatabaseNames.length ||
              pendingJournal.version !== 1 ||
              !['effects', 'backdrops', 'style_packs'].includes(pendingJournal.category) ||
              typeof pendingJournal.operationId !== 'string' || !pendingJournal.operationId ||
              !['applying', 'rollback-required', 'completed', 'rolled-back'].includes(pendingJournal.phase) ||
              (pendingJournal.stageOwnership !== undefined &&
                (!Array.isArray(pendingJournal.stageOwnership) ||
                  pendingJournal.stageOwnership.some(proof => !proof || typeof proof !== 'object' ||
                    Array.isArray(proof) || typeof proof.name !== 'string' || !proof.name)))) {
            fail('恢复操作记录格式异常，无法确认隔离库是否仍被引用；已停止人工删除。');
          }
        }
      } catch (error) {
        if (error && /恢复操作记录/.test(error.message || '')) throw error;
        fail('无法核对当前恢复操作记录；为保护数据，已停止人工删除隔离库。');
      }
      const record = await readOwnershipRecord(name);
      if (pendingJournal && (
          pendingJournal.stageDatabaseNames.includes(name) ||
          (Array.isArray(pendingJournal.stageOwnership) &&
            pendingJournal.stageOwnership.some(proof => proof && proof.name === name)))) {
        fail('该隔离数据库仍被恢复操作记录引用；必须由对应恢复操作凭证完成清理，不能人工绕过。');
      }
      if (record && pendingJournal) {
        const names = pendingJournal.stageDatabaseNames;
        const proofs = pendingJournal.stageOwnership;
        if (pendingJournal.category === 'backdrops' || pendingJournal.category === 'style_packs') {
          // A registered orphan may be manually removed only when the existing
          // non-effects journal itself proves that it does not reference this DB.
          // Missing/malformed proof lists cannot establish non-ownership.
          if (typeof pendingJournal.operationId !== 'string' ||
              !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(pendingJournal.operationId) ||
              !Array.isArray(proofs) || proofs.length !== names.length ||
              proofs.some((proof, index) => !proof || typeof proof !== 'object' || Array.isArray(proof) ||
                Object.keys(proof).sort().join(',') !== 'name,operationId,ownerToken,schemaSha256' ||
                proof.name !== names[index] || proof.operationId !== pendingJournal.operationId ||
                typeof proof.ownerToken !== 'string' ||
                !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(proof.ownerToken) ||
                typeof proof.schemaSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(proof.schemaSha256))) {
            fail('恢复操作记录的所有权清单缺失或损坏；无法证明该隔离库未被引用，已停止人工删除。');
          }
        } else if (pendingJournal.category === 'effects') {
          if (!Array.isArray(proofs) || proofs.length !== names.length ||
              proofs.some((proof, index) => !proof || typeof proof !== 'object' ||
                proof.name !== names[index] ||
                !['douyin_effects_db', '__local_backup_center_settings__'].includes(proof.sourceName) ||
                proof.storeName !== (proof.sourceName === 'douyin_effects_db' ? 'effects' : 'settings') ||
                typeof proof.fingerprint !== 'string' ||
                !/^sha256:[0-9a-f]{64}$/.test(proof.fingerprint))) {
            fail('特效恢复操作记录的隔离库清单异常；已停止人工删除。');
          }
        }
      }
      if (record) {
        // A registered orphan not referenced by the pending journal can only
        // be manually removed through its exact registry proof and live Schema.
        return deleteOwned(name, confirmation, {
          operationId: record.operationId,
          ownerToken: record.ownerToken,
          schemaSha256: record.schemaSha256
        });
      }
      if (!(await list()).includes(name)) {
        fail('隔离数据库已不存在或不再符合安全识别规则，未执行删除。');
      }
      // Legacy stages without registry entries remain eligible for explicit,
      // typed-name manual deletion. Never erase a registry record here.
      await new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name);
        request.onblocked = () => {
          const status = typeof document !== 'undefined' && document.getElementById('backdrop-phase0-quarantine-status');
          if (status) status.textContent = '删除请求正在等待其他标签页关闭该隔离数据库连接；尚未确认删除完成。请勿重复点击。';
        };
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error || new Error('删除隔离数据库失败。'));
      });
      return Object.freeze({ deleted: true, name });
    });
  }

  globalThis.BackdropPhase0Quarantine = Object.freeze({
    list, deleteOne, registerOwnership, readOwnershipRecord, listOwnershipRecords, setStageFingerprint, deleteOwned, deleteOwnedBatch,
    existsExact,
    isManagedName: name => typeof name === 'string' && NAME_PATTERN.test(name)
  });

  function initUI() {
    if (!document.body || document.getElementById('backdrop-phase0-quarantine-launcher')) return;
    const make = (tag, attrs, value) => {
      const node = document.createElement(tag);
      for (const [key, item] of Object.entries(attrs || {})) {
        if (key === 'style') node.style.cssText = item;
        else node.setAttribute(key, String(item));
      }
      if (value !== undefined) node.textContent = value;
      return node;
    };
    const launcher = make('button', { id: 'backdrop-phase0-quarantine-launcher', type: 'button', style: 'position:fixed;right:16px;bottom:62px;z-index:2147482999;padding:9px 13px;border:1px solid #64748b;border-radius:7px;background:#fff;color:#172033;cursor:pointer;box-shadow:0 3px 12px #0003;' }, '隔离数据库管理');
    const panel = make('section', { role: 'dialog', 'aria-modal': 'true', 'aria-label': '隔离数据库管理', style: 'display:none;position:fixed;z-index:2147483001;inset:5%;background:#fff;color:#172033;border:1px solid #94a3b8;border-radius:12px;box-shadow:0 18px 60px #0006;padding:18px;overflow:auto;font:14px/1.5 system-ui,sans-serif;' });
    const heading = make('h2', { style: 'margin:0 0 8px;font-size:20px;' }, '阶段0隔离数据库管理');
    const warning = make('p', { style: 'padding:10px;background:#fff7ed;border:1px solid #fdba74;border-radius:8px;white-space:pre-wrap;' }, '这里只列出本工具专用命名空间中的隔离数据库；不读取记录内容，也不触碰原项目数据库。\n自动恢复清理要求同时匹配所有权登记和恢复操作记录。列表无法单凭名称判断数据库是完整恢复还是失败后留下的不完整现场。手动删除不可撤销；删除前请核对恢复结果。每次只允许逐个删除，并须输入完整数据库名称确认。');
    const status = make('p', { id: 'backdrop-phase0-quarantine-status', role: 'status', style: 'white-space:pre-wrap;overflow-wrap:anywhere;' }, '尚未读取隔离数据库清单。');
    const listBox = make('div', { style: 'display:grid;gap:10px;' });
    const actions = make('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin:14px 0;' });
    const refresh = make('button', { type: 'button' }, '刷新隔离库清单');
    const close = make('button', { type: 'button' }, '关闭');
    actions.append(refresh, close); panel.append(heading, warning, actions, status, listBox); document.body.append(launcher, panel);
    async function refreshList() {
      refresh.disabled = true; listBox.replaceChildren(); status.textContent = '正在枚举隔离数据库名称；不会读取任何记录。';
      try {
        const names = await list();
        if (!names.length) { status.textContent = '未发现符合严格命名规则的隔离数据库。'; return; }
        status.textContent = '发现 ' + names.length + ' 个隔离数据库。自动清理凭证与手动删除权限相互独立；请逐个核对后再决定是否清理。';
        for (const name of names) {
          const row = make('div', { style: 'border:1px solid #cbd5e1;border-radius:8px;padding:10px;display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap;' });
          const label = make('code', { style: 'overflow-wrap:anywhere;flex:1;min-width:240px;' }, name);
          const remove = make('button', { type: 'button' }, '删除此隔离库');
          remove.addEventListener('click', async () => {
            const typed = window.prompt('删除不可撤销。请完整输入要删除的隔离数据库名称：', name);
            if (typed === null) return;
            if (typed !== name) { status.textContent = '输入名称不匹配，未删除任何数据库。'; return; }
            if (!window.confirm('最后确认：永久删除这个隔离数据库？\n' + name + '\n原项目数据库不会被删除。')) return;
            remove.disabled = true; status.textContent = '正在删除指定隔离数据库；请勿关闭页面。';
            try { await deleteOne(name, typed); status.textContent = '已确认删除隔离数据库：' + name; await refreshList(); }
            catch (error) { status.textContent = '删除未完成：' + (error && error.message ? error.message : String(error)); remove.disabled = false; }
          });
          row.append(label, remove); listBox.append(row);
        }
      } catch (error) { status.textContent = '无法安全读取隔离数据库清单：' + (error && error.message ? error.message : String(error)); }
      finally { refresh.disabled = false; }
    }
    launcher.addEventListener('click', () => { panel.style.display = 'block'; refreshList(); });
    refresh.addEventListener('click', refreshList); close.addEventListener('click', () => { panel.style.display = 'none'; });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initUI, { once: true }); else initUI();
})();
