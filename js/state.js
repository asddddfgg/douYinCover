// ============================================================
// state.js — 全局状态 + HistoryManager
// 职责边界：
//   ✅ 负责：数据模型（pages/layers/background/guides）、选中态、建组/锁定、
//            HistoryManager 快照与撤销
//   ❌ 不负责：DOM 操作、canvas 渲染、导出、选区、背景面板 UI
// 依赖：window.DEFAULT_BACKGROUND（background-presets.js）
// 被依赖：几乎全部模块（state 是单一数据源）
// ============================================================
// Global State Management (Supports Uniform Background, Consistent Style & Full Undo/Redo System)

class HistoryManager {
    constructor(stateInstance) {
        this.state = stateInstance;
        this.stack = [];
        this.pointer = -1;
        this.maxStackSize = 30;
    }

    record() {
        const snapshot = JSON.parse(JSON.stringify({
            background: this.state.background,
            pages: this.state.pages,
            currentPageId: this.state.currentPageId,
            selectedLayerId: this.state.selectedLayerId,
            selectedLayerIds: this.state.selectedLayerIds || []
        }));

        if (this.pointer < this.stack.length - 1) {
            this.stack = this.stack.slice(0, this.pointer + 1);
        }

        this.stack.push(snapshot);
        if (this.stack.length > this.maxStackSize) {
            this.stack.shift();
        } else {
            this.pointer++;
        }
    }

    undo() {
        if (this.pointer > 0) {
            this.pointer--;
            this.restore(this.stack[this.pointer]);
            return true;
        }
        return false;
    }

    redo() {
        if (this.pointer < this.stack.length - 1) {
            this.pointer++;
            this.restore(this.stack[this.pointer]);
            return true;
        }
        return false;
    }

    restore(snapshot) {
        this.state.background = JSON.parse(JSON.stringify(snapshot.background));
        this.state.pages = JSON.parse(JSON.stringify(snapshot.pages));
        this.state.currentPageId = snapshot.currentPageId;
        this.state.editingLayerId = null;
        const currentPage = this.state.pages.find(p => p.id === this.state.currentPageId);
        const availableLayerIds = new Set((currentPage && currentPage.layers || []).map(layer => layer.id));
        const selectedIds = Array.isArray(snapshot.selectedLayerIds)
            ? snapshot.selectedLayerIds.filter(id => availableLayerIds.has(id))
            : [];
        const primarySelectedId = snapshot.selectedLayerId && availableLayerIds.has(snapshot.selectedLayerId)
            ? snapshot.selectedLayerId
            : (selectedIds[0] || null);
        this.state.selectedLayerId = primarySelectedId;
        this.state.selectedLayerIds = selectedIds.includes(primarySelectedId)
            ? selectedIds
            : (primarySelectedId ? [primarySelectedId, ...selectedIds] : selectedIds);
    }
}

let __pageOpsSeq = 0;

function _makeUniqueId(prefix) {
    __pageOpsSeq = (__pageOpsSeq + 1) % 0xFFFFFF;
    return prefix + '-' + Date.now().toString(36) + '-' +
        __pageOpsSeq.toString(36) + '-' +
        Math.random().toString(36).slice(2, 7);
}

