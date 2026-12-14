(function (w) {
  'use strict';
  const FORMAT = 'douyin-cover-project-backup';
  const VERSION = 1;
  const MAX_FILE_BYTES = 512 * 1024 * 1024;

  function clone(value) {
    return JSON.parse(JSON.stringify(value == null ? null : value));
  }
  function parseLocalJson(key, fallback) {
    const raw = localStorage.getItem(key);
    if (!raw) return clone(fallback);
    const value = JSON.parse(raw);
    if (value == null) throw new Error('本机配置无效：' + key);
    return value;
  }
  function safeFileName(name) {
    return String(name || '项目备份').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || '项目备份';
  }
  async function sha256(value) {
    if (!w.crypto || !w.crypto.subtle || typeof w.TextEncoder !== 'function') {
      throw new Error('当前浏览器不支持 SHA-256 完整性校验，已停止备份/恢复。');
    }
    const bytes = new w.TextEncoder().encode(JSON.stringify(value));
    const digest = await w.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest)).map(x => x.toString(16).padStart(2, '0')).join('');
  }
  function show(message) {
    if (typeof w.showBgToast === 'function') w.showBgToast(message, 3500);
    else alert(message);
  }
  function newRestoreId() {
    return 'bgImage-restore-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }
  function replaceBackgroundImageReferences(data, oldId, newId, dataUrl) {
    const match = value => value && String(value.customImageId) === String(oldId);
    if (match(data.background)) {
      data.background.customImageId = newId;
      data.background.imageUrl = dataUrl;
      data.background.type = 'image';
    }
    (data.pages || []).forEach(page => {
      if (match(page.bg)) {
        page.bg.customImageId = newId;
        page.bg.imageUrl = dataUrl;
        page.bg.type = 'image';
      }
    });
  }
  function validateSvgDataUri(value) {
    const match = String(value || '').match(/data:image\/svg\+xml[^,]*,([^"'\s)]+)/i);
    if (!match) return;
    let raw = match[1];
    try {
      if (/^data:image\/svg\+xml[^,]*;base64,/i.test(value)) raw = w.atob(raw);
      else raw = decodeURIComponent(raw);
    } catch (e) {
      throw new Error('备份中的 SVG 图片无法解码。');
    }
    if (/<script\b|<foreignObject\b|\son[a-z]+\s*=|javascript\s*:|url\s*\(|(?:href|xlink:href)\s*=\s*['"]?https?:/i.test(raw)) {
      throw new Error('备份 SVG 含有脚本、事件处理器或外部资源引用。');
    }
  }
  function validateRestoredAsset(asset) {
    if (!asset || typeof asset.id !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(asset.id) ||
        typeof asset.type !== 'string' || typeof asset.data !== 'string' ||
        asset.data.length > 200 * 1024 * 1024 ||
        /^(?:https?:|javascript:|blob:|file:|data:text\/html)/i.test(asset.data) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(asset.data)) {
      throw new Error('备份包含无效或不安全的素材记录。');
    }
    if (asset.name != null && (typeof asset.name !== 'string' || asset.name.length > 160 || /[<>\"'`\\;\\x00-\\x1f]/.test(asset.name))) throw new Error('备份素材名称无效。');
    if (Array.isArray(asset.tags) && asset.tags.some(tag => typeof tag !== 'string' || tag.length > 100 || /[<>\"'`]/.test(tag))) throw new Error('备份素材标签无效。');
    if (asset.type === 'svg' || /^data:image\/svg\+xml/i.test(asset.data)) {
      let raw = asset.data;
      if (raw.startsWith('data:image/svg+xml')) {
        const comma = raw.indexOf(',');
        try { raw = decodeURIComponent(raw.slice(comma + 1)); } catch (e) { raw = raw.slice(comma + 1); }
      }
      if (/<script\b|<foreignObject\b|\son[a-z]+\s*=|javascript\s*:|url\s*\(|(?:href|xlink:href)\s*=\s*['\"]?https?:/i.test(raw)) {
        throw new Error('备份 SVG 含有不允许的脚本或事件处理器：' + asset.id);
      }
    }
  }
  function validateRestoredBackdropStyle(item) {
    if (!item || typeof item.id !== 'string' || !/^bcs-[a-z0-9-]{8,80}$/i.test(item.id) ||
        typeof item.css !== 'string' || item.css.length > 5000 ||
        (item.name != null && (typeof item.name !== 'string' || item.name.length > 120 || /[<>\"'`]/.test(item.name))) ||
        String(item.before || '').length > 5000 || String(item.after || '').length > 5000 ||
        /@import|url\s*\(|expression\s*\(|javascript\s*:/i.test(item.css + String(item.before || '') + String(item.after || ''))) {
      throw new Error('备份自定义底衬格式无效或包含外部资源引用。');
    }
  }
  function validateRestoredEffect(effect) {
    if (!effect || typeof effect.id !== 'string' || !effect.id ||
        (effect.name != null && (typeof effect.name !== 'string' || effect.name.length > 120 || /[<>\"'`]/.test(effect.name))) ||
        typeof effect.template !== 'string' || effect.template.length > 50000 ||
        typeof effect.css !== 'string' || effect.css.length > 50000 ||
        /<script\b|javascript\s*:|@import|url\s*\(|expression\s*\(/i.test(effect.template + '\n' + effect.css)) {
      throw new Error('备份包含无效或不安全的特效定义。');
    }
  }

  function validateProjectContent(value) {
    if (typeof value === 'string') {
      validateSvgDataUri(value);
      if (/<script\b|<iframe\b|<object\b|<embed\b|<style\b|<link\b|<meta\b|<base\b|\son[a-z]+\s*=|javascript\s*:|data:text\/html/i.test(value) ||
          /url\s*\(\s*['"]?(?:https?:|file:|blob:|javascript:)/i.test(value)) {
        throw new Error('项目内容包含不允许的脚本、事件处理器或外部活动资源，拒绝恢复。');
      }
      return;
    }
    if (Array.isArray(value)) { value.forEach(validateProjectContent); return; }
    if (value && typeof value === 'object') Object.keys(value).forEach(key => validateProjectContent(value[key]));
  }
  function sanitizeProjectName(value) {
    return String(value || '恢复项目').replace(/[<>"'&\\/:*?\u0000-\u001f]/g, '').replace(/\u0060/g, '').trim().slice(0, 80) || '恢复项目';
  }

  function validatePayload(payload) {
    if (!payload || payload.format !== FORMAT || payload.version !== VERSION) {
      throw new Error('备份格式或版本不受支持。');
    }
    if (!payload.project || !payload.project.data || !Array.isArray(payload.project.data.pages) ||
        !payload.project.data.background) throw new Error('备份中的项目数据不完整。');
    payload.project.name = sanitizeProjectName(payload.project.name);
    if (payload.project.thumbnail && (typeof payload.project.thumbnail !== 'string' ||
        payload.project.thumbnail.length > 12 * 1024 * 1024 || !/^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(payload.project.thumbnail))) {
      throw new Error('项目缩略图格式无效，拒绝恢复。');
    }
    validateProjectContent(payload.project.data);
    const r = payload.resources;
    if (!r || !Array.isArray(r.assets) || !Array.isArray(r.fonts) ||
        !Array.isArray(r.backdrops) || !Array.isArray(r.customBackdropStyles) ||
        !Array.isArray(r.backgroundImages) || !Array.isArray(r.effects)) {
      throw new Error('备份中的资源清单不完整。');
    }
    if (payload.missing && payload.missing.length) {
      throw new Error('备份声明存在缺失资源，拒绝恢复。');
    }
  }

  async function exportCurrentProject() {
    if (!w.ProjectManager || !w.ProjectManager.save || typeof ProjectDB === 'undefined') {
      throw new Error('项目管理服务尚未就绪。');
    }
    const saved = await w.ProjectManager.save(true);
    if (saved !== true) throw new Error('当前项目保存失败，未生成备份。');
    if (typeof w.ProjectManager.isDirty === 'function' && w.ProjectManager.isDirty()) {
      throw new Error('保存期间项目仍有新修改，请等待自动保存完成后再备份。');
    }
    const projectId = w.ProjectManager.getCurrentId();
    const record = await ProjectDB.get(projectId);
    if (!record || !record.data || !Array.isArray(record.data.pages)) {
      throw new Error('无法读取刚保存的项目记录，未生成备份。');
    }
    const stateSnapshot = {
      pages: clone(record.data.pages),
      background: clone(record.data.background || {}),
      currentPageId: record.data.currentPageId,
      guides: clone(record.data.guides || []),
      snapEnabled: record.data.snapEnabled !== false
    };
    const brandSnapshot = w.BrandManager && w.BrandManager.data ? clone(w.BrandManager.data) : null;
    const bundle = await w.buildNativeExportBundle({
      stateSnapshot,
      projectId: record.id,
      projectName: record.name,
      brandSnapshot
    });
    if (!bundle || !Array.isArray(bundle.missing)) throw new Error('资源打包器未返回有效结果。');
    if (bundle.missing.length) {
      throw new Error('备份中存在缺失资源，已停止导出：\n' +
        bundle.missing.map(x => (x.kind || '资源') + '：' + (x.family || x.assetId || x.customId || x.styleId || x.effectId || '') + ' — ' + x.reason).join('\n'));
    }

    bundle.effects.forEach(validateRestoredEffect);
    bundle.customBackdropStyles.forEach(validateRestoredBackdropStyle);
    const assets = [];
    for (const item of bundle.assets) {
      const full = await w.AssetRegistry.get(item.id);
      if (!full || !full.data) throw new Error('图片/贴纸资产在打包期间丢失：' + item.id);
      validateRestoredAsset(full);
      if (/^(?:https?:|blob:|file:)/i.test(full.data)) throw new Error('素材不是本地可封装数据，无法生成完整备份：' + item.id);
      assets.push(clone(full));
    }
    const fonts = [];
    for (const item of bundle.fonts) {
      const full = await w.AssetRegistry.get(item.assetId);
      if (!full || !full.data) throw new Error('字体资产在打包期间丢失：' + item.assetId);
      validateRestoredAsset(full);
      if (/^(?:https?:|blob:|file:)/i.test(full.data)) throw new Error('字体不是本地可封装数据，无法生成完整备份：' + item.assetId);
      fonts.push({ family: item.family, aliases: clone(item.aliases || []), asset: clone(full) });
    }
    if ((bundle.backdrops || []).some(x => !x.dataUrl || !String(x.dataUrl).startsWith('data:image/')) ||
        (bundle.backgroundImages || []).some(x => !x.dataUrl || !String(x.dataUrl).startsWith('data:image/'))) {
      throw new Error('项目包含未内嵌的背景图片或底衬，无法生成完整备份。');
    }
    const customFonts = parseLocalJson('douyin_cover_custom_fonts', []);
    if (!Array.isArray(customFonts)) throw new Error('自定义字体索引不是数组，未生成备份。');
    const brandTemplates = parseLocalJson('douyin_brand_templates_v1', []);
    if (!Array.isArray(brandTemplates)) throw new Error('品牌模板索引不是数组，未生成备份。');

    const payload = {
      format: FORMAT,
      version: VERSION,
      createdAt: new Date().toISOString(),
      project: {
        sourceId: record.id,
        name: record.name || '未命名项目',
        thumbnail: record.thumbnail || '',
        createdAt: record.createdAt || Date.now(),
        updatedAt: record.updatedAt || Date.now(),
        data: {
          background: bundle.background,
          pages: bundle.pages,
          currentPageId: stateSnapshot.currentPageId || (bundle.pages[0] && bundle.pages[0].id),
          guides: stateSnapshot.guides,
          snapEnabled: stateSnapshot.snapEnabled
        }
      },
      resources: {
        assets,
        fonts,
        backdrops: bundle.backdrops,
        customBackdropStyles: bundle.customBackdropStyles,
        backgroundImages: bundle.backgroundImages,
        effects: bundle.effects,
        brandSnapshot,
        brandTemplates,
        customFonts
      },
      missing: [],
      warnings: bundle.warnings || []
    };
    const checksum = await sha256(payload);
    const fileContent = JSON.stringify(Object.assign({}, payload, {
      checksum: { algorithm: 'SHA-256', value: checksum }
    }), null, 2);
    const blob = new Blob([fileContent], { type: 'application/json;charset=utf-8' });
    if (blob.size > MAX_FILE_BYTES) throw new Error('项目备份超过 512 MB 限制，请先减少项目资源后再备份。');
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = safeFileName(record.name) + '.douyin-backup.json';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    return { name: link.download, bytes: blob.size };
  }

  function prepareFontMetadata(payload) {
    const current = parseLocalJson('douyin_cover_custom_fonts', []);
    if (!Array.isArray(current)) throw new Error('本机自定义字体索引格式无效，拒绝恢复。');
    const incoming = [];
    const resources = payload.resources;
    (resources.fonts || []).forEach(font => {
      if (!font || !font.asset || !font.asset.id || !font.family) throw new Error('备份字体元数据不完整。');
      const custom = (resources.customFonts || []).find(x => x && x.assetId === font.asset.id);
      const brand = resources.brandSnapshot && Array.isArray(resources.brandSnapshot.fonts)
        ? resources.brandSnapshot.fonts.find(x => x && x.assetId === font.asset.id) : null;
      const fontName = (custom && custom.fontName) || font.family;
      const displayName = (custom && custom.displayName) || (brand && brand.name) || font.family;
      incoming.push({ fontName, displayName, assetId: font.asset.id });
    });
    const merged = current.slice();
    incoming.forEach(item => {
      if (typeof item.fontName !== 'string' || !item.fontName || item.fontName.length > 120 || /[<>"'&\\;\u0000-\u001f]/.test(item.fontName) || /\u0060/.test(item.fontName) ||
          typeof item.displayName !== 'string' || !item.displayName || item.displayName.length > 120 || /[<>"'&\\;\u0000-\u001f]/.test(item.displayName) || /\u0060/.test(item.displayName)) {
          typeof item.displayName !== 'string' || !item.displayName || item.displayName.length > 120 || /[<>\"'`\\\\;\\x00-\\x1f]/.test(item.displayName)) {
        throw new Error('备份字体名称无效，拒绝恢复。');
      }
      const sameFamily = merged.find(x => x && x.fontName === item.fontName);
      if (sameFamily && sameFamily.assetId !== item.assetId) {
        throw new Error('字体名称冲突，拒绝覆盖现有字体：' + item.fontName);
      }
      if (!sameFamily) merged.push(item);
    });
    return merged;
  }

  async function preflight(payload, assets) {
    for (const asset of assets) {
      const existing = await w.AssetRegistry.get(asset.id);
      if (existing && (existing.type !== asset.type || existing.data !== asset.data)) {
        throw new Error('素材 ID 冲突，拒绝覆盖本机素材：' + asset.id);
      }
    }
    for (const item of payload.resources.backdrops) {
      const existing = await w.BackdropDB.getBackdropById(Number(item.customId));
      if (existing && (existing.dataUrl !== item.dataUrl || existing.name !== item.name || !!existing.isMask !== !!item.isMask)) {
        throw new Error('图片底衬 ID 冲突，拒绝覆盖：' + item.customId);
      }
    }
    const styles = await w.CustomBackdropStyleDB.getAll();
    for (const item of payload.resources.customBackdropStyles) {
      const existing = styles.find(x => x.id === item.id);
      if (existing && (existing.css !== item.css || existing.before !== item.before || existing.after !== item.after || existing.name !== item.name)) {
        throw new Error('自定义 CSS 底衬 ID 冲突，拒绝覆盖：' + item.id);
      }
    }
    const effects = await w.EffectsDB.getAllEffects();
    const master = typeof w.getAllEffectsMaster === 'function' ? w.getAllEffectsMaster() : [];
    for (const item of payload.resources.effects) {
      const masterItem = master.find(x => x && x.id === item.id);
      if (!item.isCustom) {
        if (!masterItem) throw new Error('当前软件版本缺少备份引用的内置特效：' + item.id);
        if (masterItem.isCustom) throw new Error('备份中的内置特效 ID 与本机自定义特效冲突：' + item.id);
        if (masterItem.template !== item.template || masterItem.css !== item.css ||
            JSON.stringify(masterItem.params || {}) !== JSON.stringify(item.params || {})) {
          throw new Error('内置特效版本不一致，无法保证项目外观：' + item.id);
        }
        continue;
      }
      if (masterItem && !masterItem.isCustom) throw new Error('自定义特效 ID 与当前内置特效冲突：' + item.id);
      const existing = effects.find(x => x.id === item.id);
      if (existing && (existing.name !== item.name || existing.template !== item.template ||
          existing.css !== item.css || JSON.stringify(existing.params || {}) !== JSON.stringify(item.params || {}))) {
        throw new Error('特效 ID 冲突，拒绝覆盖：' + item.id);
      }
    }
  }

  async function importBackupFile(file) {
    if (!file || !file.size || file.size > MAX_FILE_BYTES) throw new Error('备份文件为空或超过 512 MB 限制。');
    const doc = JSON.parse(await file.text());
    const checksum = doc && doc.checksum;
    if (!checksum || checksum.algorithm !== 'SHA-256' || typeof checksum.value !== 'string') {
      throw new Error('备份缺少 SHA-256 校验值，拒绝恢复。');
    }
    const payload = clone(doc);
    delete payload.checksum;
    const actual = await sha256(payload);
    if (actual !== checksum.value) throw new Error('备份校验失败：文件可能损坏或被修改，未写入任何数据。');
    validatePayload(payload);

    const assetRecords = payload.resources.assets.concat(
      payload.resources.fonts.map(x => x && x.asset).filter(Boolean)
    );
    payload.resources.effects.forEach(validateRestoredEffect);
    payload.resources.backdrops.forEach(item => {
      if (!item || !Number.isInteger(Number(item.customId)) || typeof item.dataUrl !== 'string' || !item.dataUrl.startsWith('data:image/') || (item.name != null && /[<>\"'`]/.test(String(item.name)))) {
        throw new Error('备份图片底衬记录无效。');
      }
      validateSvgDataUri(item.dataUrl);
    });
    payload.resources.backgroundImages.forEach(item => {
      if (!item || typeof item.dataUrl !== 'string' || !item.dataUrl.startsWith('data:image/')) {
        throw new Error('备份背景图片记录无效。');
      }
      validateSvgDataUri(item.dataUrl);
    });
    payload.resources.customBackdropStyles.forEach(validateRestoredBackdropStyle);
    const seen = new Map();
    assetRecords.forEach(asset => {
      validateRestoredAsset(asset);
      if (seen.has(asset.id) && (seen.get(asset.id).type !== asset.type || seen.get(asset.id).data !== asset.data)) {
        throw new Error('备份内部存在冲突的素材 ID：' + asset.id);
      }
      seen.set(asset.id, asset);
    });

    const mergedFontMetadata = prepareFontMetadata(payload);
    const warning = '恢复将创建一个新项目，不覆盖现有项目或当前品牌包；项目使用的字体会合并到字体库，遇到同名不同文件时会停止恢复。';
    if (!confirm(warning + '\n确定继续吗？')) return { cancelled: true };

    await preflight(payload, Array.from(seen.values()));
    const newProjectId = 'proj-restore-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    const projectData = clone(payload.project.data);
    const addedAssets = [];
    const addedBackdrops = [];
    const addedStyles = [];
    const addedEffects = [];
    const oldFontsRaw = localStorage.getItem('douyin_cover_custom_fonts');
    let projectAdded = false;
    try {
      for (const asset of seen.values()) {
        const restored = await w.AssetRegistry.restoreExact(Object.assign({}, asset, { source: 'restored' }));
        if (restored) addedAssets.push(asset.id);
      }
      for (const item of payload.resources.backdrops) {
        if (await w.BackdropDB.restoreBackdrop({
          id: Number(item.customId), name: item.name, dataUrl: item.dataUrl, isMask: item.isMask
        })) addedBackdrops.push(Number(item.customId));
      }
      const existingStyles = await w.CustomBackdropStyleDB.getAll();
      for (const item of payload.resources.customBackdropStyles) {
        if (!existingStyles.some(x => x.id === item.id)) {
          await w.CustomBackdropStyleDB.put(clone(item));
          addedStyles.push(item.id);
        }
      }
      const existingEffects = await w.EffectsDB.getAllEffects();
      for (const item of payload.resources.effects) {
        if (item.isCustom && !existingEffects.some(x => x.id === item.id)) {
          const effectToStore = clone(item);
          delete effectToStore.isCustom;
          await w.EffectsDB.restoreEffect(effectToStore);
          addedEffects.push(item.id);
        }
      }
      for (const item of payload.resources.backgroundImages) {
        const id = newRestoreId();
        const asset = {
          id, type: 'image', name: '恢复的背景图片', data: item.dataUrl,
          tags: ['background', 'restored'], source: 'restored',
          colorable: false, createdAt: Date.now()
        };
        await w.AssetRegistry.restoreExact(asset);
        addedAssets.push(id);
        replaceBackgroundImageReferences(projectData, item.customImageId, id, item.dataUrl);
      }

      const now = Date.now();
      await ProjectDB.add({
        id: newProjectId,
        name: (payload.project.name || '恢复项目') + '（恢复）',
        thumbnail: payload.project.thumbnail || '',
        createdAt: now,
        updatedAt: now,
        data: projectData
      });
      projectAdded = true;
      localStorage.setItem('douyin_cover_custom_fonts', JSON.stringify(mergedFontMetadata));

      if (w.CustomBackdropWorkshop && typeof w.CustomBackdropWorkshop.load === 'function') {
        const loadedStyles = await w.CustomBackdropWorkshop.load();
        for (const item of payload.resources.customBackdropStyles) {
          if (!loadedStyles.some(x => x.id === item.id)) throw new Error('自定义 CSS 底衬未通过本机安全校验：' + item.id);
        }
      }
      if (w.EffectsDB) {
        w.__effectsCustomListCache = await w.EffectsDB.getAllEffects();
        if (typeof w.renderEffectsGrid === 'function') w.renderEffectsGrid();
      }
      if (w.TXT && typeof w.TXT.loadCachedCustomFonts === 'function') {
        await w.TXT.loadCachedCustomFonts(document.getElementById('tb-font'));
      }
      if (w.ProjectManager && typeof w.ProjectManager.openPanel === 'function') w.ProjectManager.openPanel();
      return { cancelled: false, projectId: newProjectId };
    } catch (error) {
      // 回滚顺序：先移除项目引用，再恢复品牌元数据，最后删除本次新建资源。
      if (projectAdded) {
        try { await ProjectDB.remove(newProjectId); } catch (e) {}
      }
      if (oldFontsRaw == null) localStorage.removeItem('douyin_cover_custom_fonts');
      else { try { localStorage.setItem('douyin_cover_custom_fonts', oldFontsRaw); } catch (e) {} }
      for (const id of addedEffects) { try { await w.EffectsDB.deleteEffect(id); } catch (e) {} }
      for (const id of addedStyles) { try { await w.CustomBackdropStyleDB.delete(id); } catch (e) {} }
      for (const id of addedBackdrops) { try { await w.BackdropDB.deleteBackdrop(id); } catch (e) {} }
      for (const id of addedAssets) { try { await w.AssetRegistry.remove(id); } catch (e) {} }
      try { if (w.CustomBackdropWorkshop && typeof w.CustomBackdropWorkshop.load === 'function') await w.CustomBackdropWorkshop.load(); } catch (e) {}
      try { if (w.EffectsDB) w.__effectsCustomListCache = await w.EffectsDB.getAllEffects(); } catch (e) {}
      try { if (w.TXT && typeof w.TXT.loadCachedCustomFonts === 'function') await w.TXT.loadCachedCustomFonts(document.getElementById('tb-font')); } catch (e) {}
      throw new Error('恢复失败，已尝试回滚本次写入：' + (error && error.message ? error.message : error));
    }
  }

  function init() {
    const exportBtn = document.getElementById('btn-backup-project');
    const importBtn = document.getElementById('btn-restore-project');
    const fileInput = document.getElementById('project-backup-file');
    if (exportBtn) exportBtn.addEventListener('click', async () => {
      exportBtn.disabled = true;
      try {
        const result = await exportCurrentProject();
        show('项目备份已生成：' + result.name + '（' + Math.round(result.bytes / 1024) + ' KB）');
      } catch (error) {
        show('备份失败：' + (error && error.message ? error.message : error));
      } finally {
        exportBtn.disabled = false;
      }
    });
    if (importBtn && fileInput) importBtn.addEventListener('click', () => fileInput.click());
    if (fileInput) fileInput.addEventListener('change', async () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      importBtn.disabled = true;
      try {
        const result = await importBackupFile(file);
        if (result.cancelled) return;
        show('项目恢复成功，已新增项目；原有项目未覆盖。');
      } catch (error) {
        show('恢复失败：' + (error && error.message ? error.message : error));
      } finally {
        fileInput.value = '';
        if (importBtn) importBtn.disabled = false;
      }
    });
  }

  w.ProjectBackup = Object.freeze({ init, exportCurrentProject, importBackupFile });
  document.addEventListener('DOMContentLoaded', init);
})(window);
