/* Style-pack dependency closure — side-effect-free reference and manifest validation.
 * This layer deliberately does not read or write IndexedDB. Resource resolvers and
 * restore transactions are integrated separately after this contract is tested.
 */
(function (root) {
  'use strict';

  const VERSION = 1;
  const TYPES = new Set(['effect', 'backdrop', 'cssBackdrop', 'backgroundImage', 'embeddedImage']);
  const HASH_RE = /^[a-f0-9]{64}$/;
  const fail = message => { throw new Error(message); };

  function imageDataApi() {
    const api = root.StylePackImageData;
    if (!api || typeof api.validateRasterDataUrl !== 'function' ||
        typeof api.validateBackdropDataUrl !== 'function') {
      fail('缺少统一图片数据验证器，拒绝生成依赖manifest。');
    }
    return api;
  }

  function validateRasterData(dataUrl, context) {
    try { imageDataApi().validateRasterDataUrl(dataUrl); }
    catch (error) { fail(context + (error && error.message ? error.message : '图片签名校验失败。')); }
  }

  function validateBackdropRecord(record, context) {
    if (!record || typeof record !== 'object' || typeof record.isMask !== 'boolean') {
      fail(context + '底衬蒙版标记无效。');
    }
    try { imageDataApi().validateBackdropDataUrl(record.dataUrl, record.isMask); }
    catch (error) { fail(context + (error && error.message ? error.message : '底衬图片校验失败。')); }
  }

  function validateBackgroundImageRecord(record, context) {
    if (!record || record.type !== 'bgImage' || typeof record.data !== 'string') {
      fail(context + '背景图片记录结构无效。');
    }
    validateRasterData(record.data, context);
  }

  function validId(id) {
    return (typeof id === 'string' && id.length > 0 && id.length <= 256) ||
      (typeof id === 'number' && Number.isSafeInteger(id) && id >= 0);
  }

  function refKey(type, id) {
    return type + ':' + typeof id + ':' + String(id);
  }

  function addReference(map, type, id, path) {
    if (!validId(id)) fail('样式包依赖ID无效：' + path);
    const key = refKey(type, id);
    let item = map.get(key);
    if (!item) {
      item = { type, id, paths: [] };
      map.set(key, item);
    }
    if (!item.paths.includes(path)) item.paths.push(path);
  }

  function collectBackgroundReferences(background, map, packPath) {
    if (background == null) return;
    if (!background || typeof background !== 'object' || Array.isArray(background)) {
      fail('样式包背景结构无效：' + packPath);
    }
    const hasLegacyImageId = Object.prototype.hasOwnProperty.call(background, 'customImageId') &&
      background.customImageId !== null && background.customImageId !== undefined;
    if (hasLegacyImageId) {
      addReference(map, 'backgroundImage', background.customImageId, packPath + '.customImageId');
    } else if (background.type === 'image' && typeof background.imageUrl === 'string' && background.imageUrl) {
      try { imageDataApi().validateRasterDataUrl(background.imageUrl); } catch (error) { fail('样式包旧版背景图片签名校验失败：' + (error && error.message ? error.message : '未知错误')); }
      addReference(map, 'embeddedImage', packPath + '.imageUrl', packPath + '.imageUrl');
    } else if (background.type === 'image') {
      fail('样式包旧版图片背景缺少本地图片ID或内嵌图片数据：' + packPath);
    }
    if (background.base && typeof background.base === 'object') {
      const base = background.base;
      if (Object.prototype.hasOwnProperty.call(base, 'customImageId') &&
          base.customImageId !== null && base.customImageId !== undefined) {
        addReference(map, 'backgroundImage', base.customImageId, packPath + '.base.customImageId');
      }
      const hasBaseImageId = base.customImageId !== null && base.customImageId !== undefined;
      if (base.kind === 'image' && !hasBaseImageId) {
        if (typeof base.imageUrl !== 'string' || !base.imageUrl) {
          fail('样式包V2图片背景缺少本地图片ID或内嵌图片数据：' + packPath + '.base');
        }
        try { imageDataApi().validateRasterDataUrl(base.imageUrl); } catch (error) { fail('样式包V2背景图片签名校验失败：' + (error && error.message ? error.message : '未知错误')); }
        addReference(map, 'embeddedImage', packPath + '.base.imageUrl', packPath + '.base.imageUrl');
      }
    }
    if (Array.isArray(background.layers)) {
      background.layers.forEach((layer, index) => {
        if (!layer || typeof layer !== 'object' || Array.isArray(layer)) fail('样式包背景图层结构无效：' + packPath + '.layers[' + index + ']');
        if (layer.customImageId !== null && layer.customImageId !== undefined) {
          addReference(map, 'backgroundImage', layer.customImageId, packPath + '.layers[' + index + '].customImageId');
        }
        if (layer.kind === 'image' &&
            (layer.customImageId === null || layer.customImageId === undefined)) {
          if (typeof layer.imageUrl !== 'string' || !layer.imageUrl) {
            fail('样式包图片背景图层缺少本地图片ID或内嵌图片数据：' + packPath + '.layers[' + index + ']');
          }
          try { imageDataApi().validateRasterDataUrl(layer.imageUrl); } catch (error) { fail('样式包背景图层图片签名校验失败：' + (error && error.message ? error.message : '未知错误')); }
          addReference(map, 'embeddedImage', packPath + '.layers[' + index + '].imageUrl', packPath + '.layers[' + index + '].imageUrl');
        }
      });
    }
  }

  function collectPackReferences(pack, packIndex, refs) {
    const rootPath = 'packs[' + packIndex + ']';
    if (!pack || typeof pack !== 'object' || Array.isArray(pack)) fail('样式包记录结构无效：' + rootPath);
    if (pack.effects !== undefined && !Array.isArray(pack.effects)) fail('样式包effects必须是数组：' + rootPath);
    (pack.effects || []).forEach((effect, index) => {
      if (!effect || typeof effect !== 'object' || Array.isArray(effect)) fail('特效引用结构无效：' + rootPath + '.effects[' + index + ']');
      addReference(refs, 'effect', effect.id, rootPath + '.effects[' + index + '].id');
    });
    const backdrop = pack.backdrop;
    if (backdrop != null) {
      if (typeof backdrop !== 'object' || Array.isArray(backdrop)) fail('样式包底衬结构无效：' + rootPath + '.backdrop');
      if (backdrop.customId !== null && backdrop.customId !== undefined) {
        addReference(refs, 'backdrop', backdrop.customId, rootPath + '.backdrop.customId');
      }
      if (backdrop.customStyleId !== null && backdrop.customStyleId !== undefined) {
        addReference(refs, 'cssBackdrop', backdrop.customStyleId, rootPath + '.backdrop.customStyleId');
      }
    }
    collectBackgroundReferences(pack.background, refs, rootPath + '.background');
  }

  function sortedReferences(refs) {
    return Array.from(refs.values()).map(item => ({
      type: item.type,
      id: item.id,
      paths: item.paths.slice().sort()
    })).sort((a, b) => refKey(a.type, a.id).localeCompare(refKey(b.type, b.id)));
  }

  function extractPackReferences(pack, packIndex = 0) {
    if (!Number.isSafeInteger(packIndex) || packIndex < 0 || packIndex > 1000000) {
      fail('样式包依赖索引无效。');
    }
    const refs = new Map();
    collectPackReferences(pack, packIndex, refs);
    return sortedReferences(refs);
  }

  function extractReferences(packs) {
    if (!Array.isArray(packs)) fail('样式包列表必须是数组。');
    const refs = new Map();
    packs.forEach((pack, packIndex) => collectPackReferences(pack, packIndex, refs));
    return sortedReferences(refs);
  }

  async function createManifest(packs, resolveDependency) {
    if (typeof resolveDependency !== 'function') fail('必须提供本地依赖解析器。');
    const references = extractReferences(packs);
    const dependencies = [];
    for (const reference of references) {
      const resolved = await resolveDependency(Object.freeze({
        type: reference.type, id: reference.id, paths: reference.paths.slice()
      }));
      if (!resolved || !['builtin', 'custom', 'embedded'].includes(resolved.kind)) {
        fail('依赖无法解析或身份类型不明确：' + reference.type + '/' + String(reference.id));
      }
      if (reference.type === 'embeddedImage' && resolved.kind !== 'embedded') {
        fail('内嵌图片依赖类型不匹配：' + String(reference.id));
      }
      if (reference.type !== 'embeddedImage' && resolved.kind === 'embedded') {
        fail('非内嵌资源不能标记为embedded：' + reference.type + '/' + String(reference.id));
      }
      if (typeof resolved.contentHash !== 'string' || !HASH_RE.test(resolved.contentHash)) {
        fail('依赖内容哈希无效：' + reference.type + '/' + String(reference.id));
      }
      if (!Number.isSafeInteger(resolved.formatVersion) || resolved.formatVersion < 1) {
        fail('依赖格式版本无效：' + reference.type + '/' + String(reference.id));
      }
      const item = {
        type: reference.type,
        id: reference.id,
        kind: resolved.kind,
        formatVersion: resolved.formatVersion,
        contentHash: resolved.contentHash,
        paths: reference.paths
      };
      if (resolved.kind === 'custom') {
        if (!resolved.record || typeof resolved.record !== 'object' || Array.isArray(resolved.record) ||
            String(resolved.record.id) !== String(resolved.sourceId !== undefined ? resolved.sourceId : reference.id)) {
          fail('自定义依赖记录身份与引用ID不一致：' + reference.type + '/' + String(reference.id));
        }
        item.record = resolved.record;
        if (reference.type === 'backdrop') validateBackdropRecord(resolved.record, '自定义底衬依赖无效：');
        if (reference.type === 'backgroundImage') validateBackgroundImageRecord(resolved.record, '自定义背景图片依赖无效：');
        if (resolved.sourceId !== undefined) {
          if (reference.type !== 'backgroundImage' || !validId(resolved.sourceId)) fail('依赖别名身份不受支持：' + reference.type);
          item.sourceId = resolved.sourceId;
        }
      } else if (resolved.record !== undefined) {
        fail('内置或内嵌依赖不允许携带自定义数据库记录：' + reference.type + '/' + String(reference.id));
      }
      if (resolved.kind === 'embedded') {
        if (typeof resolved.data !== 'string') fail('内嵌图片依赖数据无效：' + String(reference.id));
        validateRasterData(resolved.data, '内嵌图片依赖签名校验失败：' + String(reference.id) + '：');
        item.data = resolved.data;
      }
      dependencies.push(item);
    }
    const manifest = { version: VERSION, dependencies };
    validateManifest(manifest, packs);
    return manifest;
  }

  function validateManifestAgainstReferences(manifest, references, options = {}) {
    const externalPayloads = options.externalPayloads === true;
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) ||
        manifest.version !== VERSION || !Array.isArray(manifest.dependencies) ||
        !Array.isArray(references)) {
      fail('样式包依赖manifest版本或结构无效。');
    }
    const expected = new Map();
    for (const ref of references) {
      if (!ref || !TYPES.has(ref.type) || !validId(ref.id) || !Array.isArray(ref.paths)) {
        fail('样式包依赖引用清单结构无效。');
      }
      const key = refKey(ref.type, ref.id);
      if (expected.has(key)) fail('样式包依赖引用清单存在重复身份：' + key);
      expected.set(key, ref);
    }
    const actual = new Map();
    manifest.dependencies.forEach((item, index) => {
      if (!item || typeof item !== 'object' || Array.isArray(item) ||
          !TYPES.has(item.type) || !validId(item.id) ||
          !['builtin', 'custom', 'embedded'].includes(item.kind) ||
          !Number.isSafeInteger(item.formatVersion) || item.formatVersion < 1 ||
          typeof item.contentHash !== 'string' || !HASH_RE.test(item.contentHash) ||
          !Array.isArray(item.paths)) {
        fail('样式包依赖manifest条目无效：dependencies[' + index + ']');
      }
      if ((item.type === 'embeddedImage') !== (item.kind === 'embedded')) {
        fail('样式包依赖类型与kind不匹配：dependencies[' + index + ']');
      }
      const key = refKey(item.type, item.id);
      if (actual.has(key)) fail('样式包依赖manifest存在重复身份：' + key);
      const ref = expected.get(key);
      if (!ref) fail('样式包依赖manifest包含未被引用的资源：' + key);
      if (JSON.stringify(item.paths.slice().sort()) !== JSON.stringify(ref.paths.slice().sort())) {
        fail('样式包依赖manifest引用位置不匹配：' + key);
      }
      if (item.kind === 'custom') {
        const hasRecord = Object.prototype.hasOwnProperty.call(item, 'record');
        if (!hasRecord && !externalPayloads) fail('样式包自定义依赖缺少记录载荷：' + key);
        if (hasRecord && (!item.record || typeof item.record !== 'object' || Array.isArray(item.record) ||
            String(item.record.id) !== String(item.sourceId !== undefined ? item.sourceId : item.id))) {
          fail('样式包自定义依赖记录身份无效：' + key);
        }
        if (item.sourceId !== undefined &&
            (item.type !== 'backgroundImage' || !validId(item.sourceId))) {
          fail('样式包依赖别名身份无效：' + key);
        }
        if (hasRecord && item.type === 'backdrop') validateBackdropRecord(item.record, 'manifest自定义底衬依赖无效：' + key + '：');
        if (hasRecord && item.type === 'backgroundImage') validateBackgroundImageRecord(item.record, 'manifest自定义背景图片依赖无效：' + key + '：');
      } else if (Object.prototype.hasOwnProperty.call(item, 'record') || Object.prototype.hasOwnProperty.call(item, 'sourceId')) {
        fail('非自定义依赖不得包含record或sourceId：' + key);
      }
      if (item.kind === 'embedded') {
        const hasData = Object.prototype.hasOwnProperty.call(item, 'data');
        if (!hasData && !externalPayloads) fail('内嵌图片依赖缺少数据载荷：' + key);
        if (hasData) {
          if (typeof item.data !== 'string') fail('内嵌图片依赖数据无效：' + key);
          validateRasterData(item.data, '内嵌图片依赖签名校验失败：' + key + '：');
        }
      } else if (Object.prototype.hasOwnProperty.call(item, 'data')) {
        fail('非内嵌依赖不得包含data：' + key);
      }
      actual.set(key, item);
    });
    if (actual.size !== expected.size) {
      const missing = Array.from(expected.keys()).filter(key => !actual.has(key));
      fail('样式包依赖闭包不完整，缺少：' + missing.join('、'));
    }
    return Object.freeze({ valid: true, dependencyCount: actual.size });
  }

  function validateManifest(manifest, packs, options = {}) {
    return validateManifestAgainstReferences(manifest, extractReferences(packs), options);
  }

  root.StylePackDependencyClosure = Object.freeze({
    VERSION,
    extractReferences,
    extractPackReferences,
    createManifest,
    validateManifest,
    validateManifestAgainstReferences
  });
})(window);
