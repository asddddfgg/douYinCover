/* Phase 0: read-only local storage inventory and lossless backup.
 * Loaded only by the original index.html so it shares the editor's file:// storage origin.
 * It never creates, upgrades, writes, deletes, or clears any source database.
 */
(() => {
  'use strict';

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
    el('button', { type: 'button', onclick: action, style: 'padding:9px 13px;border:1px solid #64748b;border-radius:7px;background:' +
      (primary ? '#1d4ed8;color:white' : '#fff;color:#172033') + ';cursor:pointer;font-size:13px;' }, label);

  const panel = el('section', { role: 'dialog', 'aria-modal': 'true', 'aria-label': '底衬阶段0安全盘点与备份',
    style: 'display:none;position:fixed;z-index:2147483000;inset:0;background:#fff;color:#172033;border:1px solid #94a3b8;border-radius:12px;box-shadow:0 18px 60px #0006;padding:18px;overflow:auto;font:14px/1.5 system-ui,sans-serif;' });
  const heading = el('h2', { style: 'margin:0 0 8px;font-size:20px;' }, '底衬安全盘点与备份（阶段0）');
  const warning = el('p', { style: 'padding:10px;background:#fff7ed;border:1px solid #fdba74;border-radius:8px;' },
    '只读取当前设计器原有本地存储。不会创建、升级、修改或删除原数据库。备份文件包含项目与素材数据，请妥善保存在本机，不要上传或公开分享。备份分两步：先选择本机保存位置，再确认开始；第二步取消或关闭面板均不会写入文件。');
  const status = el('p', { role: 'status', style: 'white-space:pre-wrap;overflow-wrap:anywhere;' }, '尚未盘点。');
  const report = el('div', { style: 'overflow:auto;max-height:45vh;' });
  const actions = el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin:14px 0;' });
  const scanButton = button('只读盘点', scan, true);
  const diagnoseButton = button('只读大记录诊断', diagnoseLargeRecords);
  const backupButton = button('选择分块备份保存位置', beginBackup, true);
  const confirmBackupButton = button('确认并开始备份', startBackup, true);
  confirmBackupButton.hidden = true;
  const cancelBackupButton = button('取消本次备份', cancelPendingBackup);
  cancelBackupButton.hidden = true;
  const verifyButton = button('验证归档文件', () => chooseArchive('verify'));
  const restoreButton = button('隔离恢复演练', () => chooseArchive('restore'), true);
  const closeButton = button('关闭', () => { cancelPendingBackup(); panel.style.display = 'none'; });
  actions.append(scanButton, diagnoseButton, backupButton, confirmBackupButton, cancelBackupButton, verifyButton, restoreButton, closeButton);
  panel.append(heading, warning, actions, status, report);
  document.addEventListener('DOMContentLoaded', () => {
    const launcher = button('底衬安全备份', () => { panel.style.display = 'block'; });
    launcher.style.cssText += 'position:fixed;right:16px;bottom:16px;z-index:2147482999;box-shadow:0 3px 12px #0003;';
    document.body.append(launcher, panel);
  });

  function setBusy(value) {
    state.busy = value;
    scanButton.disabled = value;
    diagnoseButton.disabled = value || !state.databases.length;
    backupButton.disabled = value;
    confirmBackupButton.disabled = value;
    cancelBackupButton.disabled = value;
    verifyButton.disabled = value;
    restoreButton.disabled = value;
    scanButton.style.opacity = backupButton.style.opacity = confirmBackupButton.style.opacity =
      cancelBackupButton.style.opacity = verifyButton.style.opacity = restoreButton.style.opacity = value ? '.55' : '1';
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

  let pendingBackupHandle = null;

  function clearPendingBackup() {
    pendingBackupHandle = null;
    confirmBackupButton.hidden = true;
    cancelBackupButton.hidden = true;
    scanButton.disabled = state.busy;
    diagnoseButton.disabled = state.busy || !state.databases.length;
    backupButton.disabled = state.busy;
    verifyButton.disabled = state.busy;
    restoreButton.disabled = state.busy;
  }

  function cancelPendingBackup() {
    if (!pendingBackupHandle || state.busy) return;
    clearPendingBackup();
    status.textContent = '已取消本次备份；尚未创建或写入备份文件。';
  }

  function beginBackup() {
    if (state.busy || pendingBackupHandle) return;
    if (!window.isSecureContext || typeof window.showSaveFilePicker !== 'function') {
      status.textContent = '当前浏览器/页面不支持可靠的流式文件保存，已停止。请使用最新版Chrome或Edge直接打开原始file://项目；不会退回整包Blob下载。';
      return;
    }

    let picker;
    try {
      // This must be the first privileged operation in the real button click handler.
      // Do not put confirm(), await, a Promise callback, or any asynchronous work before it.
      picker = window.showSaveFilePicker({
        suggestedName: 'douYinCover-phase0-backup.dycbak',
        types: [{ description: 'DouYinCover本地安全归档', accept: { 'application/octet-stream': ['.dycbak'] } }]
      });
    } catch (error) {
      status.textContent = '无法打开保存文件选择器：' + (error && error.message ? error.message : String(error));
      return;
    }

    setBusy(true);
    status.textContent = '请选择本机保存位置。选择完成后，还需要再次点击“确认并开始备份”；在确认前不会创建或写入文件。';
    Promise.resolve(picker).then(handle => {
      setBusy(false);
      pendingBackupHandle = handle;
      backupButton.disabled = true;
      scanButton.disabled = true;
      diagnoseButton.disabled = true;
      verifyButton.disabled = true;
      restoreButton.disabled = true;
      confirmBackupButton.hidden = false;
      cancelBackupButton.hidden = false;
      status.textContent = '已选择保存位置。开始前请确认：已保存当前作品、关闭其他设计器标签页/窗口，并停止其他可能修改本地数据的操作。备份包含全部可枚举IndexedDB数据库及三个白名单localStorage值，仅保存在你选择的本机位置，不会上传。此备份是操作性冻结下的分批备份，非跨库原子快照。确认后点击“确认并开始备份”；取消则不会写入文件。';
    }).catch(error => {
      setBusy(false);
      status.textContent = error && error.name === 'AbortError'
        ? '已取消保存位置选择，未创建备份文件。'
        : '无法选择备份文件：' + (error && error.message ? error.message : String(error));
    });
  }

  function startBackup() {
    if (state.busy || !pendingBackupHandle) return;

    let writablePromise;
    try {
      // Request write access directly from this second, explicit user click.
      // This keeps permission prompts within a fresh user-activation window.
      writablePromise = pendingBackupHandle.createWritable();
    } catch (error) {
      clearPendingBackup();
      status.textContent = '无法创建备份文件写入流：' + (error && error.message ? error.message : String(error));
      return;
    }

    clearPendingBackup();
    setBusy(true);
    freezeBackground(true);
    status.tabIndex = -1;
    status.focus();
    closeButton.disabled = true;
    status.textContent = '正在准备分块备份；请勿关闭页面。';

    Promise.resolve(writablePromise).then(async writable => {
      try {
        status.textContent = '正在分批读取并写入归档；请勿关闭页面。';
        const result = await globalThis.BackdropPhase0ArchiveExporter.exportTo(writable, {
          onProgress(progress) {
            const phase = progress.stage ? '当前阶段：' + progress.stage : '正在备份';
            const detail = progress.databaseName
              ? '\n' + progress.databaseName + ' / ' + progress.storeName +
                '：' + (progress.storeRecords || 0) + '/' + progress.expected + ' 条；累计 ' +
                (progress.totalRecords || 0) + ' 条，' + (progress.totalChunks || 0) + ' 个数据块。'
              : '';
            status.textContent = phase + detail + '\\n请勿关闭页面或操作其他设计器窗口。';
          }
        });
        status.textContent = '备份完成并已关闭文件：数据库 ' + result.databaseCount +
          ' 个，对象仓库 ' + result.storeCount + ' 个，记录 ' + result.totalRecords +
          ' 条，数据块 ' + result.chunkCount + ' 个。白名单localStorage：' +
          (result.localStorageKeys.join('、') || '无') +
          '。一致性说明：操作性冻结下的分批备份，非跨库原子快照。';
      } catch (error) {
        status.textContent = '备份失败，未报告成功。失败阶段：' +
          (error && error.phase ? error.phase : '阶段信息缺失') + '\\n具体错误：' +
          (error && error.message ? error.message : String(error)) +
          '\\n源数据库未被写入；本次写入已中止。若目标文件原已存在，原文件应保持不变；若是新文件，可能为空。该文件不能视为本次备份。';
      } finally {
        closeButton.disabled = false;
        freezeBackground(false);
        setBusy(false);
        backupButton.focus();
      }
    }).catch(error => {
      status.textContent = error && error.name === 'AbortError'
        ? '已取消文件写入授权，未开始备份。'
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
            (result.headerIntegrity === 'legacy-unanchored' ? '警告：这是旧格式版本1，Header没有摘要保护；建议重新生成当前版本3归档。' : 'Header SHA-256完整性核对通过。') +
            (result.nonPortableValuePolicy ? '不可移植对象策略：文件系统句柄恢复为需重新选择的标记，不会恢复浏览器授权。' : '') + '未修改任何数据库。';
        } else {
          status.textContent = '正在准备隔离恢复；原数据库和原localStorage不会被覆盖。';
          const result = await globalThis.BackdropPhase0ArchiveRestore.restore(file, {
            confirm(header) {
              return window.confirm('归档Header已通过初步检查。即将创建全新的隔离数据库，不覆盖原数据库、不恢复或修改原localStorage。所有数据会逐块验证后写入，并逐条回读核对。若中途失败，已创建的隔离数据库会保留并标记为不完整，不自动删除。归档包含 ' +
                header.databases.length + ' 个数据库。' +
                (header.nonPortableValuePolicy ? '\n注意：文件系统目录/文件句柄不会恢复原浏览器授权；恢复后需重新选择导出文件夹。' : '') + '\n继续？');
            },
            onProgress(progress) {
              status.textContent = '正在隔离恢复 ' + progress.databaseName + ' / ' + progress.storeName +
                '；已写入并逐条回读核验 ' + progress.records + ' 条记录。';
            }
          });
          status.textContent = '隔离恢复演练通过。原数据库和原localStorage未修改。恢复并逐条回读核验 ' +
            result.recordCount + ' 条记录；隔离数据库 ' + result.databases.length + ' 个。' +
            (result.headerIntegrity === 'legacy-unanchored' ? '\n警告：这是旧格式版本1，Header没有摘要保护。' : '\nHeader SHA-256完整性核对通过。') +
            (result.nonPortableValuePolicy ? '\n文件系统目录/文件句柄已恢复为重新选择标记；原浏览器授权未恢复。' : '') + '\n' +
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
      diagnoseButton.disabled = false;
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
      diagnoseButton.disabled = true;
      state.inventory = null;
      status.textContent = '盘点失败，未生成备份：' + (error && error.message ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  async function diagnoseLargeRecords() {
    if (state.busy || !state.databases.length) return;
    setBusy(true);
    report.replaceChildren();
    const findings = [];
    try {
      let checkedStores = 0;
      const totalStores = state.databases.reduce((sum, db) => sum + db.stores.length, 0);
      for (const db of state.databases) {
        for (const store of db.stores) {
          status.textContent = '正在只读检查记录尺寸：' + db.name + ' / ' + store.name +
            '（' + (++checkedStores) + '/' + totalStores + '）。不会导出、修改或删除记录。';
          const result = await globalThis.BackdropPhase0CursorReader.inspectLargestRecords({
            databaseName: db.name, storeName: store.name, maxRecordBytes: 64 * 1024 * 1024, maxResults: 5
          });
          for (const item of result.largest) findings.push({ ...item, databaseName: db.name, storeName: store.name, oversized: item.estimatedBytes > result.maxRecordBytes });
        }
      }
      findings.sort((x, y) => y.estimatedBytes - x.estimatedBytes);
      const table = el('table', { style: 'border-collapse:collapse;width:100%;font-size:13px;' });
      const head = el('tr');
      for (const label of ['数据库', '对象仓库', '估算大小', '主键类型', '是否超过64MiB分段上限', '内容组成（仅类型/数量/估算字节）']) head.append(el('th', { style: 'text-align:left;padding:7px;border-bottom:1px solid #cbd5e1;' }, label));
      table.append(head);
      for (const item of findings.slice(0, 20)) {
        const row = el('tr');
        [item.databaseName, item.storeName, item.estimatedBytes.toLocaleString() + ' 字节', item.keyType, item.oversized ? '是' : '否']
          .forEach(value => row.append(el('td', { style: 'padding:7px;border-bottom:1px solid #e2e8f0;overflow-wrap:anywhere;' }, value)));
        const shape = item.valueShape || { rootKind: 'unknown', components: [], truncated: true };
        const composition = ['根类型：' + shape.rootKind]
          .concat((shape.components || []).map(part => part.kind + ' × ' + part.count + '（约 ' + part.estimatedBytes.toLocaleString() + ' 字节）'));
        if (shape.truncated) composition.push('诊断达到安全扫描上限，组成不完整');
        if (shape.stringSizes && shape.stringSizes.count) {
          const sizes = shape.stringSizes.largestUtf8Bytes || [];
          composition.push('字符串长度（仅UTF-8字节，不含内容/字段名）：共 ' + shape.stringSizes.count + ' 个；合计约 ' + shape.stringSizes.totalUtf8Bytes.toLocaleString() + ' 字节');
          composition.push('最大字符串匿名排序：' + sizes.map((bytes, index) => '#' + (index + 1) + ' ' + bytes.toLocaleString() + ' 字节').join('；') + (shape.stringSizes.count > sizes.length ? '；仅显示最大的 ' + sizes.length + ' 个' : ''));
        }
        row.append(el('td', { style: 'padding:7px;border-bottom:1px solid #e2e8f0;overflow-wrap:anywhere;white-space:pre-wrap;' }, composition.join('；')));
        table.append(row);
      }
      report.replaceChildren(table);
      const oversized = findings.filter(item => item.oversized);
      status.textContent = oversized.length
        ? '只读诊断完成：发现超过64MiB分段上限的记录。已列出数据库/对象仓库、估算大小及值类型组成（仅类别、数量和估算字节）；未显示字段名、字符串内容、文件名、主键值或记录内容，没有修改任何数据。'
        : '只读诊断完成：未发现超过64MiB分段上限的记录。请保留诊断结果，不要反复尝试备份。';
    } catch (error) {
      status.textContent = '只读大记录诊断失败：' + (error && error.message ? error.message : String(error)) + '。原数据库未修改。';
    } finally { setBusy(false); }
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


})();