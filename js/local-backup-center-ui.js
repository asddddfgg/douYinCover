/* Local Backup Center UI — currently exposes the verified effects category. */
(() => {
  'use strict';

  const PREFS_DB = 'douyin_local_backup_center_prefs_db';
  const PREFS_STORE = 'prefs';
  const DIRECTORY_KEY = 'backupDirectory';
  const state = { directory: null, history: [], busy: false, lastProtection: null, category: 'effects', pendingJournal: null };
  const CATEGORY_TOKENS = Object.freeze({ effects: 'effects', backdrops: 'backdrops', style_packs: 'style-packs' });

  function isStandardBackupFileName(category, fileName) {
    const token = CATEGORY_TOKENS[category];
    if (!token || typeof fileName !== 'string') return false;
    return new RegExp('^\\d{8}-\\d{6}-' + token +
      '-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.dycbak$', 'i').test(fileName);
  }

  function isLegacyRecoveredMeta(meta) {
    const token = CATEGORY_TOKENS[meta && meta.category];
    return Boolean(meta && token && !meta.origin &&
      typeof meta.fileName === 'string' && meta.fileName.endsWith('.dycbak') &&
      meta.fileName.includes('-' + token + '-') &&
      !isStandardBackupFileName(meta.category, meta.fileName) &&
      meta.verified === true && typeof meta.verifiedAt === 'string');
  }

  const el = (tag, attrs = {}, value = '') => {
    const node = document.createElement(tag);
    for (const [key, item] of Object.entries(attrs)) {
      if (key === 'style') node.style.cssText = item;
      else if (key.startsWith('on') && typeof item === 'function') node.addEventListener(key.slice(2), item);
      else if (key === 'className') node.className = item;
      else node.setAttribute(key, String(item));
    }
    if (value !== '') node.textContent = value;
    return node;
  };

  const button = (label, action, primary = false) => {
    const node = el('button', {
      type: 'button',
      style: 'padding:8px 12px;border:1px solid #64748b;border-radius:7px;background:' +
        (primary ? '#1d4ed8;color:#fff' : '#fff;color:#172033') +
        ';cursor:pointer;font-size:13px;'
    }, label);
    node.addEventListener('click', action);
    return node;
  };

  const panel = el('section', {
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': '本地备份中心',
    style: 'display:none;position:fixed;z-index:2147483001;inset:0;background:#f8fafc;color:#172033;padding:18px;overflow:auto;font:14px/1.5 system-ui,sans-serif;'
  });
  const card = el('div', {
    style: 'max-width:900px;margin:0 auto;background:#fff;border:1px solid #cbd5e1;border-radius:12px;padding:18px;box-shadow:0 18px 60px #0003;'
  });
  const heading = el('h2', { style: 'margin:0 0 6px;font-size:21px;' }, '本地备份中心');
  const intro = el('p', {
    style: 'margin:0 0 14px;padding:10px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;'
  }, '完全手动备份，不会自动备份，也不会上传云端。每次备份单独保存，不覆盖历史版本。');
  const pendingBanner = el('div', { style: 'display:none;margin:10px 0;padding:12px;border:1px solid #dc2626;background:#fef2f2;color:#991b1b;border-radius:8px;white-space:pre-wrap;' });
  const folderLine = el('p', { style: 'margin:8px 0;color:#475569;' }, '尚未选择本机备份文件夹。');
  const status = el('p', {
    role: 'status',
    style: 'white-space:pre-wrap;overflow-wrap:anywhere;margin:12px 0;color:#334155;'
  }, '请选择本机备份文件夹，然后即可备份特效或底衬。');
  const actions = el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin:12px 0;' });
  const chooseFolderButton = button('选择备份文件夹', chooseFolder, true);
  const refreshButton = button('刷新历史记录', refreshHistory);
  const closeButton = button('关闭', () => { panel.style.display = 'none'; });
  actions.append(chooseFolderButton, refreshButton, closeButton);

  const categoryTitle = el('h3', { style: 'margin:18px 0 8px;font-size:17px;' }, '主要备份');
  const categoryTabs = el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin:8px 0;' });
  const effectsTab = button('特效', () => selectCategory('effects'), true);
  const backdropsTab = button('底衬', () => selectCategory('backdrops'));
  const stylePackTab = button('样式包', () => selectCategory('style_packs'));
  categoryTabs.append(effectsTab, backdropsTab, stylePackTab);
  const category = el('div', {
    style: 'border:1px solid #93c5fd;background:#eff6ff;border-radius:9px;padding:12px;margin-bottom:12px;'
  });
  category.append(
    el('strong', {}, '特效'),
    el('p', { style: 'margin:4px 0 8px;color:#475569;' },
      '包含自定义特效定义，以及隐藏、置顶、排序和分类偏好；不包含作品、底衬、贴纸或样式包。')
  );
  const noteLabel = el('label', { style: 'display:block;font-weight:600;margin:12px 0 5px;' }, '备份说明（可选）');
  const note = el('textarea', {
    rows: '3',
    maxlength: '500',
    placeholder: '例如：新增20款金色描边特效，调整文字发光效果',
    style: 'display:block;width:100%;box-sizing:border-box;border:1px solid #94a3b8;border-radius:7px;padding:9px;font:14px/1.5 system-ui,sans-serif;'
  });
  const backupButton = button('立即备份特效', backupSelectedCategory, true);
  const backupActions = el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin:10px 0 18px;' });
  backupActions.append(backupButton);

  const laterTitle = el('h3', { style: 'margin:18px 0 8px;font-size:17px;' }, '后续接入');
  const later = el('p', {
    style: 'margin:0;padding:10px;background:#f1f5f9;border-radius:8px;color:#475569;'
  }, '作品数据、素材数据和其他本地设置会按类别逐项接入；在各自通过测试前，不显示可误操作的备份/恢复按钮。');

  const historyTitle = el('h3', { style: 'margin:18px 0 8px;font-size:17px;' }, '历史版本');
  const history = el('div', { style: 'display:grid;gap:8px;' });
  card.append(heading, intro, pendingBanner, folderLine, actions, categoryTitle, categoryTabs, category, noteLabel, note,
    backupActions, laterTitle, later, historyTitle, history, status);
  panel.append(card);

  const launcher = button('本地备份中心', () => { panel.style.display = 'block'; });
  launcher.style.cssText += 'position:fixed;right:16px;bottom:62px;z-index:2147483000;box-shadow:0 3px 12px #0003;';

  function openPrefsDb() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(PREFS_DB, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(PREFS_STORE)) {
          request.result.createObjectStore(PREFS_STORE, { keyPath: 'id' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('无法打开备份中心设置区。'));
      request.onblocked = () => reject(new Error('备份中心设置区被其他页面阻塞。'));
    });
  }

  async function saveDirectoryHandle(handle) {
    const db = await openPrefsDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(PREFS_STORE, 'readwrite');
        tx.objectStore(PREFS_STORE).put({ id: DIRECTORY_KEY, handle, name: handle.name });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('保存备份文件夹授权失败。'));
        tx.onabort = () => reject(tx.error || new Error('保存备份文件夹授权事务中止。'));
      });
    } finally { db.close(); }
  }

  async function loadDirectoryHandle() {
    const db = await openPrefsDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(PREFS_STORE, 'readonly');
        const request = tx.objectStore(PREFS_STORE).get(DIRECTORY_KEY);
        request.onsuccess = () => resolve(request.result?.handle || null);
        request.onerror = () => reject(request.error || new Error('读取备份文件夹授权失败。'));
      });
    } finally { db.close(); }
  }

  async function requestDirectoryPermission(handle) {
    if (!handle || handle.kind !== 'directory' || typeof handle.requestPermission !== 'function') {
      throw new Error('备份文件夹授权不可用，请重新选择本机文件夹。');
    }
    const permissionRequest = handle.requestPermission({ mode: 'readwrite' });
    const permission = await permissionRequest;
    if (permission !== 'granted') throw new Error('没有获得备份文件夹读写权限。');
    return handle;
  }

  async function chooseFolder() {
    if (state.busy) return;
    if (typeof window.showDirectoryPicker !== 'function') {
      status.textContent = '当前浏览器不支持本机文件夹访问。请使用最新版Chrome或Edge；不会退回云端或整包Blob下载。';
      return;
    }
    let picker;
    try {
      // Must be invoked synchronously from this button click.
      picker = window.showDirectoryPicker({ mode: 'readwrite' });
    } catch (error) {
      status.textContent = '无法打开文件夹选择器：' + error.message;
      return;
    }
    try {
      const handle = await picker;
      const permissionRequest = handle.requestPermission({ mode: 'readwrite' });
      const permission = await permissionRequest;
      if (permission !== 'granted') throw new Error('没有获得文件夹读写权限。');
      await saveDirectoryHandle(handle);
      state.directory = handle;
      setButtons();
      folderLine.textContent = '备份位置：' + handle.name;
      status.textContent = '备份文件夹已保存。历史版本将保存在这个本机文件夹中。';
      await refreshHistoryWithPermission(handle);
    } catch (error) {
      if (error && error.name === 'AbortError') {
        status.textContent = '已取消选择文件夹，没有写入任何文件。';
      } else status.textContent = '选择文件夹失败：' + error.message;
    }
  }

  function refreshPendingJournal() {
    const raw = localStorage.getItem('douyin_local_backup_center_pending_restore_v1');
    if (raw === null) {
      state.pendingJournal = null;
      pendingBanner.style.display = 'none';
      pendingBanner.textContent = '';
      setButtons();
      renderHistory();
      return;
    }
    let journal;
    try { journal = JSON.parse(raw); }
    catch (_) {
      state.pendingJournal = { invalid: true };
      pendingBanner.style.display = 'block';
      pendingBanner.textContent = '发现无法读取的恢复操作记录。为保护数据，已暂停新的备份、恢复和删除操作。请勿修改相关类别数据，先联系维护人员处理。';
      setButtons();
      renderHistory();
      return;
    }
    if (journal && journal.version === 1 && ['backdrops', 'style_packs'].includes(journal.category) &&
        ['completed', 'rolled-back'].includes(journal.phase)) {
      try { localStorage.removeItem('douyin_local_backup_center_pending_restore_v1'); } catch (_) {}
      state.pendingJournal = null;
      pendingBanner.style.display = 'none';
      pendingBanner.textContent = '';
      setButtons();
      renderHistory();
      return;
    }
    if (!journal || journal.version !== 1 || !['backdrops', 'style_packs'].includes(journal.category) ||
        typeof journal.protectionBackupId !== 'string' || typeof journal.protectionFileName !== 'string' ||
        !Array.isArray(journal.stageDatabaseNames) ||
        !['applying', 'rollback-required'].includes(journal.phase)) {
      state.pendingJournal = { invalid: true };
      pendingBanner.style.display = 'block';
      pendingBanner.textContent = '发现格式异常的恢复操作记录。为保护数据，已暂停新的备份、恢复和删除操作。请勿修改相关类别数据，先联系维护人员处理。';
      setButtons();
      renderHistory();
      return;
    }
    state.pendingJournal = journal;
    pendingBanner.style.display = 'block';
    const pendingLabel = journal.category === 'backdrops' ? '底衬' : '样式包';
    pendingBanner.textContent = '检测到上次' + pendingLabel + '恢复未正常结束。当前' + pendingLabel + '可能处于部分恢复状态，请先恢复保护版本，不要继续编辑。\n保护备份：' +
      journal.protectionFileName + '\n请先选择原备份文件夹；若历史记录未显示，点击“刷新历史记录”，找到“' + pendingLabel + '恢复保护点”并点击“恢复保护点”。';
    setButtons();
    renderHistory();
  }

  function selectCategory(categoryName) {
    if (state.busy || !['effects', 'backdrops', 'style_packs'].includes(categoryName)) return;
    state.category = categoryName;
    const isEffects = categoryName === 'effects';
    const isBackdrops = categoryName === 'backdrops';
    const isStylePacks = categoryName === 'style_packs';
    const categoryLabel = isEffects ? '特效' : (isBackdrops ? '底衬' : '样式包');
    const description = isEffects
      ? '包含自定义特效定义，以及隐藏、置顶、排序和分类偏好；不包含作品、底衬、贴纸或样式包。'
      : (isBackdrops
        ? '包含用户图片底衬、形状遮罩、自定义CSS底衬及底衬资源映射；当前新增资源在恢复时隐藏保留，作品引用继续可用。'
        : '包含风格包、分类、进化设置和策略基线。恢复时会按需补齐样式包引用的自定义特效、底衬和背景图片；已有资源不覆盖，ID冲突时分配新ID并改写引用，当前独有风格包会保留。');
    category.replaceChildren(
      el('strong', {}, categoryLabel),
      el('p', { style: 'margin:4px 0 8px;color:#475569;' }, description)
    );
    backupButton.textContent = '立即备份' + categoryLabel;
    note.placeholder = isEffects
      ? '例如：新增20款金色描边特效，调整文字发光效果'
      : (isBackdrops ? '例如：新增5款渐变底衬，修改遮罩和CSS材质' : '例如：新增装修暖色风格包，调整分类和进化参数');
    for (const [tab, active] of [[effectsTab,isEffects],[backdropsTab,isBackdrops],[stylePackTab,isStylePacks]]) {
      tab.style.background = active ? '#1d4ed8' : '#fff';
      tab.style.color = active ? '#fff' : '#172033';
    }
    status.textContent = isStylePacks
      ? '当前类别：样式包。备份只读取样式包类别；恢复会按需补齐其实际引用的自定义依赖，不覆盖现有资源。'
      : '当前类别：' + categoryLabel + '。只会备份或恢复本类别数据。';
  }

  function backupSelectedCategory() {
    if (state.category === 'backdrops') return backupBackdrops();
    if (state.category === 'style_packs') return backupStylePacks();
    return backupEffects();
  }

  function localTimestamp(date = new Date()) {
    const pad = value => String(value).padStart(2, '0');
    return date.getFullYear() + pad(date.getMonth() + 1) + pad(date.getDate()) + '-' +
      pad(date.getHours()) + pad(date.getMinutes()) + pad(date.getSeconds());
  }

  async function writeJsonFile(directory, name, value) {
    const handle = await directory.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    try {
      await writable.write(JSON.stringify(value, null, 2));
      await writable.close();
    } catch (error) {
      try { await writable.abort(error); } catch (_) {}
      throw error;
    }
  }

  async function createEffectsBackup(directory, description, isProtection = false) {
    const fileToken = crypto.randomUUID();
    const fileName = localTimestamp() + '-effects-' + fileToken + '.dycbak';
    const metaName = fileName + '.meta.json';
    let createdByThisRun = false;
    try {
      try {
        await directory.getFileHandle(fileName);
        throw new Error('检测到同名备份文件，拒绝覆盖。请重新点击备份。');
      } catch (error) {
        if (error && error.name !== 'NotFoundError') throw error;
      }
      try {
        await directory.getFileHandle(metaName);
        throw new Error('检测到同名备份索引，拒绝覆盖。请重新点击备份。');
      } catch (error) {
        if (error && error.name !== 'NotFoundError') throw error;
      }
      const fileHandle = await directory.getFileHandle(fileName, { create: true });
      createdByThisRun = true;
      const writable = await fileHandle.createWritable();
      const written = await LocalBackupCenterCore.exportEffectsTo(writable, {
        storage: localStorage,
        description,
        isProtection
      });
      if (written.category !== 'effects' || written.written !== true) {
        throw new Error('特效备份写入结果与本次任务不一致。');
      }
      const file = await fileHandle.getFile();
      const verified = await BackdropPhase0ArchiveRestore.verify(file);
      if (!verified.valid || verified.headerIntegrity !== 'sha256' ||
          verified.header.categoryBackup?.category !== 'effects' ||
          verified.header.categoryBackup?.backupId !== written.backupId) {
        throw new Error('备份文件写入后完整性验证失败。');
      }
      const meta = {
        version: 1,
        category: 'effects',
        backupId: written.backupId,
        createdAt: written.createdAt,
        description: written.description,
        fileName,
        byteLength: file.size,
        recordCount: verified.recordCount,
        chunkCount: verified.chunkCount,
        verified: true,
        verifiedAt: new Date().toISOString(),
        isProtection: Boolean(isProtection)
      };
      await writeJsonFile(directory, metaName, meta);
      return meta;
    } catch (error) {
      if (createdByThisRun) {
        try { await directory.removeEntry(fileName); } catch (_) {}
        try { await directory.removeEntry(metaName); } catch (_) {}
      }
      throw error;
    }
  }

  async function createBackdropsBackup(directory, description, isProtection = false) {
    const fileToken = crypto.randomUUID();
    const fileName = localTimestamp() + '-backdrops-' + fileToken + '.dycbak';
    const metaName = fileName + '.meta.json';
    let createdByThisRun = false;
    try {
      for (const name of [fileName, metaName]) {
        try {
          await directory.getFileHandle(name);
          throw new Error('检测到同名底衬备份文件，拒绝覆盖。请重新点击备份。');
        } catch (error) {
          if (error && error.name !== 'NotFoundError') throw error;
        }
      }
      const fileHandle = await directory.getFileHandle(fileName, { create: true });
      createdByThisRun = true;
      const writable = await fileHandle.createWritable();
      const written = await LocalBackupCenterCore.exportBackdropsTo(writable, {
        storage: localStorage,
        description,
        isProtection
      });
      if (written.category !== 'backdrops' || written.written !== true) {
        throw new Error('底衬备份写入结果与本次任务不一致。');
      }
      const file = await fileHandle.getFile();
      const verified = await BackdropPhase0ArchiveRestore.verify(file);
      if (!verified.valid || verified.headerIntegrity !== 'sha256' ||
          verified.header.formatVersion !== 3 ||
          verified.header.categoryBackup?.category !== 'backdrops' ||
          verified.header.categoryBackup?.backupId !== written.backupId) {
        throw new Error('底衬备份文件写入后完整性验证失败。');
      }
      const meta = {
        version: 1,
        category: 'backdrops',
        backupId: written.backupId,
        createdAt: written.createdAt,
        description: written.description,
        fileName,
        byteLength: file.size,
        recordCount: verified.recordCount,
        chunkCount: verified.chunkCount,
        verified: true,
        verifiedAt: new Date().toISOString(),
        isProtection: Boolean(isProtection)
      };
      await writeJsonFile(directory, metaName, meta);
      return { meta, file };
    } catch (error) {
      if (createdByThisRun) {
        try { await directory.removeEntry(fileName); } catch (_) {}
        try { await directory.removeEntry(metaName); } catch (_) {}
      }
      throw error;
    }
  }

  async function createStylePacksBackup(directory, description, isProtection = false, options = {}) {
    const fileToken = crypto.randomUUID();
    const fileName = localTimestamp() + '-style-packs-' + fileToken + '.dycbak';
    const metaName = fileName + '.meta.json';
    let createdByThisRun = false;
    try {
      for (const name of [fileName, metaName]) {
        try {
          await directory.getFileHandle(name);
          throw new Error('检测到同名样式包备份文件，拒绝覆盖。请重新点击备份。');
        } catch (error) {
          if (error && error.name !== 'NotFoundError') throw error;
        }
      }
      const fileHandle = await directory.getFileHandle(fileName, { create: true });
      createdByThisRun = true;
      const writable = await fileHandle.createWritable();
      const exportOptions = {
        storage: localStorage,
        description,
        isProtection
      };
      if (options && options.dependencyFallback) {
        exportOptions.dependencyFallback = options.dependencyFallback;
      }
      const written = await LocalBackupCenterCore.exportStylePacksTo(writable, exportOptions);
      if (written.category !== 'style_packs' || written.written !== true) {
        throw new Error('样式包备份写入结果与本次任务不一致。');
      }
      const file = await fileHandle.getFile();
      const verified = await BackdropPhase0ArchiveRestore.verify(file);
      if (!verified.valid || verified.headerIntegrity !== 'sha256' ||
          verified.header.formatVersion !== 3 ||
          verified.header.categoryBackup?.category !== 'style_packs' ||
          verified.header.categoryBackup?.backupId !== written.backupId) {
        throw new Error('样式包备份文件写入后完整性验证失败。');
      }
      const meta = {
        version: 1,
        category: 'style_packs',
        backupId: written.backupId,
        createdAt: written.createdAt,
        description: written.description,
        fileName,
        byteLength: file.size,
        recordCount: verified.recordCount,
        chunkCount: verified.chunkCount,
        verified: true,
        verifiedAt: new Date().toISOString(),
        isProtection: Boolean(isProtection)
      };
      await writeJsonFile(directory, metaName, meta);
      return { meta, file };
    } catch (error) {
      if (createdByThisRun) {
        try { await directory.removeEntry(fileName); } catch (_) {}
        try { await directory.removeEntry(metaName); } catch (_) {}
      }
      throw error;
    }
  }

  async function backupEffects() {
    if (state.busy) return;
    if (state.pendingJournal) { status.textContent = '存在未完成的底衬恢复，请先恢复保护版本。'; return; }
    if (!state.directory) {
      status.textContent = '请先点击“选择备份文件夹”。';
      return;
    }
    const permissionRequest = requestDirectoryPermission(state.directory);
    state.busy = true;
    setButtons();
    try {
      const directory = await permissionRequest;
      status.textContent = '正在备份特效……请暂时不要在其他设计器窗口修改特效。';
      const meta = await createEffectsBackup(directory, note.value, false);
      note.value = '';
      const successMessage = '特效备份成功并通过完整性验证。\n时间：' + new Date(meta.createdAt).toLocaleString() + '\n记录：' + meta.recordCount + '条\n说明：' + (meta.description || '（未填写）');
      await refreshHistoryWithPermission(directory, true);
      status.textContent = successMessage;
    } catch (error) {
      status.textContent = '特效备份失败：' + error.message + '\n没有把失败文件登记为有效备份。';
    } finally {
      state.busy = false;
      setButtons();
    }
  }

  async function backupBackdrops() {
    if (state.busy) return;
    if (state.pendingJournal) { status.textContent = '存在未完成的底衬恢复，请先恢复保护版本。'; return; }
    if (!state.directory) {
      status.textContent = '请先点击“选择备份文件夹”。';
      return;
    }
    const permissionRequest = requestDirectoryPermission(state.directory);
    state.busy = true;
    setButtons();
    try {
      const directory = await permissionRequest;
      status.textContent = '正在分段备份底衬图片、形状遮罩和CSS材质……请暂时不要在其他设计器窗口修改底衬。';
      const created = await createBackdropsBackup(directory, note.value, false);
      const meta = created.meta;
      note.value = '';
      const successMessage = '底衬备份成功并通过完整性验证。\n时间：' + new Date(meta.createdAt).toLocaleString() +
        '\n记录：' + meta.recordCount + '条\n分段：' + meta.chunkCount + '块\n说明：' + (meta.description || '（未填写）');
      await refreshHistoryWithPermission(directory, true);
      status.textContent = successMessage;
    } catch (error) {
      status.textContent = '底衬备份失败：' + error.message + '\n没有把失败文件登记为有效备份。';
    } finally {
      state.busy = false;
      setButtons();
    }
  }

  async function backupStylePacks() {
    if (state.busy) return;
    if (state.pendingJournal) { status.textContent = '存在未完成的分类恢复，请先恢复对应保护版本。'; return; }
    if (!state.directory) {
      status.textContent = '请先点击“选择备份文件夹”。';
      return;
    }
    const permissionRequest = requestDirectoryPermission(state.directory);
    state.busy = true;
    setButtons();
    try {
      const directory = await permissionRequest;
      status.textContent = '正在备份样式包、分类和配置……请暂时不要在其他设计器窗口修改样式包。';
      const created = await createStylePacksBackup(directory, note.value, false);
      const meta = created.meta;
      note.value = '';
      const successMessage = '样式包备份成功并通过完整性验证。\n时间：' + new Date(meta.createdAt).toLocaleString() +
        '\n记录：' + meta.recordCount + '条\n分段：' + meta.chunkCount + '块\n说明：' + (meta.description || '（未填写）');
      await refreshHistoryWithPermission(directory, true);
      status.textContent = successMessage;
    } catch (error) {
      status.textContent = '样式包备份失败：' + error.message + '\n没有把失败文件登记为有效备份。';
    } finally {
      state.busy = false;
      setButtons();
    }
  }

  function setButtons() {
    chooseFolderButton.disabled = state.busy;
    refreshButton.disabled = state.busy;
    backupButton.disabled = state.busy || !state.directory || Boolean(state.pendingJournal);
  }

  async function refreshHistory() {
    if (state.busy) return;
    if (!state.directory) {
      status.textContent = '请先选择本机备份文件夹。';
      return;
    }
    const permissionRequest = requestDirectoryPermission(state.directory);
    try {
      const directory = await permissionRequest;
      await refreshHistoryWithPermission(directory, true);
    } catch (error) {
      status.textContent = '读取历史记录失败：' + error.message;
    }
  }

  async function refreshHistoryWithPermission(directory, alreadyAuthorized = false) {
    if (!alreadyAuthorized) await requestDirectoryPermission(directory);
    const items = [];
    const sidecarNames = new Set();
    const indexedArchives = new Set();
    let recoveredOrphans = 0;
    let unreadableSidecars = 0;
    let incompleteArchives = 0;
    let invalidArchives = 0;
    for await (const [name, handle] of directory.entries()) {
      if (name.endsWith('.dycbak.meta.json') && handle.kind === 'file') {
        sidecarNames.add(name);
        try {
          const file = await handle.getFile();
          const meta = JSON.parse(await file.text());
          if (!meta || meta.version !== 1 || !['effects', 'backdrops', 'style_packs'].includes(meta.category) ||
              typeof meta.backupId !== 'string' || typeof meta.fileName !== 'string' ||
              !meta.fileName.endsWith('.dycbak') || typeof meta.createdAt !== 'string' ||
              !Number.isFinite(Date.parse(meta.createdAt)) || typeof meta.description !== 'string' ||
              name !== meta.fileName + '.meta.json') {
            unreadableSidecars++;
            continue;
          }
          let exists = false;
          let size = 0;
          try {
            const archiveHandle = await directory.getFileHandle(meta.fileName);
            const archiveFile = await archiveHandle.getFile();
            exists = archiveFile.size > 0;
            size = archiveFile.size;
          } catch (_) {}
          indexedArchives.add(meta.fileName);
          items.push({ ...meta, exists, actualByteLength: size, metaFileName: name });
        } catch (_) {
          unreadableSidecars++;
        }
      }
    }
    // Recover an archive whose write completed but whose sidecar was interrupted.
    for await (const [name, handle] of directory.entries()) {
      if (handle.kind !== 'file' || !name.endsWith('.dycbak') ||
          (!name.includes('-effects-') && !name.includes('-backdrops-') && !name.includes('-style-packs-')) || indexedArchives.has(name) || sidecarNames.has(name + '.meta.json')) continue;
      let file = null;
      try {
        file = await handle.getFile();
        if (!file || file.size === 0) {
          incompleteArchives++;
          continue;
        }
        const verified = await BackdropPhase0ArchiveRestore.verify(file);
        const archiveMeta = verified.header?.categoryBackup;
        if (!verified.valid || verified.headerIntegrity !== 'sha256') {
          invalidArchives++;
          continue;
        }
        if (!['effects', 'backdrops', 'style_packs'].includes(archiveMeta?.category) ||
            (archiveMeta.category === 'effects' && !name.includes('-effects-')) ||
            (archiveMeta.category === 'backdrops' && !name.includes('-backdrops-')) ||
            (archiveMeta.category === 'style_packs' && !name.includes('-style-packs-')) ||
            typeof archiveMeta.backupId !== 'string' ||
            typeof archiveMeta.createdAt !== 'string' || typeof archiveMeta.description !== 'string') continue;
        const recoveredAt = new Date().toISOString();
        const meta = {
          version: 1,
          category: archiveMeta.category,
          backupId: archiveMeta.backupId,
          createdAt: archiveMeta.createdAt,
          description: archiveMeta.description,
          fileName: name,
          byteLength: file.size,
          recordCount: verified.recordCount,
          chunkCount: verified.chunkCount,
          verified: true,
          verifiedAt: recoveredAt,
          isProtection: Boolean(archiveMeta.isProtection),
          origin: 'auto-recovered',
          recoveredAt
        };
        const metaFileName = name + '.meta.json';
        await writeJsonFile(directory, metaFileName, meta);
        indexedArchives.add(name);
        recoveredOrphans++;
        items.push({ ...meta, exists: true, actualByteLength: file.size, metaFileName });
      } catch (_) {
        if (file && file.size === 0) incompleteArchives++;
        else invalidArchives++;
      }
    }
    items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    state.history = items;
    renderHistory();
    folderLine.textContent = '备份位置：' + directory.name + ' · 历史版本：' + items.length + '份';
    const scanWarnings = [];
    if (recoveredOrphans) scanWarnings.push('已自动找回' + recoveredOrphans + '份缺少索引的完整备份。');
    if (incompleteArchives) scanWarnings.push('有' + incompleteArchives + '个未完成或空归档文件无法验证，未将其当作可恢复备份。');
    if (invalidArchives) scanWarnings.push('有' + invalidArchives + '个无法验证的归档文件，未将其当作可恢复备份。');
    if (unreadableSidecars) scanWarnings.push('有' + unreadableSidecars + '个索引文件无法读取，未将其当作可恢复备份。');
    status.textContent = '历史记录已刷新。恢复前仍会重新完整校验归档文件。' +
      (scanWarnings.length ? ' ' + scanWarnings.join(' ') : '');
  }
  function renderHistory() {
    history.replaceChildren();
    if (!state.history.length) {
      history.appendChild(el('p', { style: 'color:#64748b;margin:0;' }, '这个文件夹中还没有备份记录。'));
      return;
    }
    for (const meta of state.history) {
      const row = el('div', {
        style: 'border:1px solid #cbd5e1;border-radius:9px;padding:11px;display:grid;gap:6px;'
      });
      const categoryLabel = meta.category === 'effects' ? '特效' : (meta.category === 'backdrops' ? '底衬' : '样式包');
      const provenanceLabel = meta.origin === 'auto-recovered'
        ? ' · 自动找回'
        : (isLegacyRecoveredMeta(meta) ? ' · 旧版来源未记录（疑似自动找回）' : '');
      const title = el('strong', {}, new Date(meta.createdAt).toLocaleString() + (meta.isProtection ? ' · ' + categoryLabel + '恢复保护点' : ' · ' + categoryLabel) + provenanceLabel);
      const description = el('div', { style: 'color:#334155;overflow-wrap:anywhere;' },
        meta.description || '（未填写备份说明）');
      const details = el('div', { style: 'font-size:12px;color:#64748b;' },
        (meta.recordCount || 0) + '条记录 · ' + (meta.byteLength ? (meta.byteLength / (1024 * 1024)).toFixed(2) + 'MB · ' : '') + (meta.exists ? '备份文件存在，恢复时完整校验' : '备份文件缺失或为空'));
      const fileLine = el('div', { style: 'font-size:12px;color:#475569;overflow-wrap:anywhere;' }, '文件：' + meta.fileName);
      const rowActions = el('div', { style: 'display:flex;gap:7px;flex-wrap:wrap;' });
      const verifyButton = button('验证', () => verifyHistoryItem(meta));
      const isPendingProtection = Boolean(state.pendingJournal && !state.pendingJournal.invalid &&
        state.pendingJournal.protectionBackupId === meta.backupId && meta.category === state.pendingJournal.category && meta.isProtection);
      const canRestore = !state.pendingJournal || isPendingProtection;
      const restoreButton = button(isPendingProtection ? '恢复保护点' : (meta.isProtection ? '撤销恢复' : '恢复'), () => restoreHistoryItem(meta), true);
      const deleteButton = button('删除备份', () => deleteHistoryItem(meta));
      restoreButton.disabled = !meta.exists || !canRestore;
      deleteButton.disabled = Boolean(state.pendingJournal);
      verifyButton.disabled = !meta.exists;
      rowActions.append(verifyButton, restoreButton, deleteButton);
      row.append(title, description, details, fileLine, rowActions);
      history.appendChild(row);
    }
  }

  async function verifyHistoryItem(meta) {
    if (state.busy || !state.directory) return;
    const permissionRequest = requestDirectoryPermission(state.directory);
    state.busy = true;
    setButtons();
    try {
      const directory = await permissionRequest;
      const fileHandle = await directory.getFileHandle(meta.fileName);
      const file = await fileHandle.getFile();
      const result = await BackdropPhase0ArchiveRestore.verify(file);
      if (!result.valid || result.headerIntegrity !== 'sha256' ||
          result.header.categoryBackup?.category !== meta.category ||
          result.header.categoryBackup?.backupId !== meta.backupId ||
          result.header.categoryBackup?.description !== meta.description) {
        throw new Error('归档内容与历史索引不一致或完整性验证失败。');
      }
      const next = { ...meta, verified: true, verifiedAt: new Date().toISOString(), recordCount: result.recordCount, chunkCount: result.chunkCount };
      await writeJsonFile(directory, meta.metaFileName, next);
      const successMessage = '验证通过：' + meta.fileName + '，共' + result.recordCount + '条记录。';
      await refreshHistoryWithPermission(directory, true);
      status.textContent = successMessage;
    } catch (error) {
      status.textContent = '备份验证失败：' + error.message;
    } finally {
      state.busy = false;
      setButtons();
    }
  }

  async function restoreHistoryItem(meta) {
    if (state.busy || !state.directory || !meta.exists) return;
    const isJournalRecovery = Boolean(state.pendingJournal && !state.pendingJournal.invalid &&
      state.pendingJournal.protectionBackupId === meta.backupId && meta.category === state.pendingJournal.category && meta.isProtection);
    if (state.pendingJournal && !isJournalRecovery) {
      const pendingLabel = state.pendingJournal.category === 'backdrops' ? '底衬' : '样式包';
      status.textContent = '存在未完成的' + pendingLabel + '恢复。只能先恢复对应的保护版本，其他备份和删除操作暂时停用。';
      return;
    }
    const isEffects = meta.category === 'effects';
    const isBackdrops = meta.category === 'backdrops';
    const isStylePacks = meta.category === 'style_packs';
    const categoryLabel = isEffects ? '特效' : (isBackdrops ? '底衬' : '样式包');
    const confirmMessage = isJournalRecovery
      ? '检测到上次' + categoryLabel + '恢复中断。现在将恢复到操作前的保护版本，撤销那次未完成的恢复。\n\n恢复后会保留其他类别数据。为避免破坏其他作品可能已引用的素材，上次恢复新增的依赖资源可能继续保留，不会自动删除。请确认继续。'
      : (isEffects
        ? '确定恢复这份特效备份吗？\n\n同ID特效会恢复到备份时的定义，可能改变作品中使用这些特效的显示。当前版本中新增的特效会隐藏保留，不直接删除。其他类别和作品记录不会被覆盖。恢复前会自动生成并验证保护版本。'
        : (isBackdrops
          ? '确定恢复这份底衬备份吗？\n\n底衬图片、形状遮罩和CSS材质会恢复到备份时的版本。当前版本新增的底衬资源会隐藏保留，不直接删除；已有作品引用继续可用。其他类别和作品记录不会被覆盖。恢复前会自动生成并验证保护版本。'
          : '确定恢复这份样式包备份吗？\n\n备份中的样式包会恢复；当前独有风格包和分类会保留。只补齐这些样式包实际引用的自定义特效、图片/形状底衬、CSS底衬和背景图片。已有同内容资源优先复用；同ID不同内容不会覆盖当前资源，而会分配新ID并同步改写样式包引用；缺失资源从归档补齐。不会删除当前独有资源或改动作品数据。恢复前会自动生成并验证保护版本。'));
    if (!window.confirm(confirmMessage)) return;
    const permissionRequest = requestDirectoryPermission(state.directory);
    state.busy = true;
    setButtons();
    let directory = null;
    try {
      directory = await permissionRequest;
      const fileHandle = await directory.getFileHandle(meta.fileName);
      const file = await fileHandle.getFile();
      status.textContent = isJournalRecovery ? '正在恢复上次操作前的' + categoryLabel + '保护版本……' : '正在验证' + categoryLabel + '备份并创建恢复前保护点……';
      let restored;
      if (isEffects) {
        restored = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(file, {
          storage: localStorage,
          expectedBackupId: meta.backupId,
          expectedDescription: meta.description,
          createProtection: async () => {
            const protection = await createEffectsBackup(directory, '恢复前保护点 · 特效', true);
            state.lastProtection = protection;
            return { ...protection, verified: true, category: 'effects' };
          }
        });
      } else if (isBackdrops) {
        const restoreOptions = {
          storage: localStorage, expectedBackupId: meta.backupId,
          expectedDescription: meta.description, expectedFileName: meta.fileName, isJournalRecovery
        };
        if (!isJournalRecovery) {
          restoreOptions.createProtection = async () => {
            const protection = await createBackdropsBackup(directory, '恢复前保护点 · 底衬', true);
            state.lastProtection = protection.meta;
            return { ...protection.meta, file: protection.file, verified: true, category: 'backdrops' };
          };
        }
        restored = await LocalBackupCenterBackdropsRestore.restoreBackdropsFrom(file, restoreOptions);
      } else {
        const restoreOptions = {
          storage: localStorage, expectedBackupId: meta.backupId,
          expectedDescription: meta.description, expectedFileName: meta.fileName, isJournalRecovery
        };
        if (!isJournalRecovery) {
          restoreOptions.createProtection = async (protectionOptions = {}) => {
            const protection = await createStylePacksBackup(
              directory, '恢复前保护点 · 样式包', true,
              protectionOptions && protectionOptions.dependencyFallback
                ? { dependencyFallback: protectionOptions.dependencyFallback } : {}
            );
            state.lastProtection = protection.meta;
            return { ...protection.meta, file: protection.file, verified: true, category: 'style_packs' };
          };
        }
        restored = await LocalBackupCenterStylePacksRestore.restoreStylePacksFrom(file, restoreOptions);
      }
      if (!isEffects) refreshPendingJournal();
      let successMessage;
      if (isEffects) {
        successMessage = '特效恢复成功。\n恢复版本：' + meta.fileName + '\n恢复特效：' + restored.restoredEffectCount + '款' +
          '\n当前新增特效：' + restored.retainedHiddenEffectCount + '款（已隐藏保留）' +
          '\n恢复前保护点：' + restored.protection.fileName + '\n如需撤销，可在历史版本中选择刚生成的“恢复保护点”。';
      } else if (restored.recovery) {
        successMessage = '上次中断的' + categoryLabel + '恢复已安全回到保护版本。\n原保护备份：' + meta.fileName;
      } else if (isBackdrops) {
        const repairedAssetCount = restored.repairedAssetCount || 0;
        const reusedAssetCount = restored.reusedAssetCount || 0;
        const skippedAssetMapCount = restored.skippedAssetMapCount || 0;
        successMessage = '底衬恢复成功。\n图片/遮罩：' + restored.backdropCount + '项，CSS材质：' + restored.styleCount + '项' +
          '\n当前新增资源：' + restored.retainedHiddenBackdropCount + '项底衬、' + restored.retainedHiddenStyleCount + '项CSS材质（已隐藏保留）' +
          '\n资产映射补齐：补齐 ' + repairedAssetCount + ' 项，复用 ' + reusedAssetCount + ' 项' +
          (skippedAssetMapCount ? '，历史/无法重建映射保留 ' + skippedAssetMapCount + ' 项' : '') +
          '\n恢复前保护点：' + restored.protection.fileName + '\n如需撤销，可在历史版本中选择刚生成的“底衬恢复保护点”。';
      } else {
        const dependencies = restored.dependencySummary || {};
        successMessage = '样式包恢复成功。\n恢复风格包：' + restored.restoredPackCount + '款' +
          '\n当前独有风格包：' + restored.retainedCurrentOnlyPackCount + '款保留' +
          '\n依赖资源：新增 ' + (dependencies.addedCount || 0) + ' 项，复用 ' + (dependencies.reusedCount || 0) +
          ' 项，引用ID调整 ' + (dependencies.remappedCount || 0) + ' 项。' +
          '\n现有资源未被覆盖，当前独有资源保留，作品数据未改动。\n恢复前保护点：' + restored.protection.fileName +
          '\n如需撤销，可在历史版本中选择刚生成的“样式包恢复保护点”。';
      }
      if (!isEffects && restored.cleanupWarnings?.length) successMessage += '\n提示：有隔离暂存库未自动清理，请在阶段0隔离数据库管理中核对。';
      if (!isEffects && restored.uiWarning) successMessage += '\n数据已恢复，但界面刷新提示：' + restored.uiWarning;
      if (!isEffects && restored.journalWarning) successMessage += '\n恢复已完成，但恢复操作记录尚未清理；请重新打开备份中心核对。';
      await refreshHistoryWithPermission(directory, true);
      status.textContent = successMessage;
    } catch (error) {
      refreshPendingJournal();
      let historyRefreshWarning = null;
      if (directory) {
        try {
          await refreshHistoryWithPermission(directory, true);
        } catch (refreshError) {
          historyRefreshWarning = refreshError && refreshError.message ? refreshError.message : String(refreshError);
        }
      }
      status.textContent = categoryLabel + '恢复未完成：' + error.message +
        (historyRefreshWarning
          ? '\n历史列表自动刷新失败：' + historyRefreshWarning + '。请稍后点击“刷新历史记录”查看是否已生成恢复保护点。'
          : '');
    } finally {
      state.busy = false;
      setButtons();
    }
  }
  async function deleteHistoryItem(meta) {
    if (state.busy || !state.directory) return;
    if (state.pendingJournal) {
      status.textContent = '存在未完成的恢复操作，暂时禁止删除历史备份。';
      return;
    }
    const categoryLabel = meta.category === 'effects' ? '特效' : (meta.category === 'backdrops' ? '底衬' : '样式包');
    const protectionWarning = meta.isProtection
      ? '\n\n注意：这是恢复前保护点。删除后，将无法通过它撤销对应的恢复操作。'
      : '';
    const confirmMessage = '永久删除这份本机' + categoryLabel + '备份？\n' +
      '文件：' + meta.fileName + '\n' +
      '不会删除当前项目数据，也不会影响其他备份。' + protectionWarning;
    if (!window.confirm(confirmMessage)) return;
    const permissionRequest = requestDirectoryPermission(state.directory);
    state.busy = true;
    setButtons();
    try {
      const directory = await permissionRequest;
      if (!globalThis.LocalBackupCenterDelete ||
          typeof globalThis.LocalBackupCenterDelete.deleteBackupFiles !== 'function') {
        throw new Error('安全删除组件未加载，已停止删除。');
      }
      await LocalBackupCenterDelete.deleteBackupFiles(directory, meta);
      await refreshHistoryWithPermission(directory, true);
      status.textContent = '所选备份及其历史索引已删除；当前项目数据和其他备份未修改。';
    } catch (error) {
      try { await refreshHistoryWithPermission(state.directory, true); } catch (_) {}
      status.textContent = '删除备份未完成：' + error.message +
        '\n如果归档文件仍存在，刷新历史记录后会重新核验并找回，不会把未删除文件误报为已删除。';
    } finally {
      state.busy = false;
      setButtons();
    }
  }

  window.addEventListener('storage', event => {
    if (event.key === 'douyin_local_backup_center_pending_restore_v1') refreshPendingJournal();
  });

  async function mount() {
    document.body.append(launcher, panel);
    try {
      const handle = await loadDirectoryHandle();
      if (handle && handle.kind === 'directory' && typeof handle.requestPermission === 'function') {
        state.directory = handle;
        folderLine.textContent = '已保存备份位置：' + handle.name + '（点击刷新历史时检查授权）';
      } else if (handle) {
        folderLine.textContent = '原备份文件夹授权需要重新选择；历史备份文件不会因此被删除。';
      }
    } catch (error) {
      folderLine.textContent = '尚未读取备份文件夹设置：' + error.message;
    }
    refreshPendingJournal();
    setButtons();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  } else {
    mount();
  }
})();
