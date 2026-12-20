/* Portable, self-contained JSON archive for custom backdrops only. */
(function (w) {
  'use strict';
  const FORMAT = 'douyin-custom-backdrops-portable';
  const VERSION = 1;
  const MAX_ITEMS = 1000;
  const MAX_ITEM_BYTES = 32 * 1024 * 1024;
  const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
  const IMPORT_JOURNAL_KEY = 'douyin_backdrop_portable_import_v1';
  const IMAGE_DB = 'douyin_backdrops_db', IMAGE_STORE = 'backdrops';
  const CSS_DB = 'douyin_custom_backdrop_styles_db', CSS_STORE = 'styles';

  function fail(message) { throw new Error(message); }
  function canonical(value) {
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    if (value && typeof value === 'object') return '{' + Object.keys(value).sort()
      .map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
    return JSON.stringify(value);
  }
  async function sha256(value) {
    if (!w.crypto || !w.crypto.subtle || typeof w.crypto.subtle.digest !== 'function')
      fail('当前浏览器不支持 SHA-256，已停止底衬导出/导入。');
    const bytes = new TextEncoder().encode(canonical(value));
    const digest = await w.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  }
  function portableStoredValue(row) {
    const copy = { ...row };
    delete copy.id;
    delete copy.portableArchiveSha256;
    delete copy.portableItemSha256;
    delete copy.portableImportId;
    delete copy.integritySha256;
    return copy;
  }
  function withLock(task) {
    const locks = w.navigator && w.navigator.locks;
    if (!locks || typeof locks.request !== 'function') fail('当前浏览器缺少安全写入锁，已停止导入。');
    return locks.request('local-backup-center-restore-v1', { mode: 'exclusive', ifAvailable: true }, async lock => {
      if (!lock) fail('另一个窗口正在修改或恢复底衬，请稍后重试。');
      const raw = w.localStorage.getItem('douyin_local_backup_center_pending_restore_v1');
      if (raw !== null) {
        let journal;
        try { journal = JSON.parse(raw); } catch (_) { fail('底衬恢复状态无法确认，已停止导入。'); }
        if (!journal || typeof journal !== 'object' || Array.isArray(journal) ||
            journal.version !== 1 ||
            !['effects', 'backdrops', 'style_packs'].includes(journal.category) ||
            !['applying', 'rollback-required', 'completed', 'rolled-back'].includes(journal.phase))
          fail('底衬恢复状态无法识别，已停止导入。');
        if ((journal.category === 'backdrops' || journal.category === 'style_packs') &&
            (journal.phase === 'applying' || journal.phase === 'rollback-required'))
          fail('底衬恢复尚未完成，已停止导入。');
      }
      await recoverPendingImportLocked();
      return task();
    });
  }
  function openExisting(name, storeName) {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onupgradeneeded = () => { try { request.transaction.abort(); } catch (_) {} };
      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(storeName)) { db.close(); reject(new Error('底衬数据库结构不完整：' + name)); return; }
        resolve(db);
      };
      request.onerror = () => reject(request.error || new Error('无法打开底衬数据库：' + name));
      request.onblocked = () => reject(new Error('底衬数据库正被其他页面占用：' + name));
    });
  }
  async function ensureStoresReady() {
    if (!w.BackdropDB || typeof w.BackdropDB.getAllBackdrops !== 'function' ||
        !w.CustomBackdropWorkshop || typeof w.CustomBackdropWorkshop.load !== 'function')
      fail('底衬素材库尚未就绪，无法导出或导入。');
    await Promise.all([
      w.BackdropDB.getAllBackdrops(),
      w.CustomBackdropWorkshop.load()
    ]);
  }
  function readAll(db, storeName) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly'), req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error || new Error('读取底衬数据失败'));
      tx.onabort = () => reject(tx.error || new Error('读取底衬事务中止'));
    });
  }
  function writeRows(db, storeName, rows, mode) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite'), store = tx.objectStore(storeName);
      try { rows.forEach(row => store[mode](row)); }
      catch (error) { try { tx.abort(); } catch (_) {} reject(error); return; }
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error('底衬写入失败'));
      tx.onabort = () => reject(tx.error || new Error('底衬写入已回滚'));
    });
  }
  async function recoverPendingImportLocked() {
    let raw;
    try { raw = w.localStorage.getItem(IMPORT_JOURNAL_KEY); }
    catch (_) { fail('无法读取底衬导入保护记录，已停止操作。'); }
    if (raw === null) return;
    let journal;
    try { journal = JSON.parse(raw); } catch (_) { fail('底衬导入保护记录损坏，已停止操作。'); }
    if (!journal || journal.version !== 1 || typeof journal.id !== 'string' ||
        !['applying', 'committed'].includes(journal.phase))
      fail('底衬导入保护记录格式异常，已停止操作。');
    const [imageDb, cssDb] = await Promise.all([
      openExisting(IMAGE_DB, IMAGE_STORE), openExisting(CSS_DB, CSS_STORE)
    ]);
    try {
      const [images, css] = await Promise.all([
        readAll(imageDb, IMAGE_STORE), readAll(cssDb, CSS_STORE)
      ]);
      const imageRows = images.filter(item => item && item.portableImportId === journal.id);
      const cssRows = css.filter(item => item && item.portableImportId === journal.id);
      if (journal.phase === 'applying') {
        if (imageRows.length) await writeRows(imageDb, IMAGE_STORE, imageRows.map(item => item.id), 'delete');
        if (cssRows.length) await writeRows(cssDb, CSS_STORE, cssRows.map(item => item.id), 'delete');
      } else {
        const cleanImages = imageRows.map(item => { const copy = { ...item }; delete copy.portableImportId; return copy; });
        const cleanCss = cssRows.map(item => { const copy = { ...item }; delete copy.portableImportId; return copy; });
        if (cleanImages.length) await writeRows(imageDb, IMAGE_STORE, cleanImages, 'put');
        if (cleanCss.length) await writeRows(cssDb, CSS_STORE, cleanCss, 'put');
      }
      w.localStorage.removeItem(IMPORT_JOURNAL_KEY);
      if (w.localStorage.getItem(IMPORT_JOURNAL_KEY) !== null)
        fail('底衬导入保护记录尚未完成清理。');
    } finally { imageDb.close(); cssDb.close(); }
  }
  async function addItemDigests(items) {
    const result = [];
    for (const item of items) result.push({ ...item, integritySha256: await sha256(item) });
    return result;
  }
  async function verifyItemDigests(items, label, expectedPrefix, allowedFields) {
    const clean = [];
    const allowed = new Set(allowedFields);
    const portableIdPattern = new RegExp('^' + expectedPrefix + '-[0-9]{6}
  function validateSvgDataUrl(dataUrl, index) {
    const prefix = 'data:image/svg+xml;utf8,';
    let source;
    try { source = decodeURIComponent(dataUrl.slice(prefix.length)); }
    catch (_) { fail('第 ' + (index + 1) + ' 个 SVG 底衬编码无效。'); }
    if (source.length > MAX_ITEM_BYTES) fail('SVG 底衬超过单项大小限制。');
    let doc;
    try { doc = new w.DOMParser().parseFromString(source, 'image/svg+xml'); }
    catch (_) { fail('第 ' + (index + 1) + ' 个 SVG 底衬无法解析。'); }
    if (!doc.documentElement || doc.documentElement.localName !== 'svg' ||
        doc.querySelector('parsererror,script,foreignObject,iframe,object,embed,image,use,animate,animateTransform,set,style'))
      fail('第 ' + (index + 1) + ' 个 SVG 底衬包含不允许的内容。');
    const elements = Array.from(doc.querySelectorAll('*'));
    for (const element of elements) {
      for (const attribute of Array.from(element.attributes || [])) {
        const name = attribute.name.toLowerCase(), value = attribute.value;
        if (name === 'xmlns' && value === 'http://www.w3.org/2000/svg') continue;
        if (name.startsWith('on') || name === 'href' || name === 'xlink:href' ||
            /javascript:|https?:|data:|@import|expression\s*\(/i.test(value) ||
            /url\s*\((?!\s*#)/i.test(value))
          fail('第 ' + (index + 1) + ' 个 SVG 底衬包含外部资源或脚本引用。');
      }
    }
    return source;
  }
  async function validateImage(item, index) {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        typeof item.name !== 'string' || !item.name.trim() ||
        typeof item.dataUrl !== 'string' ||
        !(/^data:image\/(?:png|jpeg|jpg|webp|gif|apng|avif|bmp|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/]+={0,2}$/i.test(item.dataUrl) ||
          /^data:image\/svg\+xml;utf8,/i.test(item.dataUrl) ||
          /^data:image\/svg\+xml;base64,[A-Za-z0-9+/]+={0,2}$/i.test(item.dataUrl)))
      fail('第 ' + (index + 1) + ' 个图片/蒙版底衬数据无效。');
    const comma = item.dataUrl.indexOf(',');
    if (/^data:image\/svg\+xml;utf8,/i.test(item.dataUrl)) {
      validateSvgDataUrl(item.dataUrl, index);
    } else {
      const encoded = item.dataUrl.slice(comma + 1);
      const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
      const binaryLength = Math.floor(encoded.length * 3 / 4) - padding;
      if (binaryLength > MAX_ITEM_BYTES) fail('图片/蒙版底衬超过单项大小限制。');
      if (/^data:image\/svg\+xml;base64,/i.test(item.dataUrl)) {
        let decoded, svgText;
        try {
          decoded = w.atob(encoded);
          const bytes = Uint8Array.from(decoded, character => character.charCodeAt(0));
          svgText = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch (_) { fail('第 ' + (index + 1) + ' 个 SVG 底衬不是有效 UTF-8。'); }
        validateSvgDataUrl('data:image/svg+xml;utf8,' + encodeURIComponent(svgText), index);
      }
    }
    const decoded = new w.Image();
    decoded.src = item.dataUrl;
    try { await decoded.decode(); }
    catch (_) { fail('第 ' + (index + 1) + ' 个图片/蒙版底衬无法解码，未写入素材库。'); }
    if (!decoded.naturalWidth || !decoded.naturalHeight ||
        decoded.naturalWidth > 32768 || decoded.naturalHeight > 32768 ||
        decoded.naturalWidth * decoded.naturalHeight > 100000000)
      fail('第 ' + (index + 1) + ' 个图片/蒙版底衬尺寸无效或超过安全限制。');
    const metadata = { ...item };
    delete metadata.id; delete metadata.integritySha256; delete metadata.portableImportId;
    delete metadata.portableArchiveSha256; delete metadata.portableItemSha256;
    if (metadata.backupArchived !== true) delete metadata.backupArchived;
    return {
      ...metadata,
      name: item.name.slice(0, 200), dataUrl: item.dataUrl, isMask: item.isMask === true,
      version: Math.max(1, Number(item.version) || 1),
      createdAt: Number(item.createdAt) || Date.now(),
      ...(Number(item.updatedAt) ? { updatedAt: Number(item.updatedAt) } : {}),
      ...(Number(item.deletedAt) ? { deletedAt: Number(item.deletedAt) } : {})
    };
  }
  function validateCss(item, index) {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        typeof item.name !== 'string' || typeof item.css !== 'string')
      fail('第 ' + (index + 1) + ' 个 CSS 底衬数据无效。');
    if (!w.CustomBackdropWorkshop || typeof w.CustomBackdropWorkshop.validatePayload !== 'function')
      fail('CSS 底衬安全校验器尚未就绪。');
    const clean = w.CustomBackdropWorkshop.validatePayload(JSON.stringify({
      format: 'douyin-custom-backdrop', version: 1, name: item.name,
      css: item.css, before: item.before || '', after: item.after || ''
    }))[0];
    const metadata = { ...item };
    delete metadata.id; delete metadata.integritySha256; delete metadata.portableImportId;
    delete metadata.portableArchiveSha256; delete metadata.portableItemSha256;
    if (metadata.backupArchived !== true) delete metadata.backupArchived;
    return {
      ...metadata,
      id: 'bcs-' + (w.crypto && typeof w.crypto.randomUUID === 'function' ? w.crypto.randomUUID() : fail('当前浏览器无法生成安全的底衬 ID。')),
      format: 'douyin-custom-backdrop', version: 1, name: clean.name,
      css: clean.css, before: clean.before || '', after: clean.after || '',
      createdAt: Number(item.createdAt) || Date.now(),
      updatedAt: Number(item.updatedAt) || Number(item.createdAt) || Date.now(),
      revision: Math.max(1, Number(item.revision) || 1),
      ...(Number(item.deletedAt) ? { deletedAt: Number(item.deletedAt) } : {})
    };
  }
  async function exportJson() {
    return withLock(async () => {
      await ensureStoresReady();
      const [imageDb, cssDb] = await Promise.all([
        openExisting(IMAGE_DB, IMAGE_STORE), openExisting(CSS_DB, CSS_STORE)
      ]);
      try {
        const [imagesRaw, cssRaw] = await Promise.all([
          readAll(imageDb, IMAGE_STORE), readAll(cssDb, CSS_STORE)
        ]);
        const images = imagesRaw.filter(x => x && !x.portableImportId).map((x, index) => {
          const copy = JSON.parse(JSON.stringify(x));
          delete copy.id; delete copy.portableId; delete copy.integritySha256;
          delete copy.portableImportId; delete copy.portableArchiveSha256; delete copy.portableItemSha256;
          copy.portableId = 'image-' + String(index + 1).padStart(6, '0'); return copy;
        });
        const css = cssRaw.filter(x => x && !x.portableImportId).map((x, index) => {
          const copy = JSON.parse(JSON.stringify(x));
          delete copy.id; delete copy.portableId; delete copy.integritySha256;
          delete copy.portableImportId; delete copy.portableArchiveSha256; delete copy.portableItemSha256;
          copy.portableId = 'css-' + String(index + 1).padStart(6, '0'); return copy;
        });
        if (images.length + css.length > MAX_ITEMS) fail('底衬数量超过 JSON 归档限制。');
        const payload = { images: await addItemDigests(images), css: await addItemDigests(css) };
        const encodedSize = images.reduce((sum, item) => sum + new TextEncoder().encode(item.dataUrl).byteLength, 0) +
          css.reduce((sum, item) => sum + new TextEncoder().encode(canonical(item)).byteLength, 0);
        if (encodedSize > MAX_TOTAL_BYTES) fail('底衬 JSON 归档超过总载荷大小限制。');
        const envelope = {
          format: FORMAT, version: VERSION, category: 'backdrops',
          exportedAt: new Date().toISOString(), count: images.length + css.length,
          manifest: { images: images.length, css: css.length },
          payload,
          sha256: await sha256({
            format: FORMAT, version: VERSION, category: 'backdrops', count: images.length + css.length,
            manifest: { images: images.length, css: css.length },
            imageDigests: payload.images.map(item => item.integritySha256),
            cssDigests: payload.css.map(item => item.integritySha256)
          })
        };
        const blob = new Blob([JSON.stringify(envelope, null, 2)], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob), link = document.createElement('a');
        try {
          link.href = url;
          link.download = 'douyin-custom-backdrops-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
          document.body.appendChild(link); link.click(); link.remove();
        } finally { setTimeout(() => URL.revokeObjectURL(url), 0); }
        return { count: envelope.count, images: images.length, css: css.length };
      } finally { imageDb.close(); cssDb.close(); }
    });
  }
  async function importJson(rawText) {
    if (typeof rawText !== 'string' || !rawText.trim()) fail('请选择底衬 JSON 文件。');
    if (rawText.length > MAX_TOTAL_BYTES * 1.5) fail('JSON 文件超过大小限制。');
    let parsed;
    try { parsed = JSON.parse(rawText); } catch (error) { fail('JSON 解析失败：' + error.message); }
    if (!parsed || parsed.format !== FORMAT || parsed.version !== VERSION ||
        parsed.category !== 'backdrops' || !parsed.payload ||
        !Array.isArray(parsed.payload.images) || !Array.isArray(parsed.payload.css) ||
        !parsed.manifest || parsed.manifest.images !== parsed.payload.images.length ||
        parsed.manifest.css !== parsed.payload.css.length ||
        parsed.count !== parsed.payload.images.length + parsed.payload.css.length ||
        !/^[a-f0-9]{64}$/.test(parsed.sha256 || ''))
      fail('底衬归档格式、类别或清单无效，未写入素材库。');
    if (parsed.count > MAX_ITEMS) fail('底衬数量超过导入限制。');
    const payload = parsed.payload;
    const expectedArchiveDigest = await sha256({
      format: FORMAT, version: VERSION, category: 'backdrops', count: parsed.count,
      manifest: parsed.manifest,
      imageDigests: payload.images.map(item => item && item.integritySha256),
      cssDigests: payload.css.map(item => item && item.integritySha256)
    });
    if (expectedArchiveDigest !== parsed.sha256) fail('归档 SHA-256 校验失败，文件可能已损坏或被修改。');
    const verifiedImages = await verifyItemDigests(payload.images, '图片/蒙版底衬', 'image', [
      'portableId', 'integritySha256', 'name', 'dataUrl', 'isMask', 'version',
      'createdAt', 'updatedAt', 'deletedAt', 'backupArchived'
    ]);
    const verifiedCss = await verifyItemDigests(payload.css, 'CSS 底衬', 'css', [
      'portableId', 'integritySha256', 'format', 'version', 'name', 'css', 'before',
      'after', 'createdAt', 'updatedAt', 'revision', 'deletedAt', 'backupArchived'
    ]);
    const portableIds = [...verifiedImages, ...verifiedCss].map(item => item.portableId);
    if (new Set(portableIds).size !== portableIds.length)
      fail('底衬归档包含重复的可移植素材标识，未写入素材库。');
    // Reject oversized archives before any image decoder can allocate pixel buffers.
    // Count the encoded payload representation, matching the exporter limit.
    let encodedPayloadBytes = 0;
    for (const item of verifiedImages) {
      encodedPayloadBytes += new TextEncoder().encode(item.dataUrl).byteLength;
      if (encodedPayloadBytes > MAX_TOTAL_BYTES) fail('底衬 JSON 归档超过总载荷大小限制。');
    }
    for (const item of verifiedCss) {
      encodedPayloadBytes += new TextEncoder().encode(canonical(item)).byteLength;
      if (encodedPayloadBytes > MAX_TOTAL_BYTES) fail('底衬 JSON 归档超过总载荷大小限制。');
    }
    const images = [];
    for (let index = 0; index < verifiedImages.length; index++) {
      images.push(await validateImage(verifiedImages[index], index));
    }
    const css = verifiedCss.map(validateCss);
    return withLock(async () => {
      await ensureStoresReady();
      const [imageDb, cssDb] = await Promise.all([
        openExisting(IMAGE_DB, IMAGE_STORE), openExisting(CSS_DB, CSS_STORE)
      ]);
      let committed = false;
      try {
        if (!w.crypto || typeof w.crypto.randomUUID !== 'function') fail('当前浏览器无法生成安全的导入操作编号。');
        const importId = w.crypto.randomUUID();
        const journal = { version: 1, id: importId, phase: 'applying' };
        const journalRaw = JSON.stringify(journal);
        try { w.localStorage.setItem(IMPORT_JOURNAL_KEY, journalRaw); }
        catch (_) { fail('无法写入底衬导入保护记录，未修改素材库。'); }
        if (w.localStorage.getItem(IMPORT_JOURNAL_KEY) !== journalRaw)
          fail('底衬导入保护记录读回不一致，未修改素材库。');
        const [existingImages, existingCss] = await Promise.all([
          readAll(imageDb, IMAGE_STORE), readAll(cssDb, CSS_STORE)
        ]);
        const imageRows = [], cssRows = [];
        const imageRuntimeIds = new Map(), cssRuntimeIds = new Map();
        const latestImageVersionByName = new Map();
        existingImages.forEach(item => {
          const key = String(item && item.name || '').trim().toLocaleLowerCase();
          latestImageVersionByName.set(key, Math.max(
            latestImageVersionByName.get(key) || 0, Number(item && item.version) || 1
          ));
        });
        const latestRevisionByName = new Map();
        existingCss.forEach(item => {
          const key = String(item && item.name || '').trim().toLocaleLowerCase();
          latestRevisionByName.set(key, Math.max(
            latestRevisionByName.get(key) || 0, Number(item && item.revision) || 1
          ));
        });
        for (const item of images) {
          const existing = existingImages.find(row => row &&
            row.portableArchiveSha256 === parsed.sha256 && row.portableId === item.portableId);
          if (existing) {
            const actualDigest = await sha256(portableStoredValue(existing));
            if (!existing.portableItemSha256 || actualDigest !== existing.portableItemSha256)
              fail('已导入的图片/蒙版底衬内容发生变化，拒绝覆盖或复用。');
            imageRuntimeIds.set(item.portableId, existing.id);
            continue;
          }
          const key = item.name.trim().toLocaleLowerCase();
          item.version = Math.max(Number(item.version) || 1, (latestImageVersionByName.get(key) || 0) + 1);
          latestImageVersionByName.set(key, item.version);
          const row = { ...item, portableArchiveSha256: parsed.sha256, portableImportId: importId };
          row.portableItemSha256 = await sha256(portableStoredValue(row));
          imageRows.push(row);
        }
        for (const item of css) {
          const existing = existingCss.find(row => row &&
            row.portableArchiveSha256 === parsed.sha256 && row.portableId === item.portableId);
          if (existing) {
            const actualDigest = await sha256(portableStoredValue(existing));
            if (!existing.portableItemSha256 || actualDigest !== existing.portableItemSha256)
              fail('已导入的 CSS 底衬内容发生变化，拒绝覆盖或复用。');
            cssRuntimeIds.set(item.portableId, existing.id);
            continue;
          }
          const key = item.name.trim().toLocaleLowerCase();
          item.revision = Math.max(Number(item.revision) || 1, (latestRevisionByName.get(key) || 0) + 1);
          latestRevisionByName.set(key, item.revision);
          const row = { ...item, portableArchiveSha256: parsed.sha256, portableImportId: importId };
          row.portableItemSha256 = await sha256(portableStoredValue(row));
          cssRows.push(row);
        }
        const imageTx = imageDb.transaction(IMAGE_STORE, 'readwrite');
        const imageStore = imageTx.objectStore(IMAGE_STORE);
        const imageDone = new Promise((resolve, reject) => {
          imageTx.oncomplete = resolve; imageTx.onerror = () => reject(imageTx.error);
          imageTx.onabort = () => reject(imageTx.error || new Error('图片底衬导入事务中止'));
        });
        imageRows.forEach(row => {
          const req = imageStore.add(row);
          req.onsuccess = () => {
            row.id = req.result;
            imageRuntimeIds.set(row.portableId, row.id);
          };
          req.onerror = () => { /* transaction aborts; journal recovery removes any committed sibling-store rows */ };
        });
        await imageDone;
        const cssTx = cssDb.transaction(CSS_STORE, 'readwrite'), cssStore = cssTx.objectStore(CSS_STORE);
        const cssDone = new Promise((resolve, reject) => {
          cssTx.oncomplete = resolve; cssTx.onerror = () => reject(cssTx.error);
          cssTx.onabort = () => reject(cssTx.error || new Error('CSS 底衬导入事务中止'));
        });
        cssRows.forEach(row => {
          cssStore.add(row);
          cssRuntimeIds.set(row.portableId, row.id);
        });
        await cssDone;
        journal.phase = 'committed';
        const committedRaw = JSON.stringify(journal);
        w.localStorage.setItem(IMPORT_JOURNAL_KEY, committedRaw);
        if (w.localStorage.getItem(IMPORT_JOURNAL_KEY) !== committedRaw)
          fail('底衬导入完成状态未能确认，导入现场已保留待恢复。');
        await recoverPendingImportLocked();
        committed = true;
        if (w.CustomBackdropWorkshop && typeof w.CustomBackdropWorkshop.load === 'function') {
          await w.CustomBackdropWorkshop.load();
          if (typeof w.CustomBackdropWorkshop.renderCards === 'function') w.CustomBackdropWorkshop.renderCards();
        }
        if (typeof w.renderBackdropGrid === 'function') await w.renderBackdropGrid();
        const idMap = {};
        imageRuntimeIds.forEach((id, portableId) => { idMap[portableId] = 'image:' + id; });
        cssRuntimeIds.forEach((id, portableId) => { idMap[portableId] = 'css:' + id; });
        return { images: images.length, css: css.length, count: images.length + css.length, idMap };
      } catch (error) {
        if (committed) fail('底衬已写入并完成完整性确认，但目录刷新失败；请刷新页面重新读取素材。原因：' + error.message);
        try { await recoverPendingImportLocked(); }
        catch (recoveryError) {
          fail('底衬导入未完成，保护现场已保留；下次打开底衬功能会继续恢复。原始错误：' +
            error.message + '；现场恢复错误：' + recoveryError.message);
        }
        throw error;
      } finally { imageDb.close(); cssDb.close(); }
    });
  }
  function bindUi() {
    const panel = document.getElementById('backdrop-panel-section');
    if (!panel || panel.dataset.portableJsonBound === '1') return;
    panel.dataset.portableJsonBound = '1';
    const row = document.createElement('div');
    row.className = 'backdrop-actions-row';
    row.style.marginTop = '6px';
    row.innerHTML = '<button type="button" class="btn btn-flex1" data-portable-export>导出完整 JSON</button>' +
      '<button type="button" class="btn btn-flex1" data-portable-import>导入完整 JSON</button>';
    const input = document.createElement('input');
    input.type = 'file'; input.accept = '.json,application/json'; input.hidden = true;
    panel.append(row, input);
    row.querySelector('[data-portable-export]').addEventListener('click', async event => {
      const button = event.currentTarget; button.disabled = true;
      try {
        const result = await exportJson();
        if (typeof w.showBgToast === 'function') w.showBgToast('已导出完整底衬 JSON：' + result.count + ' 项');
        else w.alert('已导出完整底衬 JSON：' + result.count + ' 项。');
      } catch (error) { w.alert('底衬 JSON 导出失败：' + error.message); }
      finally { button.disabled = false; }
    });
    row.querySelector('[data-portable-import]').addEventListener('click', () => input.click());
    input.addEventListener('change', async () => {
      const file = input.files && input.files[0]; input.value = '';
      if (!file) return;
      if (file.size > MAX_TOTAL_BYTES * 1.5) { w.alert('JSON 文件超过大小限制。'); return; }
      const button = row.querySelector('[data-portable-import]'); button.disabled = true;
      try {
        const result = await importJson(await file.text());
        w.alert('底衬 JSON 导入完成：图片/蒙版 ' + result.images + ' 项，CSS ' + result.css + ' 项。已生成新的本机素材 ID，原有素材和历史引用未覆盖。');
      } catch (error) { w.alert('底衬 JSON 导入失败：' + error.message); }
      finally { button.disabled = false; }
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindUi);
  else bindUi();
  Promise.resolve().then(() => {
    if (w.localStorage.getItem(IMPORT_JOURNAL_KEY) === null) return null;
    return withLock(async () => true);
  }).catch(error => {
    console.error('[BackdropPortableJson] 导入现场恢复未完成', error);
  });
  w.BackdropPortableJson = Object.freeze({ exportJson, importJson, format: FORMAT, version: VERSION });
})(window);
);
    for (let index = 0; index < items.length; index++) {
      const item = items[index];
      if (!item || typeof item !== 'object' || Array.isArray(item) ||
          !portableIdPattern.test(item.portableId || '') || !/^[a-f0-9]{64}$/.test(item.integritySha256 || ''))
        fail(label + '第 ' + (index + 1) + ' 项可移植标识或 SHA-256 无效。');
      const unknown = Object.keys(item).filter(key => !allowed.has(key));
      if (unknown.length) fail(label + '第 ' + (index + 1) + ' 项包含不支持的字段：' + unknown[0]);
      const copy = { ...item }; delete copy.integritySha256;
      if (await sha256(copy) !== item.integritySha256) fail(label + '第 ' + (index + 1) + ' 项 SHA-256 校验失败。');
      clean.push(copy);
    }
    return clean;
  }
  function validateSvgDataUrl(dataUrl, index) {
    const prefix = 'data:image/svg+xml;utf8,';
    let source;
    try { source = decodeURIComponent(dataUrl.slice(prefix.length)); }
    catch (_) { fail('第 ' + (index + 1) + ' 个 SVG 底衬编码无效。'); }
    if (source.length > MAX_ITEM_BYTES) fail('SVG 底衬超过单项大小限制。');
    let doc;
    try { doc = new w.DOMParser().parseFromString(source, 'image/svg+xml'); }
    catch (_) { fail('第 ' + (index + 1) + ' 个 SVG 底衬无法解析。'); }
    if (!doc.documentElement || doc.documentElement.localName !== 'svg' ||
        doc.querySelector('parsererror,script,foreignObject,iframe,object,embed,image,use,animate,animateTransform,set,style'))
      fail('第 ' + (index + 1) + ' 个 SVG 底衬包含不允许的内容。');
    const elements = Array.from(doc.querySelectorAll('*'));
    for (const element of elements) {
      for (const attribute of Array.from(element.attributes || [])) {
        const name = attribute.name.toLowerCase(), value = attribute.value;
        if (name === 'xmlns' && value === 'http://www.w3.org/2000/svg') continue;
        if (name.startsWith('on') || name === 'href' || name === 'xlink:href' ||
            /javascript:|https?:|data:|@import|expression\s*\(/i.test(value) ||
            /url\s*\((?!\s*#)/i.test(value))
          fail('第 ' + (index + 1) + ' 个 SVG 底衬包含外部资源或脚本引用。');
      }
    }
    return source;
  }
  async function validateImage(item, index) {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        typeof item.name !== 'string' || !item.name.trim() ||
        typeof item.dataUrl !== 'string' ||
        !(/^data:image\/(?:png|jpeg|jpg|webp|gif|apng|avif|bmp|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/]+={0,2}$/i.test(item.dataUrl) ||
          /^data:image\/svg\+xml;utf8,/i.test(item.dataUrl) ||
          /^data:image\/svg\+xml;base64,[A-Za-z0-9+/]+={0,2}$/i.test(item.dataUrl)))
      fail('第 ' + (index + 1) + ' 个图片/蒙版底衬数据无效。');
    const comma = item.dataUrl.indexOf(',');
    if (/^data:image\/svg\+xml;utf8,/i.test(item.dataUrl)) {
      validateSvgDataUrl(item.dataUrl, index);
    } else {
      const encoded = item.dataUrl.slice(comma + 1);
      const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
      const binaryLength = Math.floor(encoded.length * 3 / 4) - padding;
      if (binaryLength > MAX_ITEM_BYTES) fail('图片/蒙版底衬超过单项大小限制。');
      if (/^data:image\/svg\+xml;base64,/i.test(item.dataUrl)) {
        let decoded, svgText;
        try {
          decoded = w.atob(encoded);
          const bytes = Uint8Array.from(decoded, character => character.charCodeAt(0));
          svgText = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch (_) { fail('第 ' + (index + 1) + ' 个 SVG 底衬不是有效 UTF-8。'); }
        validateSvgDataUrl('data:image/svg+xml;utf8,' + encodeURIComponent(svgText), index);
      }
    }
    const decoded = new w.Image();
    decoded.src = item.dataUrl;
    try { await decoded.decode(); }
    catch (_) { fail('第 ' + (index + 1) + ' 个图片/蒙版底衬无法解码，未写入素材库。'); }
    if (!decoded.naturalWidth || !decoded.naturalHeight ||
        decoded.naturalWidth > 32768 || decoded.naturalHeight > 32768 ||
        decoded.naturalWidth * decoded.naturalHeight > 100000000)
      fail('第 ' + (index + 1) + ' 个图片/蒙版底衬尺寸无效或超过安全限制。');
    const metadata = { ...item };
    delete metadata.id; delete metadata.integritySha256; delete metadata.portableImportId;
    delete metadata.portableArchiveSha256; delete metadata.portableItemSha256;
    if (metadata.backupArchived !== true) delete metadata.backupArchived;
    return {
      ...metadata,
      name: item.name.slice(0, 200), dataUrl: item.dataUrl, isMask: item.isMask === true,
      version: Math.max(1, Number(item.version) || 1),
      createdAt: Number(item.createdAt) || Date.now(),
      ...(Number(item.updatedAt) ? { updatedAt: Number(item.updatedAt) } : {}),
      ...(Number(item.deletedAt) ? { deletedAt: Number(item.deletedAt) } : {})
    };
  }
  function validateCss(item, index) {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        typeof item.name !== 'string' || typeof item.css !== 'string')
      fail('第 ' + (index + 1) + ' 个 CSS 底衬数据无效。');
    if (!w.CustomBackdropWorkshop || typeof w.CustomBackdropWorkshop.validatePayload !== 'function')
      fail('CSS 底衬安全校验器尚未就绪。');
    const clean = w.CustomBackdropWorkshop.validatePayload(JSON.stringify({
      format: 'douyin-custom-backdrop', version: 1, name: item.name,
      css: item.css, before: item.before || '', after: item.after || ''
    }))[0];
    const metadata = { ...item };
    delete metadata.id; delete metadata.integritySha256; delete metadata.portableImportId;
    delete metadata.portableArchiveSha256; delete metadata.portableItemSha256;
    if (metadata.backupArchived !== true) delete metadata.backupArchived;
    return {
      ...metadata,
      id: 'bcs-' + (w.crypto && typeof w.crypto.randomUUID === 'function' ? w.crypto.randomUUID() : fail('当前浏览器无法生成安全的底衬 ID。')),
      format: 'douyin-custom-backdrop', version: 1, name: clean.name,
      css: clean.css, before: clean.before || '', after: clean.after || '',
      createdAt: Number(item.createdAt) || Date.now(),
      updatedAt: Number(item.updatedAt) || Number(item.createdAt) || Date.now(),
      revision: Math.max(1, Number(item.revision) || 1),
      ...(Number(item.deletedAt) ? { deletedAt: Number(item.deletedAt) } : {})
    };
  }
  async function exportJson() {
    return withLock(async () => {
      await ensureStoresReady();
      const [imageDb, cssDb] = await Promise.all([
        openExisting(IMAGE_DB, IMAGE_STORE), openExisting(CSS_DB, CSS_STORE)
      ]);
      try {
        const [imagesRaw, cssRaw] = await Promise.all([
          readAll(imageDb, IMAGE_STORE), readAll(cssDb, CSS_STORE)
        ]);
        const images = imagesRaw.filter(x => x && !x.portableImportId).map((x, index) => {
          const copy = JSON.parse(JSON.stringify(x));
          delete copy.id; delete copy.portableId; delete copy.integritySha256;
          delete copy.portableImportId; delete copy.portableArchiveSha256; delete copy.portableItemSha256;
          copy.portableId = 'image-' + String(index + 1).padStart(6, '0'); return copy;
        });
        const css = cssRaw.filter(x => x && !x.portableImportId).map((x, index) => {
          const copy = JSON.parse(JSON.stringify(x));
          delete copy.id; delete copy.portableId; delete copy.integritySha256;
          delete copy.portableImportId; delete copy.portableArchiveSha256; delete copy.portableItemSha256;
          copy.portableId = 'css-' + String(index + 1).padStart(6, '0'); return copy;
        });
        if (images.length + css.length > MAX_ITEMS) fail('底衬数量超过 JSON 归档限制。');
        const payload = { images: await addItemDigests(images), css: await addItemDigests(css) };
        const encodedSize = images.reduce((sum, item) => sum + new TextEncoder().encode(item.dataUrl).byteLength, 0) +
          css.reduce((sum, item) => sum + new TextEncoder().encode(canonical(item)).byteLength, 0);
        if (encodedSize > MAX_TOTAL_BYTES) fail('底衬 JSON 归档超过总载荷大小限制。');
        const envelope = {
          format: FORMAT, version: VERSION, category: 'backdrops',
          exportedAt: new Date().toISOString(), count: images.length + css.length,
          manifest: { images: images.length, css: css.length },
          payload,
          sha256: await sha256({
            format: FORMAT, version: VERSION, category: 'backdrops', count: images.length + css.length,
            manifest: { images: images.length, css: css.length },
            imageDigests: payload.images.map(item => item.integritySha256),
            cssDigests: payload.css.map(item => item.integritySha256)
          })
        };
        const blob = new Blob([JSON.stringify(envelope, null, 2)], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob), link = document.createElement('a');
        try {
          link.href = url;
          link.download = 'douyin-custom-backdrops-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
          document.body.appendChild(link); link.click(); link.remove();
        } finally { setTimeout(() => URL.revokeObjectURL(url), 0); }
        return { count: envelope.count, images: images.length, css: css.length };
      } finally { imageDb.close(); cssDb.close(); }
    });
  }
  async function importJson(rawText) {
    if (typeof rawText !== 'string' || !rawText.trim()) fail('请选择底衬 JSON 文件。');
    if (rawText.length > MAX_TOTAL_BYTES * 1.5) fail('JSON 文件超过大小限制。');
    let parsed;
    try { parsed = JSON.parse(rawText); } catch (error) { fail('JSON 解析失败：' + error.message); }
    if (!parsed || parsed.format !== FORMAT || parsed.version !== VERSION ||
        parsed.category !== 'backdrops' || !parsed.payload ||
        !Array.isArray(parsed.payload.images) || !Array.isArray(parsed.payload.css) ||
        !parsed.manifest || parsed.manifest.images !== parsed.payload.images.length ||
        parsed.manifest.css !== parsed.payload.css.length ||
        parsed.count !== parsed.payload.images.length + parsed.payload.css.length ||
        !/^[a-f0-9]{64}$/.test(parsed.sha256 || ''))
      fail('底衬归档格式、类别或清单无效，未写入素材库。');
    if (parsed.count > MAX_ITEMS) fail('底衬数量超过导入限制。');
    const payload = parsed.payload;
    const expectedArchiveDigest = await sha256({
      format: FORMAT, version: VERSION, category: 'backdrops', count: parsed.count,
      manifest: parsed.manifest,
      imageDigests: payload.images.map(item => item && item.integritySha256),
      cssDigests: payload.css.map(item => item && item.integritySha256)
    });
    if (expectedArchiveDigest !== parsed.sha256) fail('归档 SHA-256 校验失败，文件可能已损坏或被修改。');
    const verifiedImages = await verifyItemDigests(payload.images, '图片/蒙版底衬', 'image');
    const verifiedCss = await verifyItemDigests(payload.css, 'CSS 底衬', 'css');
    const portableIds = [...verifiedImages, ...verifiedCss].map(item => item.portableId);
    if (new Set(portableIds).size !== portableIds.length)
      fail('底衬归档包含重复的可移植素材标识，未写入素材库。');
    // Reject oversized archives before any image decoder can allocate pixel buffers.
    // Count the encoded payload representation, matching the exporter limit.
    let encodedPayloadBytes = 0;
    for (const item of verifiedImages) {
      encodedPayloadBytes += new TextEncoder().encode(item.dataUrl).byteLength;
      if (encodedPayloadBytes > MAX_TOTAL_BYTES) fail('底衬 JSON 归档超过总载荷大小限制。');
    }
    for (const item of verifiedCss) {
      encodedPayloadBytes += new TextEncoder().encode(canonical(item)).byteLength;
      if (encodedPayloadBytes > MAX_TOTAL_BYTES) fail('底衬 JSON 归档超过总载荷大小限制。');
    }
    const images = [];
    for (let index = 0; index < verifiedImages.length; index++) {
      images.push(await validateImage(verifiedImages[index], index));
    }
    const css = verifiedCss.map(validateCss);
    return withLock(async () => {
      await ensureStoresReady();
      const [imageDb, cssDb] = await Promise.all([
        openExisting(IMAGE_DB, IMAGE_STORE), openExisting(CSS_DB, CSS_STORE)
      ]);
      let committed = false;
      try {
        if (!w.crypto || typeof w.crypto.randomUUID !== 'function') fail('当前浏览器无法生成安全的导入操作编号。');
        const importId = w.crypto.randomUUID();
        const journal = { version: 1, id: importId, phase: 'applying' };
        const journalRaw = JSON.stringify(journal);
        try { w.localStorage.setItem(IMPORT_JOURNAL_KEY, journalRaw); }
        catch (_) { fail('无法写入底衬导入保护记录，未修改素材库。'); }
        if (w.localStorage.getItem(IMPORT_JOURNAL_KEY) !== journalRaw)
          fail('底衬导入保护记录读回不一致，未修改素材库。');
        const [existingImages, existingCss] = await Promise.all([
          readAll(imageDb, IMAGE_STORE), readAll(cssDb, CSS_STORE)
        ]);
        const imageRows = [], cssRows = [];
        const imageRuntimeIds = new Map(), cssRuntimeIds = new Map();
        const latestImageVersionByName = new Map();
        existingImages.forEach(item => {
          const key = String(item && item.name || '').trim().toLocaleLowerCase();
          latestImageVersionByName.set(key, Math.max(
            latestImageVersionByName.get(key) || 0, Number(item && item.version) || 1
          ));
        });
        const latestRevisionByName = new Map();
        existingCss.forEach(item => {
          const key = String(item && item.name || '').trim().toLocaleLowerCase();
          latestRevisionByName.set(key, Math.max(
            latestRevisionByName.get(key) || 0, Number(item && item.revision) || 1
          ));
        });
        for (const item of images) {
          const existing = existingImages.find(row => row &&
            row.portableArchiveSha256 === parsed.sha256 && row.portableId === item.portableId);
          if (existing) {
            const actualDigest = await sha256(portableStoredValue(existing));
            if (!existing.portableItemSha256 || actualDigest !== existing.portableItemSha256)
              fail('已导入的图片/蒙版底衬内容发生变化，拒绝覆盖或复用。');
            imageRuntimeIds.set(item.portableId, existing.id);
            continue;
          }
          const key = item.name.trim().toLocaleLowerCase();
          item.version = Math.max(Number(item.version) || 1, (latestImageVersionByName.get(key) || 0) + 1);
          latestImageVersionByName.set(key, item.version);
          const row = { ...item, portableArchiveSha256: parsed.sha256, portableImportId: importId };
          row.portableItemSha256 = await sha256(portableStoredValue(row));
          imageRows.push(row);
        }
        for (const item of css) {
          const existing = existingCss.find(row => row &&
            row.portableArchiveSha256 === parsed.sha256 && row.portableId === item.portableId);
          if (existing) {
            const actualDigest = await sha256(portableStoredValue(existing));
            if (!existing.portableItemSha256 || actualDigest !== existing.portableItemSha256)
              fail('已导入的 CSS 底衬内容发生变化，拒绝覆盖或复用。');
            cssRuntimeIds.set(item.portableId, existing.id);
            continue;
          }
          const key = item.name.trim().toLocaleLowerCase();
          item.revision = Math.max(Number(item.revision) || 1, (latestRevisionByName.get(key) || 0) + 1);
          latestRevisionByName.set(key, item.revision);
          const row = { ...item, portableArchiveSha256: parsed.sha256, portableImportId: importId };
          row.portableItemSha256 = await sha256(portableStoredValue(row));
          cssRows.push(row);
        }
        const imageTx = imageDb.transaction(IMAGE_STORE, 'readwrite');
        const imageStore = imageTx.objectStore(IMAGE_STORE);
        const imageDone = new Promise((resolve, reject) => {
          imageTx.oncomplete = resolve; imageTx.onerror = () => reject(imageTx.error);
          imageTx.onabort = () => reject(imageTx.error || new Error('图片底衬导入事务中止'));
        });
        imageRows.forEach(row => {
          const req = imageStore.add(row);
          req.onsuccess = () => {
            row.id = req.result;
            imageRuntimeIds.set(row.portableId, row.id);
          };
          req.onerror = () => { /* transaction aborts; journal recovery removes any committed sibling-store rows */ };
        });
        await imageDone;
        const cssTx = cssDb.transaction(CSS_STORE, 'readwrite'), cssStore = cssTx.objectStore(CSS_STORE);
        const cssDone = new Promise((resolve, reject) => {
          cssTx.oncomplete = resolve; cssTx.onerror = () => reject(cssTx.error);
          cssTx.onabort = () => reject(cssTx.error || new Error('CSS 底衬导入事务中止'));
        });
        cssRows.forEach(row => {
          cssStore.add(row);
          cssRuntimeIds.set(row.portableId, row.id);
        });
        await cssDone;
        journal.phase = 'committed';
        const committedRaw = JSON.stringify(journal);
        w.localStorage.setItem(IMPORT_JOURNAL_KEY, committedRaw);
        if (w.localStorage.getItem(IMPORT_JOURNAL_KEY) !== committedRaw)
          fail('底衬导入完成状态未能确认，导入现场已保留待恢复。');
        await recoverPendingImportLocked();
        committed = true;
        if (w.CustomBackdropWorkshop && typeof w.CustomBackdropWorkshop.load === 'function') {
          await w.CustomBackdropWorkshop.load();
          if (typeof w.CustomBackdropWorkshop.renderCards === 'function') w.CustomBackdropWorkshop.renderCards();
        }
        if (typeof w.renderBackdropGrid === 'function') await w.renderBackdropGrid();
        const idMap = {};
        imageRuntimeIds.forEach((id, portableId) => { idMap[portableId] = 'image:' + id; });
        cssRuntimeIds.forEach((id, portableId) => { idMap[portableId] = 'css:' + id; });
        return { images: images.length, css: css.length, count: images.length + css.length, idMap };
      } catch (error) {
        if (committed) fail('底衬已写入并完成完整性确认，但目录刷新失败；请刷新页面重新读取素材。原因：' + error.message);
        try { await recoverPendingImportLocked(); }
        catch (recoveryError) {
          fail('底衬导入未完成，保护现场已保留；下次打开底衬功能会继续恢复。原始错误：' +
            error.message + '；现场恢复错误：' + recoveryError.message);
        }
        throw error;
      } finally { imageDb.close(); cssDb.close(); }
    });
  }
  function bindUi() {
    const panel = document.getElementById('backdrop-panel-section');
    if (!panel || panel.dataset.portableJsonBound === '1') return;
    panel.dataset.portableJsonBound = '1';
    const row = document.createElement('div');
    row.className = 'backdrop-actions-row';
    row.style.marginTop = '6px';
    row.innerHTML = '<button type="button" class="btn btn-flex1" data-portable-export>导出完整 JSON</button>' +
      '<button type="button" class="btn btn-flex1" data-portable-import>导入完整 JSON</button>';
    const input = document.createElement('input');
    input.type = 'file'; input.accept = '.json,application/json'; input.hidden = true;
    panel.append(row, input);
    row.querySelector('[data-portable-export]').addEventListener('click', async event => {
      const button = event.currentTarget; button.disabled = true;
      try {
        const result = await exportJson();
        if (typeof w.showBgToast === 'function') w.showBgToast('已导出完整底衬 JSON：' + result.count + ' 项');
        else w.alert('已导出完整底衬 JSON：' + result.count + ' 项。');
      } catch (error) { w.alert('底衬 JSON 导出失败：' + error.message); }
      finally { button.disabled = false; }
    });
    row.querySelector('[data-portable-import]').addEventListener('click', () => input.click());
    input.addEventListener('change', async () => {
      const file = input.files && input.files[0]; input.value = '';
      if (!file) return;
      if (file.size > MAX_TOTAL_BYTES * 1.5) { w.alert('JSON 文件超过大小限制。'); return; }
      const button = row.querySelector('[data-portable-import]'); button.disabled = true;
      try {
        const result = await importJson(await file.text());
        w.alert('底衬 JSON 导入完成：图片/蒙版 ' + result.images + ' 项，CSS ' + result.css + ' 项。已生成新的本机素材 ID，原有素材和历史引用未覆盖。');
      } catch (error) { w.alert('底衬 JSON 导入失败：' + error.message); }
      finally { button.disabled = false; }
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindUi);
  else bindUi();
  Promise.resolve().then(() => {
    if (w.localStorage.getItem(IMPORT_JOURNAL_KEY) === null) return null;
    return withLock(async () => true);
  }).catch(error => {
    console.error('[BackdropPortableJson] 导入现场恢复未完成', error);
  });
  w.BackdropPortableJson = Object.freeze({ exportJson, importJson, format: FORMAT, version: VERSION });
})(window);