class AppState {
    constructor() {
        this.background = (window.DEFAULT_BACKGROUND
    ? JSON.parse(JSON.stringify(window.DEFAULT_BACKGROUND))
    : {
        type: 'gradient',
        color1: '#ff2442',
        color2: '#2575fc',
        imageUrl: '',
        angle: 135,
        texture: 'none',
        presetId: null,
        fit: 'cover',
        scale: 1,
        positionX: 50,
        positionY: 50,
        blur: 0,
        overlayColor: '#000000',
        overlayOpacity: 0,
        overlayType: 'solid',
        overlayStops: [
            { pos: 0, color: '#FFF9F0', opacity: 0.12 },
            { pos: 0.40, color: '#FFF9F0', opacity: 0.05 },
            { pos: 1, color: '#F0E6D8', opacity: 0.35 }
        ],
        overlayAngle: 180,
        overlayCenter: { x: 50, y: 40 },
        colorFilter: 'none'
    }
);

        this.pages = [
            {
                id: 'page-1',
                title: '第 1 页',
                layers: [
                    {
                        id: 'layer-1',
                        type: 'text',
                        content: '🔥 抖音爆款连胜长文封面',
                        fontSize: '32px',
                        fontFamily: 'Xiaolai-Regular',
                        color: '#000000',
                        bgColor: 'transparent',
                        bold: true,
                        italic: false,
                        underline: false,
                        strike: false,
                        align: 'center',
                        vertical: false,
                        letterSpacing: 0,
                        lineHeight: 1.2,
                        opacity: 1,
                        effectClass: 'effect-viral',
                        x: 30,
                        y: 160,
                        width: 300,
                        height: 120
                    },
                    {
                        id: 'layer-2',
                        type: 'text',
                        content: '单击选定 · 双击插入光标划选文字 · 拖拽平滑移动',
                        fontSize: '18px',
                        fontFamily: 'Xiaolai-Regular',
                        color: '#000000',
                        bgColor: 'transparent',
                        bold: false,
                        italic: false,
                        underline: false,
                        strike: false,
                        align: 'center',
                        vertical: false,
                        letterSpacing: 0,
                        lineHeight: 1.2,
                        opacity: 1,
                        effectClass: 'effect-neon',
                        x: 30,
                        y: 320,
                        width: 300,
                        height: 90
                    }
                ]
            }
        ];

        this.currentPageId = 'page-1';
        this.selectedLayerId = 'layer-1';
        this.editingLayerId = null;
        this.copiedStyle = null;

        // ===== 顶级升级：多选 / 参考线 / 吸附 =====
        this.selectedLayerIds = ['layer-1'];
        this.guides = [];
        this.snapEnabled = true;

        this.history = new HistoryManager(this);

        setTimeout(() => {
            if (this.history.stack.length === 0) {
                this.history.record();
            }
        }, 500);
    }

        saveState() {
        if (this.history) {
            this.history.record();
        }
    }

    // ✅ P0-3：批量变更入口
    // 用法：state.mutate(() => { layer.x = 100; layer.color = '#fff'; });
    mutate(fn) {
        if (typeof fn !== 'function') {
            if (window.Utils && Utils.log) Utils.log.warn('[state.mutate] 参数不是函数');
            return;
        }
        this.__mutating = true;
        try {
            fn.call(this);
        } finally {
            this.__mutating = false;
        }
        this.saveState();
    }

    getCurrentPage() {
        return this.pages.find(p => p.id === this.currentPageId) || this.pages[0];
    }

    get layers() {
        return this.getCurrentPage().layers;
    }
    set layers(newLayers) {
        this.getCurrentPage().layers = newLayers;
    }

    getSelectedLayer() {
        return this.layers.find(l => l.id === this.selectedLayerId);
    }

    // ✅ 跨页查找图层（所有模块统一用它，避免 state.layers 只查当前页的误用）
    findLayerById(id) {
        if (!id) return null;
        for (const page of this.pages) {
            const found = (page.layers || []).find(l => l.id === id);
            if (found) return found;
        }
        return null;
    }

