// ============================================================
// projects.js — 本地项目管理（IndexedDB）
// ============================================================

const ProjectDB = (function () {
    const DB_NAME = 'douyin_cover_projects_db';
    const STORE = 'projects';
    let dbPromise = null;

    function open() {
        if (dbPromise) return dbPromise;
        dbPromise = new Promise((resolve, reject) => {
            const req = indexedDB.open(DB_NAME, 1);
            req.onupgradeneeded = (e) => {
                const db = e.target.result;
                if (!db.objectStoreNames.contains(STORE)) {
                    db.createObjectStore(STORE, { keyPath: 'id' });
                }
            };
            req.onsuccess = (e) => resolve(e.target.result);
            req.onerror = (e) => reject(e);
        });
        return dbPromise;
    }

    async function add(project) {
        const db = await open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE, 'readwrite');
            tx.objectStore(STORE).add(project);
            tx.oncomplete = () => resolve();
            tx.onerror = (e) => reject(e);
            tx.onabort = (e) => reject(e);
        });
    }
    async function put(project) {
        const db = await open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE, 'readwrite');
            tx.objectStore(STORE).put(project);
            tx.oncomplete = () => resolve();
            tx.onerror = (e) => reject(e);
        });
    }
    async function getAll() {
        const db = await open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE, 'readonly');
            const req = tx.objectStore(STORE).getAll();
            req.onsuccess = () => resolve(req.result || []);
            req.onerror = (e) => reject(e);
        });
    }
    async function get(id) {
        const db = await open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE, 'readonly');
            const req = tx.objectStore(STORE).get(id);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = (e) => reject(e);
        });
    }
    async function remove(id) {
        const db = await open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE, 'readwrite');
            tx.objectStore(STORE).delete(id);
            tx.oncomplete = () => resolve();
            tx.onerror = (e) => reject(e);
        });
    }
    return { add, put, getAll, get, remove };
})();

