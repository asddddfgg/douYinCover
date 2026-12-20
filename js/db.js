// Database & Presets
const DB = { presets: [] };
function assertBackdropRestoreUnlocked() {
    const key = 'douyin_local_backup_center_pending_restore_v1';
    let raw;
    try { raw = localStorage.getItem(key); }
    catch (_) { throw new Error('无法确认底衬恢复状态，暂时禁止修改底衬。请打开本地备份中心检查。'); }
    if (raw !== null) {
        let journal;
        try { journal = JSON.parse(raw); }
        catch (_) { throw new Error('底衬恢复状态记录异常，暂时禁止修改底衬。请打开本地备份中心恢复保护版本。'); }
        const validCategories = ['effects', 'backdrops', 'style_packs'];
        const validPhases = ['applying', 'rollback-required', 'completed', 'rolled-back'];
        if (!journal || typeof journal !== 'object' || Array.isArray(journal) ||
            journal.version !== 1 || !validCategories.includes(journal.category) ||
            !validPhases.includes(journal.phase)) {
            throw new Error('底衬恢复状态记录无法识别，暂时禁止修改底衬。请打开本地备份中心检查。');
        }
        if ((journal.category === 'backdrops' || journal.category === 'style_packs') &&
            (journal.phase === 'applying' || journal.phase === 'rollback-required')) {
            throw new Error('相关恢复尚未完成。请先打开本地备份中心，恢复对应的保护版本，再继续编辑底衬。');
        }
    }

    // A portable JSON import spans two IndexedDB databases. Until its
    // journal is resolved, block ordinary writes to either backdrop store.
    let importRaw;
    try { importRaw = localStorage.getItem('douyin_backdrop_portable_import_v1'); }
    catch (_) { throw new Error('无法确认底衬导入状态，暂时禁止修改底衬。请刷新页面后检查导入恢复状态。'); }
    if (importRaw !== null) {
        let importJournal;
        try { importJournal = JSON.parse(importRaw); }
        catch (_) { throw new Error('底衬导入状态记录损坏，暂时禁止修改底衬。请刷新页面检查恢复状态。'); }
        if (!importJournal || importJournal.version !== 1 ||
            typeof importJournal.id !== 'string' ||
            !['applying', 'committed'].includes(importJournal.phase)) {
            throw new Error('底衬导入状态记录无法识别，暂时禁止修改底衬。请刷新页面检查恢复状态。');
        }
        throw new Error('底衬 JSON 导入或恢复尚未完成，暂时禁止修改底衬。请等待恢复完成后重试。');
    }
}

async function withBackdropWriteLock(task) {
    const locks = globalThis.navigator && globalThis.navigator.locks;
    if (!locks || typeof locks.request !== 'function') {
        // Backdrop restore itself requires Web Locks; without it, only the
        // journal guard remains relevant because a restore cannot start.
        assertBackdropRestoreUnlocked();
        return task();
    }
    return locks.request('local-backup-center-restore-v1', {
        mode: 'exclusive',
        ifAvailable: true
    }, async lock => {
        if (!lock) {
            throw new Error('另一个窗口正在执行底衬恢复或续清理，请等待完成后重试。');
        }
        assertBackdropRestoreUnlocked();
        return task();
    });
}