    addLayer(layer) {
        // ✅ 自动补齐新字段，兼容老数据
        if (layer.locked === undefined) layer.locked = false;
        if (layer.groupId === undefined) layer.groupId = null;
        // ✅ shape 类型默认字段补齐
        if (layer.type === 'shape') {
            if (!layer.shapeKind) layer.shapeKind = 'rect';
            if (layer.fill === undefined) layer.fill = '#ff2442';
            if (layer.stroke === undefined) layer.stroke = '#000000';
            if (layer.strokeWidth === undefined) layer.strokeWidth = 0;
            if (layer.cornerRadius === undefined) layer.cornerRadius = 8;
            if (layer.arrowHead === undefined) layer.arrowHead = (layer.shapeKind === 'arrow' ? 'end' : 'none');
            if (layer.rotation === undefined) layer.rotation = 0;
            if (layer.opacity === undefined) layer.opacity = 1;
            if (layer.flipH === undefined) layer.flipH = false;
            if (layer.flipV === undefined) layer.flipV = false;
        }
        this.layers.push(layer);
        this.selectedLayerId = layer.id;
        if (this.selectedLayerIds) this.selectedLayerIds = [layer.id];
        this.saveState();
    }

    removeLayer(id) {
        const curLayers = this.layers;
        this.getCurrentPage().layers = curLayers.filter(l => l.id !== id);
        if (this.selectedLayerId === id) {
            this.selectedLayerId = this.layers.length > 0 ? this.layers[0].id : null;
        }
        if (this.selectedLayerIds) {
            this.selectedLayerIds = this.selectedLayerIds.filter(x => x !== id);
        }
        this.saveState();
    }

    /* ============================================================
       建组 / 解组 / 锁定 / 解锁
       ============================================================ */

    // 把当前选中的多个图层合并成一个组
    groupSelected() {
        const ids = (this.selectedLayerIds || []).slice();
        if (ids.length < 2) {
            alert('请至少选中 2 个图层才能建组（按住 Ctrl/Cmd 点击多个图层）');
            return false;
        }
        const groupId = 'group-' + Date.now() + '-' + Math.floor(Math.random() * 1000);
        const page = this.getCurrentPage();
        page.layers.forEach(l => {
            if (ids.includes(l.id)) {
                l.groupId = groupId;
            }
        });
        this.selectedLayerIds = ids.slice();
        this.saveState();
        return groupId;
    }

    // 拆散选中图层所在的组
    ungroupSelected() {
        const ids = (this.selectedLayerIds || []).slice();
        if (ids.length === 0) {
            alert('请先选中一个组里的图层');
            return false;
        }
        const page = this.getCurrentPage();
        const groupIds = new Set();
        page.layers.forEach(l => {
            if (ids.includes(l.id) && l.groupId) {
                groupIds.add(l.groupId);
            }
        });
        if (groupIds.size === 0) {
            alert('选中的图层不在任何组里');
            return false;
        }
        page.layers.forEach(l => {
            if (groupIds.has(l.groupId)) {
                l.groupId = null;
            }
        });
        this.saveState();
        return true;
    }

    // 锁定 / 解锁指定图层
    setLayerLocked(id, locked) {
        const page = this.getCurrentPage();
        const layer = page.layers.find(l => l.id === id);
        if (!layer) return false;
        layer.locked = !!locked;
        this.saveState();
        return true;
    }

    // 切换锁定状态
    toggleLayerLocked(id) {
        const layer = this.layers.find(l => l.id === id);
        if (!layer) return false;
        return this.setLayerLocked(id, !layer.locked);
    }

    // 判断图层是否被锁定
    isLayerLocked(id) {
        const layer = this.layers.find(l => l.id === id);
        return !!(layer && layer.locked);
    }

    // 取某个图层同组的所有图层 id（包含它自己）
    getGroupMemberIds(id) {
        const layer = this.layers.find(l => l.id === id);
        if (!layer || !layer.groupId) return [id];
        return this.layers
            .filter(l => l.groupId === layer.groupId)
            .map(l => l.id);
    }

    moveLayer(id, direction) {
        const curLayers = this.layers;
        const index = curLayers.findIndex(l => l.id === id);
        if (index === -1) return false;

        let targetIndex;
        if (direction === 'top') targetIndex = curLayers.length - 1;
        else if (direction === 'bottom') targetIndex = 0;
        else if (direction === 'up') targetIndex = index + 1;
        else targetIndex = index - 1;

        if (targetIndex < 0 || targetIndex >= curLayers.length) return false;
        if (targetIndex === index) return false;

        const [layer] = curLayers.splice(index, 1);
        curLayers.splice(targetIndex, 0, layer);

        this.saveState();
        return true;
    }

