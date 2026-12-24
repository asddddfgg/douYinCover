/* ============================================================
   native-export-bundle.js
   只负责把当前项目快照和本次引用资源收集成可传输 bundle。
   不渲染、不改图层结构、不生成特效/背景/字体。
   ============================================================ */
(function (w) {
  const VERSION = 1;
  const cloneJson = (v) => JSON.parse(JSON.stringify(v == null ? null : v));

  function dataLength(data) {
    return String(data || '').length;
  }
  function fingerprint(data) {
    const s = String(data || '');
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
  }
  function resourceKey(prefix, id, data) {
    return prefix + ':' + id + ':' + dataLength(data) + ':' + fingerprint(data);
  }

  function getFontMetaList() {
    try {
      return JSON.parse(w.localStorage.getItem('douyin_cover_custom_fonts') || '[]');
    } catch (e) {
      return [];
    }
  }

  function cleanFamily(name) {
    return String(name || '').replace(/^['"]|['"]$/g, '').trim();
  }
  function findFontMeta(family, list) {
    const raw = cleanFamily(family);
    if (!raw) return null;
    return list.find(x => {
      const a = cleanFamily(x.displayName);
      const b = cleanFamily(x.fontName);
      return raw === a || raw === b;
    }) || null;
  }

  async function getAsset(id) {
    if (!id) return null;
    if (!w.AssetRegistry || typeof w.AssetRegistry.get !== 'function') {
      throw new Error('AssetRegistry 不可用，无法读取资源：' + id);
    }
    try {
      return await w.AssetRegistry.get(id);
    } catch (error) {
      throw new Error('读取 AssetRegistry 资源失败：' + id + '；' +
        (error && error.message ? error.message : String(error)));
    }
  }

  async function recoverLayerContentAsset(id, layer) {
    const content = layer && typeof layer.content === 'string' ? layer.content.trim() : '';
    if (!content) return null;
    const isBlobUrl = /^blob:/i.test(content);
    // Only live Blob URLs and relative paths inside the editor bundle are eligible.
    // Never fetch remote URLs, absolute filesystem paths, or parent-directory paths.
    if (!isBlobUrl && (/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/)/i.test(content) ||
        content.split(/[?#]/)[0].split('/').includes('..'))) return null;

    let blob = null;
    let fetchError = null;
    if (w.fetch) {
      try {
        const response = await w.fetch(content, { credentials: 'same-origin' });
        if (!response || !response.ok) throw new Error('图层资源地址读取失败');
        blob = await response.blob();
      } catch (error) {
        fetchError = error;
      }
    }
    if (blob && /^image\//i.test(blob.type || '') && blob.size > 0 && blob.size <= 20 * 1024 * 1024 &&
        w.Uint8Array && typeof w.btoa === 'function') {
      const bytes = new w.Uint8Array(await blob.arrayBuffer());
      let binary = '';
      for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
      }
      return {
        id,
        type: layer.stickerType === 'svg' || blob.type === 'image/svg+xml' ? 'svg' : 'image',
        name: layer.name || layer.title || '',
        data: 'data:' + blob.type + ';base64,' + w.btoa(binary)
      };
    }

    // A file:// image may display in the editor, but its opaque origin taints
    // Canvas. Browsers intentionally forbid reading those pixels back into a
    // portable export bundle. Do not claim that Image.decode() alone makes the
    // bytes transferable; require an embedded data URL or a registered asset.
    if (w.location && w.location.protocol === 'file:') {
      throw new Error('浏览器 file:// 安全策略禁止将相邻本地图片读取为可传输像素；请将图片作为正式资源导入并保存后再导出');
    }
    if (w.Image && w.document && typeof w.document.createElement === 'function') {
      try {
        const image = new w.Image();
        image.src = content;
        if (typeof image.decode === 'function') {
          await image.decode();
        } else {
          await new Promise((resolve, reject) => {
            image.onload = resolve;
            image.onerror = () => reject(new Error('图层本地图片解码失败'));
          });
        }
        if (!image.naturalWidth || !image.naturalHeight ||
            image.naturalWidth > 16384 || image.naturalHeight > 16384 ||
            image.naturalWidth * image.naturalHeight > 64000000) {
          throw new Error('图层本地图片尺寸无效或过大');
        }
        const canvas = w.document.createElement('canvas');
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('无法创建本地图片恢复画布');
        context.drawImage(image, 0, 0);
        const data = canvas.toDataURL('image/png');
        if (!/^data:image\/png;base64,/i.test(data)) throw new Error('本地图片无法转换为可传输 PNG');
        return { id, type: 'image', name: layer.name || layer.title || '', data };
      } catch (error) {
        const detail = error && error.message ? error.message : String(error);
        throw new Error('图层本地图片读取失败：' + detail +
          (fetchError ? '；Fetch：' + (fetchError.message || String(fetchError)) : ''));
      }
    }
    if (fetchError) {
      throw new Error('图层资源地址读取失败：' + content.slice(0, 160) +
        '；' + (fetchError.message || String(fetchError)));
    }
    if (blob) throw new Error('图层资源不是有效图片或超过 20MB 限制：' + content.slice(0, 120));
    return null;
  }
  async function buildNativeExportBundle(options) {
    options = options || {};
    // 贴纸模块初始化会异步打开 IndexedDB 并播种内置素材。
    // 必须等它完成后再读取 assetId，否则导出可能抢在资源注册完成前误报资源缺失。
    if (w.__stickersModuleReady && typeof w.__stickersModuleReady.then === 'function') {
      await w.__stickersModuleReady;
    }
    const pageIds = Array.isArray(options.pageIds) ? options.pageIds.slice() : null;
    const appState = (typeof state !== 'undefined') ? state : w.state;
    const allPages = appState && Array.isArray(appState.pages) ? appState.pages : [];
    const pages = cloneJson(pageIds ? pageIds.map(id => allPages.find(p => p && p.id === id)).filter(Boolean) : allPages);
    const background = cloneJson(appState && appState.background ? appState.background : {});
    const missing = [];
    const warnings = [];
    const usedFamilies = new Set();
    const usedAssetIds = new Set();
    const inlineAssetFallbacks = new Map();
    const inlineAssetSources = new Map();
    const assetLayerRefs = new Map();
    const usedEffectIds = new Set();
    const usedCustomBackdropStyleIds = new Set();

    for (const page of pages) {
      for (const layer of (page.layers || [])) {
        if (!layer) continue;
        if (layer.fontFamily) usedFamilies.add(layer.fontFamily);
        if (layer.assetId) {
          usedAssetIds.add(layer.assetId);
          if (!assetLayerRefs.has(layer.assetId)) assetLayerRefs.set(layer.assetId, layer);
          // 旧项目/迁移后的图层可能已丢失 IndexedDB 记录，但仍保留可恢复的 content。
          // data URL / 裸 SVG / emoji 直接打包；blob URL 与同源相对路径在隔离渲染前读取并内嵌。
          const inline = typeof layer.content === 'string' ? layer.content.trim() : '';
          const layerAssetId = String(layer.assetId);
          const layerAssetAlias = 'asset:' + layerAssetId.replace(/^asset:/i, '');
          const inlineIsAssetIdentity = !!inline &&
            (inline === layerAssetId || inline === layerAssetAlias);
          // 同一资源可能被多个图层引用：跳过仅存标识符的旧 content，
          // 继续从后续图层寻找真正的内嵌载荷或可恢复路径。
          if (inline && !inlineIsAssetIdentity && !inlineAssetSources.has(layer.assetId)) {
            inlineAssetSources.set(layer.assetId, layer);
          }
          if (inline && !inlineAssetFallbacks.has(layer.assetId) &&
              (/^data:image\//i.test(inline) || /^<svg[\s>]/i.test(inline) ||
               (layer.stickerType === 'emoji' && inline.length <= 16 && !/^(blob:|https?:|\/|\.\.?\/)/i.test(inline)))) {
            inlineAssetFallbacks.set(layer.assetId, {
              id: layer.assetId,
              type: layer.stickerType === 'emoji' ? 'emoji' :
                (layer.stickerType === 'svg' || /^<svg[\s>]/i.test(inline) ? 'svg' : 'image'),
              name: layer.name || layer.title || '',
              data: inline
            });
          }
        } else if (layer.content && /^blob:/i.test(String(layer.content))) {
          missing.push({ kind: 'asset', assetId: '(blob-url)', reason: '贴纸/图片只有 blob URL，缺少可传输资产' });
        }
        if (layer.backdrop && layer.backdrop.type === 'custom' && layer.backdrop.customId != null) {
          usedAssetIds.add('backdrop:' + layer.backdrop.customId);
        }
        if (layer.backdrop && layer.backdrop.type === 'custom-css' && layer.backdrop.customStyleId) {
          usedCustomBackdropStyleIds.add(layer.backdrop.customStyleId);
        }
        if (layer.effectClass) usedEffectIds.add(layer.effectClass);
        if (Array.isArray(layer.effectClasses)) layer.effectClasses.forEach(x => usedEffectIds.add(x));
      }
    }
    if (background && background.customImageId != null && (!background.imageUrl || /^(blob:|https?:)/i.test(String(background.imageUrl)))) {
      usedAssetIds.add('bgImage:' + background.customImageId);
    }
    const fontMeta = getFontMetaList();
    const brandFonts = (typeof BrandManager !== 'undefined' && BrandManager.data && Array.isArray(BrandManager.data.fonts)) ? BrandManager.data.fonts : [];
    const fontEntries = new Map();
    for (const family of usedFamilies) {
      const meta = findFontMeta(family, fontMeta) || brandFonts.find(x => x && x.name && cleanFamily(x.name) === cleanFamily(family)) || null;
      if (!meta || !meta.assetId) {
        if (w.__loadedCustomFonts && w.__loadedCustomFonts[family]) {
          missing.push({ kind: 'font', family, reason: '字体已在页面加载，但找不到可传输的 assetId' });
        }
        continue;
      }
      const existing = fontEntries.get(meta.assetId);
      if (existing) {
        for (const alias of [family, meta.displayName, meta.fontName]) {
          const clean = cleanFamily(alias);
          if (clean && !existing.aliases.includes(clean)) existing.aliases.push(clean);
        }
        continue;
      }
      const asset = await getAsset(meta.assetId);
      if (!asset || !asset.data || !dataLength(asset.data)) {
        missing.push({ kind: 'font', family, assetId: meta.assetId, reason: '字体资产为空或不存在' });
        continue;
      }
      fontEntries.set(meta.assetId, {
        family: cleanFamily(family),
        aliases: [family, meta.displayName, meta.fontName].map(cleanFamily).filter((x, i, a) => x && a.indexOf(x) === i),
        assetId: meta.assetId,
        data: asset.data,
        dataLength: dataLength(asset.data),
        cacheKey: resourceKey('font', meta.assetId, asset.data)
      });
    }
    const fonts = Array.from(fontEntries.values());

    const assets = [];
    for (const id of usedAssetIds) {
      if (String(id).startsWith('backdrop:') || String(id).startsWith('bgImage:')) continue;
      let asset = null;
      let registryReadError = null;
      try {
        asset = await getAsset(id);
      } catch (error) {
        registryReadError = error;
      }
      const sourceLayer = assetLayerRefs.get(id);
      // AssetRegistry 明确返回不存在（不是读取异常）且图层没有内嵌内容，说明其 assetId 已失效。
      // 删除语义优先于空内容旧引用：从本次导出快照剔除失效图层，不再按旧 assetId 请求资源。
      const sourceContent = sourceLayer && typeof sourceLayer.content === 'string'
        ? sourceLayer.content.trim() : '';
      // 旧版项目可能把资源标识本身重复写入 content（例如 asset:sun-ray）。
      // 这不是图片/SVG/Emoji 载荷，也不是可读取的文件路径；当注册表已明确确认该资源不存在时，
      // 必须按失效引用清理，不能把标识字符串当作资源内容继续交给渲染器。
      const sourceAssetId = sourceLayer && sourceLayer.assetId != null
        ? String(sourceLayer.assetId) : '';
      const legacyAssetAlias = sourceAssetId
        ? 'asset:' + sourceAssetId.replace(/^asset:/i, '') : '';
      const contentIsAssetIdentity = !!(sourceContent && sourceAssetId &&
        (sourceContent === sourceAssetId || sourceContent === legacyAssetAlias));
      if (!asset && !registryReadError && sourceLayer && sourceLayer.assetId &&
          !inlineAssetFallbacks.has(id) && !inlineAssetSources.has(id) &&
          (!sourceContent || contentIsAssetIdentity)) {
        // 兼容修复前已经物理删除、但历史项目仍残留引用的素材：发现后立即清理本地全部项目引用。
        if (typeof w.__removeAssetReferences !== 'function') {
          missing.push({
            kind: 'assetReferenceCleanup',
            assetId: id,
            reason: '项目引用清理接口不可用；为避免历史项目继续引用已删除素材，已阻止导出'
          });
          continue;
        }
        try {
          await w.__removeAssetReferences(id);
        } catch (error) {
          missing.push({
            kind: 'assetReferenceCleanup',
            assetId: id,
            reason: '已删除素材的项目引用清理失败；为避免留下可重复触发的失效引用，已阻止导出：' +
              (error && error.message ? error.message : String(error))
          });
          continue;
        }
        for (const page of pages) {
          page.layers = (page.layers || []).filter(layer =>
            !(layer && String(layer.assetId) === String(id)));
        }
        warnings.push({
          kind: 'deletedAssetReference',
          assetId: id,
          reason: '持久化项目引用已清理，已从导出快照中移除失效图层引用'
        });
        continue;
      }
      let resolved = asset && asset.data ? asset : inlineAssetFallbacks.get(id);
      if (!resolved && inlineAssetSources.has(id)) {
        try {
          resolved = await recoverLayerContentAsset(id, inlineAssetSources.get(id));
        } catch (error) {
          missing.push({ kind: 'asset', assetId: id, reason: '图层内嵌资源恢复失败：' +
            (error && error.message ? error.message : String(error)) });
          continue;
        }
      }
      if (!resolved || !resolved.data) {
        const registryReason = registryReadError
          ? '；AssetRegistry 读取失败：' + (registryReadError.message || String(registryReadError))
          : '';
        missing.push({ kind: 'asset', assetId: id, reason: '图片/贴纸资产不存在，且图层未保留可独立传输的内嵌资源或可读取的本地图片地址' + registryReason });
        continue;
      }
      assets.push({
        id: resolved.id, type: resolved.type, name: resolved.name || '',
        data: resolved.data, cacheKey: resourceKey('asset', resolved.id, resolved.data),
        recoveredFromLayerContent: !(asset && asset.data)
      });
    }

    const backdrops = [];
    for (const id of usedAssetIds) {
      if (!String(id).startsWith('backdrop:')) continue;
      const customId = String(id).slice('backdrop:'.length);
      let item = null;
      try {
        if (typeof BackdropDB !== 'undefined') item = await BackdropDB.getBackdropById(Number(customId));
      } catch (e) {}
      if (!item || !item.dataUrl) {
        missing.push({ kind: 'backdrop', customId, reason: '自定义底衬不存在' });
        continue;
      }
      backdrops.push({ customId: Number(customId), name: item.name || '', dataUrl: item.dataUrl, isMask: !!item.isMask, cacheKey: resourceKey('backdrop', customId, item.dataUrl) });
    }

    const customBackdropStyles = [];
    if (usedCustomBackdropStyleIds.size) {
      let styleList = [];
      try {
        if (w.CustomBackdropStyleDB) styleList = await w.CustomBackdropStyleDB.getAll();
      } catch (e) {}
      for (const id of usedCustomBackdropStyleIds) {
        const item = styleList.find(x => x && x.id === id);
        if (!item) {
          missing.push({ kind: 'customBackdropStyle', styleId: id, reason: '自定义 CSS 底衬不存在' });
          continue;
        }
        customBackdropStyles.push({
          id: item.id, name: item.name || '',
          css: item.css || '', before: item.before || '', after: item.after || ''
        });
      }
    }

    const backgroundImages = [];
    const bgImageKeys = new Set();
    async function resolveBgImage(bg) {
      if (!bg || bg.customImageId == null) return;
      if (bg.imageUrl && !/^(blob:|https?:)/i.test(String(bg.imageUrl))) return;
      const rawId = bg.customImageId;
      const key = String(rawId);
      let item = null;
      let assetId = null;
      if (key.startsWith('bgImage-')) assetId = key;
      else {
        try {
          const map = JSON.parse(w.localStorage.getItem('douyin_bgimage_asset_map') || '{}');
          assetId = map[key] || null;
        } catch (e) {}
      }
      if (assetId) {
        const asset = await getAsset(assetId);
        if (asset && asset.data) item = { dataUrl: asset.data, name: asset.name || '' };
      }
      if (!item && /^\d+$/.test(key)) {
        try {
          if (w.BGImageDB && typeof w.BGImageDB.getImageById === 'function') {
            item = await w.BGImageDB.getImageById(Number(key));
          }
        } catch (e) {}
      }
      if (!item || !item.dataUrl) {
        missing.push({ kind: 'backgroundImage', customImageId: rawId, reason: '背景图片不存在' });
        return;
      }
      if (!bgImageKeys.has(key)) {
        bgImageKeys.add(key);
        backgroundImages.push({ customImageId: rawId, dataUrl: item.dataUrl, cacheKey: resourceKey('bgImage', key, item.dataUrl) });
      }
      bg.imageUrl = item.dataUrl;
      bg.type = 'image';
    }
    await resolveBgImage(background);
    for (const page of pages) await resolveBgImage(page.bg);

    let effectList = (typeof getAllEffectsMaster === 'function') ? getAllEffectsMaster() : (typeof w.getAllEffectsMaster === 'function' ? w.getAllEffectsMaster() : []);
    if (usedEffectIds.size && effectList.every(e => !e || !usedEffectIds.has(e.id)) && w.EffectsDB && typeof w.EffectsDB.getAllEffects === 'function') {
      try {
        const dbList = await w.EffectsDB.getAllEffects();
        if (Array.isArray(dbList) && dbList.length) {
          w.__effectsCustomListCache = dbList;
          effectList = (typeof getAllEffectsMaster === 'function') ? getAllEffectsMaster() : dbList;
        }
      } catch (e) {}
    }
    const rawEffectFallbacks = [
      ...(typeof DEFAULT_ART_EFFECTS !== 'undefined' ? DEFAULT_ART_EFFECTS : []),
      ...(Array.isArray(w.__effectsCustomListCache) ? w.__effectsCustomListCache : [])
    ];
    const effects = [];
    for (const id of usedEffectIds) {
      if (!id) continue;
      const eff = effectList.find(x => x && x.id === id) || rawEffectFallbacks.find(x => x && x.id === id);
      if (!eff) {
        missing.push({ kind: 'effect', effectId: id, reason: '自定义/内置特效不存在' });
        continue;
      }
      effects.push({
        id: eff.id,
        name: eff.name || '',
        template: eff.template || '',
        css: eff.css || '',
        params: cloneJson(eff.params || {})
      });
    }

    return {
      version: VERSION,
      createdAt: new Date().toISOString(),
      projectId: (w.ProjectManager && w.ProjectManager.getCurrentId) ? w.ProjectManager.getCurrentId() : null,
      projectName: (w.ProjectManager && w.ProjectManager.getName) ? w.ProjectManager.getName() : '未命名项目',
      brand: (typeof BrandManager !== 'undefined' && BrandManager && BrandManager.data) ? cloneJson(BrandManager.data) : null,
      pageIds: pages.map(p => p.id),
      background,
      pages,
      fonts,
      assets,
      backdrops,
      customBackdropStyles,
      backgroundImages,
      effects,
      missing,
      warnings
    };
  }

  w.buildNativeExportBundle = buildNativeExportBundle;
})(window);
