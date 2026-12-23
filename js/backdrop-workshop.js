/* ============================================================
   Backdrop Workshop — 安全的自定义 CSS 底衬工坊
   只接受受限 CSS 声明，不执行脚本、不接受任意选择器/外链。
   ============================================================ */
(function (w) {
    'use strict';
    const FORMAT = 'douyin-custom-backdrop';
    const VERSION = 1;
    const STYLE_TAG_ID = 'custom-backdrop-style-rules';
    const MAIN_PROPS = new Set([
        'background','background-color','background-image','background-size',
        'background-position','background-repeat','border','border-color',
        'border-width','border-style','border-radius','box-shadow','clip-path',
        'filter','outline','outline-color','outline-width','outline-style',
        'mix-blend-mode',
        'background-position-x','background-position-y','background-repeat-x','background-repeat-y','background-attachment','background-origin','background-clip',
        'border-top-color','border-top-width','border-top-style','border-right-color','border-right-width','border-right-style','border-bottom-color','border-bottom-width','border-bottom-style','border-left-color','border-left-width','border-left-style','outline-offset'
    ]);
    const PSEUDO_PROPS = new Set([
        'content','background','background-color','background-image',
        'background-size','background-position','background-repeat',
        'inset','top','right','bottom','left','width','height','border',
        'border-color','border-width','border-style','border-radius',
        'box-shadow','clip-path','opacity','transform','transform-origin',
        'background-position-x','background-position-y','background-repeat-x','background-repeat-y','background-attachment','background-origin','background-clip'
    ]);
    let records = [];
    let draft = null;
    let modal = null;

    function cleanName(value) {
        const name = String(value || '').trim().replace(/[<>]/g, '').slice(0, 40);
        if (!name) throw new Error('请填写底衬名称');
        return name;
    }
    // 严格色彩模式下对 CSS 底衬做前置品牌合规提示：与 AI 选型共用宽松判据，
    // 只提示、不阻断、不改写用户素材。
    function brandComplianceHint(item) {
        const semantic = w.BackdropSemantic;
        const bm = w.BrandManager;
        if (!item || !semantic || typeof semantic.evaluateBackdropBrand !== 'function' || !bm) return null;
        let strict = false;
        let palette = [];
        try {
            strict = !!(bm.isStrictColors && bm.isStrictColors());
            const active = (bm.getActiveColors && bm.getActiveColors()) || [];
            const all = (bm.getAllColors && bm.getAllColors()) || [];
            palette = (active.length ? active : all)
                .map(c => String(c || '').toUpperCase())
                .filter(c => /^#[0-9A-F]{6}$/.test(c));
        } catch (e) { return null; }
        if (!strict || !palette.length) return null;
        const cssText = [item.css, item.before, item.after].filter(Boolean).join('\n');
        const result = semantic.evaluateBackdropBrand({ kind: 'css', cssText: cssText }, {
            brandMode: 'strict', brandPalette: palette
        });
        return {
            ok: result.ok,
            offenders: result.ok ? [] : [result.code || 'BRAND_HUE_CONFLICT'],
            text: result.ok
                ? '严格色彩合规：与品牌色无明显色相冲突'
                : '严格色彩偏离：' + (result.reason || '底衬主色与品牌色板色相冲突') +
                  '（可导入保存，但严格色彩模式下不会被 AI 选中；素材不会被改写）'
        };
    }
    function splitDeclarations(raw) {
        const parts = [];
        let start = 0, depth = 0, quote = '';
        for (let i = 0; i < raw.length; i++) {
            const ch = raw[i];
            if (quote) { if (ch === quote) quote = ''; continue; }
            if (ch === '"' || ch === "'") { quote = ch; continue; }
            if (ch === '(') depth++;
            else if (ch === ')') { depth--; if (depth < 0) throw new Error('CSS 括号不匹配'); }
            else if (ch === ';' && depth === 0) { parts.push(raw.slice(start, i)); start = i + 1; }
        }
        if (quote) throw new Error('CSS 引号未闭合');
        if (depth !== 0) throw new Error('CSS 括号不匹配');
        parts.push(raw.slice(start));
        return parts;
    }
    function declarationColon(part) {
        let depth = 0, quote = '';
        for (let i = 0; i < part.length; i++) {
            const ch = part[i];
            if (quote) { if (ch === quote) quote = ''; continue; }
            if (ch === '"' || ch === "'") quote = ch;
            else if (ch === '(') depth++;
            else if (ch === ')') depth--;
            else if (ch === ':' && depth === 0) return i;
        }
        return -1;
    }
    function normalizeDeclarations(raw, pseudo) {
        if (typeof raw !== 'string' || raw.length > 5000) throw new Error('CSS 声明必须是 5000 字符以内的文本');
        if (!raw.trim()) throw new Error(pseudo ? '伪元素样式不能为空' : '主样式不能为空');
        if (/[{}<>]/.test(raw) || raw.includes('\\') || /\/\*|\*\//.test(raw) ||
            /@import|url\s*\(|image-set\s*\(|-webkit-image-set\s*\(|expression\s*\(|javascript\s*:|behavior\s*:|var\s*\(|env\s*\(|element\s*\(|paint\s*\(/i.test(raw)) {
            throw new Error('检测到不允许的 CSS 语法、脚本或外部资源引用；只允许纯 CSS 声明和渐变等内联效果');
        }
        const allowed = pseudo ? PSEUDO_PROPS : MAIN_PROPS;
        const out = [], seen = new Set();
        for (const part of splitDeclarations(raw)) {
            if (!part.trim()) continue;
            const colon = declarationColon(part);
            if (colon <= 0) throw new Error('CSS 声明格式错误：每项必须是 属性:值');
            const prop = part.slice(0, colon).trim().toLowerCase();
            const value = part.slice(colon + 1).trim();
            if (!/^(?:--)?[a-z][a-z0-9-]*$/.test(prop)) throw new Error('CSS 属性名称无效：' + prop);
            if (!allowed.has(prop)) throw new Error('不允许的 CSS 属性：' + prop + '。请只使用工坊提示词列出的属性');
            if (seen.has(prop)) throw new Error('CSS 属性重复：' + prop + '。每个属性只写一次');
            if (!value) throw new Error('CSS 属性值不能为空：' + prop);
            if (prop === 'content' && !/^(?:"[^"<>\\\\{}]*"|'[^'<>\\\\{}]*'|none|normal)$/i.test(value)) {
                throw new Error('伪元素 content 只允许普通短文本、none 或 normal');
            }
            if (!CSS.supports(prop, value)) throw new Error('CSS 属性值无效或当前浏览器不支持：' + prop + ':' + value);
            seen.add(prop);
            out.push(prop + ':' + value);
        }
        if (!out.length) throw new Error(pseudo ? '伪元素样式不能为空' : '主样式不能为空');
        return out.join(';');
    }
    function normalizeItem(item) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('底衬项目格式无效：每款必须是 JSON 对象');
        const allowed = new Set(['name', 'css', 'before', 'after', 'semanticProfile']);
        Object.keys(item).forEach(key => { if (!allowed.has(key)) throw new Error('底衬项目出现不支持的字段：' + key); });
        const name = cleanName(item.name);
        const css = normalizeDeclarations(item.css, false);
        if (item.before != null && typeof item.before !== 'string') throw new Error('before 必须是 CSS 字符串；没有伪元素时请省略该字段');
        if (item.after != null && typeof item.after !== 'string') throw new Error('after 必须是 CSS 字符串；没有伪元素时请省略该字段');
        const before = item.before ? normalizeDeclarations(item.before, true) : '';
        const after = item.after ? normalizeDeclarations(item.after, true) : '';
        let semanticProfile = null;
        if (item.semanticProfile != null) {
            if (!w.BackdropSemantic || typeof w.BackdropSemantic.normalizeStoredProfile !== 'function') {
                throw new Error('底衬语义规范尚未就绪，无法导入 semanticProfile');
            }
            semanticProfile = w.BackdropSemantic.normalizeStoredProfile(item.semanticProfile);
            if (!semanticProfile) throw new Error('semanticProfile 无效：必须提供 draft/active 状态及有效语义/兼容字段');
        }
        const now = Date.now();
        return {
            id: 'bcs-' + now.toString(36) + '-' + Math.random().toString(36).slice(2, 9),
            format: FORMAT, version: VERSION, name, css, before, after,
            createdAt: now, updatedAt: now,
            ...(semanticProfile ? { semanticProfile: semanticProfile } : {})
        };
    }
    function splitJsonRoots(raw) {
        const fence = String.fromCharCode(96, 96, 96);
        const source = String(raw || '').replace(/^\uFEFF/, '')
            .replace(new RegExp('^\\s*' + fence + '(?:json)?\\s*$','gim'), '')
            .trim();
        if (!source) throw new Error('请粘贴底衬 JSON');
        const roots = [];
        let start = -1, depth = 0, inString = false, escaped = false;
        for (let i = 0; i < source.length; i++) {
            const ch = source[i];
            if (start < 0) {
                if (/\s|,/.test(ch)) continue;
                if (ch !== '{') throw new Error('JSON 根内容必须是对象；每款对象都必须包含 format 和 version:1');
                start = i; depth = 1; inString = false; escaped = false;
                continue;
            }
            if (inString) {
                if (escaped) escaped = false;
                else if (ch === '\\') escaped = true;
                else if (ch === '"') inString = false;
                continue;
            }
            if (ch === '"') inString = true;
            else if (ch === '{') depth++;
            else if (ch === '}') {
                depth--;
                if (depth === 0) {
                    roots.push(source.slice(start, i + 1));
                    start = -1;
                }
                if (depth < 0) throw new Error('JSON 对象括号不匹配');
            }
        }
        if (start >= 0 || inString || depth !== 0) throw new Error('JSON 对象不完整：请检查末尾括号或字符串引号');
        if (!roots.length) throw new Error('没有找到有效 JSON 对象');
        return roots.map((root, index) => {
            try { return { data: JSON.parse(root), error: null }; }
            catch (error) { return { data: null, error: '第 ' + (index + 1) + ' 个 JSON 对象解析失败：' + error.message }; }
        });
    }
    function payloadItems(data, rootIndex) {
        if (!data || typeof data !== 'object' || Array.isArray(data) || data.format !== FORMAT || data.version !== VERSION) {
            throw new Error('第 ' + rootIndex + ' 个 JSON 对象顶层必须包含 format:"' + FORMAT + '" 和 version:1');
        }
        const allowedRoot = new Set(['format', 'version', 'name', 'css', 'before', 'after', 'backdrops', 'semanticProfile']);
        Object.keys(data).forEach(key => { if (!allowedRoot.has(key)) throw new Error('第 ' + rootIndex + ' 个 JSON 对象顶层出现不支持的字段：' + key); });
        if (Object.prototype.hasOwnProperty.call(data, 'backdrops')) {
            if (Object.keys(data).some(key => !['format', 'version', 'backdrops'].includes(key))) {
                throw new Error('第 ' + rootIndex + ' 个 JSON 对象使用批量格式时，顶层只允许 format、version、backdrops');
            }
            if (!Array.isArray(data.backdrops) || !data.backdrops.length) throw new Error('第 ' + rootIndex + ' 个 JSON 对象的 backdrops 必须是非空数组');
            return data.backdrops;
        }
        return [{ name: data.name, css: data.css, before: data.before, after: data.after, semanticProfile: data.semanticProfile }];
    }
    function parsePayload(raw) {
        const roots = splitJsonRoots(raw);
        const items = [];
        roots.forEach((root, index) => {
            if (root.error) throw new Error(root.error);
            items.push(...payloadItems(root.data, index + 1));
        });
        if (!items.length || items.length > 100) throw new Error('每批最多导入 100 款底衬');
        return items.map(normalizeItem);
    }
    function parsePayloadPartial(raw) {
        const roots = splitJsonRoots(raw);
        const valid = [], invalid = [];
        let total = 0;
        roots.forEach((root, rootIndex) => {
            if (root.error) {
                total++;
                invalid.push({ index: total, name: 'JSON 对象', error: root.error });
                return;
            }
            let list;
            try { list = payloadItems(root.data, rootIndex + 1); }
            catch (error) {
                total++;
                invalid.push({ index: total, name: root.data && root.data.name ? String(root.data.name).slice(0, 40) : 'JSON 对象', error: error.message });
                return;
            }
            const offset = total;
            total += list.length;
            list.forEach((item, itemIndex) => {
                const index = offset + itemIndex + 1;
                try { valid.push({ index, item: normalizeItem(item) }); }
                catch (error) {
                    invalid.push({ index, name: item && item.name ? String(item.name).slice(0, 40) : '未命名底衬', error: error.message });
                }
            });
        });
        if (!total || total > 100) throw new Error('每批最多校验 100 款底衬');
        return { valid, invalid, total };
    }
    function ruleFor(item, selector) {
        let css = selector + '{' + item.css + '}';
        if (item.before) css += selector + '::before{position:absolute;pointer-events:none;content:"";' + item.before + '}';
        if (item.after) css += selector + '::after{position:absolute;pointer-events:none;content:"";' + item.after + '}';
        return css;
    }
    function ensureStyleTag() {
        let tag = document.getElementById(STYLE_TAG_ID);
        if (!tag) {
            tag = document.createElement('style');
            tag.id = STYLE_TAG_ID;
            document.head.appendChild(tag);
        }
        tag.textContent = records.map(item => ruleFor(item,
            '.layer-backdrop[data-custom-backdrop-style="' + item.id + '"]')).join('\n');
    }
    function sanitizeStoredRecord(item) {
        if (!item || item.portableImportId || typeof item.id !== 'string' || !/^bcs-[a-z0-9-]{8,80}$/i.test(item.id)) return null;
        try {
            const normalized = {
                id: item.id, format: FORMAT, version: VERSION,
                name: cleanName(item.name),
                css: normalizeDeclarations(item.css, false),
                before: item.before ? normalizeDeclarations(item.before, true) : '',
                after: item.after ? normalizeDeclarations(item.after, true) : '',
                createdAt: Number(item.createdAt) || Date.now(),
                updatedAt: Number(item.updatedAt) || Number(item.createdAt) || Date.now(),
                version: VERSION,
                revision: Math.max(1, Number(item.revision) || 1)
            };
            if (item.semanticProfile) {
                if (w.BackdropSemantic && typeof w.BackdropSemantic.normalizeStoredProfile === 'function') {
                    const profile = w.BackdropSemantic.normalizeStoredProfile(item.semanticProfile);
                    if (profile) normalized.semanticProfile = profile;
                    else {
                        normalized.semanticProfileInvalid = true;
                        normalized.semanticProfileRaw = JSON.parse(JSON.stringify(item.semanticProfile));
                    }
                } else {
                    normalized.semanticProfileInvalid = true;
                    normalized.semanticProfileRaw = JSON.parse(JSON.stringify(item.semanticProfile));
                }
            }
            if (item.backupArchived === true) normalized.backupArchived = true;
            if (item.deletedAt) normalized.deletedAt = Number(item.deletedAt) || Date.now();
            return normalized;
        } catch (e) {
            console.warn('[BackdropWorkshop] 已隔离无效的本地底衬记录', item && item.id, e.message);
            return null;
        }
    }
    async function load() {
        const stored = await CustomBackdropStyleDB.getAll();
        records = stored.map(sanitizeStoredRecord).filter(Boolean);
        records.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        ensureStyleTag();
        return records;
    }
    async function isUsed(id) {
        const hasRef = pages => (pages || []).some(page => (page.layers || []).some(layer =>
            layer && layer.backdrop && layer.backdrop.type === 'custom-css' &&
            layer.backdrop.customStyleId === id));
        if (w.state && hasRef(w.state.pages)) return true;
        try {
            if (typeof ProjectDB !== 'undefined' && typeof ProjectDB.getAll === 'function') {
                const projects = await ProjectDB.getAll();
                if (projects.some(project => hasRef(project && project.data && project.data.pages))) return true;
            }
        } catch (e) {
            console.warn('[BackdropWorkshop] 检查项目引用失败，拒绝删除以保护数据', e);
            return true;
        }
        return false;
    }
    async function save(item) {
        const existing = records.find(x => x.id === item.id);
        if (existing) throw new Error('ID 冲突，未覆盖已有底衬');
        const sameName = records.filter(x => x.name.trim().toLocaleLowerCase() === item.name.trim().toLocaleLowerCase());
        item.version = VERSION;
        item.revision = sameName.reduce((max, record) => Math.max(max, Number(record.revision) || 1), 0) + 1;
        // 每次导入都创建新 ID 和新版本；旧记录不更新，历史作品继续引用原版本。
        await CustomBackdropStyleDB.put(item);
        const persisted = await CustomBackdropStyleDB.getAll();
        if (!Array.isArray(persisted) || !persisted.some(record => record && record.id === item.id)) {
            throw new Error('写入后未能从本地数据库读回该底衬，结果未确认；请先刷新工坊核对列表');
        }
        records.push(item);
        ensureStyleTag();
        renderCards();
    }
    async function updateSemanticProfile(id, profile) {
        await load();
        const item = records.find(x => x.id === id && !x.deletedAt && !x.backupArchived);
        if (!item) throw new Error('底衬不存在或不可用于语义注册');
        if (!CustomBackdropStyleDB || typeof CustomBackdropStyleDB.updateSemanticProfile !== 'function') {
            throw new Error('底衬语义档案持久化接口尚未就绪');
        }
        const saved = await CustomBackdropStyleDB.updateSemanticProfile(id, profile);
        item.semanticProfile = saved;
        delete item.semanticProfileInvalid;
        delete item.semanticProfileRaw;
        item.updatedAt = Date.now();
        return saved;
    }
    async function clearSemanticProfile(id) {
        await load();
        const item = records.find(x => x.id === id && !x.deletedAt && !x.backupArchived);
        if (!item) throw new Error('底衬不存在或不可用于语义档案回滚');
        if (!CustomBackdropStyleDB || typeof CustomBackdropStyleDB.clearSemanticProfile !== 'function') {
            throw new Error('底衬语义档案回滚接口尚未就绪');
        }
        await CustomBackdropStyleDB.clearSemanticProfile(id);
        delete item.semanticProfile;
        delete item.semanticProfileInvalid;
        delete item.semanticProfileRaw;
        item.updatedAt = Date.now();
        return true;
    }
    async function restoreSemanticProfile(id, profile) {
        await load();
        const item = records.find(x => x.id === id && !x.deletedAt && !x.backupArchived);
        if (!item) throw new Error('底衬不存在或不可用于语义档案恢复');
        if (!CustomBackdropStyleDB || typeof CustomBackdropStyleDB.restoreSemanticProfile !== 'function') {
            throw new Error('底衬语义档案恢复接口尚未就绪');
        }
        await CustomBackdropStyleDB.restoreSemanticProfile(id, profile);
        delete item.semanticProfileInvalid;
        delete item.semanticProfileRaw;
        if (profile && typeof profile === 'object') item.semanticProfile = JSON.parse(JSON.stringify(profile));
        else delete item.semanticProfile;
        item.updatedAt = Date.now();
        return true;
    }
    // 永久删除后同步工坊内存记录与样式标签（由统一永久删除编排调用）。
    function purgeLocal(id) {
        records = records.filter(x => x.id !== id);
        ensureStyleTag();
        renderCards();
    }
    async function remove(id) {
        const item = records.find(x => x.id === id && !x.deletedAt && !x.backupArchived);
        if (!item) return;
        // 永久删除统一走 BackdropLibrary.purgeBackdrop 编排：清理当前与全部历史项目引用、
        // 物理抹除记录与样式规则；恢复保护态与一次确认均在编排内完成。
        if (!w.BackdropLibrary || typeof w.BackdropLibrary.purgeBackdrop !== 'function') {
            throw new Error('底衬永久删除接口尚未就绪，未删除任何数据。');
        }
        const result = await w.BackdropLibrary.purgeBackdrop('css:' + id);
        if (result && result.ok) {
            purgeLocal(id);
        } else if (result && result.reason) {
            throw new Error(result.reason);
        }
    }
    async function apply(id) {
        const layer = w.state && state.getSelectedLayer ? state.getSelectedLayer() : null;
        if (!layer || layer.type !== 'text') {
            alert('请先选中一个文字图层');
            return;
        }
        if (!records.some(x => x.id === id && !x.backupArchived && !x.deletedAt)) return;
        try {
            if (!w.BackdropLibrary || typeof BackdropLibrary.applyBackdropToLayer !== 'function') {
                throw new Error('统一底衬接口尚未就绪');
            }
            const applied = await BackdropLibrary.applyBackdropToAttachedLayer(layer, 'css:' + id);
            if (!applied) {
                alert('应用期间原图层已移除或底衬已变化，本次操作未写入项目。');
                return;
            }
            state.saveState();
            renderCanvas();
            if (typeof syncBackdropPanelToLayer === 'function') syncBackdropPanelToLayer(layer);
            if (w.ProjectManager && typeof ProjectManager.markDirty === 'function') ProjectManager.markDirty();
        } catch (error) {
            alert('应用底衬失败：' + error.message);
        }
    }
    function renderCards() {
        // 统一底衬面板由 backdrop-panel.js 渲染全部三类（图片/蒙版/CSS）到同一网格；
        // 工坊不再往该网格追加独立 CSS 卡片，避免重复入口与重复素材网格。
        if (w.__UNIFIED_BACKDROP_GRID__) return;
        const grid = document.getElementById('backdrop-grid');
        if (!grid || currentBackdropCategory !== 'custom') return;
        grid.querySelectorAll('.custom-css-backdrop-card').forEach(el => el.remove());
        const latestByName = new Map();
        records.forEach(item => {
            if (item.backupArchived || item.deletedAt) return;
            const key = item.name.trim().toLocaleLowerCase();
            const previous = latestByName.get(key);
            if (!previous || (Number(item.revision) || 1) > (Number(previous.revision) || 1) ||
                ((Number(item.revision) || 1) === (Number(previous.revision) || 1) &&
                 (Number(item.createdAt) || 0) > (Number(previous.createdAt) || 0))) latestByName.set(key, item);
        });
        Array.from(latestByName.values()).forEach(item => {
            const card = document.createElement('div');
            card.className = 'backdrop-card custom-css-backdrop-card';
            card.dataset.backdropType = 'custom-css';
            card.dataset.customStyleId = item.id;
            const preview = document.createElement('div');
            preview.className = 'bd-preview';
            preview.style.cssText = 'position:relative;overflow:hidden;';
            const previewInner = document.createElement('div');
            previewInner.className = 'workshop-card-preview';
            previewInner.style.cssText = 'position:absolute;inset:8px;';
            previewInner.style.cssText += item.css;
            previewInner.style.borderRadius = '4px';
            if (item.before) {
                const s = document.createElement('style');
                s.textContent = '.workshop-card-preview[data-preview-id="' + item.id + '"]::before{position:absolute;pointer-events:none;content:"";' + item.before + '}';
                previewInner.dataset.previewId = item.id;
                preview.appendChild(s);
            }
            if (item.after) {
                const s = document.createElement('style');
                s.textContent = '.workshop-card-preview[data-preview-id="' + item.id + '"]::after{position:absolute;pointer-events:none;content:"";' + item.after + '}';
                previewInner.dataset.previewId = item.id;
                preview.appendChild(s);
            }
            preview.appendChild(previewInner);
            const name = document.createElement('div');
            name.className = 'bd-name';
            name.textContent = item.name;
            const del = document.createElement('div');
            del.className = 'bd-del';
            del.textContent = '×';
            del.title = '删除自定义底衬';
            del.addEventListener('click', e => { e.stopPropagation(); remove(item.id).catch(err => alert(err.message)); });
            const semanticButton = document.createElement('button');
            semanticButton.type = 'button';
            semanticButton.className = 'bd-semantic';
            semanticButton.textContent = item.semanticProfile
                ? (item.semanticProfile.status === 'active' ? '编辑语义' : '完善语义')
                : '添加语义';
            semanticButton.title = '编辑本地语义档案；审核通过后将 status 改为 active';
            semanticButton.addEventListener('click', async e => {
                e.stopPropagation();
                const template = {
                    status: 'draft', profileVersion: 1,
                    purposes: ['support_theme'], semanticTags: [], contentTypes: [], audiences: [],
                    visualTone: ['minimal'], decorationDensity: 'low',
                    readability: { minFontSize: 16, maxTextLength: 40, allowsMultiLine: true, minContrast: 4.5, backgroundModes: [] },
                    compatibility: { roles: ['headline', 'subheadline', 'body', 'quote', 'keyword'], blockedRoles: ['source'], allowedEffectFamilies: [], blockedEffectFamilies: [], renderers: ['editor', 'preview', 'chromium'], brandModes: ['balanced', 'strict'] },
                    geometry: { minWidth: 24, maxWidth: 340, minHeight: 24, maxHeight: 640, maxAreaRatio: 1, allowsRotation: false },
                    renderCost: 1
                };
                const initial = item.semanticProfile || template;
                const raw = window.prompt('编辑底衬语义档案 JSON。先保持 status=draft；完成视觉预览与兼容检查后，再将 status 改为 active。', JSON.stringify(initial, null, 2));
                if (raw == null) return;
                try {
                    const profile = JSON.parse(raw);
                    await updateSemanticProfile(item.id, profile);
                    const compliance = profile.status === 'active' ? brandComplianceHint(item) : null;
                    statusText(
                        (profile.status === 'active' ? '语义档案已启用，可参与 AI 本地匹配。' : '语义草稿已保存，尚未参与 AI 匹配。') +
                        (compliance ? (compliance.ok ? ' ' + compliance.text : ' ' + compliance.text) : ''),
                        !!(compliance && !compliance.ok));
                    renderCards();
                } catch (error) {
                    alert('语义档案保存失败：' + (error && error.message ? error.message : error));
                }
            });
            card.append(preview, name, semanticButton, del);
            const layer = state.getSelectedLayer && state.getSelectedLayer();
            if (layer && layer.backdrop && layer.backdrop.type === 'custom-css' && layer.backdrop.customStyleId === item.id) card.classList.add('active');
            card.addEventListener('click', () => { apply(item.id); });
            grid.appendChild(card);
        });
    }
    function makeSample() {
        return {
            format: FORMAT, version: VERSION, name: '自然撕边牛皮纸',
            css: 'background:linear-gradient(180deg,#e8d0a5,#d8b98a);box-shadow:0 3px 8px rgba(0,0,0,.16);clip-path:polygon(0 5%,5% 0,12% 4%,20% 1%,30% 5%,40% 0,52% 4%,64% 1%,75% 5%,88% 0,100% 4%,98% 95%,90% 100%,78% 96%,65% 100%,52% 96%,40% 100%,28% 96%,15% 100%,0 95%)',
            before: 'inset:0;background:repeating-linear-gradient(0deg,transparent 0,rgba(255,255,255,.14) 1px,transparent 3px,transparent 5px)',
            semanticProfile: {
                status: 'draft', profileVersion: 1,
                purposes: ['frame_quote', 'support_theme', 'highlight_concept'],
                semanticTags: ['paper', 'handmade', 'editorial', 'education'],
                contentTypes: ['knowledge', 'story', 'opinion'],
                audiences: ['general', 'educator', 'parent'],
                visualTone: ['warm', 'handmade', 'editorial'],
                decorationDensity: 'medium',
                readability: { minFontSize: 18, maxTextLength: 28, allowsMultiLine: true, minContrast: 4.5, backgroundModes: ['solid', 'gradient'] },
                compatibility: { roles: ['headline', 'subheadline', 'body', 'quote', 'keyword'], blockedRoles: ['source'], allowedEffectFamilies: [], blockedEffectFamilies: [], renderers: ['editor', 'preview', 'chromium'], brandModes: ['balanced', 'strict'] },
                geometry: { minWidth: 24, maxWidth: 340, minHeight: 24, maxHeight: 640, maxAreaRatio: 1, allowsRotation: false },
                renderCost: 1
            }
        };
    }
    function makeAiPrompt() {
        return [
            '你是 DouYinCover 底衬工坊的 CSS 底衬设计器。根据我给出的视觉要求设计一款可导入底衬。',
            '【输出】每款输出一个完整合法 JSON 对象；可连续输出多个对象，也可用一个 backdrops 数组批量包装；禁止解释文字、注释、尾随逗号和额外字段。',
            '【单款结构】{"format":"douyin-custom-backdrop","version":1,"name":"中文名称","css":"属性:值;属性:值","before":"可省略","after":"可省略","semanticProfile":{...}}',
            '【字段】name 必填；css 必填且非空；before/after 可省略，存在时必须是 CSS 声明字符串；semanticProfile 必填，用于本地语义注册表，禁止输出 id、createdAt、updatedAt、selector、html、svg、script。',
            '【semanticProfile】status 固定 draft，profileVersion=1；用户完成视觉预览后再显式启用；purposes/semanticTags/contentTypes/audiences/visualTone 描述适用语义；decorationDensity=low/medium/high；readability 包含 minFontSize/maxTextLength/allowsMultiLine/minContrast/backgroundModes；compatibility 包含 roles/blockedRoles/allowedEffectFamilies/blockedEffectFamilies/renderers/brandModes；geometry 包含 minWidth/maxWidth/minHeight/maxHeight/maxAreaRatio/allowsRotation；renderCost 为 0 到 100 的数字。只描述素材本身真实支持的场景，不要夸大。',
            '【css 主体允许属性】background、background-color、background-image、background-size、background-position、background-position-x、background-position-y、background-repeat、background-repeat-x、background-repeat-y、background-attachment、background-origin、background-clip、border、border-color、border-width、border-style、border-radius、border-top-color、border-top-width、border-top-style、border-right-color、border-right-width、border-right-style、border-bottom-color、border-bottom-width、border-bottom-style、border-left-color、border-left-width、border-left-style、box-shadow、clip-path、filter、outline、outline-color、outline-width、outline-style、outline-offset、mix-blend-mode。',
            '【before/after 允许属性】content、background、background-color、background-image、background-size、background-position、background-position-x、background-position-y、background-repeat、background-repeat-x、background-repeat-y、background-attachment、background-origin、background-clip、inset、top、right、bottom、left、width、height、border、border-color、border-width、border-style、border-radius、box-shadow、clip-path、opacity、transform、transform-origin。',
            '【允许值】颜色 HEX/RGB/RGBA/HSL；linear-gradient、radial-gradient、repeating-linear-gradient、repeating-radial-gradient；box-shadow；border-radius；clip-path polygon/circle/ellipse/inset；filter blur/brightness/contrast/saturate/grayscale/sepia/hue-rotate/drop-shadow；transform rotate/scale/translate/skew；mix-blend-mode 标准关键字。',
            '【禁止】未列出的属性；选择器、大括号、@规则、@import；url()、image-set()、-webkit-image-set()；var()、env()、expression()、javascript:、behavior:；外部图片/字体/网络地址；CSS 自定义属性；HTML、SVG、JavaScript、React 或完整样式表。',
            '【语法】只写纯 CSS 声明，不写选择器或花括号；每条声明用分号分隔，属性名小写；同一属性只写一次；函数括号和引号配对；不使用反斜杠转义。content 仅允许普通短文本、none 或 normal。',
            '【设计】底衬显示在文字后方，主体必须有可见背景或形状；before/after 只增加纹理或装饰；避免过度复杂的滤镜和裁切。',
            '【样例】',
            JSON.stringify(makeSample(), null, 2),
            '【我的视觉要求】在这里填写具体主题、颜色、形状、材质、风格和氛围。'
        ].join('\n');
    }
    function show() {        if (modal) modal.remove();
        const sample = JSON.stringify(makeSample(), null, 2);
        modal = document.createElement('div');
        modal.className = 'backdrop-workshop-modal';
        modal.innerHTML = '<div class="backdrop-workshop-dialog">' +
            '<div class="backdrop-workshop-head"><strong>底衬工坊</strong><button type="button" data-close>×</button></div>' +
            '<p class="backdrop-workshop-hint">复制样例给 AI，让它只按规定格式生成 CSS 声明。导入后先预览，满意再收藏。</p>' +
            '<div class="backdrop-workshop-actions"><button type="button" data-copy>一键复制样例模板</button><button type="button" data-prompt>复制 AI 提示词</button><button type="button" data-sample>载入样例</button><button type="button" data-fields>字段说明</button><button type="button" data-image-semantic>补充语义</button></div>' +
            '<div class="backdrop-workshop-fields" data-fields-panel hidden>' +
            '<p>批量导入 <code>douyin-custom-backdrop</code> JSON：顶层只允许 format/version、name、css、before/after、semanticProfile；批量用 <code>{"format":"douyin-custom-backdrop","version":1,"backdrops":[...]}</code>。</p>' +
            '<p><code>status</code> 可写 <code>active</code>（导入即启用并参与 AI 匹配）或 <code>draft</code>（草稿不参与）。标签类字段只能用小写英文 slug；purposes / visualTone 用规定枚举；compatibility 的 roles / renderers / brandModes 至少各 1 项。点击“一键复制样例模板”可直接复制一份完整样例。</p>' +
            '</div>' +
            '<div class="backdrop-workshop-image-semantic" data-image-semantic-panel hidden></div>' +
            '<textarea class="backdrop-workshop-code" spellcheck="false" aria-label="底衬 JSON 代码" placeholder="粘贴单款、backdrops 批量 JSON，或连续多个独立 JSON 对象…"></textarea>' +
            '<label class="backdrop-workshop-file-label">或一次选择多个 JSON 文件 <input type="file" data-files accept=".json,application/json" multiple></label>' +
            '<div class="backdrop-workshop-batch-list" data-batch-list></div>' +
            '<div class="backdrop-workshop-preview-wrap"><div class="backdrop-workshop-preview-label">当前选中款隔离预览</div><div class="backdrop-workshop-preview" data-preview><div class="backdrop-workshop-preview-shape"></div></div></div>' +
            '<div class="backdrop-workshop-status" role="status">支持批量粘贴或多文件选择；逐款校验，合格项可勾选导入。单批最多 100 款。</div>' +
            '<div class="backdrop-workshop-footer"><button type="button" data-parse>校验并预览</button><button type="button" data-save disabled>批量导入已选底衬</button><button type="button" data-discard>清空草稿</button></div>' +
            '</div>';
        document.body.appendChild(modal);
        const code = modal.querySelector('.backdrop-workshop-code');
        const preview = modal.querySelector('[data-preview]');
        const shape = modal.querySelector('.backdrop-workshop-preview-shape');
        const status = modal.querySelector('.backdrop-workshop-status');
        const saveBtn = modal.querySelector('[data-save]');
        const imageSemanticButton = modal.querySelector('[data-image-semantic]');
        const imageSemanticPanel = modal.querySelector('[data-image-semantic-panel]');
        imageSemanticPanel.style.cssText = 'max-height:220px;overflow:auto;margin:8px 0;padding:8px;border:1px solid #30363d;border-radius:6px;background:#0d1117;';
        imageSemanticButton.addEventListener('click', async () => {
            imageSemanticPanel.hidden = !imageSemanticPanel.hidden;
            if (imageSemanticPanel.hidden) return;
            imageSemanticPanel.replaceChildren();
            const heading = document.createElement('strong');
            heading.textContent = '全部自定义底衬语义档案';
            imageSemanticPanel.appendChild(heading);
            try {
                if (!w.BackdropLibrary || typeof w.BackdropLibrary.getAllBackdropsMaster !== 'function') throw new Error('统一底衬目录尚未就绪');
                const catalogue = await w.BackdropLibrary.getAllBackdropsMaster();
                const coverage = await w.BackdropLibrary.getSemanticCoverage(catalogue);
                const coverageLine = document.createElement('p');
                coverageLine.textContent = '当前自定义底衬目录：' + coverage.total + ' 款（图片 ' + coverage.byKind.image + '、形状/蒙版 ' + coverage.byKind.mask + '、CSS ' + coverage.byKind.css + '）；已确认启用 ' + coverage.active + ' 款；未登记旧素材 ' + coverage.unclassified + ' 款（AI 可按需进行低置信度本地视觉推断）；草稿 ' + coverage.draft + ' 款、无效档案 ' + coverage.invalid + ' 款不参与匹配。';
                imageSemanticPanel.appendChild(coverageLine);
                if (typeof w.BackdropLibrary.getCatalogueDiagnostics === 'function') {
                    const diagnostics = await w.BackdropLibrary.getCatalogueDiagnostics(catalogue);
                    const image = diagnostics.image || {};
                    const css = diagnostics.css || {};
                    const indexed = diagnostics.catalogue || {};
                    const diagnosticLine = document.createElement('p');
                    diagnosticLine.textContent = '素材库核对：底层图片/蒙版存储 ' + (image.stored || 0) +
                        ' 条（可见 ' + (image.available || 0) + '、无效 ' + (image.invalid || 0) +
                        '、待完成导入 ' + (image.pendingImport || 0) + '、已归档 ' + (image.archived || 0) +
                        '、已删除 ' + (image.deleted || 0) + '）；CSS 存储 ' + (css.stored || 0) +
                        ' 条（可见 ' + (css.visible || 0) + '、可参与目录 ' + (css.available || 0) +
                        '、无效 ' + (css.invalid || 0) + '、待完成导入 ' + (css.pendingImport || 0) +
                        '、已归档 ' + (css.archived || 0) + '、已删除 ' + (css.deleted || 0) +
                        '）；统一 AI 目录实际收录 ' + (indexed.total || 0) + ' 款（图片 ' +
                        ((indexed.byKind && indexed.byKind.image) || 0) + '、蒙版 ' +
                        ((indexed.byKind && indexed.byKind.mask) || 0) + '、CSS ' +
                        ((indexed.byKind && indexed.byKind.css) || 0) + '）。';
                    imageSemanticPanel.appendChild(diagnosticLine);
                }
                const entries = catalogue.filter(entry => entry && ['image', 'mask', 'css'].includes(entry.kind));
                if (!entries.length) {
                    const empty = document.createElement('p'); empty.textContent = '当前没有可管理的图片或形状/蒙版底衬。'; imageSemanticPanel.appendChild(empty); return;
                }
                for (const entry of entries) {
                    const item = await w.BackdropLibrary.getBackdropById(entry.id);
                    if (!item) continue;
                    const row = document.createElement('div'); row.className = 'backdrop-workshop-batch-row';
                    const label = document.createElement('span');
                    const profile = item.semanticProfile;
                    const kindLabel = item.kind === 'css' ? 'CSS' : (item.kind === 'mask' ? '形状/蒙版' : '图片');
                    label.textContent = kindLabel + ' · ' + item.name + ' · ' + (profile ? (profile.status === 'active' ? '已启用' : '草稿') : '未登记');
                    const edit = document.createElement('button'); edit.type = 'button'; edit.textContent = profile ? '编辑语义' : '添加语义';
                    edit.addEventListener('click', async () => {
                        const template = {
                            status: 'draft', profileVersion: 1, purposes: ['support_theme'], semanticTags: [], contentTypes: [], audiences: [],
                            visualTone: ['minimal'], decorationDensity: 'low',
                            readability: { minFontSize: 16, maxTextLength: 40, allowsMultiLine: true, minContrast: 4.5, backgroundModes: ['solid'] },
                            compatibility: { roles: ['headline', 'subheadline', 'body', 'quote', 'keyword'], blockedRoles: ['source'], allowedEffectFamilies: [], blockedEffectFamilies: [], renderers: ['editor', 'preview', 'chromium'], brandModes: ['balanced', 'strict'] },
                            geometry: { minWidth: 24, maxWidth: 340, minHeight: 24, maxHeight: 640, maxAreaRatio: 1, allowsRotation: false }, renderCost: 1
                        };
                        const raw = w.prompt('编辑该素材的语义档案 JSON。先保持 status=draft；完成视觉预览与兼容检查后，再将 status 改为 active。', JSON.stringify(profile || template, null, 2));
                        if (raw == null) return;
                        try {
                            const parsed = JSON.parse(raw);
                            await w.BackdropLibrary.setSemanticProfile(item.id, parsed);
                            label.textContent = kindLabel + ' · ' + item.name + ' · ' + (parsed.status === 'active' ? '已启用' : '草稿');
                            edit.textContent = '编辑语义';
                            statusText(parsed.status === 'active' ? '自定义底衬语义档案已启用，可参与 AI 本地匹配。' : '自定义底衬语义草稿已保存，尚未参与 AI 匹配。');
                        } catch (error) { statusText('语义档案保存失败：' + (error && error.message ? error.message : error), true); }
                    });
                    row.append(label, edit); imageSemanticPanel.appendChild(row);
                }
            } catch (error) {
                const message = document.createElement('p'); message.textContent = '读取自定义底衬失败：' + (error && error.message ? error.message : error); imageSemanticPanel.appendChild(message);
            }
        });
        function statusText(msg, bad) {
            status.textContent = msg;
            status.classList.toggle('is-error', !!bad);
        }
        function previewItem(item) {
            const old = modal.querySelector('#backdrop-workshop-preview-style');
            if (old) old.remove();
            const selector = '.backdrop-workshop-preview-shape';
            const tag = document.createElement('style');
            tag.id = 'backdrop-workshop-preview-style';
            tag.textContent = ruleFor(item, selector);
            modal.querySelector('.backdrop-workshop-preview-wrap').appendChild(tag);
            shape.className = 'backdrop-workshop-preview-shape';
            shape.style.cssText = 'position:absolute;inset:18px;pointer-events:none;';
            shape.dataset.customBackdropStyle = item.id;
        }
        modal.querySelector('[data-close]').addEventListener('click', () => { modal.remove(); modal = null; });
        modal.addEventListener('click', e => { if (e.target === modal) { modal.remove(); modal = null; } });
        modal.querySelector('[data-copy]').addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText(JSON.stringify(makeSample(), null, 2));
                statusText('样例模板已一键复制。把样例和你的视觉要求一起发给 AI，或直接改字段后批量导入。');
            } catch (e) { code.value = sample; code.focus(); code.select(); statusText('浏览器未授权剪贴板，已将样例放入编辑框，请手动复制。'); }
        });
        modal.querySelector('[data-fields]').addEventListener('click', () => {
            const panel = modal.querySelector('[data-fields-panel]');
            panel.hidden = !panel.hidden;
        });
        modal.querySelector('[data-prompt]').addEventListener('click', async () => {
            const prompt = makeAiPrompt();
            try {
                await navigator.clipboard.writeText(prompt);
                statusText('AI 提示词已复制。把提示词和具体设计要求一起发给 AI。');
            } catch (e) {
                code.value = prompt;
                code.focus();
                code.select();
                statusText('剪贴板不可用，提示词已放入编辑框；请复制后再粘贴 AI 返回的 JSON。');
            }
        });
        modal.querySelector('[data-sample]').addEventListener('click', () => { code.value = sample; statusText('样例已载入，点击“解析并预览”。'); });
        let pendingItems = [];
        let validationErrors = [];
        function renderBatchList(errors) {
            const list = modal.querySelector('[data-batch-list]');
            list.replaceChildren();
            pendingItems.forEach((item, index) => {
                const row = document.createElement('div');
                row.className = 'backdrop-workshop-batch-row';
                const check = document.createElement('input');
                check.type = 'checkbox'; check.checked = true; check.dataset.batchIndex = String(index);
                const title = document.createElement('span');
                const profileStatus = item.semanticProfile && item.semanticProfile.status;
                const statusLabel = profileStatus === 'active' ? '已启用'
                    : (profileStatus === 'draft' ? '草稿' : '未登记语义');
                title.textContent = '✓ ' + item.name + ' · ' + statusLabel;
                title.style.flex = '1';
                if (profileStatus === 'active') {
                    const statusBadge = document.createElement('span');
                    statusBadge.className = 'backdrop-workshop-compliance';
                    statusBadge.textContent = ' · 导入后立即参与 AI 匹配';
                    title.appendChild(statusBadge);
                }
                const compliance = brandComplianceHint(item);
                if (compliance) {
                    const badge = document.createElement('span');
                    badge.className = 'backdrop-workshop-compliance' + (compliance.ok ? '' : ' is-error');
                    badge.textContent = compliance.ok ? ' · 严格色彩合规' : ' · ' + compliance.text;
                    title.appendChild(badge);
                }
                const previewButton = document.createElement('button');
                previewButton.type = 'button';
                previewButton.textContent = draft && draft.id === item.id ? '正在预览' : '预览此款';
                previewButton.dataset.previewIndex = String(index);
                previewButton.addEventListener('click', () => {
                    draft = item;
                    previewItem(item);
                    list.querySelectorAll('[data-preview-index]').forEach(button => {
                        button.textContent = button === previewButton ? '正在预览' : '预览此款';
                    });
                });
                row.append(check, title, previewButton);
                list.appendChild(row);
            });
            (errors || []).forEach(entry => {
                const row = document.createElement('div');
                row.className = 'backdrop-workshop-batch-row is-error';
                row.textContent = '× 第 ' + entry.index + ' 款「' + entry.name + '」：' + entry.error;
                list.appendChild(row);
            });
            saveBtn.disabled = pendingItems.length === 0;
        }
        function acceptBatch(result, sourceLabel) {
            pendingItems = pendingItems.concat(result.valid.map(entry => entry.item));
            validationErrors = result.invalid.slice();
            renderBatchList(validationErrors);
            if (pendingItems.length) {
                draft = pendingItems[0];
                previewItem(draft);
            }
            const duplicateNames = pendingItems.map(x => x.name.toLocaleLowerCase()).filter((name, i, all) => all.indexOf(name) !== i);
            const duplicateCount = new Set(duplicateNames).size;
            const deviations = pendingItems.filter(x => { const h = brandComplianceHint(x); return h && !h.ok; });
            statusText(sourceLabel + '：共 ' + result.total + ' 款，合格 ' + result.valid.length + ' 款，失败 ' + result.invalid.length +
                ' 款。当前待导入 ' + pendingItems.length + ' 款。' +
                (duplicateCount ? ' 注意：同名底衬会作为新版本保存，不会覆盖旧版本。' : '') +
                (deviations.length ? ' 其中 ' + deviations.length + ' 款偏离严格色彩品牌色板，严格模式下不会被 AI 选中（素材未被改写）。' : ''),
                false);
        }
        modal.querySelector('[data-parse]').addEventListener('click', () => {
            try {
                pendingItems = [];
                validationErrors = [];
                const result = parsePayloadPartial(code.value);
                acceptBatch(result, '粘贴内容校验完成');
            } catch (e) {
                pendingItems = []; draft = null; renderBatchList([]);
                statusText(e.message, true);
            }
        });
        modal.querySelector('[data-files]').addEventListener('change', async event => {
            pendingItems = [];
            validationErrors = [];
            const files = Array.from(event.target.files || []);
            const errors = [];
            let total = 0;
            for (const file of files) {
                try {
                    const result = parsePayloadPartial(await file.text());
                    if (total + result.total > 100) {
                        errors.push({ index: 1, name: file.name, error: '本次多文件导入总数超过 100 款上限，该文件未加入' });
                        break;
                    }
                    total += result.total;
                    pendingItems.push(...result.valid.map(entry => entry.item));
                    errors.push(...result.invalid.map(entry => ({ ...entry, name: file.name + ' / ' + entry.name })));
                } catch (error) {
                    errors.push({ index: 1, name: file.name, error: error.message });
                }
            }
            validationErrors = errors.slice();
            renderBatchList(validationErrors);
            if (pendingItems.length) {
                draft = pendingItems[0];
                previewItem(draft);
            } else draft = null;
            statusText('文件校验完成：选择 ' + files.length + ' 个文件，共 ' + total + ' 款；合格 ' +
                pendingItems.length + ' 款，失败 ' + errors.length + ' 款。');
        });
        saveBtn.addEventListener('click', async () => {
            const selected = Array.from(modal.querySelectorAll('[data-batch-index]:checked'))
                .map(input => ({ index: Number(input.dataset.batchIndex), item: pendingItems[Number(input.dataset.batchIndex)] }))
                .filter(entry => entry.item);
            if (!selected.length) { statusText('请至少勾选一款合格底衬。', true); return; }
            // 口径①：允许 active，但导入前给一次确认，列出将立即启用并参与 AI 匹配的底衬。
            const activeItems = selected.filter(entry => entry.item.semanticProfile && entry.item.semanticProfile.status === 'active');
            if (activeItems.length && !w.confirm(
                '以下 ' + activeItems.length + ' 款底衬的语义档案为 active，导入后将立即启用并参与 AI 匹配：\n' +
                activeItems.map(entry => '· ' + entry.item.name).join('\n') +
                '\n\n确认导入吗？（草稿款仍不参与 AI 匹配）')) {
                statusText('已取消导入。', true);
                return;
            }
            saveBtn.disabled = true;
            const savedIds = new Set();
            const failed = [];
            for (const entry of selected) {
                try {
                    await save(entry.item);
                    savedIds.add(entry.item.id);
                } catch (error) {
                    failed.push({ index: entry.index + 1, itemId: entry.item.id, name: entry.item.name, error: error && error.message ? error.message : String(error) });
                }
            }
            pendingItems = pendingItems.filter(item => !savedIds.has(item.id));
            validationErrors = validationErrors.filter(entry => !entry.itemId || !savedIds.has(entry.itemId)).concat(failed);
            const success = savedIds.size;
            statusText('批量导入结束：成功 ' + success + ' 款，失败 ' + failed.length + ' 款。' +
                (failed.length ? ' 失败项目已保留并重新勾选，可修复后重试。' : ''));
            renderBatchList(validationErrors);
            draft = pendingItems[0] || null;
            if (draft) previewItem(draft);
            else {
                shape.removeAttribute('style');
                shape.removeAttribute('data-custom-backdrop-style');
                const old = modal.querySelector('#backdrop-workshop-preview-style'); if (old) old.remove();
            }
        });
        modal.querySelector('[data-discard]').addEventListener('click', () => {
            draft = null; pendingItems = []; validationErrors = []; code.value = ''; modal.querySelector('[data-files]').value = ''; saveBtn.disabled = true;
            shape.removeAttribute('style'); shape.removeAttribute('data-custom-backdrop-style');
            const old = modal.querySelector('#backdrop-workshop-preview-style'); if (old) old.remove();
            modal.querySelector('[data-batch-list]').replaceChildren();
            statusText('草稿已清空，未保存任何内容。');
        });
    }
    async function init() {
        try {
            await load();
            renderCards();
            if (typeof w.renderCanvas === 'function') w.renderCanvas();
        } catch (e) { console.error('[BackdropWorkshop] 初始化失败', e); }
        const button = document.getElementById('btn-backdrop-json');
        if (button && button.dataset.bound !== '1') {
            button.dataset.bound = '1';
            button.addEventListener('click', show);
        }
    }
    w.CustomBackdropWorkshop = {
        init, load, renderCards, getAll: () => records.slice(), updateSemanticProfile, clearSemanticProfile, restoreSemanticProfile,
        // 保留已删除素材的解析能力，确保历史作品仍能渲染；目录列表由 BackdropLibrary 过滤。
        has: id => records.some(x => x.id === id),
        purgeLocal,
        getSample: () => JSON.stringify(makeSample(), null, 2),
        getAiPrompt: makeAiPrompt,
        validatePayload: raw => parsePayload(raw).map(item => ({ name: item.name, css: item.css, before: item.before, after: item.after, semanticProfile: item.semanticProfile || null })),
        buildExportCss: ids => records.filter(x => ids.includes(x.id)).map(x => ({
            id: x.id, name: x.name, css: x.css, before: x.before || '', after: x.after || '', semanticProfile: x.semanticProfile || null
        })),
        installExternal: items => {
            records = (Array.isArray(items) ? items : []).filter(item =>
                item && typeof item.id === 'string' && /^bcs-[a-z0-9-]{8,80}$/i.test(item.id));
            ensureStyleTag();
        }
    };
    document.addEventListener('DOMContentLoaded', () => {
        w.__backdropWorkshopReady = init().then(() => true).catch(error => {
            console.error('[BackdropWorkshop] 就绪失败', error);
            return false;
        });
    });
})(window);