    addPage() {
        const newPageId = 'page-' + Date.now();
        const newPageNum = this.pages.length + 1;

        const newPage = {
            id: newPageId,
            title: `第 ${newPageNum} 页`,
            layers: [
                {
                    id: 'text-' + Date.now(),
                    type: 'text',
                    content: `🔥 长文连胜第 ${newPageNum} 页内容`,
                    fontSize: '28px',
                    fontFamily: 'Xiaolai-Regular',
                    color: '#000000',
                    bgColor: 'transparent',
                    bold: false,
                    italic: false,
                    underline: false,
                    strike: false,
                    align: 'center',
                    vertical: false,
                    letterSpacing: 0,
                    lineHeight: 1.2,
                    opacity: 1,
                    effectClass: 'effect-black-stroke',
                    x: 35,
                    y: 250,
                    width: 290,
                    height: 100
                }
            ]
        };
        const _curPage = this.getCurrentPage();
        if (_curPage && _curPage._planLabel) newPage._planLabel = _curPage._planLabel;
        newPage._autoPageNumbers = _curPage ? (_curPage._autoPageNumbers !== false) : true;

        // 多方案共存时，新页插到当前方案末尾，而不是所有方案的最后
        const _newPlanKey = newPage._planLabel || '';
        let _insertAt = this.pages.length;
        for (let i = this.pages.length - 1; i >= 0; i--) {
            if (this._planKeyOf(this.pages[i]) === _newPlanKey) {
                _insertAt = i + 1;
                break;
            }
        }
        this.pages.splice(_insertAt, 0, newPage);
        this._renumberPlanPages();
        this.refreshPageNumbers({
            enabled: newPage._autoPageNumbers,
            planKey: newPage._planLabel || ''
        });
        this.switchPage(newPageId);
        this.saveState();
        return newPageId;
    }

    // ============================================================
    // Canva 式页面操作：复制 / 删除 / 自动页码
    // ============================================================

    _planKeyOf(page) {
        return page && page._planLabel ? String(page._planLabel) : '';
    }

    _renumberPlanPages() {
        const totals = Object.create(null);
        const counts = Object.create(null);
        this.pages.forEach(page => {
            if (!page) return;
            const key = this._planKeyOf(page);
            totals[key] = (totals[key] || 0) + 1;
        });
        this.pages.forEach(page => {
            if (!page) return;
            const key = this._planKeyOf(page);
            counts[key] = (counts[key] || 0) + 1;
            page._planPageNo = counts[key];
            page._planPageCount = totals[key];
            // 通用“第 N 页 / 第 N 页 副本”标题跟随真实页序；自定义标题不动
            const titleMatch = String(page.title || '').match(/^第\s*\d+\s*页(\s*副本)?$/);
            if (titleMatch) {
                page.title = '第 ' + page._planPageNo + ' 页' + (titleMatch[1] ? ' 副本' : '');
            }
        });
    }

    getAutoPageNumbers(planKey) {
        const hasKey = planKey !== undefined;
        const target = hasKey ? String(planKey) : null;
        const pages = hasKey
            ? this.pages.filter(page => this._planKeyOf(page) === target)
            : this.pages;
        const first = pages.find(page => !!page);
        return !first || first._autoPageNumbers !== false;
    }

