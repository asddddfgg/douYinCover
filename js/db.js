// Database & Presets
const DB = { presets: [] };
function assertBackdropRestoreUnlocked() {
    const key = 'douyin_local_backup_center_pending_restore_v1';
    let raw;
    try { raw = localStorage.getItem(key); }
    catch (_) { throw new Error('无法确认底衬恢复状态，暂时禁止修改底衬。请打开本地备份中心检查。'); }
    if (raw === null) return;
    let journal;
    try { journal = JSON.parse(raw); }
    catch (_) { throw new Error('底衬恢复状态记录异常，暂时禁止修改底衬。请打开本地备份中心恢复保护版本。'); }
    if (!journal || journal.version !== 1 || journal.category !== 'backdrops' ||
        !['applying', 'rollback-required', 'completed', 'rolled-back'].includes(journal.phase)) {
        throw new Error('底衬恢复状态记录无法识别，暂时禁止修改底衬。请打开本地备份中心检查。');
    }
    if (journal.phase === 'applying' || journal.phase === 'rollback-required') {
        throw new Error('底衬恢复尚未完成。请先打开本地备份中心，恢复对应的保护版本，再继续编辑。');
    }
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

            async function addBackdrop(name, dataUrl, isMask = false) {          // ⭐ 加了第三个参数
    assertBackdropRestoreUnlocked();
    const db = await openDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction('backdrops', 'readwrite');
        const store = tx.objectStore('backdrops');
        const allReq = store.getAll();
        allReq.onsuccess = () => {
            const versions = (allReq.result || []).filter(item => item.name === name);
            const version = versions.reduce((max, item) => Math.max(max, Number(item.version) || 1), 0) + 1;
            const req = store.add({
                name: name, dataUrl: dataUrl, isMask: !!isMask,
                version: version, createdAt: Date.now()
            });
            req.onsuccess = () => resolve(req.result);
            req.onerror = (e) => reject(e);
        };
        allReq.onerror = (e) => reject(e);
        tx.onerror = (e) => reject(e);
    });
}

    async function getAllBackdrops() {
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction('backdrops', 'readonly');
            const req = tx.objectStore('backdrops').getAll();
            req.onsuccess = () => resolve((req.result || []).filter(item => !item.backupArchived && !item.deletedAt));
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

    async function deleteBackdrop(id) {
        assertBackdropRestoreUnlocked();
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction('backdrops', 'readwrite');
            const req = tx.objectStore('backdrops').delete(id);
            req.onsuccess = () => resolve();
            req.onerror = (e) => reject(e);
        });
    }


    async function upsertBackdropByName(name, dataUrl, isMask = true) {
        // 兼容旧调用名：现在只追加新版本，绝不原地覆盖任何已被项目引用的记录。
        assertBackdropRestoreUnlocked();
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction('backdrops', 'readwrite');
            const store = tx.objectStore('backdrops');
            const getAllReq = store.getAll();
            getAllReq.onsuccess = () => {
                const versions = (getAllReq.result || []).filter(it => it.name === name);
                const version = versions.reduce((max, item) => Math.max(max, Number(item.version) || 1), 0) + 1;
                const addReq = store.add({
                    name: name, dataUrl: dataUrl, isMask: !!isMask,
                    version: version, createdAt: Date.now()
                });
                addReq.onsuccess = () => resolve(addReq.result);
                addReq.onerror = e => reject(e);
            };
            getAllReq.onerror = e => reject(e);
            tx.onerror = e => reject(e);
        });
    }

    async function markBackdropDeleted(id) {
        assertBackdropRestoreUnlocked();
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction('backdrops', 'readwrite');
            const store = tx.objectStore('backdrops');
            const req = store.get(id);
            req.onsuccess = () => {
                const item = req.result;
                if (!item) { resolve(false); return; }
                item.deletedAt = Date.now();
                item.updatedAt = item.deletedAt;
                const putReq = store.put(item);
                putReq.onerror = () => reject(putReq.error || new Error('图片底衬删除标记写入失败'));
            };
            req.onerror = () => reject(req.error || new Error('图片底衬删除标记读取失败'));
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => reject(tx.error || new Error('图片底衬删除标记事务失败'));
            tx.onabort = () => reject(tx.error || new Error('图片底衬删除标记事务已取消'));
        });
    }


        return { addBackdrop, getAllBackdrops, getBackdropById, deleteBackdrop, markBackdropDeleted, upsertBackdropByName };
})();



// ============================================================
// 特效库 IndexedDB 存储（替代 localStorage 的 douyin_custom_effects_v3）
// ============================================================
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
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE, 'readwrite');
            const req = tx.objectStore(STORE).put(effect);
            req.onsuccess = () => resolve(req.result);
            req.onerror = (e) => reject(e);
        });
    }

    async function deleteEffect(id) {
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE, 'readwrite');
            const req = tx.objectStore(STORE).delete(id);
            req.onsuccess = () => resolve();
            req.onerror = (e) => reject(e);
        });
    }

    async function clearAll() {
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE, 'readwrite');
            const req = tx.objectStore(STORE).clear();
            req.onsuccess = () => resolve();
            req.onerror = (e) => reject(e);
        });
    }

    return { getAllEffects, putEffect, deleteEffect, clearAll };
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
        assertBackdropRestoreUnlocked();
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE, 'readwrite');
            tx.objectStore(STORE).add(item);
            tx.oncomplete = () => resolve(item.id);
            tx.onerror = () => reject(tx.error || new Error('底衬保存失败'));
            tx.onabort = () => reject(tx.error || new Error('底衬保存已取消'));
        });
    }
    async function update(item) {
        assertBackdropRestoreUnlocked();
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE, 'readwrite');
            tx.objectStore(STORE).put(item);
            tx.oncomplete = () => resolve(item.id);
            tx.onerror = () => reject(tx.error || new Error('底衬更新失败'));
            tx.onabort = () => reject(tx.error || new Error('底衬更新已取消'));
        });
    }
    async function markDeleted(id) {
        assertBackdropRestoreUnlocked();
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE, 'readwrite');
            const store = tx.objectStore(STORE);
            const req = store.get(id);
            req.onsuccess = () => {
                const item = req.result;
                if (!item) { resolve(false); return; }
                item.deletedAt = Date.now();
                item.updatedAt = item.deletedAt;
                store.put(item);
            };
            req.onerror = () => reject(req.error || new Error('底衬删除标记读取失败'));
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => reject(tx.error || new Error('底衬删除标记写入失败'));
            tx.onabort = () => reject(tx.error || new Error('底衬删除操作已取消'));
        });
    }
    return { getAll, put, update, delete: deleteItem, markDeleted };
})();
window.CustomBackdropStyleDB = CustomBackdropStyleDB;
