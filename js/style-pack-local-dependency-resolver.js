/* Read-only local resolver for style-pack dependencies.
 * It never creates databases and never writes to IndexedDB/localStorage.
 * Hashing is injected so production can use a bounded streaming SHA-256 implementation.
 */
(function (root) {
  'use strict';

  const DB = Object.freeze({
    effect: { name: 'douyin_effects_db', store: 'effects', keyPath: 'id' },
    backdrop: { name: 'douyin_backdrops_db', store: 'backdrops', keyPath: 'id' },
    cssBackdrop: { name: 'douyin_custom_backdrop_styles_db', store: 'styles', keyPath: 'id' },
    backgroundImage: { name: 'douyin_assets_db', store: 'assets', keyPath: 'id' }
  });
  const MAIN_CSS = new Set([
    'background','background-color','background-image','background-size','background-position',
    'background-repeat','border','border-color','border-width','border-style','border-radius',
    'box-shadow','clip-path','filter','outline','outline-color','outline-width','outline-style',
    'mix-blend-mode','background-position-x','background-position-y','background-repeat-x',
    'background-repeat-y','background-attachment','background-origin','background-clip',
    'border-top-color','border-top-width','border-top-style','border-right-color',
    'border-right-width','border-right-style','border-bottom-color','border-bottom-width',
    'border-bottom-style','border-left-color','border-left-width','border-left-style','outline-offset'
  ]);
  const PSEUDO_CSS = new Set([
    'content','background','background-color','background-image','background-size',
    'background-position','background-repeat','inset','top','right','bottom','left',
    'width','height','border','border-color','border-width','border-style','border-radius',
    'box-shadow','clip-path','opacity','transform','transform-origin','background-position-x',
    'background-position-y','background-repeat-x','background-repeat-y','background-attachment',
    'background-origin','background-clip'
  ]);
  const fail = message => { throw new Error(message); };

  function imageDataApi() {
    const api = root.StylePackImageData;
    if (!api || typeof api.validateRasterDataUrl !== 'function' ||
        typeof api.validateBackdropDataUrl !== 'function') {
      fail('缺少统一图片数据验证器，拒绝解析图片依赖。');
    }
    return api;
  }

  function validateRasterDataUrl(dataUrl, context) {
    try { imageDataApi().validateRasterDataUrl(dataUrl); }
    catch (error) { fail(context + (error && error.message ? error.message : '图片签名校验失败。')); }
  }

  function validateBackdropDataUrl(dataUrl, isMask, context) {
    try { imageDataApi().validateBackdropDataUrl(dataUrl, isMask); }
    catch (error) { fail(context + (error && error.message ? error.message : '底衬图片校验失败。')); }
  }

  function cloneRecord(value) {
    if (typeof structuredClone === 'function') return structuredClone(value);
    return JSON.parse(JSON.stringify(value));
  }

  function splitCssDeclarations(raw) {
    const parts = [];
    let start = 0, depth = 0, quote = '';
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (quote) {
        if (ch === quote && raw[i - 1] !== '\\\\') quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '(') depth++;
      else if (ch === ')') { depth--; if (depth < 0) fail('CSS底衬括号不匹配。'); }
      else if (ch === ';' && depth === 0) { parts.push(raw.slice(start, i)); start = i + 1; }
    }
    if (quote) fail('CSS底衬引号未闭合。');
    if (depth !== 0) fail('CSS底衬括号不匹配。');
    parts.push(raw.slice(start));
    return parts;
  }

  function findCssDeclarationColon(part) {
    let depth = 0, quote = '';
    for (let i = 0; i < part.length; i++) {
      const ch = part[i];
      if (quote) {
        if (ch === quote && part[i - 1] !== '\\\\') quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '(') depth++;
      else if (ch === ')') depth--;
      else if (ch === ':' && depth === 0) return i;
    }
    return -1;
  }

  function parseDeclarations(raw, pseudo, cssApi) {
    if (typeof raw !== 'string' || raw.length > 5000) fail('CSS底衬声明长度或类型无效。');
    if (!raw.trim()) {
      if (pseudo) return '';
      fail('CSS底衬主样式不能为空。');
    }
    if (/[{}<>\\]/ .test(raw) || /\/\*|\*\/|@import|url\s*\(|image-set\s*\(|expression\s*\(|javascript\s*:|behavior\s*:|var\s*\(|env\s*\(|element\s*\(|paint\s*\(/i.test(raw)) {
      fail('CSS底衬包含不允许的语法或外部资源。');
    }
    const allowed = pseudo ? PSEUDO_CSS : MAIN_CSS;
    const parts = splitCssDeclarations(raw);
    const seen = new Set();
    const normalized = [];
    for (const part of parts) {
      if (!part.trim()) continue;
      const colon = findCssDeclarationColon(part);
      if (colon <= 0) fail('CSS底衬声明格式错误。');
      const prop = part.slice(0, colon).trim().toLowerCase();
      const value = part.slice(colon + 1).trim();
      if (!allowed.has(prop) || !value || seen.has(prop)) fail('CSS底衬属性不受支持、为空或重复：' + prop);
      if (prop === 'content') {
        if (!/^(?:"[^"<>\\\\{}]*"|'[^'<>\\\\{}]*'|none|normal)$/i.test(value)) fail('CSS伪元素content不安全。');
      } else if (!cssApi || typeof cssApi.supports !== 'function' || !cssApi.supports(prop, value)) {
        fail('CSS底衬属性值无效或无法验证：' + prop);
      }
      seen.add(prop);
      normalized.push(prop + ':' + value);
    }
    if (!normalized.length && !pseudo) fail('CSS底衬主样式不能为空。');
    return normalized.join(';');
  }

  function validateCssBackdrop(record, cssApi) {
    if (!record || typeof record !== 'object' || Array.isArray(record) ||
        typeof record.id !== 'string' || !/^bcs-[a-z0-9-]{8,80}$/i.test(record.id) ||
        record.format !== 'douyin-custom-backdrop' || record.version !== 1 ||
        typeof record.name !== 'string' || !record.name.trim() || record.name.length > 40) {
      fail('CSS底衬记录身份或格式无效。');
    }
    const allowed = new Set(['id','format','version','name','css','before','after','createdAt','updatedAt','backupArchived']);
    if (Object.keys(record).some(key => !allowed.has(key))) fail('CSS底衬记录包含未知字段。');
    parseDeclarations(record.css, false, cssApi);
    if (record.before != null) parseDeclarations(record.before, true, cssApi);
    if (record.after != null) parseDeclarations(record.after, true, cssApi);
    if (record.backupArchived !== undefined && typeof record.backupArchived !== 'boolean') fail('CSS底衬归档标记无效。');
    return true;
  }

  async function openExistingDatabase(idb, name, storeName) {
    if (!idb || typeof idb.databases !== 'function') {
      fail('当前浏览器不支持安全的IndexedDB存在性核验，拒绝创建或猜测资源库。');
    }
    const databases = await idb.databases();
    if (!Array.isArray(databases) || !databases.some(item => item && item.name === name)) {
      fail('依赖数据库不存在：' + name);
    }
    const db = await new Promise((resolve, reject) => {
      const request = idb.open(name);
      let upgrading = false;
      request.onupgradeneeded = () => {
        upgrading = true;
        try { request.transaction.abort(); } catch (_) {}
        reject(new Error('依赖数据库在核验期间发生变化，拒绝创建或升级：' + name));
      };
      request.onerror = () => reject(request.error || new Error('依赖数据库读取失败：' + name));
      request.onsuccess = () => {
        if (upgrading) { request.result.close(); return; }
        resolve(request.result);
      };
    });
    if (!db.objectStoreNames.contains(storeName)) {
      db.close();
      fail('依赖数据库缺少对象仓库：' + name + '/' + storeName);
    }
    return db;
  }

  async function readRecord(idb, descriptor, id) {
    const db = await openExistingDatabase(idb, descriptor.name, descriptor.store);
    try {
      return await new Promise((resolve, reject) => {
        let result;
        let requestDone = false;
        let txDone = false;
        let settled = false;
        const finish = () => {
          if (settled || !requestDone || !txDone) return;
          settled = true;
          resolve(result === undefined ? null : result);
        };
        const tx = db.transaction(descriptor.store, 'readonly');
        const request = tx.objectStore(descriptor.store).get(id);
        request.onsuccess = () => { result = request.result; requestDone = true; finish(); };
        request.onerror = () => { if (!settled) { settled = true; reject(request.error || new Error('依赖记录读取失败。')); } };
        tx.oncomplete = () => { txDone = true; finish(); };
        tx.onerror = () => { if (!settled) { settled = true; reject(tx.error || new Error('依赖数据库事务失败。')); } };
        tx.onabort = () => { if (!settled) { settled = true; reject(tx.error || new Error('依赖数据库事务中止。')); } };
      });
    } finally {
      db.close();
    }
  }

  function pathValue(rootObject, path) {
    if (typeof path !== 'string' || !path || path.length > 2048) return undefined;
    const tokens = [];
    let i = 0, expectSegment = true;
    while (i < path.length) {
      if (path[i] === '.') {
        if (expectSegment) return undefined;
        expectSegment = true;
        i++;
        continue;
      }
      if (path[i] === '[') {
        const close = path.indexOf(']', i + 1);
        if (close < 0 || !/^\d+$/.test(path.slice(i + 1, close))) return undefined;
        tokens.push(Number(path.slice(i + 1, close)));
        i = close + 1;
        expectSegment = false;
        continue;
      }
      const begin = i;
      while (i < path.length && path[i] !== '.' && path[i] !== '[' && path[i] !== ']') i++;
      if (i === begin) return undefined;
      tokens.push(path.slice(begin, i));
      expectSegment = false;
    }
    if (expectSegment || !tokens.length) return undefined;
    let value = rootObject;
    for (const token of tokens) {
      if (value == null) return undefined;
      value = value[token];
    }
    return value;
  }

  function safeParseMap(storage, key) {
    let raw;
    try { raw = storage.getItem(key); }
    catch (_) { fail('无法读取背景图片ID映射，拒绝猜测资源身份。'); }
    if (raw == null) return {};
    let parsed;
    try { parsed = JSON.parse(raw); } catch (_) { fail('背景图片ID映射格式损坏。'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail('背景图片ID映射结构无效。');
    return parsed;
  }

  function makeResolver(options) {
    options = options || {};
    const idb = options.indexedDB || root.indexedDB;
    const storage = options.localStorage || root.localStorage;
    const cssApi = options.CSS || root.CSS;
    const hashRecord = typeof options.hashRecord === 'function'
      ? options.hashRecord
      : root.StylePackStreamingHash && typeof root.StylePackStreamingHash.hashRecord === 'function'
        ? root.StylePackStreamingHash.hashRecord
        : null;
    const isBuiltinEffect = typeof options.isBuiltinEffect === 'function'
      ? options.isBuiltinEffect
      : async id => {
        const registry = root.VisualRegistry;
        if (!registry || typeof registry.getPreset !== 'function') return null;
        let preset;
        try { preset = registry.getPreset(id); } catch (_) { return null; }
        if (!preset || typeof preset.custom !== 'boolean') return null;
        return preset.custom === false;
      };
    const packs = options.packs;
    if (typeof hashRecord !== 'function') fail('缺少有界内存流式SHA-256实现；未提供时拒绝生成依赖清单。');

    async function resolve(reference) {
      if (!reference || typeof reference.type !== 'string') fail('依赖引用结构无效。');
      if (reference.type === 'embeddedImage') {
        const data = pathValue({ packs }, reference.id);
        if (typeof data !== 'string') fail('内嵌图片数据缺失或格式不受支持：' + reference.id);
        validateRasterDataUrl(data, '内嵌图片签名校验失败：' + reference.id + '：');
        return { kind: 'embedded', formatVersion: 1, contentHash: await hashRecord(data), data };
      }

      let descriptor = DB[reference.type];
      let actualId = reference.id;
      if (!descriptor) fail('不支持的依赖类型：' + reference.type);

      if (reference.type === 'effect' && typeof isBuiltinEffect === 'function') {
        const builtin = await isBuiltinEffect(reference.id);
        if (builtin === true) {
          return { kind: 'builtin', formatVersion: 1, contentHash: await hashRecord({ type: 'effect', id: reference.id }) };
        }
        if (builtin !== false) fail('无法确认特效是内置还是自定义：' + String(reference.id));
      }

      if (reference.type === 'backgroundImage') {
        if (typeof reference.id === 'number') {
          const map = safeParseMap(storage, 'douyin_bgimage_asset_map');
          actualId = map[String(reference.id)];
          if (typeof actualId !== 'string' || !actualId) {
            fail('旧版背景图片ID没有有效AssetRegistry映射：' + String(reference.id));
          }
        } else if (typeof reference.id === 'string' && reference.id.startsWith('bgImage-')) {
          actualId = reference.id;
        } else {
          fail('背景图片引用ID类型不受支持。');
        }
      }

      const record = await readRecord(idb, descriptor, actualId);
      if (!record) fail('本地自定义依赖不存在：' + reference.type + '/' + String(reference.id));
      if (record.id !== actualId) fail('本地依赖主键与记录身份不一致：' + reference.type + '/' + String(reference.id));

      if (reference.type === 'effect') {
        if (typeof record.name !== 'string' || !record.name.trim() ||
            (!record.template && !record.css) || !record.params || typeof record.params !== 'object' ||
            Array.isArray(record.params)) fail('自定义特效记录结构无效：' + String(reference.id));
      } else if (reference.type === 'backdrop') {
        if (typeof record.name !== 'string' || !record.name.trim() ||
            typeof record.dataUrl !== 'string' || typeof record.isMask !== 'boolean') {
          fail('图片/形状底衬记录结构无效：' + String(reference.id));
        }
        validateBackdropDataUrl(record.dataUrl, record.isMask, '图片/形状底衬签名校验失败：' + String(reference.id) + '：');
      } else if (reference.type === 'cssBackdrop') {
        validateCssBackdrop(record, cssApi);
      } else if (reference.type === 'backgroundImage') {
        if (record.type !== 'bgImage' || typeof record.data !== 'string') {
          fail('背景图片资产类型或图片数据无效：' + String(reference.id));
        }
        validateRasterDataUrl(record.data, '背景图片资产签名校验失败：' + String(reference.id) + '：');
      }

      const result = {
        kind: 'custom',
        formatVersion: 1,
        contentHash: await hashRecord(record),
        record: cloneRecord(record)
      };
      if (actualId !== reference.id) result.sourceId = actualId;
      return result;
    }

    return Object.freeze({ resolve });
  }

  root.StylePackLocalDependencyResolver = Object.freeze({
    create: makeResolver,
    openExistingDatabase,
    readRecord,
    validateCssBackdrop
  });
})(window);