    refreshPageNumbers(options) {
        const PN = (typeof PageNumbers !== 'undefined') ? PageNumbers
            : (typeof window !== 'undefined' ? window.PageNumbers : null);
        if (!PN || typeof PN.refresh !== 'function') {
            return { ok: false, reason: 'PageNumbers 未就绪' };
        }
        const groups = Object.create(null);
        this.pages.forEach(page => {
            if (!page) return;
            const key = this._planKeyOf(page);
            if (!groups[key]) groups[key] = [];
            groups[key].push(page);
        });
        const filterKey = (options && Object.prototype.hasOwnProperty.call(options, 'planKey'))
            ? String(options.planKey)
            : null;
        const defaultOptions = { enabled: this.getAutoPageNumbers() };
        const results = Object.keys(groups)
            .filter(key => filterKey === null || key === filterKey)
            .map(key => PN.refresh(groups[key], options || defaultOptions));
        this._renumberPlanPages();
        return { ok: true, results, enabled: this.getAutoPageNumbers() };
    }

    setAutoPageNumbers(enabled, planKey) {
        const on = !!enabled;
        const hasKey = planKey !== undefined;
        const target = hasKey ? String(planKey) : null;
        const targetPages = hasKey
            ? this.pages.filter(page => this._planKeyOf(page) === target)
            : this.pages;
        targetPages.forEach(page => {
            if (page) page._autoPageNumbers = on;
        });
        const PN = (typeof PageNumbers !== 'undefined') ? PageNumbers
            : (typeof window !== 'undefined' ? window.PageNumbers : null);
        // 关闭时选中的页码层会被移除，先清掉选中态
        if (!on && PN && typeof PN.isPageNumberLayer === 'function') {
            const selected = this.getSelectedLayer && this.getSelectedLayer();
            if (selected && PN.isPageNumberLayer(selected)) {
                this.selectedLayerId = null;
                this.selectedLayerIds = [];
            }
        }
        let results = [];
        if (PN && typeof PN.refresh === 'function') {
            const groups = Object.create(null);
            targetPages.forEach(page => {
                if (!page) return;
                const key = this._planKeyOf(page);
                if (!groups[key]) groups[key] = [];
                groups[key].push(page);
            });
            results = Object.keys(groups).map(key =>
                PN.refresh(groups[key], { enabled: on })
            );
        }
        this._renumberPlanPages();
        this.saveState();
        return { ok: true, enabled: on, total: targetPages.length, planKey: hasKey ? target : null, results };
    }

    toggleAutoPageNumbers(planKey) {
        return this.setAutoPageNumbers(!this.getAutoPageNumbers(planKey), planKey);
    }

    /**
     * 深拷贝任意一页，插到源页后面并自动刷新页码。
     */
    duplicatePage(pageId, options) {
        if (!Array.isArray(this.pages) || this.pages.length === 0) {
            return { ok: false, reason: '没有可复制的页面' };
        }
        const source = this.pages.find(page => page && page.id === pageId) ||
            (pageId ? null : this.getCurrentPage());
        if (!source) return { ok: false, reason: '源页面不存在' };
        const sourceIndex = this.pages.indexOf(source);
        if (sourceIndex < 0) return { ok: false, reason: '源页面不存在' };

        const clone = JSON.parse(JSON.stringify(source));
        clone.id = _makeUniqueId('page');
        const cleanTitle = String(source.title || ('第 ' + (sourceIndex + 1) + ' 页'))
            .replace(/(\s*副本)+$/, '').trim();
        clone.title = cleanTitle + ' 副本';

        const PN = (typeof PageNumbers !== 'undefined') ? PageNumbers
            : (typeof window !== 'undefined' ? window.PageNumbers : null);
        const groupMap = Object.create(null);

        // 保留源页的页码层：复制后由 PageNumbers.refresh 用它的样式更新内容，
        // 这样“复制第 3 页”不会突然变成第 1 页的页码样式。
        clone.layers = (clone.layers || [])
            .map(layer => {
                if (!layer) return layer;
                layer.id = _makeUniqueId(layer.type || 'layer');
                if (layer.groupId) {
                    if (!groupMap[layer.groupId]) groupMap[layer.groupId] = _makeUniqueId('group');
                    layer.groupId = groupMap[layer.groupId];
                } else {
                    layer.groupId = null;
                }
                // 复制品默认可编辑；需要保留锁定时可传 options.keepLocked
                if (!options || !options.keepLocked) layer.locked = false;
                return layer;
            });

        const auto = source._autoPageNumbers !== false;
        clone._autoPageNumbers = auto;

        this.pages.splice(sourceIndex + 1, 0, clone);
        this._renumberPlanPages();
        // 通用“第 N 页”标题在复制后改成新页序号，避免出现多个“第 1 页 副本”
        if (/^第\s*\d+\s*页/.test(cleanTitle)) {
            clone.title = '第 ' + clone._planPageNo + ' 页 副本';
        }

        this.currentPageId = clone.id;
        this.selectedLayerId = null;
        this.selectedLayerIds = [];
        this.editingLayerId = null;

        let pageNumbers = null;
        if (PN && typeof PN.refresh === 'function') {
            const planKey = this._planKeyOf(clone);
            const planPages = this.pages.filter(page => this._planKeyOf(page) === planKey);
            pageNumbers = PN.refresh(planPages, { enabled: auto });
        }
        this._renumberPlanPages();
        this.saveState();

        return {
            ok: true,
            newPageId: clone.id,
            page: clone,
            total: this.pages.length,
            pageNo: clone._planPageNo,
            pageCount: clone._planPageCount,
            enabled: auto,
            pageNumbers
        };
    }

