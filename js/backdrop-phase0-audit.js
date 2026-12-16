/* Phase 0: read-only local storage inventory and lossless backup.
 * Loaded only by the original index.html so it shares the editor's file:// storage origin.
 * It never creates, upgrades, writes, deletes, or clears any source database.
 */
(() => {
  'use strict';

  const BACKUP_FORMAT = 'douyin-backdrop-phase0-backup';
  const BACKUP_VERSION = 1;
  // Temporary fail-closed ceiling until backup is converted to streamed, multi-part files.
  const MAX_BINARY_PAYLOAD_BYTES = 48 * 1024 * 1024;
  const LOCAL_STORAGE_ALLOWLIST = [
    'douyin_backdrop_asset_map',
    'douyin_bgimage_asset_map',
    'douyin_autosave_project_id'
  ];
  const state = { databases: [], inventory: null, busy: false };

  const el = (tag, attrs = {}, text = '') => {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (key === 'style') node.style.cssText = value;
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, String(value));
    }
    if (text) node.textContent = text;
    return node;
  };

  const button = (label, action, primary = false) =>
    el('button', { type: 'button', style: 'padding:9px 13px;border:1px solid #64748b;border-radius:7px;background:' +
      (primary ? '#1d4ed8;color:white' : '#fff;color:#172033') + ';cursor:pointer;font-size:13px;' }, label);

  const panel = el('section', { role: 'dialog', 'aria-modal': 'true', 'aria-label': '底衬阶段0安全盘点与备份',
    style: 'display:none;position:fixed;z-index:2147483000;inset:0;background:#fff;color:#172033;border:1px solid #94a3b8;border-radius:12px;box-shadow:0 18px 60px #0006;padding:18px;overflow:auto;font:14px/1.5 system-ui,sans-serif;' });
  const heading = el('h2', { style: 'margin:0 0 8px;font-size:20px;' }, '底衬安全盘点与备份（阶段0）');
  const warning = el('p', { style: 'padding:10px;background:#fff7ed;border:1px solid #fdba74;border-radius:8px;' },
    '只读取当前设计器原有本地存储。不会创建、升级、修改或删除原数据库。备份文件包含项目与素材数据，请妥善保存在本机，不要上传或公开分享。');
  const status = el('p', { role: 'status', style: 'white-space:pre-wrap;overflow-wrap:anywhere;' }, '尚未盘点。');
  const report = el('div', { style: 'overflow:auto;max-height:45vh;' });
  const actions = el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin:14px 0;' });
  const scanButton = button('只读盘点', scan, true);
  const backupButton = button('生成分块备份文件', beginBackup, true);
  const verifyButton = button('验证归档文件', () => chooseArchive('verify'));
  const restoreButton = button('隔离恢复演练', () => chooseArchive('restore'), true);
  const closeButton = button('关闭', () => { panel.style.display = 'none'; });
  actions.append(scanButton, backupButton, verifyButton, restoreButton, closeButton);
  panel.append(heading, warning, actions, status, report);
  document.addEventListener('DOMContentLoaded', () => {
    const launcher = button('底衬安全备份', () => { panel.style.display = 'block'; });
    launcher.style.cssText += 'position:fixed;right:16px;bottom:16px;z-index:2147482999;box-shadow:0 3px 12px #0003;';
    document.body.append(launcher, panel);
  });

  function setBusy(value) {
    state.busy = value;
    scanButton.disabled = value;
    backupButton.disabled = value;
    verifyButton.disabled = value;
    restoreButton.disabled = value;
    scanButton.style.opacity = backupButton.style.opacity = verifyButton.style.opacity = restoreButton.style.opacity = value ? '.55' : '1';
  }

  let frozenBackground = [];
  function freezeBackground(active) {
    if (active) {
      if (frozenBackground.length) return;
      frozenBackground = Array.from(document.body.children)
        .filter(node => node !== panel)
        .map(node => ({ node, inert: node.inert }));
      for (const item of frozenBackground) item.node.inert = true;
      return;
    }
    for (const item of frozenBackground) item.node.inert = item.inert;
    frozenBackground = [];
  }

  function beginBackup() {
    if (state.busy) return;
    if (!window.isSecureContext || typeof window.showSaveFilePicker !== 'function') {
      status.textContent = '当前浏览器/页面不支持可靠的流式文件保存，已停止。请使用最新版Chrome或Edge直接打开原始file://项目；不会退回整包Blob下载。';
      return;
    }
    if (!window.confirm('开始前请确认：已保存当前作品、关闭其他设计器标签页/窗口，并停止其他可能修改本地数据的操作。备份会包含全部可枚举IndexedDB数据库，以及三个白名单localStorage值。文件只保存在你选择的本机位置，不会上传。此备份是操作性冻结下的分批备份，不是跨库原子快照。继续？')) return;
    let picker;
    try {
      // Must be invoked synchronously in this click handler before any await.
      picker = window.showSaveFilePicker({
        suggestedName: 'douYinCover-phase0-backup.dycbak',
        types: [{ description: 'DouYinCover本地安全归档', accept: { 'application/octet-stream': ['.dycbak'] } }]
      });
    } catch (error) {
      status.textContent = '无法打开保存文件选择器：' + (error && error.message ? error.message : String(error));
      return;
    }
    setBusy(true);
    freezeBackground(true);
    status.tabIndex = -1;
    status.focus();
    closeButton.disabled = true;
    status.textContent = '等待选择保存位置……';
    Promise.resolve(picker).then(async handle => {
      let writable = null;
      try {
        writable = await handle.createWritable();
        status.textContent = '正在分批读取并写入归档；请勿关闭页面。';
        const result = await globalThis.BackdropPhase0ArchiveExporter.exportTo(writable, {
          onProgress(progress) {
            status.textContent = '正在备份 ' + progress.databaseName + ' / ' + progress.storeName +
              '：' + progress.storeRecords + '/' + progress.expected + ' 条；累计 ' +
              progress.totalRecords + ' 条，' + progress.totalChunks + ' 个数据块。';
          }
        });
        status.textContent = '备份完成并已关闭文件：数据库 ' + result.databaseCount +
          ' 个，对象仓库 ' + result.storeCount + ' 个，记录 ' + result.totalRecords +
          ' 条，数据块 ' + result.chunkCount + ' 个。白名单localStorage：' +
          (result.localStorageKeys.join('、') || '无') +
          '。一致性说明：操作性冻结下的分批备份，非跨库原子快照。';
      } catch (error) {
        status.textContent = '备份失败，未报告成功：' + (error && error.message ? error.message : String(error)) +
          '。源数据库未被写入；若文件已创建，请勿将其当作有效备份。';
      } finally {
        closeButton.disabled = false;
        freezeBackground(false);
        setBusy(false);
        backupButton.focus();
      }
    }).catch(error => {
      status.textContent = error && error.name === 'AbortError'
        ? '已取消保存，未生成备份。'
        : '无法创建备份文件：' + (error && error.message ? error.message : String(error));
      closeButton.disabled = false;
      freezeBackground(false);
      setBusy(false);
      backupButton.focus();
    });
  }

  function chooseArchive(mode) {
    if (state.busy) return;
    const picker = el('input', { type: 'file', accept: '.dycbak,application/octet-stream', style: 'display:none;' });
    document.body.append(picker);
    picker.addEventListener('change', async () => {
      const file = picker.files && picker.files[0];
      picker.remove();
      if (!file) return;
      setBusy(true);
      freezeBackground(true);
      closeButton.disabled = true;
      status.tabIndex = -1;
      status.focus();
      try {
        if (mode === 'verify') {
          status.textContent = '正在流式读取并验证归档；不会将整个文件载入内存。';
          const result = await globalThis.BackdropPhase0ArchiveRestore.verify(file, {
            onProgress(progress) {
              status.textContent = '正在验证 ' + progress.databaseName + ' / ' + progress.storeName +
                '；已解码 ' + progress.records + ' 条记录。';
            }
          });
          status.textContent = '归档完整性验证通过。数据库 ' + result.databaseCount +
            ' 个，对象仓库 ' + result.storeCount + ' 个，记录 ' + result.recordCount +
            ' 条，数据块 ' + result.chunkCount + ' 个。已检查帧顺序、每块SHA-256、链式摘要、首末主键、记录编码及Footer计数。' +
            (result.headerIntegrity === 'legacy-unanchored' ? '警告：这是旧格式版本1，Header没有摘要保护；建议重新生成版本2归档。' : 'Header SHA-256完整性核对通过。') + '未修改任何数据库。';
        } else {
          status.textContent = '正在准备隔离恢复；原数据库和原localStorage不会被覆盖。';
          const result = await globalThis.BackdropPhase0ArchiveRestore.restore(file, {
            confirm(header) {
              return window.confirm('归档Header已通过初步检查。即将创建全新的隔离数据库，不覆盖原数据库、不恢复或修改原localStorage。所有数据会逐块验证后写入，并逐条回读核对。若中途失败，已创建的隔离数据库会保留并标记为不完整，不自动删除。归档包含 ' +
                header.databases.length + ' 个数据库。继续？');
            },
            onProgress(progress) {
              status.textContent = '正在隔离恢复 ' + progress.databaseName + ' / ' + progress.storeName +
                '；已写入并逐条回读核验 ' + progress.records + ' 条记录。';
            }
          });
          status.textContent = '隔离恢复演练通过。原数据库和原localStorage未修改。恢复并逐条回读核验 ' +
            result.recordCount + ' 条记录；隔离数据库 ' + result.databases.length + ' 个。' +
            (result.headerIntegrity === 'legacy-unanchored' ? '\n警告：这是旧格式版本1，Header没有摘要保护。' : '\nHeader SHA-256完整性核对通过。') + '\n' +
            result.databases.map(item => item.sourceName + ' → ' + item.name).join('\n');
        }
      } catch (error) {
        const incomplete = error && Array.isArray(error.restoreDatabases) ? error.restoreDatabases : [];
        status.textContent = (error && error.name === 'AbortError' ? '已取消隔离恢复。' :
          (mode === 'verify' ? '归档验证失败：' : '隔离恢复失败，未报告成功：') +
          (error && error.message ? error.message : String(error))) +
          (incomplete.length ? '\n已创建但不完整的隔离数据库（保留现场，不自动删除）：\n' +
            incomplete.map(item => item.sourceName + ' → ' + item.name).join('\n') : '');
      } finally {
        closeButton.disabled = false;
        freezeBackground(false);
        setBusy(false);
      }
    }, { once: true });
    picker.click();
  }

  function requestResult(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('IndexedDB读取失败'));
    });
  }

  async function openExistingDatabase(name) {
    return new Promise((resolve, reject) => {
      let createdOrUpgraded = false;
      const request = indexedDB.open(name);
      request.onupgradeneeded = event => {
        createdOrUpgraded = true;
        try { event.target.transaction.abort(); } catch (_) {}
      };
      request.onsuccess = () => {
        const db = request.result;
        if (createdOrUpgraded) {
          db.close();
          reject(new Error('数据库在盘点期间发生变化，已拒绝打开：' + name));
          return;
        }
        db.onversionchange = () => db.close();
        resolve(db);
      };
      request.onerror = () => reject(request.error || new Error('无法只读打开数据库：' + name));
      request.onblocked = () => reject(new Error('数据库正被其他页面占用，无法安全盘点：' + name));
    });
  }

  async function inspectDatabase(name) {
    const db = await openExistingDatabase(name);
    try {
      const storeNames = Array.from(db.objectStoreNames);
      if (!storeNames.length) return { name: db.name, version: db.version, stores: [] };
      const tx = db.transaction(storeNames, 'readonly');
      const txDone = new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('读取事务失败'));
        tx.onabort = () => reject(tx.error || new Error('读取事务中止'));
      });
      // Inventory is metadata-only: queue count requests synchronously and never
      // materialize record values or primary-key arrays during a scan.
      const pending = storeNames.map(storeName => {
        const store = tx.objectStore(storeName);
        const metadata = {
          name: storeName,
          keyPath: store.keyPath,
          autoIncrement: store.autoIncrement,
          indexes: Array.from(store.indexNames, indexName => {
            const index = store.index(indexName);
            return { name: index.name, keyPath: index.keyPath, unique: index.unique, multiEntry: index.multiEntry };
          })
        };
        return { metadata, countRequest: store.count() };
      });
      let stores;
      try {
        const counts = await Promise.all(pending.map(item => requestResult(item.countRequest)));
        await txDone;
        stores = pending.map((item, index) => ({ ...item.metadata, count: counts[index] }));
      } catch (error) {
        try { tx.abort(); } catch (_) {}
        throw error;
      }
      return { name: db.name, version: db.version, stores };
    } finally {
      db.close();
    }
  }

  async function scan() {
    if (state.busy) return;
    setBusy(true);
    report.replaceChildren();
    try {
      if (typeof indexedDB.databases !== 'function') {
        throw new Error('当前浏览器不支持安全枚举IndexedDB数据库。为避免漏库，已停止盘点。请使用最新版Chrome或Edge。');
      }
      const listed = await indexedDB.databases();
      const names = listed.map(item => item.name).filter(Boolean).sort();
      const found = [];
      for (const name of names) found.push(await inspectDatabase(name));
      state.databases = found;
      state.inventory = {
        capturedAt: new Date().toISOString(),
        databaseCount: found.length,
        databases: found.map(db => ({
          name: db.name, version: db.version,
          stores: db.stores.map(store => ({ name: store.name, count: store.count, keyPath: store.keyPath, autoIncrement: store.autoIncrement, indexes: store.indexes }))
        })),
        localStorageKeys: Object.keys(localStorage).sort(),
        backedUpLocalStorageKeys: LOCAL_STORAGE_ALLOWLIST.filter(key => localStorage.getItem(key) !== null)
      };
      renderInventory(state.inventory);
      status.textContent = '只读盘点完成：发现 ' + found.length + ' 个数据库。已列出全部数据库、对象仓库、记录数和localStorage键名。原数据未修改。';
    } catch (error) {
      state.databases = [];
      state.inventory = null;
      status.textContent = '盘点失败，未生成备份：' + (error && error.message ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  function renderInventory(inventory) {
    const table = el('table', { style: 'border-collapse:collapse;width:100%;font-size:13px;' });
    const head = el('tr');
    for (const label of ['数据库', '版本', '对象仓库', '记录数']) {
      head.append(el('th', { style: 'text-align:left;padding:7px;border-bottom:1px solid #cbd5e1;' }, label));
    }
    table.append(head);
    for (const db of inventory.databases) {
      for (const store of db.stores) {
        const row = el('tr');
        [db.name, String(db.version), store.name, String(store.count)].forEach(value =>
          row.append(el('td', { style: 'padding:7px;border-bottom:1px solid #e2e8f0;overflow-wrap:anywhere;' }, value)));
        table.append(row);
      }
    }
    const local = el('p', {}, 'localStorage键名（仅盘点，不会全部导出）：' + (inventory.localStorageKeys.join('、') || '无'));
    const included = el('p', {}, '备份白名单：' + (inventory.backedUpLocalStorageKeys.join('、') || '无'));
    report.replaceChildren(table, local, included);
  }

  function toBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)));
    }
    return btoa(binary);
  }

  async function encodeValue(value, seen = new WeakSet(), budget = null) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
    if (typeof value === 'number') {
      if (Number.isNaN(value)) return { __type: 'Number', value: 'NaN' };
      if (!Number.isFinite(value)) return { __type: 'Number', value: String(value) };
      return value;
    }
    if (typeof value === 'undefined') return { __type: 'Undefined' };
    if (typeof value === 'bigint') return { __type: 'BigInt', value: String(value) };
    if (typeof value !== 'object') throw new Error('发现不支持的数据类型：' + typeof value);
    if (seen.has(value)) throw new Error('发现循环引用数据，已停止备份以避免生成不完整文件。');
    seen.add(value);
    try {
      if (value instanceof Blob) {
        if (budget) {
          budget.binaryBytes += value.size;
          if (budget.binaryBytes > MAX_BINARY_PAYLOAD_BYTES) {
            throw new Error('备份二进制素材超过48MiB安全上限，已停止；原数据未修改。请等待分包/流式备份版本。');
          }
        }
        return { __type: value instanceof File ? 'File' : 'Blob', mime: value.type,
          name: value instanceof File ? value.name : undefined,
          lastModified: value instanceof File ? value.lastModified : undefined,
          data: toBase64(await value.arrayBuffer()) };
      }
      if (value instanceof ArrayBuffer) {
        if (budget) {
          budget.binaryBytes += value.byteLength;
          if (budget.binaryBytes > MAX_BINARY_PAYLOAD_BYTES) throw new Error('备份二进制素材超过48MiB安全上限，已停止；原数据未修改。');
        }
        return { __type: 'ArrayBuffer', data: toBase64(value) };
      }
      if (ArrayBuffer.isView(value)) {
        if (budget) {
          budget.binaryBytes += value.byteLength;
          if (budget.binaryBytes > MAX_BINARY_PAYLOAD_BYTES) throw new Error('备份二进制素材超过48MiB安全上限，已停止；原数据未修改。');
        }
        return { __type: 'TypedArray', ctor: value.constructor.name,
          data: toBase64(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)) };
      }
      if (value instanceof Date) return { __type: 'Date', value: value.toISOString() };
      if (value instanceof Map) {
        const entries = [];
        for (const [key, item] of value) entries.push([await encodeValue(key, seen, budget), await encodeValue(item, seen, budget)]);
        return { __type: 'Map', entries };
      }
      if (value instanceof Set) {
        const values = [];
        for (const item of value) values.push(await encodeValue(item, seen, budget));
        return { __type: 'Set', values };
      }
      if (!Array.isArray(value)) {
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) {
          throw new Error('发现尚未支持的对象类型：' + (value.constructor && value.constructor.name || 'unknown'));
        }
      }
      if (Array.isArray(value)) {
        const values = [];
        for (const item of value) values.push(await encodeValue(item, seen, budget));
        return values;
      }
      const entries = [];
      for (const key of Object.keys(value)) entries.push([key, await encodeValue(value[key], seen, budget)]);
      // Escape ordinary objects with a reserved marker so user data containing
      // a "__type" property can never be mistaken for a backup type envelope.
      return Object.prototype.hasOwnProperty.call(value, '__type')
        ? { __type: 'PlainObject', entries }
        : Object.fromEntries(entries);
    } finally {
      seen.delete(value);
    }
  }

  async function sha256(value) {
    if (!crypto || !crypto.subtle) throw new Error('浏览器不支持SHA-256安全摘要，已停止备份。');
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  }


  function fromBase64(value) {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes.buffer;
  }

  async function decodeValue(value) {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return Promise.all(value.map(decodeValue));
    if (!value.__type) {
      const output = {};
      for (const [key, item] of Object.entries(value)) output[key] = await decodeValue(item);
      return output;
    }
    switch (value.__type) {
      case 'Undefined': return undefined;
      case 'BigInt': return BigInt(value.value);
      case 'Number': return value.value === 'NaN' ? NaN : Number(value.value);
      case 'Date': return new Date(value.value);
      case 'ArrayBuffer': return fromBase64(value.data);
      case 'Blob': return new Blob([fromBase64(value.data)], { type: value.mime || '' });
      case 'File': return new File([fromBase64(value.data)], value.name || 'restored-file', {
        type: value.mime || '', lastModified: value.lastModified || 0
      });
      case 'TypedArray': {
        const constructors = {
          Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array,
          Int32Array, Uint32Array, Float32Array, Float64Array,
          BigInt64Array, BigUint64Array, DataView
        };
        const Ctor = constructors[value.ctor];
        if (!Ctor) throw new Error('不支持恢复的TypedArray类型：' + value.ctor);
        const buffer = fromBase64(value.data);
        return value.ctor === 'DataView' ? new DataView(buffer) : new Ctor(buffer);
      }
      case 'Map': {
        const map = new Map();
        for (const [key, item] of value.entries) map.set(await decodeValue(key), await decodeValue(item));
        return map;
      }
      case 'Set': {
        const set = new Set();
        for (const item of value.values) set.add(await decodeValue(item));
        return set;
      }
      case 'PlainObject': {
        const output = {};
        for (const [key, item] of value.entries) {
          Object.defineProperty(output, key, {
            value: await decodeValue(item), enumerable: true, writable: true, configurable: true
          });
        }
        return output;
      }
      default: throw new Error('备份包含未知类型标记：' + value.__type);
    }
  }

  async function readAndVerifyArchive(file) {
    const archive = JSON.parse(await file.text());
    if (!archive || archive.format !== BACKUP_FORMAT || archive.version !== BACKUP_VERSION ||
        !Array.isArray(archive.databases) || typeof archive.archiveSha256 !== 'string') {
      throw new Error('备份格式或版本不匹配。');
    }
    const expectedArchiveHash = archive.archiveSha256;
    const unsigned = { ...archive };
    delete unsigned.archiveSha256;
    if (await sha256(unsigned) !== expectedArchiveHash) throw new Error('整份备份的SHA-256不匹配。');
    let checked = 0;
    for (const db of archive.databases) {
      if (!db || typeof db.name !== 'string' || !Number.isInteger(db.version) || db.version < 1 || !Array.isArray(db.stores)) {
        throw new Error('数据库结构无效。');
      }
      const names = new Set();
      for (const store of db.stores) {
        if (!store || typeof store.name !== 'string' || names.has(store.name) || !Array.isArray(store.records) ||
            !Array.isArray(store.indexes)) throw new Error('对象仓库结构无效：' + db.name);
        names.add(store.name);
        for (const record of store.records) {
          if (!record || typeof record.sha256 !== 'string' ||
              await sha256({ key: record.key, value: record.value }) !== record.sha256) {
            throw new Error('记录哈希不匹配：' + db.name + '/' + store.name + ' #' + checked);
          }
          checked++;
        }
      }
    }
    return { archive, checked };
  }

  function openIsolatedDatabase(name, source) {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(name, source.version);
      request.onupgradeneeded = () => {
        const db = request.result;
        try {
          for (const store of source.stores) {
            const options = { autoIncrement: !!store.autoIncrement };
            if (store.keyPath !== null) options.keyPath = store.keyPath;
            const objectStore = db.createObjectStore(store.name, options);
            for (const index of store.indexes) {
              objectStore.createIndex(index.name, index.keyPath, {
                unique: !!index.unique, multiEntry: !!index.multiEntry
              });
            }
          }
        } catch (error) {
          try { request.transaction.abort(); } catch (_) {}
          reject(error);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('无法创建隔离数据库：' + name));
      request.onblocked = () => reject(new Error('隔离数据库创建被阻塞：' + name));
    });
  }

  async function restoreBackup() {
    if (state.busy) return;
    const picker = el('input', { type: 'file', accept: 'application/json,.json', style: 'display:none;' });
    document.body.append(picker);
    picker.addEventListener('change', async () => {
      const file = picker.files && picker.files[0];
      picker.remove();
      if (!file) return;
      setBusy(true);
      const created = [];
      try {
        const { archive, checked } = await readAndVerifyArchive(file);
        if (!window.confirm('将先验证通过的备份恢复到全新隔离数据库。原数据库、原localStorage和现有作品均不会修改。隔离库会保留，不会自动删除。继续？')) return;
        for (const source of archive.databases) {
          if (typeof indexedDB.databases !== 'function') {
            throw new Error('当前浏览器无法检查隔离库名称冲突，已停止恢复。');
          }
          const existingNames = new Set((await indexedDB.databases()).map(item => item.name).filter(Boolean));
          let name = '';
          for (let attempt = 0; attempt < 10; attempt++) {
            const suffix = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
            const candidate = '__phase0_restore__' + source.name + '__' + suffix;
            if (!existingNames.has(candidate)) { name = candidate; break; }
          }
          if (!name) throw new Error('无法生成唯一隔离数据库名称，已停止恢复。');
          const db = await openIsolatedDatabase(name, source);
          created.push(name);
          try {
            for (const sourceStore of source.stores) {
              // Decode before opening the write transaction: Blob/File decoding is async,
              // and awaiting inside an IndexedDB transaction would let it auto-commit.
              const decoded = [];
              for (const record of sourceStore.records) {
                decoded.push({ key: await decodeValue(record.key), value: await decodeValue(record.value) });
              }
              const tx = db.transaction(sourceStore.name, 'readwrite');
              const store = tx.objectStore(sourceStore.name);
              const txDone = new Promise((resolve, reject) => {
                tx.oncomplete = resolve;
                tx.onerror = () => reject(tx.error || new Error('隔离恢复事务失败'));
                tx.onabort = () => reject(tx.error || new Error('隔离恢复事务中止'));
              });
              for (const record of decoded) {
                if (store.keyPath === null) store.put(record.value, record.key);
                else store.put(record.value);
              }
              await txDone;
            }
            const expectedStores = source.stores.map(item => item.name).sort();
            const actualStores = Array.from(db.objectStoreNames).sort();
            if (JSON.stringify(expectedStores) !== JSON.stringify(actualStores)) {
              throw new Error('隔离库对象仓库结构不一致：' + name);
            }
            for (const sourceStore of source.stores) {
              const tx = db.transaction(sourceStore.name, 'readonly');
              const objectStore = tx.objectStore(sourceStore.name);
              const txDone = new Promise((resolve, reject) => {
                tx.oncomplete = resolve;
                tx.onerror = () => reject(tx.error || new Error('恢复核验事务失败'));
                tx.onabort = () => reject(tx.error || new Error('恢复核验事务中止'));
              });
              const [keys, values] = await Promise.all([
                requestResult(objectStore.getAllKeys()), requestResult(objectStore.getAll())
              ]);
              if (keys.length !== sourceStore.records.length) throw new Error('恢复记录数不一致：' + name + '/' + sourceStore.name);
              const expected = new Map(sourceStore.records.map(record => [JSON.stringify(record.key), record.sha256]));
              for (let i = 0; i < keys.length; i++) {
                const key = await encodeValue(keys[i]);
                const value = await encodeValue(values[i]);
                const digest = await sha256({ key, value });
                if (expected.get(JSON.stringify(key)) !== digest) {
                  throw new Error('恢复后记录内容/哈希不一致：' + name + '/' + sourceStore.name);
                }
              }
              await txDone;
              const liveIndexes = Array.from(objectStore.indexNames).sort();
              const expectedIndexes = sourceStore.indexes.map(index => index.name).sort();
              if (JSON.stringify(liveIndexes) !== JSON.stringify(expectedIndexes)) {
                throw new Error('恢复后索引不一致：' + name + '/' + sourceStore.name);
              }
              if (objectStore.keyPath !== sourceStore.keyPath || objectStore.autoIncrement !== !!sourceStore.autoIncrement) {
                throw new Error('恢复后对象仓库主键结构不一致：' + name + '/' + sourceStore.name);
              }
              for (const expectedIndex of sourceStore.indexes) {
                const actualIndex = objectStore.index(expectedIndex.name);
                if (JSON.stringify(actualIndex.keyPath) !== JSON.stringify(expectedIndex.keyPath) ||
                    actualIndex.unique !== !!expectedIndex.unique || actualIndex.multiEntry !== !!expectedIndex.multiEntry) {
                  throw new Error('恢复后索引定义不一致：' + name + '/' + sourceStore.name + '/' + expectedIndex.name);
                }
              }
            }
          } finally {
            db.close();
          }
        }
        status.textContent = '隔离恢复演练通过。原数据库与localStorage未写入。备份记录 ' + checked +
          ' 条；隔离数据库 ' + created.length + ' 个。隔离库名称：' + created.join('、') +
          '。这些隔离库已保留，不会自动清理。';
      } catch (error) {
        status.textContent = '隔离恢复演练失败：' + (error && error.message ? error.message : String(error)) +
          '\\n已创建的隔离数据库（保留现场，不自动删除）：' + (created.join('、') || '无');
      } finally {
        setBusy(false);
      }
    }, { once: true });
    picker.click();
  }

  async function verifyBackup() {
    if (state.busy) return;
    const picker = el('input', { type: 'file', accept: 'application/json,.json', style: 'display:none;' });
    document.body.append(picker);
    picker.addEventListener('change', async () => {
      const file = picker.files && picker.files[0];
      picker.remove();
      if (!file) return;
      setBusy(true);
      try {
        const archive = JSON.parse(await file.text());
        if (!archive || archive.format !== BACKUP_FORMAT || archive.version !== BACKUP_VERSION ||
            !Array.isArray(archive.databases) || typeof archive.archiveSha256 !== 'string') {
          throw new Error('备份格式或版本不匹配。');
        }
        const expectedArchiveHash = archive.archiveSha256;
        const unsigned = { ...archive };
        delete unsigned.archiveSha256;
        if (await sha256(unsigned) !== expectedArchiveHash) throw new Error('整份备份的SHA-256不匹配。');
        let checked = 0;
        for (const db of archive.databases) {
          if (!Array.isArray(db.stores)) throw new Error('数据库结构无效：' + db.name);
          for (const store of db.stores) {
            if (!Array.isArray(store.records)) throw new Error('对象仓库结构无效：' + store.name);
            for (const record of store.records) {
              if (await sha256({ key: record.key, value: record.value }) !== record.sha256) {
                throw new Error('记录哈希不匹配：' + db.name + '/' + store.name + ' #' + checked);
              }
              checked++;
            }
          }
        }
        status.textContent = '备份完整性验证通过：数据库 ' + archive.databases.length +
          ' 个，记录 ' + checked + ' 条，整包及逐条SHA-256均匹配。注意：这不是隔离数据库恢复演练。';
      } catch (error) {
        status.textContent = '备份验证失败：' + (error && error.message ? error.message : String(error));
      } finally {
        setBusy(false);
      }
    }, { once: true });
    picker.click();
  }

})();