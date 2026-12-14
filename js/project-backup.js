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
  function validateRestoredAsset(asset) {
    if (!asset || typeof asset.id !== 'string' || !asset.id ||
        typeof asset.type !== 'string' || typeof asset.data !== 'string' ||
        asset.data.length > 200 * 1024 * 1024 ||
        /^(?:javascript:|blob:|file:|data:text\/html)/i.test(asset.data)) {
      throw new Error('备份包含无效或不安全的素材记录。');
    }
    if (asset.type === 'svg') {
      let raw = asset.data;
      if (raw.startsWith('data:image/svg+xml')) {
        const comma = raw.indexOf(',');
        try { raw = decodeURIComponent(raw.slice(comma + 1)); } catch (e) { raw = raw.slice(comma + 1); }
      }
      if (/<script\b|<foreignObject\b|\son[a-z]+\s*=|javascript\s*:/i.test(raw)) {
        throw new Error('备份 SVG 含有不允许的脚本或事件处理器：' + asset.id);
      }
    }
  }
  function validateRestoredEffect(effect) {
    if (!effect || typeof effect.id !== 'string' || !effect.id ||
        typeof effect.template !== 'string' || effect.template.length > 50000 ||
        typeof effect.css !== 'string' || effect.css.length > 50000 ||
        /<script\b|javascript\s*:|@import|url\s*\(|expression\s*\(/i.test(effect.template + '\n' + effect.css)) {
      throw new Error('备份包含无效或不安全的特效定义。');
    }
  }

  function validatePayload(payload) {
    if (!payload || payload.format !== FORMAT || payload.version !== VERSION) {
      throw new Error('备份格式或版本不受支持。');
    }
    if (!payload.project || !payload.project.data || !Array.isArray(payload.project.data.pages) ||
        !payload.project.data.background) throw new Error('备份中的项目数据不完整。');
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

    const assets = [];
    for (const item of bundle.assets) {
      const full = await w.AssetRegistry.get(item.id);
      if (!full || !full.data) throw new Error('图片/贴纸资产在打包期间丢失：' + item.id);
      if (/^(?:https?:|blob:|file:)/i.test(full.data)) throw new Error('素材不是本地可封装数据，无法生成完整备份：' + item.id);
      assets.push(clone(full));
    }
    const fonts = [];
    for (const item of bundle.fonts) {
      const full = await w.AssetRegistry.get(item.assetId);
      if (!full || !full.data) throw new Error('字体资产在打包期间丢失：' + item.assetId);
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
      if (!item.isCustom) {
        if (!master.some(x => x && x.id === item.id)) throw new Error('当前软件版本缺少备份引用的内置特效：' + item.id);
        continue;
      }
      const existing = effects.find(x => x.id === item.id);
      if (existing && (existing.name !== item.name || existing.template !== item.template ||
          existing.css !== item.css || JSON.stringify(existing.params || {}) !== JSON.stringify(item.params || {}))) {
        throw new Error('特效 ID 冲突，拒绝覆盖：' + item.id);
      }
    }
  }

  async function importBackupFile(file) {
    if (!file || !file.size || file.size > MAX_FILE_BYTES) throw new Error('备份文件为空或超过 1 GB 限制。');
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
      if (!item || !Number.isInteger(Number(item.customId)) || typeof item.dataUrl !== 'string' || !item.dataUrl.startsWith('data:image/')) {
        throw new Error('备份图片底衬记录无效。');
      }
    });
    payload.resources.backgroundImages.forEach(item => {
      if (!item || typeof item.dataUrl !== 'string' || !item.dataUrl.startsWith('data:image/')) {
        throw new Error('备份背景图片记录无效。');
      }
    });
    payload.resources.customBackdropStyles.forEach(item => {
      if (!item || typeof item.id !== 'string' || !/^bcs-[a-z0-9-]{8,80}$/i.test(item.id) ||
          typeof item.css !== 'string' || item.css.length > 5000 || /@import|url\\s*\\(|expression\\s*\\(|javascript\\s*:/i.test(item.css + String(item.before || '') + String(item.after || ''))) {
        throw new Error('备份自定义底衬格式无效或包含外部资源引用。');
      }
    });
    const seen = new Map();
    assetRecords.forEach(asset => {
      validateRestoredAsset(asset);
      if (seen.has(asset.id) && (seen.get(asset.id).type !== asset.type || seen.get(asset.id).data !== asset.data)) {
        throw new Error('备份内部存在冲突的素材 ID：' + asset.id);
      }
      seen.set(asset.id, asset);
    });

    const hasBrand = !!payload.resources.brandSnapshot;
    const warning = hasBrand
      ? '恢复将创建一个新项目，不覆盖现有项目；同时会把当前全局品牌包、品牌模板和自定义字体列表替换为备份版本。'
      : '恢复将创建一个新项目，不覆盖现有项目。';
    if (!confirm(warning + '\n确定继续吗？')) return { cancelled: true };

    await preflight(payload, Array.from(seen.values()));
    const newProjectId = 'proj-restore-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    const projectData = clone(payload.project.data);
    const addedAssets = [];
    const addedBackdrops = [];
    const addedStyles = [];
    const addedEffects = [];
    let projectAdded = false;
    const oldBrandRaw = localStorage.getItem('douyin_brand_kit_v2');
    const oldBrandLegacy = localStorage.getItem('douyin_brand_kit_v1');
    const oldTemplatesRaw = localStorage.getItem('douyin_brand_templates_v1');
    const oldFontsRaw = localStorage.getItem('douyin_cover_custom_fonts');
    const oldBrandData = w.BrandManager && w.BrandManager.data ? clone(w.BrandManager.data) : null;
    const oldBrandTemplates = w.BrandManager && Array.isArray(w.BrandManager.templates) ? clone(w.BrandManager.templates) : null;
    const newBackgroundAssets = [];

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
          await w.EffectsDB.putEffect(effectToStore);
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
        newBackgroundAssets.push({ oldId: item.customImageId, newId: id, dataUrl: item.dataUrl });
        replaceBackgroundImageReferences(projectData, item.customImageId, id, item.dataUrl);
      }

      const now = Date.now();
      await ProjectDB.put({
        id: newProjectId,
        name: (payload.project.name || '恢复项目') + '（恢复）',
        thumbnail: '',
        createdAt: now,
        updatedAt: now,
        data: projectData
      });
      projectAdded = true;

      if (hasBrand) {
        localStorage.setItem('douyin_brand_kit_v2', JSON.stringify(payload.resources.brandSnapshot));
        localStorage.removeItem('douyin_brand_kit_v1');
        if (Array.isArray(payload.resources.brandTemplates)) {
          localStorage.setItem('douyin_brand_templates_v1', JSON.stringify(payload.resources.brandTemplates));
        }
        if (Array.isArray(payload.resources.customFonts)) {
          localStorage.setItem('douyin_cover_custom_fonts', JSON.stringify(payload.resources.customFonts));
        }
        if (w.BrandManager) {
          w.BrandManager.data = clone(payload.resources.brandSnapshot);
          if (Array.isArray(payload.resources.brandTemplates)) w.BrandManager.templates = clone(payload.resources.brandTemplates);
          w.BrandManager.render();
          w.BrandManager.injectBrandColorsToControls();
          w.BrandManager.injectBrandFontsToSelect();
        }
      }
      if (w.CustomBackdropWorkshop && typeof w.CustomBackdropWorkshop.load === 'function') {
        await w.CustomBackdropWorkshop.load();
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
      try {
        if (oldBrandRaw == null) localStorage.removeItem('douyin_brand_kit_v2');
        else localStorage.setItem('douyin_brand_kit_v2', oldBrandRaw);
        if (oldBrandLegacy == null) localStorage.removeItem('douyin_brand_kit_v1');
        else localStorage.setItem('douyin_brand_kit_v1', oldBrandLegacy);
        if (oldTemplatesRaw == null) localStorage.removeItem('douyin_brand_templates_v1');
        else localStorage.setItem('douyin_brand_templates_v1', oldTemplatesRaw);
        if (oldFontsRaw == null) localStorage.removeItem('douyin_cover_custom_fonts');
        else localStorage.setItem('douyin_cover_custom_fonts', oldFontsRaw);
        if (w.BrandManager && oldBrandData) {
          w.BrandManager.data = oldBrandData;
          if (oldBrandTemplates) w.BrandManager.templates = oldBrandTemplates;
          w.BrandManager.render();
          w.BrandManager.injectBrandColorsToControls();
          w.BrandManager.injectBrandFontsToSelect();
        }
      } catch (rollbackBrandError) {}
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
