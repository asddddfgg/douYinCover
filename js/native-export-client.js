/* ============================================================
   native-export-client.js
   与本机 Chromium 服务通信。没有有效 Token 时所有正式导出均停止，不回退旧渲染。
   ============================================================ */
(function (w) {
  const PORT_KEY = 'douyin_native_export_port';
  const TOKEN_KEY = 'douyin_native_export_token';

  function readConfig() {
    const q = new URLSearchParams(w.location.search || '');
    const hash = new URLSearchParams((w.location.hash || '').replace(/^#/, ''));
    let port = q.get('nativeExportPort') || hash.get('nativeExportPort') || '';
    let token = q.get('nativeExportToken') || hash.get('nativeExportToken') || '';
    try {
      if (!port) port = w.sessionStorage.getItem(PORT_KEY) || '';
      if (!token) token = w.sessionStorage.getItem(TOKEN_KEY) || '';
      if (port) w.sessionStorage.setItem(PORT_KEY, port);
      if (token) w.sessionStorage.setItem(TOKEN_KEY, token);
      // 凭证仅在首次启动时从 URL query/fragment 读取，随后立即移出地址栏。
      if (q.has('nativeExportPort') || q.has('nativeExportToken') ||
          hash.has('nativeExportPort') || hash.has('nativeExportToken')) {
        q.delete('nativeExportPort');
        q.delete('nativeExportToken');
        hash.delete('nativeExportPort');
        hash.delete('nativeExportToken');
        const cleanQuery = q.toString();
        const cleanHash = hash.toString();
        w.history.replaceState(null, '', w.location.pathname +
          (cleanQuery ? '?' + cleanQuery : '') + (cleanHash ? '#' + cleanHash : ''));
      }
    } catch (e) {}
    return { port: Number(port) || 0, token: token || '' };
  }

  function isConfigured() {
    const cfg = readConfig();
    return !!(cfg.port && cfg.token);
  }

  async function request(pathname, options = {}) {
    const cfg = readConfig();
    if (!cfg.port || !cfg.token) throw Object.assign(new Error('原生导出服务未启动'), { code: 'NOT_CONFIGURED' });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeout || 180000);
    try {
      const res = await fetch('http://127.0.0.1:' + cfg.port + pathname, {
        method: options.method || 'GET',
        headers: Object.assign({
          'Authorization': 'Bearer ' + cfg.token
        }, options.headers || {}),
        body: options.body,
        signal: controller.signal
      });
      const text = await res.text();
      let data = null;
      try { data = JSON.parse(text); } catch (e) { data = { raw: text }; }
      if (!res.ok) {
        const err = new Error(data && (data.reason || data.code) || ('HTTP ' + res.status));
        err.code = data && data.code || 'HTTP_ERROR';
        err.status = res.status;
        err.upstreamStatus = data && data.upstreamStatus;
        err.diagnostics = data && data.diagnostics || null;
        err.missing = data && data.missing;
        throw err;
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  async function available() {
    if (!isConfigured()) return false;
    try {
      const data = await request('/auth-check', { timeout: 4000 });
      return !!(data && data.authenticated);
    } catch (e) {
      return false;
    }
  }

  async function exportBundle(bundle, options = {}) {
    const scale = Math.max(1, Math.min(3, Number(options.scale) || 2));
    // Chromium 使用隔离的临时 BrowserContext；每次导出都从空资源库开始。
    // 因此必须发送完整资源，不能复用旧 native 服务的进程内资源缓存协议。
    const body = JSON.stringify({ bundle, scale });
    return await request('/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      timeout: options.timeout || 240000
    });
  }

  function base64ToBlob(base64, type = 'image/png') {
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type });
  }

  async function buildBundle(options) {
    if (typeof w.buildNativeExportBundle !== 'function') {
      throw Object.assign(new Error('bundle 构建器未加载'), { code: 'BUNDLE_BUILDER_MISSING' });
    }
    return await w.buildNativeExportBundle(options);
  }

  w.NativeExport = {
    isConfigured,
    available,
    exportBundle,
    buildBundle,
    base64ToBlob,
    readConfig,
    request
  };
  // 页面加载时立即把启动参数转入 sessionStorage，并从地址栏移除随机 Token。
  readConfig();

  // 页面打开期间向本机服务发送轻量心跳；页面关闭后服务会在 3 分钟无心跳时自动退出。
  let heartbeatTimer = null;
  function startHeartbeat() {
    if (heartbeatTimer || !isConfigured()) return;
    const beat = () => request('/heartbeat', { timeout: 4000 }).catch(() => {});
    beat();
    heartbeatTimer = w.setInterval(beat, 30000);
  }
  startHeartbeat();
})(window);