// ============================================================
// 底衬自定义上传存储（IndexedDB，永久保存）
// ============================================================
const BackdropDB = (function () {
    let dbPromise = null;
    function openDB() {
        if (dbPromise) return dbPromise;
        dbPromise = new Promise((resolve, reject) => {
            const req = indexedDB.open('douyin_backdrops_db', 1);
            req.onupgradeneeded = (e) => {
                const db = e.target.result;
                if (!db.objectStoreNames.contains('backdrops')) {
                    db.createObjectStore('backdrops', { keyPath: 'id', autoIncrement: true });
                }
            };
            req.onsuccess = (e) => resolve(e.target.result);
            req.onerror = (e) => reject(e);
        });
        return dbPromise;
    }

            async function addBackdrop(name, dataUrl, isMask = false) {
        return withBackdropWriteLock(async () => {
            const db = await openDB();
            return new Promise((resolve, reject) => {
                const tx = db.transaction('backdrops', 'readwrite');
                const store = tx.objectStore('backdrops');
                let insertedId = null;
                const allReq = store.getAll();
                allReq.onsuccess = () => {
                    const versions = (allReq.result || []).filter(item => item.name === name);
                    const version = versions.reduce((max, item) => Math.max(max, Number(item.version) || 1), 0) + 1;
                    const req = store.add({ name, dataUrl, isMask: !!isMask, version, createdAt: Date.now() });
                    req.onsuccess = () => { insertedId = req.result; };
                    req.onerror = () => reject(req.error || new Error('图片底衬保存失败'));
                };
                allReq.onerror = () => reject(allReq.error || new Error('图片底衬版本读取失败'));
                tx.oncomplete = () => resolve(insertedId);
                tx.onerror = () => reject(tx.error || new Error('图片底衬保存失败'));
                tx.onabort = () => reject(tx.error || new Error('图片底衬保存已取消'));
            });
        });
    }

    async function getAllBackdrops() {
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction('backdrops', 'readonly');
            const req = tx.objectStore('backdrops').getAll();
            req.onsuccess = () => resolve((req.result || []).filter(item => !item.backupArchived && !item.deletedAt && !item.portableImportId));
            req.onerror = (e) => reject(e);
        });
    }

    async function getBackdropById(id) {
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction('backdrops', 'readonly');
            const req = tx.objectStore('backdrops').get(id);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = (e) => reject(e);
        });
    }

    async function upsertBackdropByName(name, dataUrl, isMask = true) {
        // 兼容旧调用名：现在只追加新版本，绝不原地覆盖任何已被项目引用的记录。
        return withBackdropWriteLock(async () => {
            const db = await openDB();
            return new Promise((resolve, reject) => {
                const tx = db.transaction('backdrops', 'readwrite');
                const store = tx.objectStore('backdrops');
                let insertedId = null;
                const getAllReq = store.getAll();
                getAllReq.onsuccess = () => {
                    const versions = (getAllReq.result || []).filter(it => it.name === name);
                    const version = versions.reduce((max, item) => Math.max(max, Number(item.version) || 1), 0) + 1;
                    const addReq = store.add({ name, dataUrl, isMask: !!isMask, version, createdAt: Date.now() });
                    addReq.onsuccess = () => { insertedId = addReq.result; };
                    addReq.onerror = () => reject(addReq.error || new Error('图片底衬版本保存失败'));
                };
                getAllReq.onerror = () => reject(getAllReq.error || new Error('图片底衬版本读取失败'));
                tx.oncomplete = () => resolve(insertedId);
                tx.onerror = () => reject(tx.error || new Error('图片底衬版本保存失败'));
                tx.onabort = () => reject(tx.error || new Error('图片底衬版本保存已取消'));
            });
        });
    }

    async function markBackdropDeleted(id) {
        return withBackdropWriteLock(async () => {
            const db = await openDB();
            return new Promise((resolve, reject) => {
                const tx = db.transaction('backdrops', 'readwrite');
                const store = tx.objectStore('backdrops');
                let found = false;
                const req = store.get(id);
                req.onsuccess = () => {
                    const item = req.result;
                    if (!item) return;
                    found = true;
                    item.deletedAt = Date.now();
                    item.updatedAt = item.deletedAt;
                    const putReq = store.put(item);
                    putReq.onerror = () => reject(putReq.error || new Error('图片底衬删除标记写入失败'));
                };
                req.onerror = () => reject(req.error || new Error('图片底衬删除标记读取失败'));
                tx.oncomplete = () => resolve(found);
                tx.onerror = () => reject(tx.error || new Error('图片底衬删除标记失败'));
                tx.onabort = () => reject(tx.error || new Error('图片底衬删除操作已取消'));
            });
        });
    }




        return { addBackdrop, getAllBackdrops, getBackdropById, markBackdropDeleted, upsertBackdropByName };
})();
window.BackdropDB = BackdropDB;


