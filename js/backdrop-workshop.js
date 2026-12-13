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
    function normalizeDeclarations(raw, pseudo) {
        if (typeof raw !== 'string' || raw.length > 5000) throw new Error('CSS 声明必须是 5000 字符以内的文本');
        if (/[{}<>\\]/.test(raw) || /@import|url\s*\(|expression\s*\(|javascript\s*:|behavior\s*:|var\s*\(/i.test(raw)) {
            throw new Error('检测到不允许的 CSS 语法、脚本或外部资源引用');
        }
        const el = document.createElement('div');
        el.style.cssText = raw;
        const allowed = pseudo ? PSEUDO_PROPS : MAIN_PROPS;
        const out = [];
        for (let i = 0; i < el.style.length; i++) {
            const prop = el.style[i].toLowerCase();
            const value = el.style.getPropertyValue(prop).trim();
            if (!allowed.has(prop)) throw new Error('不允许的 CSS 属性：' + prop);
            if (!value || !CSS.supports(prop, value)) throw new Error('CSS 属性值无效：' + prop);
            if (prop === 'content' && !/^(?:"[^"<>]*"|'[^'<>]*'|none|normal)$/i.test(value)) {
                throw new Error('伪元素 content 只允许普通短文本或空内容');
            }
            out.push(prop + ':' + value);
        }
        if (!out.length) throw new Error(pseudo ? '伪元素样式不能为空' : '主样式不能为空');
        return out.join(';');
    }
    function normalizeItem(item) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('底衬项目格式无效');
        const name = cleanName(item.name);
        const css = normalizeDeclarations(item.css, false);
        const before = item.before ? normalizeDeclarations(item.before, true) : '';
        const after = item.after ? normalizeDeclarations(item.after, true) : '';
        return {
            id: 'bcs-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 9),
            format: FORMAT, version: VERSION, name, css, before, after,
            createdAt: Date.now(), updatedAt: Date.now()
        };
    }
    function parsePayload(raw) {
        let data;
        try { data = JSON.parse(raw); } catch (e) { throw new Error('JSON 解析失败：' + e.message); }
        if (!data || data.format !== FORMAT || data.version !== VERSION) {
            throw new Error('格式不匹配。请使用底衬工坊提供的样例格式。');
        }
        const list = Array.isArray(data.backdrops) ? data.backdrops : [data];
        if (!list.length || list.length > 20) throw new Error('每次最多导入 20 款底衬');
        return list.map(normalizeItem);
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
        if (!item || typeof item.id !== 'string' || !/^bcs-[a-z0-9-]{8,80}$/i.test(item.id)) return null;
        try {
            return {
                id: item.id, format: FORMAT, version: VERSION,
                name: cleanName(item.name),
                css: normalizeDeclarations(item.css, false),
                before: item.before ? normalizeDeclarations(item.before, true) : '',
                after: item.after ? normalizeDeclarations(item.after, true) : '',
                createdAt: Number(item.createdAt) || Date.now(),
                updatedAt: Number(item.updatedAt) || Number(item.createdAt) || Date.now()
            };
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
        await CustomBackdropStyleDB.put(item);
        records.push(item);
        ensureStyleTag();
        renderCards();
    }
    async function remove(id) {
        const item = records.find(x => x.id === id);
        if (!item) return;
        if (await isUsed(id)) {
            alert('这款底衬正在项目图层中使用。请先移除项目中的引用，再删除底衬，避免项目重开后丢失效果。');
            return;
        }
        if (!confirm('确定删除自定义底衬「' + item.name + '」吗？此操作不会影响内置底衬和图片底衬。')) return;
        await CustomBackdropStyleDB.delete(id);
        records = records.filter(x => x.id !== id);
        ensureStyleTag();
        renderCards();
    }
    function apply(id) {
        const layer = w.state && state.getSelectedLayer ? state.getSelectedLayer() : null;
        if (!layer || layer.type !== 'text') {
            alert('请先选中一个文字图层');
            return;
        }
        if (!records.some(x => x.id === id)) return;
        layer.backdrop = Object.assign({}, layer.backdrop || {}, {
            type: 'custom-css', customStyleId: id,
            opacity: layer.backdrop && layer.backdrop.opacity != null ? layer.backdrop.opacity : 1,
            padding: layer.backdrop && layer.backdrop.padding != null ? layer.backdrop.padding : 12,
            rotate: layer.backdrop && layer.backdrop.rotate != null ? layer.backdrop.rotate : 0
        });
        state.saveState();
        renderCanvas();
        if (typeof syncBackdropPanelToLayer === 'function') syncBackdropPanelToLayer(layer);
        if (w.ProjectManager && typeof ProjectManager.markDirty === 'function') ProjectManager.markDirty();
    }
    function renderCards() {
        const grid = document.getElementById('backdrop-grid');
        if (!grid || currentBackdropCategory !== 'custom') return;
        grid.querySelectorAll('.custom-css-backdrop-card').forEach(el => el.remove());
        records.forEach(item => {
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
            card.append(preview, name, del);
            const layer = state.getSelectedLayer && state.getSelectedLayer();
            if (layer && layer.backdrop && layer.backdrop.type === 'custom-css' && layer.backdrop.customStyleId === item.id) card.classList.add('active');
            card.addEventListener('click', () => apply(item.id));
            grid.appendChild(card);
        });
    }
    function makeSample() {
        return {
            format: FORMAT, version: VERSION, name: '自然撕边牛皮纸',
            css: 'background:linear-gradient(180deg,#e8d0a5,#d8b98a);box-shadow:0 3px 8px rgba(0,0,0,.16);clip-path:polygon(0 5%,5% 0,12% 4%,20% 1%,30% 5%,40% 0,52% 4%,64% 1%,75% 5%,88% 0,100% 4%,98% 95%,90% 100%,78% 96%,65% 100%,52% 96%,40% 100%,28% 96%,15% 100%,0 95%)',
            before: 'inset:0;background:repeating-linear-gradient(0deg,transparent 0,rgba(255,255,255,.14) 1px,transparent 3px,transparent 5px)'
        };
    }
    function show() {
        if (modal) modal.remove();
        const sample = JSON.stringify(makeSample(), null, 2);
        modal = document.createElement('div');
        modal.className = 'backdrop-workshop-modal';
        modal.innerHTML = '<div class="backdrop-workshop-dialog">' +
            '<div class="backdrop-workshop-head"><strong>底衬工坊</strong><button type="button" data-close>×</button></div>' +
            '<p class="backdrop-workshop-hint">复制样例给 AI，让它只按规定格式生成 CSS 声明。导入后先预览，满意再收藏。</p>' +
            '<div class="backdrop-workshop-actions"><button type="button" data-copy>复制 AI 样例</button><button type="button" data-sample>载入样例</button></div>' +
            '<textarea class="backdrop-workshop-code" spellcheck="false" aria-label="底衬 JSON 代码" placeholder="粘贴 AI 生成的底衬 JSON…"></textarea>' +
            '<div class="backdrop-workshop-preview-wrap"><div class="backdrop-workshop-preview-label">隔离预览</div><div class="backdrop-workshop-preview" data-preview><div class="backdrop-workshop-preview-shape"></div></div></div>' +
            '<div class="backdrop-workshop-status" role="status">仅接受受限 CSS 属性；脚本、选择器、外链和 @规则会被拒绝。</div>' +
            '<div class="backdrop-workshop-footer"><button type="button" data-parse>解析并预览</button><button type="button" data-save disabled>收藏到底衬库</button><button type="button" data-discard>清空草稿</button></div>' +
            '</div>';
        document.body.appendChild(modal);
        const code = modal.querySelector('.backdrop-workshop-code');
        const preview = modal.querySelector('[data-preview]');
        const shape = modal.querySelector('.backdrop-workshop-preview-shape');
        const status = modal.querySelector('.backdrop-workshop-status');
        const saveBtn = modal.querySelector('[data-save]');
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
            shape.style.cssText = 'position:absolute;inset:18px;';
            shape.dataset.customBackdropStyle = item.id;
        }
        modal.querySelector('[data-close]').addEventListener('click', () => { modal.remove(); modal = null; });
        modal.addEventListener('click', e => { if (e.target === modal) { modal.remove(); modal = null; } });
        modal.querySelector('[data-copy]').addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText(JSON.stringify(makeSample(), null, 2));
                statusText('样例已复制。把样例和你的视觉要求一起发给 AI。');
            } catch (e) { code.value = sample; code.focus(); code.select(); statusText('浏览器未授权剪贴板，已将样例放入编辑框，请手动复制。'); }
        });
        modal.querySelector('[data-sample]').addEventListener('click', () => { code.value = sample; statusText('样例已载入，点击“解析并预览”。'); });
        modal.querySelector('[data-parse]').addEventListener('click', () => {
            try {
                const items = parsePayload(code.value);
                if (items.length !== 1) throw new Error('工坊预览一次只接受一款底衬，请每次导入一个项目');
                draft = items[0];
                previewItem(draft);
                saveBtn.disabled = false;
                statusText('预览成功：「' + draft.name + '」。满意后点击“收藏到底衬库”。');
            } catch (e) {
                draft = null; saveBtn.disabled = true;
                statusText(e.message, true);
            }
        });
        saveBtn.addEventListener('click', async () => {
            if (!draft) return;
            saveBtn.disabled = true;
            try {
                await save(draft);
                statusText('已收藏「' + draft.name + '」，可在“自定义”底衬分类中使用。');
                draft = null;
                code.value = '';
            } catch (e) {
                statusText('收藏失败：' + e.message, true);
                saveBtn.disabled = false;
            }
        });
        modal.querySelector('[data-discard]').addEventListener('click', () => {
            draft = null; code.value = ''; saveBtn.disabled = true;
            shape.removeAttribute('style'); shape.removeAttribute('data-custom-backdrop-style');
            const old = modal.querySelector('#backdrop-workshop-preview-style'); if (old) old.remove();
            statusText('草稿已清空，未保存任何内容。');
        });
    }
    async function init() {
        try {
            await load();
            renderCards();
            if (typeof w.renderCanvas === 'function') w.renderCanvas();
        } catch (e) { console.error('[BackdropWorkshop] 初始化失败', e); }
        const button = document.getElementById('btn-backdrop-workshop');
        if (button && button.dataset.bound !== '1') {
            button.dataset.bound = '1';
            button.addEventListener('click', show);
        }
    }
    w.CustomBackdropWorkshop = {
        init, load, renderCards, getAll: () => records.slice(),
        has: id => records.some(x => x.id === id),
        buildExportCss: ids => records.filter(x => ids.includes(x.id)).map(x => ({
            id: x.id, name: x.name, css: x.css, before: x.before || '', after: x.after || ''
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