    deletePage(pageId) {
        if (!Array.isArray(this.pages) || this.pages.length <= 1) {
            return { ok: false, reason: '至少保留一页' };
        }
        const index = this.pages.findIndex(page => page && page.id === pageId);
        if (index < 0) return { ok: false, reason: '页面不存在' };
        const page = this.pages[index];
        const key = this._planKeyOf(page);
        const auto = page._autoPageNumbers !== false;
        const wasCurrent = this.currentPageId === page.id;

        this.pages.splice(index, 1);
        this._renumberPlanPages();

        if (wasCurrent) {
            const next = this.pages[Math.min(index, this.pages.length - 1)];
            this.currentPageId = next.id;
            this.selectedLayerId = (next.layers && next.layers[0]) ? next.layers[0].id : null;
            this.selectedLayerIds = this.selectedLayerId ? [this.selectedLayerId] : [];
            this.editingLayerId = null;
        }

        const PN = (typeof PageNumbers !== 'undefined') ? PageNumbers
            : (typeof window !== 'undefined' ? window.PageNumbers : null);
        let pageNumbers = null;
        if (PN && typeof PN.refresh === 'function') {
            const planPages = this.pages.filter(page => this._planKeyOf(page) === key);
            if (planPages.length) pageNumbers = PN.refresh(planPages, { enabled: auto });
        }
        this._renumberPlanPages();
        this.saveState();

        return {
            ok: true,
            currentPageId: this.currentPageId,
            total: this.pages.length,
            enabled: auto,
            pageNumbers
        };
    }



    switchPage(pageId) {
        this.currentPageId = pageId;
        this.editingLayerId = null;
        const curLayers = this.layers;
        this.selectedLayerId = curLayers.length > 0 ? curLayers[0].id : null;
        if (this.selectedLayerIds) {
            this.selectedLayerIds = this.selectedLayerId ? [this.selectedLayerId] : [];
        }
    }
}

const state = new AppState();

document.addEventListener('keydown', (e) => {
    const key = e.key.toLowerCase();
    const isHistoryShortcut = (e.ctrlKey || e.metaKey) && (key === 'z' || key === 'y');
    if (!isHistoryShortcut) return;
    if (e.target.isContentEditable || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'INPUT') return;
    e.preventDefault();
    const isRedo = key === 'y' || (key === 'z' && e.shiftKey);
    const changed = state.history && (isRedo ? state.history.redo() : state.history.undo());
    if (changed) {
        if (typeof renderAll === 'function') {
            renderAll();
        } else if (typeof renderCanvas === 'function') {
            renderCanvas();
            if (typeof renderLayerList === 'function') renderLayerList();
        }
    }
});