// ============================================================
// 特效库 IndexedDB 存储（替代 localStorage 的 douyin_custom_effects_v3）
// ============================================================
function assertEffectsRestoreUnlocked() {
    const key = 'douyin_local_backup_center_pending_restore_v1';
    let raw;
    try { raw = localStorage.getItem(key); }
    catch (_) {
        throw new Error('无法确认特效恢复状态，暂时禁止修改特效。请打开本地备份中心检查。');
    }
    if (raw === null) return;
    let journal;
    try { journal = JSON.parse(raw); }
    catch (_) {
        throw new Error('特效恢复状态记录异常，暂时禁止修改特效。请打开本地备份中心检查。');
    }
    const categories = ['effects', 'backdrops', 'style_packs'];
    const phases = ['applying', 'rollback-required', 'completed', 'rolled-back'];
    if (!journal || typeof journal !== 'object' || Array.isArray(journal) ||
        journal.version !== 1 || !categories.includes(journal.category) ||
        !phases.includes(journal.phase)) {
        throw new Error('无法确认特效恢复状态，暂时禁止修改特效。请打开本地备份中心检查。');
    }
    if ((journal.category === 'effects' || journal.category === 'style_packs') &&
        (journal.phase === 'applying' || journal.phase === 'rollback-required')) {
        throw new Error('相关恢复尚未完成，暂时禁止修改特效。请先在本地备份中心完成恢复或恢复保护版本。');
    }
}

async function withEffectsWriteLock(task) {
    const locks = globalThis.navigator && globalThis.navigator.locks;
    if (!locks || typeof locks.request !== 'function') {
        // The restore implementation itself requires Web Locks, so without
        // that API no restore can begin; the journal check still fails closed.
        assertEffectsRestoreUnlocked();
        return task();
    }
    return locks.request('local-backup-center-restore-v1', {
        mode: 'exclusive',
        ifAvailable: true
    }, async lock => {
        if (!lock) {
            throw new Error('另一个窗口正在执行特效恢复或续清理，请等待完成后重试。');
        }
        assertEffectsRestoreUnlocked();
        return task();
    });
}

const EffectsDB = (function () {
    const DB_NAME = 'douyin_effects_db';
    const STORE = 'effects';
    let dbPromise = null;

    function openDB() {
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

    async function getAllEffects() {
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE, 'readonly');
            const req = tx.objectStore(STORE).getAll();
            req.onsuccess = () => resolve(req.result || []);
            req.onerror = (e) => reject(e);
        });
    }

    async function putEffect(effect) {
        return withEffectsWriteLock(async () => {
            const db = await openDB();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(STORE, 'readwrite');
                tx.objectStore(STORE).put(effect);
                tx.oncomplete = () => resolve(effect.id);
                tx.onerror = () => reject(tx.error || new Error('特效保存失败'));
                tx.onabort = () => reject(tx.error || new Error('特效保存已取消'));
            });
        });
    }

    async function putEffectsBatch(effects) {
        if (!Array.isArray(effects)) throw new TypeError('特效批量数据必须是数组');
        if (effects.length === 0) return 0;
        return withEffectsWriteLock(async () => {
            const db = await openDB();
            return new Promise((resolve, reject) => {
                let settled = false;
                const tx = db.transaction(STORE, 'readwrite');
                const store = tx.objectStore(STORE);
                tx.oncomplete = () => {
                    if (settled) return;
                    settled = true;
                    resolve(effects.length);
                };
                tx.onerror = () => {
                    if (settled) return;
                    settled = true;
                    reject(tx.error || new Error('特效批量保存失败'));
                };
                tx.onabort = () => {
                    if (settled) return;
                    settled = true;
                    reject(tx.error || new Error('特效批量保存已取消'));
                };
                try {
                    effects.forEach(effect => {
                        if (!effect || typeof effect !== 'object' || typeof effect.id !== 'string' || !effect.id) {
                            throw new TypeError('特效记录缺少有效 ID');
                        }
                        store.put(effect);
                    });
                } catch (error) {
                    try { tx.abort(); } catch (_) {}
                    if (!settled) {
                        settled = true;
                        reject(error);
                    }
                }
            });
        });
    }

    async function addEffectsBatch(effects) {
        if (!Array.isArray(effects)) throw new TypeError('特效批量数据必须是数组');
        if (effects.length === 0) return 0;
        return withEffectsWriteLock(async () => {
            const db = await openDB();
            return new Promise((resolve, reject) => {
                let settled = false;
                const tx = db.transaction(STORE, 'readwrite');
                const store = tx.objectStore(STORE);
                tx.oncomplete = () => {
                    if (settled) return;
                    settled = true;
                    resolve(effects.length);
                };
                tx.onerror = () => {
                    if (settled) return;
                    settled = true;
                    reject(tx.error || new Error('特效批量导入失败'));
                };
                tx.onabort = () => {
                    if (settled) return;
                    settled = true;
                    reject(tx.error || new Error('特效批量导入已取消'));
                };
                try {
                    effects.forEach(effect => {
                        if (!effect || typeof effect !== 'object' || typeof effect.id !== 'string' || !effect.id) {
                            throw new TypeError('特效记录缺少有效 ID');
                        }
                        store.add(effect);
                    });
                } catch (error) {
                    try { tx.abort(); } catch (_) {}
                    if (!settled) {
                        settled = true;
                        reject(error);
                    }
                }
            });
        });
    }

    async function deleteEffect(id) {
        return withEffectsWriteLock(async () => {
            const db = await openDB();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(STORE, 'readwrite');
                tx.objectStore(STORE).delete(id);
                tx.oncomplete = () => resolve();
                tx.onerror = () => reject(tx.error || new Error('特效删除失败'));
                tx.onabort = () => reject(tx.error || new Error('特效删除已取消'));
            });
        });
    }

    async function clearAll() {
        return withEffectsWriteLock(async () => {
            const db = await openDB();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(STORE, 'readwrite');
                tx.objectStore(STORE).clear();
                tx.oncomplete = () => resolve();
                tx.onerror = () => reject(tx.error || new Error('特效清空失败'));
                tx.onabort = () => reject(tx.error || new Error('特效清空已取消'));
            });
        });
    }

    return { getAllEffects, putEffect, putEffectsBatch, addEffectsBatch, deleteEffect, clearAll };
})();
window.EffectsDB = EffectsDB;

