/* Phase-zero quarantine database inventory and explicit per-database cleanup.
 * Only databases in the reserved restore namespace are eligible. No records are read.
 */
(() => {
  'use strict';
  const PREFIX = '__phase0_restore__';
  const NAME_PATTERN = /^__phase0_restore__[A-Za-z0-9_-]{1,36}__[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const fail = message => { throw new Error(message); };
  async function list() {
    if (!globalThis.indexedDB || typeof indexedDB.databases !== 'function') fail('当前浏览器不支持安全枚举IndexedDB数据库；为避免误删，已停止。');
    const databases = await indexedDB.databases();
    return databases.filter(item => item && typeof item.name === 'string' && item.name.startsWith(PREFIX) && NAME_PATTERN.test(item.name)).map(item => item.name).sort();
  }
  async function deleteOne(name, confirmation) {
    if (typeof name !== 'string' || !NAME_PATTERN.test(name)) fail('数据库名称不属于受控隔离库命名空间，拒绝删除。');
    if (confirmation !== name) fail('确认名称不匹配，未删除任何数据库。');
    if (!(await list()).includes(name)) fail('隔离数据库已不存在或不再符合安全识别规则，未执行删除。');
    await new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase(name);
      request.onblocked = () => {
        const status = typeof document !== 'undefined' && document.getElementById('backdrop-phase0-quarantine-status');
        if (status) status.textContent = '删除请求正在等待其他标签页关闭该隔离数据库连接；尚未确认删除完成。请勿重复点击。';
      };
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error || new Error('删除隔离数据库失败。'));
    });
    return Object.freeze({ deleted: true, name });
  }
  globalThis.BackdropPhase0Quarantine = Object.freeze({ list, deleteOne, isManagedName: name => typeof name === 'string' && NAME_PATTERN.test(name) });
  function initUI() {
    if (!document.body || document.getElementById('backdrop-phase0-quarantine-launcher')) return;
    const make = (tag, attrs, value) => {
      const node = document.createElement(tag);
      for (const [key, item] of Object.entries(attrs || {})) {
        if (key === 'style') node.style.cssText = item;
        else node.setAttribute(key, String(item));
      }
      if (value !== undefined) node.textContent = value;
      return node;
    };
    const launcher = make('button', { id: 'backdrop-phase0-quarantine-launcher', type: 'button', style: 'position:fixed;right:16px;bottom:62px;z-index:2147482999;padding:9px 13px;border:1px solid #64748b;border-radius:7px;background:#fff;color:#172033;cursor:pointer;box-shadow:0 3px 12px #0003;' }, '隔离数据库管理');
    const panel = make('section', { role: 'dialog', 'aria-modal': 'true', 'aria-label': '隔离数据库管理', style: 'display:none;position:fixed;z-index:2147483001;inset:5%;background:#fff;color:#172033;border:1px solid #94a3b8;border-radius:12px;box-shadow:0 18px 60px #0006;padding:18px;overflow:auto;font:14px/1.5 system-ui,sans-serif;' });
    const heading = make('h2', { style: 'margin:0 0 8px;font-size:20px;' }, '阶段0隔离数据库管理');
    const warning = make('p', { style: 'padding:10px;background:#fff7ed;border:1px solid #fdba74;border-radius:8px;white-space:pre-wrap;' }, '这里只列出本工具专用命名空间中的隔离数据库；不读取记录内容，也不触碰原项目数据库。\n列表无法单凭名称判断数据库是完整恢复还是失败后留下的不完整现场。删除不可撤销；删除前请核对恢复结果。每次只允许逐个删除，并须输入完整数据库名称确认。');
    const status = make('p', { id: 'backdrop-phase0-quarantine-status', role: 'status', style: 'white-space:pre-wrap;overflow-wrap:anywhere;' }, '尚未读取隔离数据库清单。');
    const listBox = make('div', { style: 'display:grid;gap:10px;' });
    const actions = make('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin:14px 0;' });
    const refresh = make('button', { type: 'button' }, '刷新隔离库清单');
    const close = make('button', { type: 'button' }, '关闭');
    actions.append(refresh, close); panel.append(heading, warning, actions, status, listBox); document.body.append(launcher, panel);
    async function refreshList() {
      refresh.disabled = true; listBox.replaceChildren(); status.textContent = '正在枚举隔离数据库名称；不会读取任何记录。';
      try {
        const names = await list();
        if (!names.length) { status.textContent = '未发现符合严格命名规则的隔离数据库。'; return; }
        status.textContent = '发现 ' + names.length + ' 个隔离数据库。状态不会根据名称推断，请逐个核对后再决定是否清理。';
        for (const name of names) {
          const row = make('div', { style: 'border:1px solid #cbd5e1;border-radius:8px;padding:10px;display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap;' });
          const label = make('code', { style: 'overflow-wrap:anywhere;flex:1;min-width:240px;' }, name);
          const remove = make('button', { type: 'button' }, '删除此隔离库');
          remove.addEventListener('click', async () => {
            const typed = window.prompt('删除不可撤销。请完整输入要删除的隔离数据库名称：', name);
            if (typed === null) return;
            if (typed !== name) { status.textContent = '输入名称不匹配，未删除任何数据库。'; return; }
            if (!window.confirm('最后确认：永久删除这个隔离数据库？\n' + name + '\n原项目数据库不会被删除。')) return;
            remove.disabled = true; status.textContent = '正在删除指定隔离数据库；请勿关闭页面。';
            try { await deleteOne(name, typed); status.textContent = '已确认删除隔离数据库：' + name; await refreshList(); }
            catch (error) { status.textContent = '删除未完成：' + (error && error.message ? error.message : String(error)); remove.disabled = false; }
          });
          row.append(label, remove); listBox.append(row);
        }
      } catch (error) { status.textContent = '无法安全读取隔离数据库清单：' + (error && error.message ? error.message : String(error)); }
      finally { refresh.disabled = false; }
    }
    launcher.addEventListener('click', () => { panel.style.display = 'block'; refreshList(); });
    refresh.addEventListener('click', refreshList); close.addEventListener('click', () => { panel.style.display = 'none'; });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initUI, { once: true }); else initUI();
})();