const ProjectManager = (function () {
    const AUTOSAVE_KEY = 'douyin_autosave_project_id';
    let currentProjectId = null;
    let currentProjectName = '未命名项目';
    let autosaveTimer = null;
    let isDirty = false;
    let suspendAutosave = false;
    let dirtyRevision = 0;
    let saveInFlight = null;

    async function createUniqueProjectId(prefix = 'proj') {
        let id;
        do {
            id = prefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
        } while (await ProjectDB.get(id));
        return id;
    }

    function serializeState() {
        // Persist text currently being edited even when the editor has not blurred yet.
        if (window.ProjectSaveSync &&
            window.ProjectSaveSync.syncActiveTextEditor(state, document)) {
            markDirty();
        }
        return {
            background: JSON.parse(JSON.stringify(state.background)),
            pages: JSON.parse(JSON.stringify(state.pages)),
            currentPageId: state.currentPageId,
            guides: JSON.parse(JSON.stringify(state.guides || [])),
            snapEnabled: state.snapEnabled !== false
        };
    }

    function captureThumbnail() {
        return new Promise((resolve) => {
            const wrapper = document.querySelector(`.canvas-page-wrapper[data-page-id="${state.currentPageId}"]`);
            if (!wrapper || typeof html2canvas === 'undefined') return resolve('');
            const canvasNode = wrapper.querySelector('.cover-canvas');
            if (!canvasNode) return resolve('');
            const selected = canvasNode.querySelectorAll('.canvas-layer.selected');
            selected.forEach(el => el.classList.remove('selected'));
            const wrapActive = wrapper.classList.contains('active-page');
            wrapper.classList.remove('active-page');
            const oldShadow = canvasNode.style.boxShadow;
            canvasNode.style.boxShadow = 'none';
                        html2canvas(canvasNode, {
                scale: 0.35,
                useCORS: true,
                allowTaint: true,
                backgroundColor: null,
                onclone: (clonedDoc) => {
                    // 移除所有 <input type="color">，避免非法颜色值让 html2canvas 克隆时抛错
                    clonedDoc.querySelectorAll('input[type="color"]').forEach(el => {
                        const span = clonedDoc.createElement('span');
                        span.style.cssText = el.style.cssText;
                        if (el.parentNode) el.parentNode.replaceChild(span, el);
                    });
                }
            })
                .then(c => {
                    selected.forEach(el => el.classList.add('selected'));
                    if (wrapActive) wrapper.classList.add('active-page');
                    canvasNode.style.boxShadow = oldShadow;
                    resolve(c.toDataURL('image/jpeg', 0.7));
                })
                .catch(() => {
                    selected.forEach(el => el.classList.add('selected'));
                    if (wrapActive) wrapper.classList.add('active-page');
                    canvasNode.style.boxShadow = oldShadow;
                    resolve('');
                });
        });
    }


    // 运行期间持续保存纯项目数据；不依赖卸载阶段的异步任务。
    async function saveDataOnly() {
        if (!state) return false;
        if (saveInFlight) return saveInFlight;
        const projectName = currentProjectName;
        let data;
        try { data = serializeState(); }
        catch (error) { throw new Error('项目数据快照失败：' + (error && error.message ? error.message : error)); }
        const revision = dirtyRevision;
        const task = (async () => {
            const isNewProject = !currentProjectId;
            const projectId = currentProjectId || await createUniqueProjectId();
            const existing = isNewProject ? null : await ProjectDB.get(projectId);
            const now = Date.now();
            const record = {
                id: projectId, name: projectName,
                thumbnail: existing && existing.thumbnail || '',
                updatedAt: now, createdAt: existing && existing.createdAt || now,
                data: data
            };
            if (isNewProject) await ProjectDB.add(record);
            else await ProjectDB.put(record);
            if (!currentProjectId) currentProjectId = projectId;
            if (currentProjectId === projectId && dirtyRevision === revision) isDirty = false;
            if (currentProjectId === projectId) {
                try { localStorage.setItem(AUTOSAVE_KEY, projectId); }
                catch (storageError) { showProjectToast('项目数据已保存，但自动恢复标记写入失败。'); }
                updateProjectTitleUI();
            }
            return true;
        })();
        saveInFlight = task;
        try { return await task; }
        finally { if (saveInFlight === task) saveInFlight = null; }
    }

    async function save(silent = false) {
        if (!state) return false;
        if (saveInFlight) { try { await saveInFlight; } catch (pendingError) {} }
        const task = (async () => {
            const isNewProject = !currentProjectId;
            const targetId = currentProjectId || await createUniqueProjectId();
            try {
                const data = serializeState();
                const revision = dirtyRevision;
                const thumb = await captureThumbnail();
                const now = Date.now();
                const existing = isNewProject ? null : await ProjectDB.get(targetId);
                const record = {
                    id: targetId, name: currentProjectName,
                    thumbnail: thumb || (existing && existing.thumbnail) || '',
                    updatedAt: now, createdAt: existing && existing.createdAt || now,
                    data: data
                };
                if (isNewProject) await ProjectDB.add(record);
                else await ProjectDB.put(record);
                if (!currentProjectId) currentProjectId = targetId;
                if (currentProjectId === targetId && dirtyRevision === revision) isDirty = false;
                if (currentProjectId === targetId) {
                    try { localStorage.setItem(AUTOSAVE_KEY, targetId); }
                    catch (storageError) { showProjectToast('项目数据已保存，但自动恢复标记写入失败。'); }
                    updateProjectTitleUI();
                }
                if (!silent) showProjectToast('项目已保存 ✓');
                return true;
            } catch (error) {
                showProjectToast('保存失败，项目数据未确认写入：' + (error && error.message ? error.message : error));
                const hint = document.getElementById('autosave-hint');
                if (hint) hint.textContent = '保存失败，请重试';
                return false;
            }
        })();
        saveInFlight = task;
        try { return await task; }
        finally { if (saveInFlight === task) saveInFlight = null; }
    }

    async function saveAs() {
        if (saveInFlight) { try { await saveInFlight; } catch (pendingError) {} }
        const task = (async () => {
            const rawName = prompt('请输入新项目名称：', currentProjectName + ' 副本');
            if (rawName == null || !rawName.trim()) return false;
            const name = rawName.trim();
            let data;
            try { data = serializeState(); }
            catch (error) { showProjectToast('另存失败，当前项目未切换：' + (error && error.message ? error.message : error)); return false; }
            const revision = dirtyRevision;
            const newId = await createUniqueProjectId();
            try {
                const thumb = await captureThumbnail();
                const now = Date.now();
                await ProjectDB.add({
                    id: newId, name: name, thumbnail: thumb,
                    updatedAt: now, createdAt: now, data: data
                });
            } catch (error) {
                showProjectToast('另存失败，当前项目未切换：' + (error && error.message ? error.message : error));
                return false;
            }
            currentProjectId = newId;
            currentProjectName = name;
            isDirty = dirtyRevision !== revision;
            if (isDirty) scheduleAutosave();
            try { localStorage.setItem(AUTOSAVE_KEY, newId); }
            catch (storageError) { showProjectToast('副本已保存，但自动恢复标记写入失败；请从项目列表打开副本。'); }
            updateProjectTitleUI();
            showProjectToast('已另存为新项目 ✓');
            return true;
        })();
        saveInFlight = task;
        try { return await task; }
        finally { if (saveInFlight === task) saveInFlight = null; }
    }

    async function newProject() {
        if (saveInFlight) { try { await saveInFlight; } catch (pendingError) {} }
        const ok = confirm('新建项目会先保存当前项目，然后清空画布开始新项目。是否继续？');
        if (!ok) return false;
        if (isDirty) {
            try {
                const saved = await save(true);
                if (saved !== true) {
                    showProjectToast('当前项目未能确认保存，已取消新建；原画布保持不变。');
                    return false;
                }
            } catch (error) {
                showProjectToast('保存失败，已取消新建；原画布保持不变：' + (error && error.message ? error.message : error));
                return false;
            }
        }
        currentProjectId = null;
        currentProjectName = '未命名项目';

        state.background = JSON.parse(JSON.stringify(window.DEFAULT_BACKGROUND));
        state.pages = [{
            id: 'page-1',
            title: '第 1 页',
            layers: [{
                id: 'layer-1', type: 'text', content: '双击插入光标编辑文本',
                fontSize: '32px', fontFamily: 'sans-serif', color: '#ffffff',
                bgColor: 'transparent', bold: true, italic: false, underline: false,
                strike: false, align: 'center', vertical: false,
                letterSpacing: 0, lineHeight: 1.2, opacity: 1,
                effectClass: 'effect-viral', x: 30, y: 200, width: 300, height: 120,
                rotation: 0, flipH: false, flipV: false
            }]
        }];
        state.currentPageId = 'page-1';
        state.selectedLayerId = 'layer-1';
        state.selectedLayerIds = ['layer-1'];
        state.editingLayerId = null;
        state.guides = [];
        state.snapEnabled = true;
        state.history.stack = [];
        state.history.pointer = -1;
        state.history.record();

        if (typeof renderAll === 'function') renderAll();
        isDirty = true;
        dirtyRevision++;
        scheduleAutosave();
        updateProjectTitleUI();
        showProjectToast('已新建项目');
        return true;
    }

    async function openProject(id) {
        let proj;
        try {
            proj = await ProjectDB.get(id);
        } catch (error) {
            showProjectToast('项目数据库读取失败，当前画布未切换：' + (error && error.message ? error.message : error));
            return false;
        }
        if (!proj) return false;
        try {
            if (!proj.data || !Array.isArray(proj.data.pages) || !proj.data.background) {
                throw new Error('项目数据结构不完整');
            }
            if (typeof window.buildNativeExportBundle !== 'function') throw new Error('资源完整性检查模块未就绪');
            const resourceCheck = await window.buildNativeExportBundle({
                stateSnapshot: {
                    pages: JSON.parse(JSON.stringify(proj.data.pages)),
                    background: JSON.parse(JSON.stringify(proj.data.background)),
                    currentPageId: proj.data.currentPageId,
                    guides: JSON.parse(JSON.stringify(proj.data.guides || [])),
                    snapEnabled: proj.data.snapEnabled !== false
                },
                projectId: proj.id,
                projectName: proj.name,
                brandSnapshot: window.BrandManager && BrandManager.data ? JSON.parse(JSON.stringify(BrandManager.data)) : null
            });
            if (!resourceCheck || !Array.isArray(resourceCheck.missing)) throw new Error('资源完整性检查未返回有效结果');
            if (resourceCheck.missing.length) {
                const details = resourceCheck.missing.slice(0, 8).map(item =>
                    (item.kind || '资源') + '：' + (item.family || item.assetId || item.customId || item.styleId || item.effectId || '') +
                    (item.reason ? '（' + item.reason + '）' : '')
                ).join('\n');
                const more = resourceCheck.missing.length > 8 ? '\n……另有 ' + (resourceCheck.missing.length - 8) + ' 项' : '';
                alert('目标项目存在缺失素材或字体，已阻止切换；当前画布保持不变。\n\n' + details + more);
                return false;
            }
        } catch (error) {
            showProjectToast('项目资源检查失败，已阻止切换；当前画布保持不变：' + (error && error.message ? error.message : error));
            return false;
        }
        if (saveInFlight) { try { await saveInFlight; } catch (pendingError) {} }
        if (isDirty) {
            const saveFirst = confirm('当前项目有未保存修改。\n确定：先保存并切换。\n取消：进入下一步，选择是否放弃修改。');
            if (saveFirst) {
                const saved = await save(true);
                if (saved !== true) {
                    showProjectToast('保存未能确认完成，已取消切换；当前项目保持不变。');
                    return false;
                }
            } else {
                const discard = confirm('确定放弃当前项目的未保存修改并切换到另一个项目吗？\n确定：放弃未保存修改并切换。\n取消：留在当前项目。');
                if (!discard) {
                    showProjectToast('已取消切换，当前项目保持不变。');
                    return false;
                }
            }
        }

        let rollback;
        try {
            rollback = {
                background: JSON.parse(JSON.stringify(state.background)),
                pages: JSON.parse(JSON.stringify(state.pages)),
                currentPageId: state.currentPageId,
                guides: JSON.parse(JSON.stringify(state.guides || [])),
                snapEnabled: state.snapEnabled,
                selectedLayerId: state.selectedLayerId,
                selectedLayerIds: JSON.parse(JSON.stringify(state.selectedLayerIds || [])),
                editingLayerId: state.editingLayerId,
                historyStack: JSON.parse(JSON.stringify(state.history.stack || [])),
                historyPointer: state.history.pointer,
                currentProjectId: currentProjectId,
                currentProjectName: currentProjectName,
                isDirty: isDirty
            };
        } catch (error) {
            showProjectToast('无法建立项目切换回滚快照，已取消切换。');
            return false;
        }

        suspendAutosave = true;
        try {
            const nextPages = JSON.parse(JSON.stringify(proj.data.pages));
            if (!Array.isArray(nextPages) || !nextPages.length) throw new Error('项目页面数据为空或无效');
            const nextBackground = normalizeBackground(JSON.parse(JSON.stringify(proj.data.background)));
            const nextGuides = JSON.parse(JSON.stringify(proj.data.guides || []));
            state.background = nextBackground;
            state.pages = nextPages;
            state.currentPageId = proj.data.currentPageId || state.pages[0].id;
            state.guides = nextGuides;
            state.snapEnabled = proj.data.snapEnabled !== false;
            state.selectedLayerIds = [];
            state.selectedLayerId = null;
            state.editingLayerId = null;
            state.history.stack = [];
            state.history.pointer = -1;
            state.history.record();

            if (typeof renderAll === 'function') renderAll();
            if (window.Guides) Guides.renderGuides();

            currentProjectId = proj.id;
            currentProjectName = proj.name;
            isDirty = false;
            closeProjectPanel();
            updateProjectTitleUI();
            suspendAutosave = false;
            try { localStorage.setItem(AUTOSAVE_KEY, proj.id); } catch (storageError) {
                showProjectToast('项目已打开，但自动恢复标记写入失败。');
            }
            try { showProjectToast('已打开「' + proj.name + '」'); } catch (toastError) {}
            return true;
        } catch (error) {
            state.background = rollback.background;
            state.pages = rollback.pages;
            state.currentPageId = rollback.currentPageId;
            state.guides = rollback.guides;
            state.snapEnabled = rollback.snapEnabled;
            state.selectedLayerId = rollback.selectedLayerId;
            state.selectedLayerIds = rollback.selectedLayerIds;
            state.editingLayerId = rollback.editingLayerId;
            state.history.stack = rollback.historyStack;
            state.history.pointer = rollback.historyPointer;
            currentProjectId = rollback.currentProjectId;
            currentProjectName = rollback.currentProjectName;
            isDirty = rollback.isDirty;
            suspendAutosave = false;
            try {
                if (typeof renderAll === 'function') renderAll();
                if (window.Guides) Guides.renderGuides();
            } catch (renderError) {
                if (window.Utils && Utils.log) Utils.log.error('[Projects] 回滚后重绘失败', renderError);
            }
            if (isDirty) scheduleAutosave();
            showProjectToast('打开项目失败，已恢复切换前的画布：' + (error && error.message ? error.message : error));
            return false;
        }
    }

    async function duplicateProject(id) {
        const proj = await ProjectDB.get(id);
        if (!proj) return;
        const copy = {
            ...proj,
            id: await createUniqueProjectId(),
            name: proj.name + ' 副本',
            createdAt: Date.now(),
            updatedAt: Date.now()
        };
        await ProjectDB.add(copy);
        renderProjectList();
        showProjectToast('项目已复制');
    }

    async function renameProject(id) {
        const proj = await ProjectDB.get(id);
        if (!proj) return;
        const name = prompt('输入新名称：', proj.name);
        if (!name) return;
        proj.name = name.trim();
        proj.updatedAt = Date.now();
        await ProjectDB.put(proj);
        if (id === currentProjectId) {
            currentProjectName = proj.name;
            updateProjectTitleUI();
        }
        renderProjectList();
    }

    async function deleteProject(id) {
        const proj = await ProjectDB.get(id);
        if (!proj) return;
        if (!confirm(`确定删除项目「${proj.name}」？该操作不可恢复。`)) return;
        await ProjectDB.remove(id);
        if (id === currentProjectId) {
            currentProjectId = null;
            currentProjectName = '未命名项目';
            updateProjectTitleUI();
        }
        renderProjectList();
    }

    function markDirty() {
        isDirty = true;
        dirtyRevision++;
        scheduleAutosave();
    }

    function scheduleAutosave() {
        if (suspendAutosave) return;
        if (autosaveTimer) clearTimeout(autosaveTimer);
        autosaveTimer = setTimeout(async () => {
            if (!isDirty || suspendAutosave) return;
            const hint = document.getElementById('autosave-hint');
            try {
                await saveDataOnly();
                if (hint && !isDirty) hint.textContent = '已自动保存 ' + new Date().toLocaleTimeString();
                if (isDirty) scheduleAutosave();
            } catch (error) {
                if (hint) hint.textContent = '自动保存失败：' + (error && error.message ? error.message : error);
                showProjectToast('自动保存失败，修改仍保留在当前页面；正在等待重试。');
                scheduleAutosave();
            }
        }, 5000);
    }

    function hookStateChange() {
        if (state.__projectHooked) return;
        state.__projectHooked = true;
        const origSaveState = state.saveState.bind(state);
        state.saveState = function () {
            origSaveState();
            markDirty();
            scheduleAutosave();
        };
    }

    function updateProjectTitleUI() {
        const el = document.getElementById('project-title');
        if (el) el.textContent = currentProjectName;
    }

    let toastTimer = null;
    function showProjectToast(msg) {
        let el = document.getElementById('project-toast');
        if (!el) {
            el = document.createElement('div');
            el.id = 'project-toast';
            el.className = 'bg-toast';
            document.body.appendChild(el);
        }
        el.textContent = msg;
        void el.offsetWidth;
        el.classList.add('show');
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
    }

    function openProjectPanel() {
        const panel = document.getElementById('project-panel');
        if (!panel) return;
        panel.style.display = 'flex';
        renderProjectList();
    }
    function closeProjectPanel() {
        const panel = document.getElementById('project-panel');
        if (panel) panel.style.display = 'none';
    }

    async function renderProjectList() {
        const list = document.getElementById('project-list');
        if (!list) return;
        list.innerHTML = '<div class="project-empty">加载中…</div>';
        const items = await ProjectDB.getAll();
        items.sort((a, b) => b.updatedAt - a.updatedAt);
        list.innerHTML = '';
        if (items.length === 0) {
            list.innerHTML = '<div class="project-empty">还没有保存过项目<br><small>点「保存」或「另存为」创建第一个项目</small></div>';
            return;
        }
        const currentId = currentProjectId;
        items.forEach(proj => {
            const card = document.createElement('div');
            card.className = 'project-card' + (proj.id === currentId ? ' current' : '');
            card.innerHTML = `
                <div class="pc-thumb" style="${proj.thumbnail ? `background-image:url(${proj.thumbnail})` : ''}"></div>
                <div class="pc-info">
                    <div class="pc-name" title="${proj.name}">${proj.name}</div>
                    <div class="pc-time">${new Date(proj.updatedAt).toLocaleString()}</div>
                </div>
                <div class="pc-actions">
                    <button class="pc-btn" data-act="open" title="打开"><i class="fa-solid fa-folder-open"></i></button>
                    <button class="pc-btn" data-act="copy" title="复制"><i class="fa-solid fa-copy"></i></button>
                    <button class="pc-btn" data-act="rename" title="重命名"><i class="fa-solid fa-pen"></i></button>
                    <button class="pc-btn danger" data-act="delete" title="删除"><i class="fa-solid fa-trash"></i></button>
                </div>
            `;
            card.addEventListener('click', (e) => {
                const btn = e.target.closest('.pc-btn');
                if (!btn) {
                    if (e.target.closest('.pc-actions')) return;
                    openProject(proj.id);
                    return;
                }
                e.stopPropagation();
                const act = btn.dataset.act;
                if (act === 'open') openProject(proj.id);
                else if (act === 'copy') duplicateProject(proj.id);
                else if (act === 'rename') renameProject(proj.id);
                else if (act === 'delete') deleteProject(proj.id);
            });
            list.appendChild(card);
        });
    }

    async function restoreLastProject(lastId) {
        try {
            // 自动恢复必须等到资源库、特效、字体和品牌数据完成启动读取。
            const readiness = [
                window.__stickersModuleReady,
                window.__effectsLibraryReady,
                window.__fontManagerReady,
                window.__brandManagerReady
            ];
            if (readiness.some(item => !item || typeof item.then !== 'function')) {
                throw new Error('启动资源模块尚未全部就绪，已跳过自动恢复');
            }
            const readyResults = await Promise.all(readiness);
            if (readyResults.some(result => result === false)) {
                throw new Error('启动资源模块初始化失败，已跳过自动恢复');
            }

            const proj = await ProjectDB.get(lastId);
            if (!proj) return;
            if (!proj.data || !Array.isArray(proj.data.pages) || !proj.data.pages.length || !proj.data.background) {
                throw new Error('项目数据结构不完整');
            }
            if (typeof window.buildNativeExportBundle !== 'function') {
                throw new Error('资源完整性检查模块未就绪');
            }
            const snapshot = {
                pages: JSON.parse(JSON.stringify(proj.data.pages)),
                background: JSON.parse(JSON.stringify(proj.data.background)),
                currentPageId: proj.data.currentPageId,
                guides: JSON.parse(JSON.stringify(proj.data.guides || [])),
                snapEnabled: proj.data.snapEnabled !== false
            };
            const resourceCheck = await window.buildNativeExportBundle({
                stateSnapshot: snapshot,
                projectId: proj.id,
                projectName: proj.name,
                brandSnapshot: window.BrandManager && BrandManager.data
                    ? JSON.parse(JSON.stringify(BrandManager.data))
                    : null
            });
            if (!resourceCheck || !Array.isArray(resourceCheck.missing)) {
                throw new Error('资源完整性检查未返回有效结果');
            }
            if (resourceCheck.missing.length) {
                const details = resourceCheck.missing.slice(0, 8).map(item =>
                    (item.kind || '资源') + '：' + (item.family || item.assetId || item.customId || item.styleId || item.effectId || '') +
                    (item.reason ? '（' + item.reason + '）' : '')
                ).join('\\n');
                const more = resourceCheck.missing.length > 8 ? '\\n……另有 ' + (resourceCheck.missing.length - 8) + ' 项' : '';
                alert('上次项目存在缺失素材或字体，已阻止自动恢复。原项目数据未删除，仍可通过项目管理检查或修复。\\n\\n' + details + more);
                return;
            }

            const rollback = {
                background: JSON.parse(JSON.stringify(state.background)),
                pages: JSON.parse(JSON.stringify(state.pages)),
                currentPageId: state.currentPageId,
                guides: JSON.parse(JSON.stringify(state.guides || [])),
                snapEnabled: state.snapEnabled,
                selectedLayerId: state.selectedLayerId,
                selectedLayerIds: JSON.parse(JSON.stringify(state.selectedLayerIds || [])),
                editingLayerId: state.editingLayerId,
                historyStack: JSON.parse(JSON.stringify(state.history.stack || [])),
                historyPointer: state.history.pointer,
                currentProjectId,
                currentProjectName,
                isDirty
            };
            suspendAutosave = true;
            try {
                state.background = normalizeBackground(snapshot.background);
                state.pages = snapshot.pages;
                state.currentPageId = snapshot.currentPageId || state.pages[0]?.id;
                state.guides = snapshot.guides;
                state.snapEnabled = snapshot.snapEnabled;
                state.selectedLayerIds = [];
                state.selectedLayerId = null;
                state.editingLayerId = null;
                state.history.stack = [];
                state.history.pointer = -1;
                state.history.record();
                if (typeof renderAll === 'function') renderAll();
                if (window.Guides) Guides.renderGuides();
                currentProjectId = proj.id;
                currentProjectName = proj.name;
                updateProjectTitleUI();
            } catch (loadError) {
                state.background = rollback.background;
                state.pages = rollback.pages;
                state.currentPageId = rollback.currentPageId;
                state.guides = rollback.guides;
                state.snapEnabled = rollback.snapEnabled;
                state.selectedLayerId = rollback.selectedLayerId;
                state.selectedLayerIds = rollback.selectedLayerIds;
                state.editingLayerId = rollback.editingLayerId;
                state.history.stack = rollback.historyStack;
                state.history.pointer = rollback.historyPointer;
                currentProjectId = rollback.currentProjectId;
                currentProjectName = rollback.currentProjectName;
                isDirty = rollback.isDirty;
                try {
                    if (typeof renderAll === 'function') renderAll();
                    if (window.Guides) Guides.renderGuides();
                } catch (renderError) {
                    console.warn('启动恢复回滚重绘失败：', renderError);
                }
                throw loadError;
            } finally {
                suspendAutosave = false;
            }
        } catch (error) {
            console.warn('启动自动恢复已安全跳过：', error);
            showProjectToast('上次项目未自动恢复：' + (error && error.message ? error.message : error) + '。原项目数据仍保留。');
        }
    }

    function init() {
        hookStateChange();

        const btnProjects = document.getElementById('btn-projects');
        if (btnProjects) btnProjects.addEventListener('click', openProjectPanel);

        const btnClose = document.getElementById('project-panel-close');
        if (btnClose) btnClose.addEventListener('click', closeProjectPanel);
        const panel = document.getElementById('project-panel');
        if (panel) {
            panel.addEventListener('click', (e) => {
                if (e.target === panel) closeProjectPanel();
            });
        }

        // Ctrl+S / Cmd+S：复用项目管理器现有 save()，不另造保存链路。
        // 即使焦点位于文本编辑区，也允许用户主动保存整个项目。
        if (!window.__projectSaveShortcutBound) {
            window.__projectSaveShortcutBound = true;
            document.addEventListener('keydown', (e) => {
                if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey ||
                    String(e.key).toLowerCase() !== 's') return;
                e.preventDefault();
                if (e.repeat) return;
                save();
            });
        }

        const btnSave = document.getElementById('btn-save-project');
        if (btnSave) btnSave.addEventListener('click', () => save());
        const btnSaveAs = document.getElementById('btn-saveas-project');
        if (btnSaveAs) btnSaveAs.addEventListener('click', saveAs);
        const btnNew = document.getElementById('btn-new-project');
        if (btnNew) btnNew.addEventListener('click', newProject);

                const lastId = localStorage.getItem(AUTOSAVE_KEY);
        if (lastId) setTimeout(() => restoreLastProject(lastId), 0);
        updateProjectTitleUI();

        document.addEventListener('visibilitychange', () => {
            if (document.hidden && isDirty && !suspendAutosave) {
                saveDataOnly().catch(error => {
                    const hint = document.getElementById('autosave-hint');
                    if (hint) hint.textContent = '后台保存失败：' + (error && error.message ? error.message : error);
                });
            }
        });

        window.addEventListener('pagehide', () => {
            if (isDirty && !suspendAutosave) {
                // 最后一次尽力保存；可靠性由运行期间持续自动保存保障，而非依赖卸载事件。
                saveDataOnly().catch(() => {});
            }
        });

        window.addEventListener('beforeunload', (e) => {
            if (isDirty && !suspendAutosave) {
                e.preventDefault();
                e.returnValue = '';
            }
        });
    }

    return {
        init,
        save,
        saveDataOnly,
        saveAs,
        newProject,
        openProject,
        openPanel: openProjectPanel,
        closePanel: closeProjectPanel,
        markDirty,
        scheduleAutosave,
        getCurrentId: () => currentProjectId,
        getName: () => currentProjectName,
        isDirty: () => isDirty
    };
})();

window.ProjectManager = ProjectManager;