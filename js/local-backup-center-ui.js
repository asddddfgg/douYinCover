/* Local Backup Center UI — currently exposes the verified effects category. */
(() => {
  'use strict';

  const PREFS_DB = 'douyin_local_backup_center_prefs_db';
  const PREFS_STORE = 'prefs';
  const DIRECTORY_KEY = 'backupDirectory';
  const state = { directory: null, history: [], historyStale: false, busy: false, lastProtection: null, category: 'effects', pendingJournal: null, historyFilter: 'all', historyQuery: '', historySort: 'newest', unrecognizedBackups: [], verificationFailures: new Set(), identityMismatches: new Set(), activeOperation: null };
  const CATEGORY_TOKENS = Object.freeze({ effects: 'effects', backdrops: 'backdrops', style_packs: 'style-packs' });

  function isStandardBackupFileName(category, fileName) {
    const token = CATEGORY_TOKENS[category];
    if (!token || typeof fileName !== 'string') return false;
    return new RegExp('^\\d{8}-\\d{6}-' + token +
      '-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.dycbak$', 'i').test(fileName);
  }

  // UI-05B-01: an archive name must carry exactly one category token, and it must match its metadata.
  function categoryFromFileName(fileName) {
    if (typeof fileName !== 'string') return null;
    const lower = fileName.toLowerCase();
    const matched = Object.keys(CATEGORY_TOKENS).filter(category => lower.includes('-' + CATEGORY_TOKENS[category] + '-'));
    return matched.length === 1 ? matched[0] : null;
  }

  function isLegacyRecoveredMeta(meta) {
    const token = CATEGORY_TOKENS[meta && meta.category];
    return Boolean(meta && token && !meta.origin &&
      typeof meta.fileName === 'string' && meta.fileName.endsWith('.dycbak') &&
      meta.fileName.includes('-' + token + '-') &&
      !isStandardBackupFileName(meta.category, meta.fileName) &&
      meta.verified === true && typeof meta.verifiedAt === 'string');
  }

  function formatHistoryTime(createdAt) {
    const date = new Date(createdAt);
    return Number.isNaN(date.getTime()) ? String(createdAt || '') : date.toLocaleString();
  }

  function formatHistoryVersion(meta) {
    const description = typeof meta.description === 'string' && meta.description.trim()
      ? meta.description.trim() : '（未填写备份说明）';
    return formatHistoryTime(meta.createdAt) + ' · ' + description;
  }

  function historySourceText(meta) {
    if (meta.origin === 'auto-recovered') return '自动找回（缺少索引的完整备份）';
    if (isLegacyRecoveredMeta(meta)) return '旧版来源未记录（疑似自动找回）';
    return '未记录';
  }

  // UI-03 fix: the undo hint must point at the protection point created by THIS restore.
  // Protection points of the same category share the same description, so the hint binds to the
  // actual archive file name returned by the restore module (visible in each row's 详情 -> 文件：).
  function buildUndoHint(protectionFileName, isUndoRestore) {
    let hint;
    if (protectionFileName) {
      hint = isUndoRestore
        ? '\n本次撤销前的状态已保存为新的保护点。如需回到撤销前的状态，请在历史记录中展开“详情”，找到“文件：' + protectionFileName + '”的记录，点击“撤销恢复”。'
        : '\n如需撤销本次恢复，请在历史记录中展开“详情”，找到“文件：' + protectionFileName + '”的记录，点击“撤销恢复”。';
    } else {
      hint = '\n本次恢复已生成恢复前保护点，但未能取得它的唯一标识。请在历史记录中展开“详情”，核对“类型：恢复前保护点”和“文件：”一栏，确认本次生成的保护版本后再点击“撤销恢复”。';
    }
    if (state.historyFilter !== 'all' || state.historyQuery.trim()) {
      hint += '\n提示：当前有类别筛选或搜索条件，如果历史记录里看不到该保护点，请先把类别切回“全部”并清空搜索关键词。';
    }
    return hint;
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
  const heading = el('h2', { style: 'margin:0;font-size:21px;' }, '本地备份中心');
  const closeButton = button('关闭', () => { panel.style.display = 'none'; });
  const headingRow = el('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:10px;' });
  headingRow.append(heading, closeButton);
  const intro = el('p', {
    style: 'margin:0 0 14px;padding:10px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;'
  }, '完全手动备份，不会自动备份，也不会上传云端。每次备份单独保存，不覆盖历史版本。');
  const pendingBanner = el('div', { style: 'display:none;margin:10px 0;padding:12px;border:1px solid #dc2626;background:#fef2f2;color:#991b1b;border-radius:8px;white-space:pre-wrap;' });
  const status = el('p', {
    role: 'status',
    style: 'white-space:pre-wrap;overflow-wrap:anywhere;margin:12px 0;color:#334155;'
  }, '请先选择保存位置，再点击“立即备份”。');

  // UI-04: backup creation follows one plain sequence:
  // 1) choose category -> 2) choose save folder -> 3) optional note -> 立即备份.
  const stepTitleStyle = 'margin:18px 0 8px;font-size:16px;';
  const categoryTitle = el('h3', { style: stepTitleStyle }, '1. 选择备份类别');
  const categoryTabs = el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin:8px 0;' });
  const effectsTab = button('特效', () => selectCategory('effects'), true);
  const backdropsTab = button('底衬', () => selectCategory('backdrops'));
  const stylePackTab = button('样式包', () => selectCategory('style_packs'));
  effectsTab.setAttribute('aria-pressed', 'true');
  backdropsTab.setAttribute('aria-pressed', 'false');
  stylePackTab.setAttribute('aria-pressed', 'false');
  categoryTabs.append(effectsTab, backdropsTab, stylePackTab);
  const category = el('div', {
    style: 'border:1px solid #93c5fd;background:#eff6ff;border-radius:9px;padding:12px;margin-bottom:12px;'
  });
  category.append(
    el('p', { style: 'margin:0;color:#475569;' },
      '将备份：你自定义的特效，以及隐藏、置顶、排序和分类偏好。不包含作品、底衬、贴纸或样式包。')
  );

  const folderTitle = el('h3', { style: stepTitleStyle }, '2. 选择保存位置');
  const folderRow = el('div', { style: 'display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin:8px 0;' });
  const folderLine = el('p', { style: 'margin:0;color:#475569;' }, '尚未选择本机备份文件夹。');
  const chooseFolderButton = button('选择备份文件夹', chooseFolder, true);
  folderRow.append(chooseFolderButton, folderLine);

  const noteLabel = el('label', { for: 'local-backup-center-note', style: 'display:block;font-weight:600;margin:18px 0 5px;font-size:16px;' }, '3. 填写备份说明（可选）');
  const note = el('textarea', {
    id: 'local-backup-center-note',
    rows: '3',
    maxlength: '500',
    placeholder: '例如：新增20款金色描边特效，调整文字发光效果',
    style: 'display:block;width:100%;box-sizing:border-box;border:1px solid #94a3b8;border-radius:7px;padding:9px;font:14px/1.5 system-ui,sans-serif;'
  });
  const backupButton = button('立即备份特效', backupSelectedCategory, true);
  const backupActions = el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin:10px 0 0;' });
  backupActions.append(backupButton);

  const historyTitle = el('h3', { style: 'margin:0;font-size:17px;' }, '历史版本');
  const refreshButton = button('刷新历史记录', refreshHistory);
  const historyHeader = el('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:12px;margin:24px 0 8px;' });
  historyHeader.append(historyTitle, refreshButton);
  const historyControls = el('div', {
    style: 'display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0 10px;'
  });
  const historyFilterLabel = el('label', {
    style: 'display:flex;align-items:center;gap:6px;color:#475569;font-size:13px;'
  }, '类别');
  const historyFilter = el('select', {
    'aria-label': '按备份类别筛选历史版本',
    style: 'padding:8px 10px;border:1px solid #94a3b8;border-radius:7px;background:#fff;color:#172033;font:13px/1.4 system-ui,sans-serif;'
  });
  historyFilter.append(
    el('option', { value: 'all' }, '全部'),
    el('option', { value: 'effects' }, '特效'),
    el('option', { value: 'backdrops' }, '底衬'),
    el('option', { value: 'style_packs' }, '样式包')
  );
  historyFilterLabel.append(historyFilter);
  const historySearch = el('input', {
    type: 'search',
    'aria-label': '搜索备份说明关键词',
    placeholder: '搜索备份说明关键词',
    style: 'min-width:200px;flex:1 1 220px;padding:8px 10px;border:1px solid #94a3b8;border-radius:7px;font:13px/1.4 system-ui,sans-serif;'
  });
  const historySortLabel = el('label', {
    style: 'display:flex;align-items:center;gap:6px;color:#475569;font-size:13px;'
  }, '排序');
  const historySort = el('select', {
    'aria-label': '历史版本按时间排序',
    style: 'padding:8px 10px;border:1px solid #94a3b8;border-radius:7px;background:#fff;color:#172033;font:13px/1.4 system-ui,sans-serif;'
  });
  historySort.append(
    el('option', { value: 'newest' }, '最新在前'),
    el('option', { value: 'oldest' }, '最早在前')
  );
  historySortLabel.append(historySort);
  historyControls.append(historyFilterLabel, historySearch, historySortLabel);
  historyFilter.addEventListener('change', () => {
    state.historyFilter = ['effects', 'backdrops', 'style_packs'].includes(historyFilter.value) ? historyFilter.value : 'all';
    renderHistory();
  });
  historySearch.addEventListener('input', () => {
    state.historyQuery = historySearch.value || '';
    renderHistory();
  });
  historySort.addEventListener('change', () => {
    state.historySort = historySort.value === 'oldest' ? 'oldest' : 'newest';
    renderHistory();
  });
  const history = el('div', { style: 'display:grid;gap:8px;' });
  // UI-05B-01: unrecognized backup files are reported here with plain language. File names stay
  // inside a collapsed details block so technical details never crowd the main history view.
  const scanAnomalyNotice = el('div', {
    style: 'display:none;margin-top:10px;padding:10px;border:1px solid #f59e0b;background:#fffbeb;color:#78350f;border-radius:8px;overflow-wrap:anywhere;'
  });
  card.append(headingRow, intro, pendingBanner, categoryTitle, categoryTabs, category, folderTitle, folderRow, noteLabel, note,
    backupActions, status, historyHeader, historyControls, history, scanAnomalyNotice);
  panel.append(card);

  const launcher = button('本地备份中心', () => { panel.style.display = 'block'; });
  launcher.id = 'local-backup-center-launcher';
  launcher.style.cssText += 'position:fixed;right:16px;bottom:16px;z-index:2147483000;box-shadow:0 3px 12px #0003;';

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

  function markHistoryStale(handle) {
    if (state.directory !== handle) return;
    state.historyStale = true;
    folderLine.textContent = '备份位置：' + handle.name + '（需要重新授权或刷新历史记录；当前记录暂不可操作）';
    setButtons();
  }

  async function requestDirectoryPermission(handle) {
    if (!handle || handle.kind !== 'directory' || typeof handle.requestPermission !== 'function') {
      markHistoryStale(handle);
      throw new Error('备份文件夹授权不可用，请重新选择本机文件夹。');
    }
    let permission;
    try {
      permission = await handle.requestPermission({ mode: 'readwrite' });
    } catch (error) {
      markHistoryStale(handle);
      throw error;
    }
    if (permission !== 'granted') {
      markHistoryStale(handle);
      throw new Error('没有获得备份文件夹读写权限。');
    }
    return handle;
  }

  async function chooseFolder() {
    if (state.busy) return;
    if (typeof window.showDirectoryPicker !== 'function') {
      status.textContent = '当前浏览器不支持本机文件夹访问，请使用最新版 Chrome 或 Edge。备份只会保存在你选择的本机文件夹，不会上传云端。';
      return;
    }
    let picker;
    try {
      // Must be invoked synchronously from this button click.
      picker = window.showDirectoryPicker({ mode: 'readwrite' });
    } catch (error) {
      logOperationFailure('folder-picker', '备份文件夹', error);
      status.textContent = '无法打开文件夹选择器，请检查浏览器权限后重试。';
      return;
    }
    let handle;
    try {
      handle = await picker;
      const permissionRequest = handle.requestPermission({ mode: 'readwrite' });
      const permission = await permissionRequest;
      if (permission !== 'granted') throw new Error('没有获得文件夹读写权限。');
      await saveDirectoryHandle(handle);
      state.directory = handle;
      state.historyStale = true;
      setButtons();
      folderLine.textContent = '备份位置：' + handle.name;
      status.textContent = '已选择保存文件夹。历史版本会保存在这个本机文件夹中。';
    } catch (error) {
      if (error && error.name === 'AbortError') {
        status.textContent = '已取消选择文件夹，没有写入任何文件。';
      } else {
        logOperationFailure('folder-selection', '备份文件夹', error);
        const denied = Boolean(error && (error.name === 'NotAllowedError' || error.name === 'SecurityError' || /权限|授权/.test(error.message || '')));
        status.textContent = denied
          ? '选择文件夹失败：没有获得文件夹读写权限。请重新点击“选择备份文件夹”并允许访问该文件夹。'
          : '选择文件夹失败：无法确认备份文件夹访问权限，请重试。';
      }
      return;
    }
    // UI-05A F4: the folder is already selected, saved and active. The first history scan is a
    // separate stage: its failure must not be reported as a folder-selection failure, must not clear
    // the saved handle, and must not ask the user to pick the folder again.
    try {
      await refreshHistoryWithPermission(handle);
    } catch (error) {
      status.textContent += '\n' + historyRefreshFailureNotice(error, '备份历史');';
    }
  }

  function journalCategoryLabel(category) {
    return category === 'effects' ? '特效' : (category === 'backdrops' ? '底衬' : '样式包');
  }

  function hasValidJournalStructure(journal) {
    if (!journal || typeof journal !== 'object' || Array.isArray(journal)) return false;
    if (journal.version !== 1 || !['effects', 'backdrops', 'style_packs'].includes(journal.category)) return false;
    // BD-RISK-177 UI: keep the original backdrops/style_packs shape semantics (empty protection
    // identity is still accepted as a gated journal); effects must carry a fully identifiable
    // protection point before any terminal cleanup or recovery button is exposed.
    if (typeof journal.protectionBackupId !== 'string' || typeof journal.protectionFileName !== 'string') return false;
    if (!Array.isArray(journal.stageDatabaseNames)) return false;
    if (!['applying', 'rollback-required', 'completed', 'rolled-back'].includes(journal.phase)) return false;
    if (journal.category === 'effects') {
      if (!journal.protectionBackupId || !journal.protectionFileName) return false;
      if (typeof journal.operationId !== 'string' || !journal.operationId) return false;
      if (typeof journal.targetBackupId !== 'string' || !journal.targetBackupId) return false;
      if (typeof journal.targetFileName !== 'string') return false;
      if (typeof journal.protectionDescription !== 'string' || !journal.protectionDescription) return false;
      if (typeof journal.startedAt !== 'string' || !journal.startedAt) return false;
      // New effects journals pin SHA-256 v1. Legacy SHA-256 journals without a
      // marker remain readable, but FNV and unknown algorithms must stay gated.
      if (journal.fingerprintAlgorithm !== undefined && journal.fingerprintAlgorithm !== 'sha256:v1') return false;
      if (journal.dataFingerprintVersion !== undefined && ![1, 2].includes(journal.dataFingerprintVersion)) return false;
      if (journal.restoreCompleted !== undefined && typeof journal.restoreCompleted !== 'boolean') return false;
      if (journal.rollbackCompleted !== undefined && typeof journal.rollbackCompleted !== 'boolean') return false;
      if (journal.restoreNotApplied !== undefined && typeof journal.restoreNotApplied !== 'boolean') return false;
      if (journal.restoreCompleted === true && (journal.rollbackCompleted === true || journal.restoreNotApplied === true)) return false;
      if (journal.rollbackCompleted === true && journal.restoreNotApplied === true) return false;
      if (journal.phase === 'rollback-required' &&
          (journal.rollbackCompleted === true || journal.restoreNotApplied === true)) return false;
      if (typeof journal.dataFingerprint !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(journal.dataFingerprint)) return false;
      if (!Array.isArray(journal.stageOwnership)) return false;
      const names = new Set(journal.stageDatabaseNames);
      const owned = new Set();
      for (const item of journal.stageOwnership) {
        if (!item || typeof item !== 'object' || Array.isArray(item) ||
            typeof item.name !== 'string' || !item.name ||
            !['douyin_effects_db', '__local_backup_center_settings__'].includes(item.sourceName) ||
            item.storeName !== (item.sourceName === 'douyin_effects_db' ? 'effects' : 'settings') ||
            typeof item.fingerprint !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(item.fingerprint) ||
            owned.has(item.name)) return false;
        owned.add(item.name);
      }
      if (owned.size !== names.size || Array.from(owned).some(name => !names.has(name))) return false;
    }
    return true;
  }

  function isValidPendingJournalShape(journal) {
    if (!hasValidJournalStructure(journal)) return false;
    if (journal.category === 'effects' &&
        ['completed', 'rolled-back'].includes(journal.phase) &&
        journal.stageDatabaseNames.length > 0) return true;
    return ['applying', 'rollback-required'].includes(journal.phase);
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
    if (hasValidJournalStructure(journal) && ['completed', 'rolled-back'].includes(journal.phase)) {
      if (journal.category !== 'effects' || journal.stageDatabaseNames.length === 0) {
        try { localStorage.removeItem('douyin_local_backup_center_pending_restore_v1'); } catch (_) {}
        state.pendingJournal = null;
        pendingBanner.style.display = 'none';
        pendingBanner.textContent = '';
        setButtons();
        renderHistory();
        return;
      }
      // A legacy terminal effects journal may still own undeleted stages.
      // Keep it visible and resumable instead of silently discarding its names.
      journal = {
        ...journal,
        phase: 'applying',
        restoreCompleted: journal.phase === 'completed',
        rollbackCompleted: journal.phase === 'rolled-back' && journal.restoreNotApplied !== true,
        restoreNotApplied: journal.phase === 'rolled-back' && journal.restoreNotApplied === true
      };
    }
    if (!isValidPendingJournalShape(journal)) {
      state.pendingJournal = { invalid: true };
      pendingBanner.style.display = 'block';
      pendingBanner.textContent = '发现格式异常的恢复操作记录。为保护数据，已暂停新的备份、恢复和删除操作。请勿修改相关类别数据，先联系维护人员处理。';
      setButtons();
      renderHistory();
      return;
    }
    state.pendingJournal = journal;
    pendingBanner.style.display = 'block';
    const pendingLabel = journalCategoryLabel(journal.category);
    pendingBanner.textContent = journal.restoreNotApplied === true
      ? '上次' + pendingLabel + '恢复在写入实时数据前已安全停止，未修改实时数据，仅剩临时隔离库清理。请再次选择同一保护点继续清理。\n保护备份：' + journal.protectionFileName
      : (journal.rollbackCompleted === true
        ? '上次' + pendingLabel + '恢复已回滚，实时数据已回到保护点，仅剩临时隔离库清理。请再次选择同一保护点继续清理；不会重新写入数据。\n保护备份：' + journal.protectionFileName
        : (journal.restoreCompleted === true
          ? '上次' + pendingLabel + '恢复的数据部分已完成，仅剩临时数据清理。请再次选择同一保护点继续清理；不会重复修改数据。\n保护备份：' + journal.protectionFileName
          : '检测到上次' + pendingLabel + '恢复未正常结束。当前' + pendingLabel + '可能处于部分恢复状态，请先恢复保护版本，不要继续编辑。\n保护备份：' +
            journal.protectionFileName + '\n请先选择原备份文件夹；若历史记录未显示，点击“刷新历史记录”，找到“' + pendingLabel + '恢复保护点”并点击“恢复保护点”。'));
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
      ? '将备份：你自定义的特效，以及隐藏、置顶、排序和分类偏好。不包含作品、底衬、贴纸或样式包。'
      : (isBackdrops
        ? '将备份：你上传的图片底衬、形状遮罩和自定义 CSS 底衬。不包含作品和其他类别数据。'
        : '将备份：风格包、分类和相关设置。恢复时会一并补齐样式包用到的特效、底衬和背景图片，不会覆盖你现有的资源。');
    category.replaceChildren(el('p', { style: 'margin:0;color:#475569;' }, description));
    backupButton.textContent = '立即备份' + categoryLabel;
    note.placeholder = isEffects
      ? '例如：新增20款金色描边特效，调整文字发光效果'
      : (isBackdrops ? '例如：新增5款渐变底衬，修改遮罩和CSS材质' : '例如：新增装修暖色风格包，调整分类和进化参数');
    for (const [tab, active] of [[effectsTab,isEffects],[backdropsTab,isBackdrops],[stylePackTab,isStylePacks]]) {
      tab.style.background = active ? '#1d4ed8' : '#fff';
      tab.style.color = active ? '#fff' : '#172033';
      tab.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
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
      return { meta, file };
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

  function pendingBackupBlockMessage() {
    if (state.pendingJournal && !state.pendingJournal.invalid) {
      const label = journalCategoryLabel(state.pendingJournal.category);
      if (state.pendingJournal.category === 'effects') {
        return '特效恢复尚未完成，请先恢复对应保护版本，再备份。';
      }
      return '存在未完成的' + label + '恢复，请先恢复对应保护版本，再备份。';
    }
    return '存在异常的恢复操作记录，请先处理后再备份。';
  }

  function backupFailureMessage(label, error) {
    const reason = error && error.message ? error.message : String(error);
    const permissionHint = /权限|授权/.test(reason) ? '\n请重新点击“选择备份文件夹”并允许访问该文件夹。' : '';
    return label + '备份失败：' + reason + permissionHint + '\n本次备份没有完成。';
  }

  function logOperationFailure(operation, label, error) {
    const detail = error && error.message ? error.message : String(error);
    try {
      if (globalThis.console && typeof globalThis.console.warn === 'function') {
        globalThis.console.warn('[local-backup-center] 操作失败诊断', {
          operation,
          category: label || null,
          errorName: error && error.name ? error.name : 'Error',
          message: detail
        });
      }
    } catch (_) {}
    return detail;
  }

  function userFacingOperationFailure(operation, label, error) {
    const detail = logOperationFailure(operation, label, error);
    const permissionDenied = /NotAllowedError|SecurityError|没有获得.*权限|权限被拒绝|permission denied/i.test(detail);
    if (operation === 'verify') {
      if (permissionDenied) return '备份验证未完成：没有获得备份文件夹读取权限。请重新授权后重试。';
      return '备份验证未通过：文件可能损坏、格式不受支持，或与历史索引不一致。未执行恢复，也未修改当前项目数据。';
    }
    if (operation === 'delete') {
      if (permissionDenied) return '删除备份未完成：没有获得备份文件夹访问权限。请重新授权并刷新历史记录。';
      if (/备份文件名与类别不匹配|备份索引与当前选中记录不一致|备份索引已不存在或无法读取|备份索引文件名不匹配/.test(detail)) {
        return '删除备份已停止：所选记录与当前文件不一致。请刷新历史记录后重新选择。';
      }
      return '删除备份未完成：系统无法确认所有相关文件均已删除。请刷新历史记录核对；仍存在的文件会继续保留，不会误报为已删除。';
    }
    if (operation === 'restore') {
      // Rollback/uncertain-journal state takes precedence over permission text.
      if (/回滚.*未完成|rollback-required|隔离暂存库|__phase0_restore__|保护版本恢复尚未完成/i.test(detail)) {
        return label + '恢复未完成：恢复现场和保护备份已保留。请暂停编辑，不要删除保护备份，并先恢复对应保护点。';
      }
      if (permissionDenied) return label + '恢复未完成：没有获得备份文件夹访问权限，尚未开始恢复。请重新授权后重试。';
      if (/已恢复.*保护版本|已自动回滚|已回滚到恢复前|当前数据已回滚/.test(detail)) {
        return label + '恢复未完成：系统已回到恢复前状态，保护备份仍保留。请检查后再重试。';
      }
      if (/归档|完整性|校验|验证|manifest|Header|Footer|Chunk|分段|损坏|不支持/i.test(detail)) {
        return label + '备份未通过完整性验证，本次恢复未执行。请保留原文件并选择其他有效备份。';
      }
      return label + '恢复未完成：系统已停止本次操作。请保留备份和保护点，核对后再重试。';
    }
    return '操作未完成。请保留现有备份并刷新历史记录核对状态。';
  }

  function historyRefreshFailureNotice(error, label) {
    logOperationFailure('history-refresh', label || '备份历史', error);
    return '历史列表刷新失败。请点击“刷新历史记录”核对最新状态。';
  }

  function backupSuccessMessage(label, meta) {
    return label + '备份成功。\n时间：' + new Date(meta.createdAt).toLocaleString() +
      '\n说明：' + (meta.description || '（未填写）');
  }

  async function finishBackup(directory, successMessage) {
    try {
      await refreshHistoryWithPermission(directory, true);
      status.textContent = successMessage;
    } catch (error) {
      status.textContent = successMessage + '\n' + historyRefreshFailureNotice(error, '备份历史');';
    }
  }

  async function backupEffects() {
    if (state.busy) return;
    if (state.pendingJournal) { status.textContent = pendingBackupBlockMessage(); return; }
    if (!state.directory) {
      status.textContent = '请先点击“选择备份文件夹”，选好保存位置后再备份。';
      return;
    }
    const permissionRequest = requestDirectoryPermission(state.directory);
    state.busy = true;
    setButtons();
    try {
      const directory = await permissionRequest;
      status.textContent = '正在备份特效……请暂时不要在其他设计器窗口修改特效。';
      const created = await createEffectsBackup(directory, note.value, false);
      note.value = '';
      await finishBackup(directory, backupSuccessMessage('特效', created.meta));
    } catch (error) {
      status.textContent = backupFailureMessage('特效', error);
    } finally {
      state.busy = false;
      setButtons();
    }
  }

  async function backupBackdrops() {
    if (state.busy) return;
    if (state.pendingJournal) { status.textContent = pendingBackupBlockMessage(); return; }
    if (!state.directory) {
      status.textContent = '请先点击“选择备份文件夹”，选好保存位置后再备份。';
      return;
    }
    const permissionRequest = requestDirectoryPermission(state.directory);
    state.busy = true;
    setButtons();
    try {
      const directory = await permissionRequest;
      status.textContent = '正在备份底衬图片、形状遮罩和 CSS 材质……请暂时不要在其他设计器窗口修改底衬。';
      const created = await createBackdropsBackup(directory, note.value, false);
      note.value = '';
      await finishBackup(directory, backupSuccessMessage('底衬', created.meta));
    } catch (error) {
      status.textContent = backupFailureMessage('底衬', error);
    } finally {
      state.busy = false;
      setButtons();
    }
  }

  async function backupStylePacks() {
    if (state.busy) return;
    if (state.pendingJournal) { status.textContent = pendingBackupBlockMessage(); return; }
    if (!state.directory) {
      status.textContent = '请先点击“选择备份文件夹”，选好保存位置后再备份。';
      return;
    }
    const permissionRequest = requestDirectoryPermission(state.directory);
    state.busy = true;
    setButtons();
    try {
      const directory = await permissionRequest;
      status.textContent = '正在备份样式包、分类和配置……请暂时不要在其他设计器窗口修改样式包。';
      const created = await createStylePacksBackup(directory, note.value, false);
      note.value = '';
      await finishBackup(directory, backupSuccessMessage('样式包', created.meta));
    } catch (error) {
      status.textContent = backupFailureMessage('样式包', error);
    } finally {
      state.busy = false;
      setButtons();
    }
  }

  // UI-06: row buttons follow the existing global state.busy mutex and the pending-journal gate.
  // The in-progress label is bound to the stable archive fileName, never to a list index, so
  // filtering, searching or sorting cannot move the busy state onto another record.
  function applyHistoryRowButtonState(meta, verifyButton, restoreButton, deleteButton) {
    const operation = state.activeOperation;
    const active = Boolean(operation && operation.fileName === meta.fileName);
    const busy = Boolean(state.busy);
    const isPendingProtection = Boolean(state.pendingJournal && !state.pendingJournal.invalid &&
      state.pendingJournal.protectionBackupId === meta.backupId && meta.category === state.pendingJournal.category && meta.isProtection &&
      (state.pendingJournal.category !== 'effects' || state.pendingJournal.protectionFileName === meta.fileName));
    const canRestore = !state.pendingJournal || isPendingProtection;
    verifyButton.textContent = active && operation.type === 'verify' ? '验证中…' : '验证';
    restoreButton.textContent = active && operation.type === 'restore'
      ? '恢复中…'
      : (isPendingProtection ? '恢复保护点' : (meta.isProtection ? '撤销恢复' : '恢复'));
    deleteButton.textContent = active && operation.type === 'delete' ? '删除中…' : '删除备份';
    verifyButton.disabled = !meta.exists || state.historyStale || busy;
    restoreButton.disabled = !meta.exists || meta.currentVerified === false || meta.identityMismatch === true || !canRestore || state.historyStale || busy;
    deleteButton.disabled = Boolean(state.pendingJournal) || meta.identityMismatch === true || state.historyStale || busy;
  }

  function updateHistoryRowButtons() {
    for (const row of history.querySelectorAll('div[data-file-name]')) {
      const fileName = row.getAttribute('data-file-name');
      const meta = state.history.find(item => item.fileName === fileName);
      if (!meta) continue;
      const verifyButton = row.querySelector('button[data-action="verify"]');
      const restoreButton = row.querySelector('button[data-action="restore"]');
      const deleteButton = row.querySelector('button[data-action="delete"]');
      if (verifyButton && restoreButton && deleteButton) {
        applyHistoryRowButtonState(meta, verifyButton, restoreButton, deleteButton);
      }
    }
  }

  function setButtons() {
    chooseFolderButton.disabled = state.busy;
    refreshButton.disabled = state.busy;
    note.disabled = state.busy;
    backupButton.disabled = state.busy || !state.directory || state.historyStale || Boolean(state.pendingJournal);
    updateHistoryRowButtons();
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
      status.textContent = historyRefreshFailureNotice(error, '备份历史');
      setButtons();
    }
  }

  async function refreshHistoryWithPermission(directory, alreadyAuthorized = false) {
    state.historyStale = true;
    if (state.directory === directory) {
      folderLine.textContent = '备份位置：' + directory.name + '（正在核对历史记录，暂不可操作）';
      setButtons();
    }
    try {
      await scanHistoryWithPermission(directory, alreadyAuthorized);
    } catch (error) {
      markHistoryStale(directory);
      throw error;
    }
  }

  function isIndexedArchiveIdentityMatch(meta, result) {
    if (!meta || !result || !result.header || !result.header.categoryBackup) return false;
    const archiveMeta = result.header.categoryBackup;
    if (archiveMeta.category !== meta.category ||
        archiveMeta.backupId !== meta.backupId ||
        archiveMeta.description !== meta.description) return false;
    if (archiveMeta.version !== undefined && archiveMeta.version !== 1) return false;
    if (archiveMeta.createdAt !== undefined && meta.createdAt !== undefined &&
        archiveMeta.createdAt !== meta.createdAt) return false;
    if (typeof archiveMeta.isProtection === 'boolean' && typeof meta.isProtection === 'boolean' &&
        archiveMeta.isProtection !== meta.isProtection) return false;
    return true;
  }

  function isIndexedArchiveVerificationMatch(file, meta, result) {
    // Version 1 remains readable, but its Header is not SHA-256 anchored.
    const supportedIntegrity = result && (result.headerIntegrity === 'sha256' || result.headerIntegrity === 'legacy-unanchored');
    return Boolean(file && meta && result && result.valid === true &&
      supportedIntegrity && isIndexedArchiveIdentityMatch(meta, result));
  }

  async function scanHistoryWithPermission(directory, alreadyAuthorized = false) {
    if (!alreadyAuthorized) await requestDirectoryPermission(directory);
    const items = [];
    const sidecarNames = new Set();
    const indexedArchives = new Set();
    let recoveredOrphans = 0;
    let unreadableSidecars = 0;
    let incompleteArchives = 0;
    let invalidArchives = 0;
    const unrecognizedArchives = new Set();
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
            const sidecarArchiveName = meta && typeof meta.fileName === 'string' && meta.fileName.endsWith('.dycbak') &&
              name === meta.fileName + '.meta.json' ? meta.fileName : name;
            unrecognizedArchives.add(sidecarArchiveName);
            continue;
          }
          // UI-05B-01: a sidecar whose archive name carries no category token, or a different
          // category token, is an unrecognized backup file: never show it as valid history.
          if (categoryFromFileName(meta.fileName) !== meta.category) {
            unrecognizedArchives.add(meta.fileName);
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
          // Listing history is intentionally lightweight. The sidecar's verified flag/time is
          // historical metadata only; never treat it as proof that the current file bytes are valid.
          // Current verification is tracked separately in memory and reset on every history scan.
          indexedArchives.add(meta.fileName);
          items.push({ ...meta, exists, currentVerified: state.verificationFailures.has(meta.fileName) ? false : null, currentIntegrity: null, identityMismatch: state.identityMismatches.has(meta.fileName), actualByteLength: size, metaFileName: name });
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
            categoryFromFileName(name) !== archiveMeta.category ||
            typeof archiveMeta.backupId !== 'string' ||
            typeof archiveMeta.createdAt !== 'string' ||
            !Number.isFinite(Date.parse(archiveMeta.createdAt)) ||
            typeof archiveMeta.description !== 'string') {
          unrecognizedArchives.add(name);
          continue;
        }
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
        items.push({ ...meta, exists: true, currentVerified: true, actualByteLength: file.size, metaFileName });
      } catch (_) {
        if (file && file.size === 0) incompleteArchives++;
        else invalidArchives++;
      }
    }
    items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    state.history = items;
    state.unrecognizedBackups = Array.from(unrecognizedArchives);
    renderHistory();
    renderScanAnomalyNotice();
    folderLine.textContent = '备份位置：' + directory.name + ' · 历史版本：' + items.length + '份';
    const scanWarnings = [];
    if (recoveredOrphans) scanWarnings.push('已自动找回' + recoveredOrphans + '份缺少索引的完整备份。');
    if (incompleteArchives) scanWarnings.push('有' + incompleteArchives + '个未完成或空归档文件无法验证，未将其当作可恢复备份。');
    if (invalidArchives) scanWarnings.push('有' + invalidArchives + '个无法验证的归档文件，未将其当作可恢复备份。');
    if (unreadableSidecars) scanWarnings.push('有' + unreadableSidecars + '个索引文件无法读取，未将其当作可恢复备份。');
    if (state.unrecognizedBackups.length) {
      scanWarnings.push('发现' + state.unrecognizedBackups.length + '个无法识别的备份文件，未将它们加入历史记录。这些文件没有被修改或删除。请核对文件后再处理。');
    }
    status.textContent = '历史记录已刷新。恢复前会再次核对备份文件。' +
      (scanWarnings.length ? ' ' + scanWarnings.join(' ') : '');
    state.historyStale = false;
    setButtons();
  }
  function visibleHistoryItems() {
    const query = state.historyQuery.trim().toLowerCase();
    return state.history
      .filter(meta => {
        if (state.historyFilter !== 'all' && meta.category !== state.historyFilter) return false;
        if (!query) return true;
        const description = typeof meta.description === 'string' ? meta.description : '';
        return description.toLowerCase().includes(query);
      })
      .sort((a, b) => {
        const left = String(a.createdAt || '');
        const right = String(b.createdAt || '');
        return state.historySort === 'oldest' ? left.localeCompare(right) : right.localeCompare(left);
      });
  }

  function renderScanAnomalyNotice() {
    const files = Array.isArray(state.unrecognizedBackups) ? state.unrecognizedBackups : [];
    scanAnomalyNotice.replaceChildren();
    if (!files.length) {
      scanAnomalyNotice.style.display = 'none';
      scanAnomalyNotice.removeAttribute('data-scan-anomalies');
      return;
    }
    scanAnomalyNotice.style.display = 'block';
    scanAnomalyNotice.setAttribute('data-scan-anomalies', String(files.length));
    scanAnomalyNotice.append(
      el('div', { style: 'margin:0 0 6px;' },
        '发现' + files.length + '个无法识别的备份文件，未将它们加入历史记录。这些文件没有被修改或删除。请核对文件后再处理。')
    );
    const details = el('details');
    details.append(el('summary', { style: 'cursor:pointer;font-size:12px;' }, '查看无法识别的文件（' + files.length + '）'));
    const list = el('ul', { style: 'margin:6px 0 0;padding-left:18px;font-size:12px;' });
    for (const fileName of files) list.append(el('li', {}, fileName));
    details.append(list);
    scanAnomalyNotice.append(details);
  }

  function renderHistory() {
    history.replaceChildren();
    if (!state.history.length) {
      history.appendChild(el('p', { style: 'color:#64748b;margin:0;' }, '这个文件夹中还没有备份记录。'));
      return;
    }
    const items = visibleHistoryItems();
    if (!items.length) {
      history.appendChild(el('p', { style: 'color:#64748b;margin:0;' }, '没有符合当前筛选或搜索条件的备份记录。'));
      return;
    }
    for (const meta of items) {
      const row = el('div', {
        style: 'border:1px solid #cbd5e1;border-radius:9px;padding:11px;display:grid;gap:6px;',
        'data-file-name': meta.fileName,
        'data-category': meta.category
      });
      const categoryLabel = meta.category === 'effects' ? '特效' : (meta.category === 'backdrops' ? '底衬' : '样式包');
      const title = el('strong', {}, formatHistoryTime(meta.createdAt) + ' · ' + categoryLabel);
      const description = el('div', { style: 'color:#334155;overflow-wrap:anywhere;' },
        meta.description || '（未填写备份说明）');
      const rowActions = el('div', { style: 'display:flex;gap:7px;flex-wrap:wrap;' });
      const verifyButton = button('验证', () => verifyHistoryItem(meta));
      const restoreButton = button('恢复', () => restoreHistoryItem(meta), true);
      const deleteButton = button('删除备份', () => deleteHistoryItem(meta));
      verifyButton.setAttribute('data-action', 'verify');
      restoreButton.setAttribute('data-action', 'restore');
      deleteButton.setAttribute('data-action', 'delete');
      applyHistoryRowButtonState(meta, verifyButton, restoreButton, deleteButton);
      rowActions.append(verifyButton, restoreButton, deleteButton);
      const details = el('details', { style: 'margin-top:2px;' });
      details.append(el('summary', { style: 'cursor:pointer;color:#475569;font-size:12px;' }, '详情'));
      const detailBody = el('div', {
        style: 'margin-top:6px;padding:8px;border:1px solid #e2e8f0;border-radius:7px;background:#f8fafc;display:grid;gap:4px;font-size:12px;color:#475569;overflow-wrap:anywhere;'
      });
      detailBody.append(
        el('div', { style: 'font-weight:600;color:#334155;' }, '技术详情'),
        el('div', {}, '文件：' + meta.fileName),
        el('div', {}, '来源：' + historySourceText(meta))
      );
      if (meta.origin === 'auto-recovered' && meta.recoveredAt) {
        detailBody.append(el('div', {}, '找回时间：' + formatHistoryTime(meta.recoveredAt)));
      }
      detailBody.append(
        el('div', {}, '类型：' + (meta.isProtection ? '恢复前保护点' : '普通备份')),
        el('div', {}, '记录中保存的上次校验：' + (meta.verified === true ? '已通过' : '未记录')),
        el('div', {}, '当前文件：' + (!meta.exists
          ? '备份文件缺失或为空，已禁用恢复'
          : (meta.identityMismatch === true
            ? '归档与历史索引身份不一致，已禁用恢复和删除；原文件未被修改'
            : (meta.currentVerified === true
              ? (meta.currentIntegrity === 'legacy-unanchored'
                  ? '旧格式结构校验通过（头部未包含SHA-256锚定）；恢复时仍会再次校验'
                  : '本次完整性验证通过；恢复时仍会再次校验')
              : (meta.currentVerified === false
                ? '本次验证未通过，已禁用恢复；原文件未被修改'
                : '尚未在本次历史刷新中重新验证；恢复前会再次完整校验'))))),
        el('div', {}, '记录数量：' + (meta.recordCount || 0) + '条')
      );
      if (meta.byteLength) detailBody.append(el('div', {}, '文件大小：' + (meta.byteLength / (1024 * 1024)).toFixed(2) + ' MB'));
      if (meta.verifiedAt) detailBody.append(el('div', {}, '记录中的校验时间：' + formatHistoryTime(meta.verifiedAt)));
      details.append(detailBody);
      row.append(title, description, rowActions, details);
      history.appendChild(row);
    }
  }

  async function verifyHistoryItem(meta) {
    if (state.busy || !state.directory) return;
    const permissionRequest = requestDirectoryPermission(state.directory);
    state.busy = true;
    state.activeOperation = { type: 'verify', fileName: meta.fileName };
    setButtons();
    try {
      let directory;
      let successMessage;
      let verificationResult = null;
      try {
        directory = await permissionRequest;
        const fileHandle = await directory.getFileHandle(meta.fileName);
        const file = await fileHandle.getFile();
        const result = await BackdropPhase0ArchiveRestore.verify(file);
        verificationResult = result;
        if (!isIndexedArchiveVerificationMatch(file, meta, result)) {
          throw new Error('归档内容与历史索引不一致或完整性验证失败。');
        }
        const { exists, currentVerified, actualByteLength, metaFileName, identityMismatch, ...sidecarMeta } = meta;
        const verifiedAt = new Date().toISOString();
        const next = { ...sidecarMeta, byteLength: file.size, verified: true, verifiedAt, recordCount: result.recordCount, chunkCount: result.chunkCount };
        await writeJsonFile(directory, meta.metaFileName, next);
        state.verificationFailures.delete(meta.fileName);
        state.identityMismatches.delete(meta.fileName);
        const current = state.history.find(item => item.fileName === meta.fileName);
        if (current) {
          current.currentVerified = true;
          current.currentIntegrity = result.headerIntegrity;
          current.identityMismatch = false;
          current.verified = true;
          current.verifiedAt = verifiedAt;
          current.byteLength = file.size;
          current.recordCount = result.recordCount;
          current.chunkCount = result.chunkCount;
          renderHistory();
          setButtons();
        }
        successMessage = result.headerIntegrity === 'legacy-unanchored'
          ? '旧格式结构校验通过：' + meta.fileName + '，共' + result.recordCount + '条记录。该格式未对头部使用SHA-256锚定；恢复前仍会再次完整校验。'
          : '验证通过：' + meta.fileName + '，共' + result.recordCount + '条记录。';
      } catch (error) {
        state.verificationFailures.add(meta.fileName);
        const current = state.history.find(item => item.fileName === meta.fileName);
        if (current) {
          current.currentVerified = false;
          current.currentIntegrity = verificationResult && verificationResult.headerIntegrity || null;
          if (verificationResult && verificationResult.header && verificationResult.header.categoryBackup &&
              !isIndexedArchiveIdentityMatch(meta, verificationResult)) {
            current.identityMismatch = true;
            state.identityMismatches.add(meta.fileName);
          }
          renderHistory();
          setButtons();
        }
        status.textContent = userFacingOperationFailure('verify', journalCategoryLabel(meta.category), error);
        return;
      }
      // UI-05A F1: verification already succeeded and its result is saved. A later history refresh
      // failure is a separate stage: it must never be reported as a verification failure, and must
      // never re-run verification or delete anything.
      let refreshError = null;
      try {
        await refreshHistoryWithPermission(directory, true);
        const refreshed = state.history.find(item => item.fileName === meta.fileName);
        if (refreshed) {
          state.verificationFailures.delete(meta.fileName);
          state.identityMismatches.delete(meta.fileName);
          refreshed.currentVerified = true;
          refreshed.currentIntegrity = verificationResult.headerIntegrity;
          refreshed.identityMismatch = false;
          renderHistory();
          setButtons();
        }
      } catch (error) {
        refreshError = error;
      }
      status.textContent = successMessage + (refreshError
        ? '\n' + historyRefreshFailureNotice(refreshError, journalCategoryLabel(meta.category))
        : '');
    } finally {
      state.busy = false;
      state.activeOperation = null;
      setButtons();
    }
  }

  async function restoreHistoryItem(meta) {
    if (state.busy || !state.directory || !meta.exists) return;
    const isJournalRecovery = Boolean(state.pendingJournal && !state.pendingJournal.invalid &&
      state.pendingJournal.protectionBackupId === meta.backupId && meta.category === state.pendingJournal.category && meta.isProtection &&
      (state.pendingJournal.category !== 'effects' || state.pendingJournal.protectionFileName === meta.fileName));
    if (state.pendingJournal && !isJournalRecovery) {
      const pendingLabel = journalCategoryLabel(state.pendingJournal.category);
      status.textContent = '存在未完成的' + pendingLabel + '恢复。只能先恢复对应的保护版本，其他备份和删除操作暂时停用。';
      return;
    }
    const isEffects = meta.category === 'effects';
    const isBackdrops = meta.category === 'backdrops';
    const isStylePacks = meta.category === 'style_packs';
    const categoryLabel = isEffects ? '特效' : (isBackdrops ? '底衬' : '样式包');
    const protectHint = '保护机制：恢复前系统会再次完整校验这份备份并建立保护版本；如果恢复失败，系统会自动尝试恢复到恢复前的状态，但无法保证在所有情况下都能完全还原。';
    const confirmMessage = isJournalRecovery
      ? '检测到上次' + categoryLabel + '恢复中断。现在将恢复到操作前的保护版本，撤销那次未完成的恢复。\n\n' +
        '恢复版本：' + formatHistoryVersion(meta) + '\n' +
        '只影响' + categoryLabel + '，其他类别数据会保留。为避免破坏其他作品可能已引用的素材，上次恢复新增的依赖资源可能继续保留，不会自动删除。请确认继续。'
      : (isEffects
        ? '确定恢复这份特效备份吗？\n\n' +
          '恢复版本：' + formatHistoryVersion(meta) + '\n' +
          '会影响：只恢复特效。同ID特效会回到备份时的定义，作品中使用这些特效的显示可能随之改变。\n' +
          '不会影响：其他类别和作品记录不会被覆盖；当前新增的特效会隐藏保留，不会直接删除。\n' + protectHint
        : (isBackdrops
          ? '确定恢复这份底衬备份吗？\n\n' +
            '恢复版本：' + formatHistoryVersion(meta) + '\n' +
            '会影响：只恢复底衬图片、形状遮罩和CSS材质到备份时的版本。\n' +
            '不会影响：其他类别和作品记录不会被覆盖；当前新增的底衬资源会隐藏保留，不会直接删除，已有作品引用继续可用。\n' + protectHint
          : '确定恢复这份样式包备份吗？\n\n' +
            '恢复版本：' + formatHistoryVersion(meta) + '\n' +
            '会影响：恢复备份中的样式包，并补齐这些样式包实际引用的自定义特效、图片/形状底衬、CSS底衬和背景图片。\n' +
            '不会影响：其他类别和作品数据不会被改动；当前独有的风格包和分类会保留；已有资源不会被覆盖——同内容资源优先复用，同ID但内容不同的资源不会覆盖当前资源，而是作为新资源补齐并自动更新样式包引用。\n' + protectHint));
    if (!window.confirm(confirmMessage)) return;
    const permissionRequest = requestDirectoryPermission(state.directory);
    state.busy = true;
    state.activeOperation = { type: 'restore', fileName: meta.fileName };
    setButtons();
    let directory = null;
    try {
      directory = await permissionRequest;
      const fileHandle = await directory.getFileHandle(meta.fileName);
      const file = await fileHandle.getFile();
      status.textContent = isJournalRecovery ? '正在恢复上次操作前的' + categoryLabel + '保护版本……' : '正在验证' + categoryLabel + '备份并创建恢复前保护点……';
      let restored;
      if (isEffects) {
        const restoreOptions = {
          storage: localStorage,
          expectedBackupId: meta.backupId,
          expectedDescription: meta.description,
          expectedFileName: meta.fileName,
          isJournalRecovery
        };
        if (!isJournalRecovery) {
          restoreOptions.createProtection = async () => {
            const protection = await createEffectsBackup(directory, '恢复前保护点 · 特效', true);
            state.lastProtection = protection.meta;
            return { ...protection.meta, file: protection.file, verified: true, category: 'effects' };
          };
        }
        restored = await LocalBackupCenterEffectsRestore.restoreEffectsFrom(file, restoreOptions);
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
      refreshPendingJournal();
      // UI-03 fix: the restore modules return the protection point they actually created
      // (normal success: full meta with fileName/backupId; interrupted recovery: fileName only).
      const protectionInfo = restored && restored.protection && typeof restored.protection === 'object' ? restored.protection : null;
      const protectionFileName = protectionInfo && typeof protectionInfo.fileName === 'string' && protectionInfo.fileName.trim()
        ? protectionInfo.fileName.trim() : '';
      const undoHint = buildUndoHint(protectionFileName, Boolean(meta.isProtection));
      const flowPending = restored.pendingCleanup === true || restored.pendingFinalize === true;
      let cleanupResult = null;
      if (flowPending && typeof LocalBackupCenterEffectsRestore.finishPendingCleanup === 'function') {
        try {
          cleanupResult = await LocalBackupCenterEffectsRestore.finishPendingCleanup({
            storage: localStorage,
            expectedOperationId: restored.operationId
          });
          refreshPendingJournal();
        } catch (_) {}
      }
      const stillPending = cleanupResult ? cleanupResult.completed !== true : flowPending;
      const rollbackCompleted = restored.rolledBack === true || (cleanupResult && cleanupResult.rolledBack === true);
      const restoreNotApplied = restored.restoreNotApplied === true || (cleanupResult && cleanupResult.restoreNotApplied === true);
      let successMessage;
      if (restoreNotApplied) {
        successMessage = stillPending
          ? '特效恢复在写入实时数据前已安全停止，实时数据未被修改；临时隔离库尚未清理完成。\n保护版本：' + formatHistoryVersion(meta)
          : '特效恢复在写入实时数据前已安全停止，实时数据未被修改；临时隔离库清理完成。\n保护版本：' + formatHistoryVersion(meta);
      } else if (rollbackCompleted) {
        successMessage = stillPending
          ? '特效恢复已回滚到恢复前保护点，但临时隔离库尚未清理完成。\n保护版本：' + formatHistoryVersion(meta)
          : '特效恢复已回滚到恢复前保护点，临时隔离库清理完成。\n保护版本：' + formatHistoryVersion(meta);
      } else if (restored.recovery) {
        successMessage = stillPending
          ? '上次中断的' + categoryLabel + '恢复已回到保护版本，但临时数据尚未清理完成。\n恢复版本：' + formatHistoryVersion(meta)
          : '上次中断的' + categoryLabel + '恢复已安全回到保护版本。\n恢复版本：' + formatHistoryVersion(meta);
      } else if (isEffects) {
        successMessage = stillPending
          ? '特效数据已恢复，但恢复流程尚未完全结束。\n恢复版本：' + formatHistoryVersion(meta) + undoHint
          : '特效恢复成功。\n恢复版本：' + formatHistoryVersion(meta) + undoHint;
      } else if (isBackdrops) {
        successMessage = '底衬恢复成功。\n恢复版本：' + formatHistoryVersion(meta) + undoHint;
      } else {
        successMessage = '样式包恢复成功。\n恢复版本：' + formatHistoryVersion(meta) + undoHint;
      }
      // UI-03: keep low-level diagnostics (cleanup / UI refresh / pending-record cleanup) for logs,
      // and only surface plain-language notices to ordinary users.
      const diagnostics = {
        cleanupWarnings: Array.isArray(restored.cleanupWarnings) ? restored.cleanupWarnings : [],
        uiWarning: restored.uiWarning || null,
        journalWarning: restored.journalWarning || null
      };
      if (diagnostics.cleanupWarnings.length || diagnostics.uiWarning || diagnostics.journalWarning) {
        console.warn('[local-backup-center] 恢复完成后的诊断信息', {
          category: meta.category,
          backupId: meta.backupId,
          cleanupWarnings: diagnostics.cleanupWarnings,
          uiWarning: diagnostics.uiWarning,
          journalWarning: diagnostics.journalWarning
        });
      }
      if (diagnostics.cleanupWarnings.length) successMessage += '\n提示：恢复已完成，但仍有临时恢复数据未能自动清理，不会影响当前数据。';
      if (diagnostics.uiWarning) successMessage += '\n数据已恢复，但界面刷新提示：' + diagnostics.uiWarning;
      if (diagnostics.journalWarning) successMessage += '\n恢复已完成，但恢复操作记录尚未清理；请重新打开备份中心核对。';
      if (stillPending) successMessage += '\n请重新选择同一保护点继续清理；系统不会重复修改已恢复的数据。';
      // UI-05A F3: the restore module already succeeded and successMessage (including the full undo
      // hint bound to this restore's protection point) is final. The history refresh is a separate
      // stage: its failure only appends a refresh notice and must never fall into the restore-failure
      // branch, call pending-journal compensation, or drop the protection identity.
      let refreshError = null;
      try {
        await refreshHistoryWithPermission(directory, true);
        const refreshed = state.history.find(item => item.fileName === meta.fileName);
        if (refreshed) {
          refreshed.currentVerified = true;
          renderHistory();
          setButtons();
        }
      } catch (error) {
        refreshError = error;
      }
      status.textContent = successMessage + (refreshError
        ? '\n' + historyRefreshFailureNotice(refreshError, categoryLabel)
        : '');
    } catch (error) {
      refreshPendingJournal();
      let historyRefreshError = null;
      if (directory) {
        try {
          await refreshHistoryWithPermission(directory, true);
        } catch (refreshError) {
          historyRefreshError = refreshError;
        }
      }
      const current = state.history.find(item => item.fileName === meta.fileName);
      const restoreErrorText = error && error.message ? error.message : String(error);
      if (current && /完整性|归档|SHA-256|Header|Chunk|历史记录.*不一致|完整有效/.test(restoreErrorText)) {
        current.currentVerified = false;
        state.verificationFailures.add(meta.fileName);
        if (/历史记录.*不一致/.test(restoreErrorText)) {
          current.identityMismatch = true;
          state.identityMismatches.add(meta.fileName);
        }
        renderHistory();
        setButtons();
      }
      status.textContent = userFacingOperationFailure('restore', categoryLabel, error) +
        (historyRefreshError
          ? '\n' + historyRefreshFailureNotice(historyRefreshError, categoryLabel)
          : '');
    } finally {
      state.busy = false;
      state.activeOperation = null;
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
    const description = typeof meta.description === 'string' && meta.description.trim()
      ? meta.description : '（未填写备份说明）';
    const protectionWarning = meta.isProtection
      ? '\n\n注意：这是恢复前保护点。删除后，将无法通过它撤销对应的恢复操作。'
      : '';
    const confirmMessage = '永久删除这份本机' + categoryLabel + '备份？\n' +
      '备份时间：' + formatHistoryTime(meta.createdAt) + '\n' +
      '备份类别：' + categoryLabel + '\n' +
      '备份说明：' + description + '\n' +
      '文件：' + meta.fileName + '\n' +
      '删除后无法恢复这份备份。不会删除当前项目数据，也不会影响其他备份。' + protectionWarning;
    if (!window.confirm(confirmMessage)) return;
    const permissionRequest = requestDirectoryPermission(state.directory);
    state.busy = true;
    state.activeOperation = { type: 'delete', fileName: meta.fileName };
    setButtons();
    try {
      let directory;
      try {
        directory = await permissionRequest;
        if (!globalThis.LocalBackupCenterDelete ||
            typeof globalThis.LocalBackupCenterDelete.deleteBackupFiles !== 'function') {
          throw new Error('安全删除组件未加载，已停止删除。');
        }
        await LocalBackupCenterDelete.deleteBackupFiles(directory, meta);
      } catch (error) {
        let refreshError = null;
        const permissionDenied = /NotAllowedError|SecurityError|没有获得.*权限|权限被拒绝|permission denied/i.test(
          error && error.message ? error.message : String(error)
        );
        if (!permissionDenied) {
          try { await refreshHistoryWithPermission(state.directory, true); }
          catch (refreshFailure) { refreshError = refreshFailure; }
        }
        status.textContent = userFacingOperationFailure('delete', categoryLabel, error) +
          '\n如果归档文件仍存在，刷新历史记录后会重新核验并找回，不会把未删除文件误报为已删除。' +
          (refreshError ? '\n' + historyRefreshFailureNotice(refreshError, categoryLabel) : '');
        return;
      }
      state.verificationFailures.delete(meta.fileName);
      state.identityMismatches.delete(meta.fileName);
      // UI-05A F2: deleteBackupFiles already succeeded. A later history refresh failure only adds a
      // refresh notice: it must never say the deletion is incomplete, contradict the deletion, or
      // delete anything again.
      let refreshError = null;
      try {
        await refreshHistoryWithPermission(directory, true);
      } catch (error) {
        refreshError = error;
      }
      status.textContent = '所选备份及其历史索引已删除；当前项目数据和其他备份未修改。' + (refreshError
        ? '\n' + historyRefreshFailureNotice(refreshError, categoryLabel)
        : '');
    } finally {
      state.busy = false;
      state.activeOperation = null;
      setButtons();
    }
  }

  window.addEventListener('storage', event => {
    if (event.key === 'douyin_local_backup_center_pending_restore_v1') refreshPendingJournal();
  });

  // UI-01: ordinary-user entry convergence. Phase 0 panels stay loaded and fully functional;
  // only their floating launchers are hidden from the main editor UI.
  function hidePhase0EntryLaunchers() {
    const targets = [];
    const quarantineLauncher = document.getElementById('backdrop-phase0-quarantine-launcher');
    if (quarantineLauncher) targets.push(quarantineLauncher);
    const auditPanel = document.querySelector('[role="dialog"][aria-label="底衬阶段0安全盘点与备份"]');
    const auditLauncher = auditPanel ? auditPanel.previousElementSibling : null;
    if (auditLauncher && auditLauncher.tagName === 'BUTTON' && auditLauncher.textContent.trim() === '底衬安全备份') {
      targets.push(auditLauncher);
    }
    for (const target of targets) {
      if (target === launcher || target.id === launcher.id) continue;
      target.hidden = true;
      target.style.display = 'none';
      target.setAttribute('aria-hidden', 'true');
      target.setAttribute('data-ui01-hidden', 'true');
    }
  }

  async function mount() {
    document.body.append(launcher, panel);
    hidePhase0EntryLaunchers();
    try {
      const handle = await loadDirectoryHandle();
      if (handle && handle.kind === 'directory' && typeof handle.requestPermission === 'function') {
        state.directory = handle;
        folderLine.textContent = '备份位置：' + handle.name + '（使用前会再次确认授权）';
      } else if (handle) {
        folderLine.textContent = '原备份文件夹授权需要重新选择；历史备份文件不会因此被删除。';
      }
    } catch (error) {
      logOperationFailure('folder-settings', '备份文件夹', error);
      folderLine.textContent = '无法读取备份文件夹设置，请重新选择备份文件夹。';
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
