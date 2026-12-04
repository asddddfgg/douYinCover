/* ============================================================
   native-export-client.js
   与本机 native-export 服务通信。没有 token 时整体不可用，业务侧走原有导出。
   ============================================================ */
(function (w) {
  const PORT_KEY = 'douyin_native_export_port';
  const TOKEN_KEY = 'douyin_native_export_token';
  const sentFontKeys = new Set();
  const sentAssetKeys = new Set();
  const sentBackdropKeys = new Set();
  const sentBgImageKeys = new Set();

  function readConfig() {
    const q = new URLSearchParams(w.location.search || '');
    let port = q.get('nativeExportPort') || '';
    let token = q.get('nativeExportToken') || '';
    try {
      if (!port) port = w.sessionStorage.getItem(PORT_KEY) || '';
      if (!token) token = w.sessionStorage.getItem(TOKEN_KEY) || '';
      if (port) w.sessionStorage.setItem(PORT_KEY, port);
      if (token) w.sessionStorage.setItem(TOKEN_KEY, token);
    } catch (e) {}
    return { port: Number(port) || 0, token: token || '' };
  }

  function baseUrl() {
    const cfg = readConfig();
    return cfg.port ? 'http://127.0.0.1:' + cfg.port : '';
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

  function prepareForCache(bundle) {
    const copy = Object.assign({}, bundle);
    copy.fonts = (bundle.fonts || []).map(f => {
      const key = f.cacheKey || (f.assetId + ':' + (f.dataLength || String(f.data || '').length));
      if (!sentFontKeys.has(key)) return f;
      return Object.assign({}, f, { data: null, dataLength: f.dataLength || String(f.data || '').length });
    });
    copy.assets = (bundle.assets || []).map(a => {
      if (!a.cacheKey || !sentAssetKeys.has(a.cacheKey)) return a;
      return Object.assign({}, a, { data: null, dataLength: String(a.data || '').length });
    });
    copy.backdrops = (bundle.backdrops || []).map(b => {
      if (!b.cacheKey || !sentBackdropKeys.has(b.cacheKey)) return b;
      return Object.assign({}, b, { dataUrl: null, dataLength: String(b.dataUrl || '').length });
    });
    copy.backgroundImages = (bundle.backgroundImages || []).map(b => {
      if (!b.cacheKey || !sentBgImageKeys.has(b.cacheKey)) return b;
      return Object.assign({}, b, { dataUrl: null, dataLength: String(b.dataUrl || '').length });
    });
    if (bundle.background && bundle.background.imageUrl) {
      const match = copy.backgroundImages.find(x => String(x.customImageId) === String(bundle.background.customImageId));
      if (match && match.dataUrl === null) {
        const bg = Object.assign({}, bundle.background, { imageUrl: '' });
        if (bg.__v2 && bg.__v2.base) bg.__v2 = Object.assign({}, bg.__v2, { base: Object.assign({}, bg.__v2.base, { imageUrl: '' }) });
        copy.background = bg;
      }
    }
    copy.pages = (bundle.pages || []).map(p => {
      if (!p || !p.bg || !p.bg.imageUrl) return p;
      const match = copy.backgroundImages.find(x => String(x.customImageId) === String(p.bg.customImageId));
      if (!match || match.dataUrl !== null) return p;
      const bg = Object.assign({}, p.bg, { imageUrl: '' });
      if (bg.__v2 && bg.__v2.base) bg.__v2 = Object.assign({}, bg.__v2, { base: Object.assign({}, bg.__v2.base, { imageUrl: '' }) });
      return Object.assign({}, p, { bg });
    });
    return copy;
  }

  function rememberFonts(bundle) {
    for (const f of (bundle.fonts || [])) {
      if (!f || !f.data) continue;
      sentFontKeys.add(f.cacheKey || (f.assetId + ':' + (f.dataLength || String(f.data || '').length)));
    }
    for (const a of (bundle.assets || [])) if (a && a.data && a.cacheKey) sentAssetKeys.add(a.cacheKey);
    for (const b of (bundle.backdrops || [])) if (b && b.dataUrl && b.cacheKey) sentBackdropKeys.add(b.cacheKey);
    for (const b of (bundle.backgroundImages || [])) if (b && b.dataUrl && b.cacheKey) sentBgImageKeys.add(b.cacheKey);
  }

  async function exportBundle(bundle, options = {}) {
    const scale = Math.max(1, Math.min(3, Number(options.scale) || 2));
    let body = JSON.stringify({ bundle: prepareForCache(bundle), scale });
    try {
      const result = await request('/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        timeout: options.timeout || 240000
      });
      rememberFonts(bundle);
      return result;
    } catch (e) {
      // 服务重启后内存字体缓存会丢；自动补发完整字体重试一次。
      if (e && String(e.code || '').endsWith('_CACHE_MISS')) {
        body = JSON.stringify({ bundle, scale });
        const result = await request('/export', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          timeout: options.timeout || 240000
        });
        rememberFonts(bundle);
        return result;
      }
      throw e;
    }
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
    readConfig
  };
})(window);