// ============================================================
// 用户自定义 CSS 底衬工坊（独立 IndexedDB；不与图片底衬/特效共库）
// ============================================================
const CustomBackdropStyleDB = (function () {
    const DB_NAME = 'douyin_custom_backdrop_styles_db';
    const STORE = 'styles';
    let dbPromise = null;
    function openDB() {
        if (dbPromise) return dbPromise;
        dbPromise = new Promise((resolve, reject) => {
            const req = indexedDB.open(DB_NAME, 1);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error || new Error('底衬工坊数据库打开失败'));
        });
        return dbPromise;
    }
    async function getAll() {
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const req = db.transaction(STORE, 'readonly').objectStore(STORE).getAll();
            req.onsuccess = () => resolve(req.result || []);
            req.onerror = () => reject(req.error);
        });
    }
    async function put(item) {
        return withBackdropWriteLock(async () => {
            const db = await openDB();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(STORE, 'readwrite');
                tx.objectStore(STORE).add(item);
                tx.oncomplete = () => resolve(item.id);
                tx.onerror = () => reject(tx.error || new Error('底衬保存失败'));
                tx.onabort = () => reject(tx.error || new Error('底衬保存已取消'));
            });
        });
    }

    async function markDeleted(id) {
        return withBackdropWriteLock(async () => {
            const db = await openDB();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(STORE, 'readwrite');
                const store = tx.objectStore(STORE);
                const req = store.get(id);
                req.onsuccess = () => {
                    const item = req.result;
                    if (!item) return;
                    item.deletedAt = Date.now();
                    item.updatedAt = item.deletedAt;
                    store.put(item);
                };
                req.onerror = () => reject(req.error || new Error('底衬删除标记读取失败'));
                tx.oncomplete = () => resolve(true);
                tx.onerror = () => reject(tx.error || new Error('底衬删除标记写入失败'));
                tx.onabort = () => reject(tx.error || new Error('底衬删除操作已取消'));
            });
        });
    }

    return { getAll, put, markDeleted };
})();
window.CustomBackdropStyleDB = CustomBackdropStyleDB;
