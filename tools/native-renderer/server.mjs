import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createAiSecretStore } from './ai-secret-store.mjs';
import { sanitizeDiagnostic } from './diagnostic-sanitizer.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const HOST = '127.0.0.1';
const MAX_BODY = 96 * 1024 * 1024;
const TOKEN = crypto.randomBytes(32).toString('hex');
const MIME = new Map([
  ['.html','text/html; charset=utf-8'],['.js','text/javascript; charset=utf-8'],
  ['.css','text/css; charset=utf-8'],['.json','application/json; charset=utf-8'],
  ['.svg','image/svg+xml'],['.png','image/png'],['.jpg','image/jpeg'],
  ['.jpeg','image/jpeg'],['.webp','image/webp'],['.gif','image/gif'],['.avif','image/avif'],['.ico','image/x-icon'],['.woff','font/woff'],
  ['.woff2','font/woff2'],['.ttf','font/ttf'],['.otf','font/otf']
]);

let browser;
let closing = false;
let lastClientHeartbeat = Date.now();
const IDLE_SHUTDOWN_MS = 180000;
const AI_BODY_MAX = 2 * 1024 * 1024;
const aiSecrets = createAiSecretStore();

function send(res, status, value, headers = {}) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers
  });
  res.end(body);
}
function allowedHost(req, port) {
  return req.headers.host === HOST + ':' + port;
}
function allowedOrigin(req) {
  const origin = req.headers.origin;
  // The editor intentionally retains its file:// origin; its opaque Origin is authorized only with the random bearer token.
  return !origin || origin === 'null' || origin === 'http://' + HOST + ':' + server.address().port;
}
function cors(req) {
  const origin = req.headers.origin;
  return origin === 'null'
    ? { 'Access-Control-Allow-Origin': 'null', 'Vary': 'Origin' }
    : origin === 'http://' + HOST + ':' + server.address().port
      ? { 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin' } : {};
}
function authorized(req) {
  const value = req.headers.authorization || '';
  const supplied = value.startsWith('Bearer ') ? value.slice(7) : '';
  const a = Buffer.from(supplied);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
async function readJson(req, maxBytes = MAX_BODY) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error('request too large'), { status: 413 });
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const CUSTOM_BACKDROP_MAIN_PROPS = new Set([
  'background','background-color','background-image','background-size',
  'background-position','background-repeat','border','border-color',
  'border-width','border-style','border-radius','box-shadow','clip-path',
  'filter','outline','outline-color','outline-width','outline-style','mix-blend-mode',
  'background-position-x','background-position-y','background-repeat-x','background-repeat-y','background-attachment','background-origin','background-clip','border-top-color','border-top-width','border-top-style','border-right-color','border-right-width','border-right-style','border-bottom-color','border-bottom-width','border-bottom-style','border-left-color','border-left-width','border-left-style','outline-offset'
]);
const CUSTOM_BACKDROP_PSEUDO_PROPS = new Set([
  'content','background','background-color','background-image','background-size',
  'background-position','background-repeat','inset','top','right','bottom','left',
  'width','height','border','border-color','border-width','border-style',
  'border-radius','box-shadow','clip-path','opacity','transform','transform-origin',
  'background-position-x','background-position-y','background-repeat-x','background-repeat-y','background-attachment','background-origin','background-clip'
]);
function validateCustomBackdropDeclarations(raw, pseudo = false) {
  if (typeof raw !== 'string' || raw.length > 5000 || /[{}<>\\]/.test(raw) ||
      /@import|url\s*\(|expression\s*\(|javascript\s*:|behavior\s*:|var\s*\(/i.test(raw)) return false;
  const allowed = pseudo ? CUSTOM_BACKDROP_PSEUDO_PROPS : CUSTOM_BACKDROP_MAIN_PROPS;
  const parts = raw.split(';').map(x => x.trim()).filter(Boolean);
  if (!parts.length) return false;
  return parts.every(part => {
    const i = part.indexOf(':');
    if (i <= 0) return false;
    const prop = part.slice(0, i).trim().toLowerCase();
    const value = part.slice(i + 1).trim();
    if (!allowed.has(prop) || !value || value.length > 1000) return false;
    if (prop === 'content' && !/^(?:"[^"<>]*"|'[^'<>]*'|none|normal)$/i.test(value)) return false;
    return true;
  });
}
function validateCustomBackdropStyles(bundle) {
  const styles = Array.isArray(bundle.customBackdropStyles) ? bundle.customBackdropStyles : [];
  const ids = new Set();
  for (const item of styles) {
    if (!item || typeof item.id !== 'string' || !/^bcs-[a-z0-9-]{8,80}$/i.test(item.id) ||
        ids.has(item.id) || !validateCustomBackdropDeclarations(item.css, false) ||
        (item.before && !validateCustomBackdropDeclarations(item.before, true)) ||
        (item.after && !validateCustomBackdropDeclarations(item.after, true))) {
      throw Object.assign(new Error('自定义 CSS 底衬资源不安全或格式无效'), { status: 400 });
    }
    ids.add(item.id);
  }
  for (const page of bundle.pages) {
    for (const layer of (page.layers || [])) {
      if (layer && layer.backdrop && layer.backdrop.type === 'custom-css' &&
          (!layer.backdrop.customStyleId || !ids.has(layer.backdrop.customStyleId))) {
        throw Object.assign(new Error('项目引用的自定义 CSS 底衬未随导出资源包提供'), { status: 422 });
      }
    }
  }
}

function validateBundle(bundle) {
  if (!bundle || bundle.version !== 1 || !Array.isArray(bundle.pages) || !bundle.pages.length) {
    throw Object.assign(new Error('无效或空项目 Bundle'), { status: 400 });
  }
  if (Array.isArray(bundle.missing) && bundle.missing.length) {
    throw Object.assign(new Error('项目资源不完整，已阻止导出'), { status: 422, details: bundle.missing });
  }
  const ids = new Set(bundle.pages.map(p => p && p.id).filter(Boolean));
  if (ids.size !== bundle.pages.length || bundle.pages.some(p => !Array.isArray(p.layers))) {
    throw Object.assign(new Error('页面数据结构无效'), { status: 400 });
  }
  validateCustomBackdropStyles(bundle);
  return true;
}
async function installResources(page, bundle) {
  await page.evaluate(async (data) => {
    const open = (name, version, stores) => new Promise((resolve, reject) => {
      const req = indexedDB.open(name, version);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const [store, options] of stores) {
          if (!db.objectStoreNames.contains(store)) db.createObjectStore(store, options);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const putAll = async (name, storeName, records, keyPath, autoIncrement = false) => {
      if (!records.length) return;
      const db = await open(name, 1, [[storeName, { keyPath, autoIncrement }]]);
      await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        for (const item of records) tx.objectStore(storeName).put(item);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    };
    const assets = (data.assets || []).map(a => ({
      id: a.id, type: a.type, name: a.name || '', data: a.data,
      tags: [], source: 'native-export', colorable: false, createdAt: Date.now()
    }));
    await putAll('douyin_assets_db', 'assets', assets, 'id');
    const backdrops = (data.backdrops || []).map(x => ({
      id: Number(x.customId), name: x.name || '', dataUrl: x.dataUrl,
      isMask: !!x.isMask, createdAt: Date.now()
    }));
    await putAll('douyin_backdrops_db', 'backdrops', backdrops, 'id');
    await putAll('douyin_effects_db', 'effects', data.effects || [], 'id');
    if (!window.CustomBackdropWorkshop || typeof CustomBackdropWorkshop.installExternal !== 'function') {
      throw new Error('自定义底衬工坊模块未加载');
    }
    CustomBackdropWorkshop.installExternal(data.customBackdropStyles || []);
    for (const item of (data.customBackdropStyles || [])) {
      if (!CustomBackdropWorkshop.has(item.id)) throw new Error('自定义底衬注册失败：' + item.id);
    }
    const styleRules = [];
    for (const item of (data.customBackdropStyles || [])) {
      const selector = '.layer-backdrop[data-custom-backdrop-style="' + item.id + '"]';
      styleRules.push(selector + '{' + item.css + '}');
      if (item.before) styleRules.push(selector + '::before{position:absolute;pointer-events:none;content:"";' + item.before + '}');
      if (item.after) styleRules.push(selector + '::after{position:absolute;pointer-events:none;content:"";' + item.after + '}');
    }
    const customBackdropStyleTag = document.createElement('style');
    customBackdropStyleTag.id = 'native-export-custom-backdrop-styles';
    customBackdropStyleTag.textContent = styleRules.join('\n');
    document.head.appendChild(customBackdropStyleTag);
    // app 初始化时可能已把空特效库载入内存；同步更新运行时缓存，确保自定义特效可被 renderEffectCss 命中。
    window.__effectsCustomListCache = data.effects || [];
    for (const font of (data.fonts || [])) {
      if (!font.data) continue;
      const familyNames = [...new Set([font.family, ...(font.aliases || [])].filter(Boolean))];
      let buffer;
      try {
        const response = await fetch(font.data);
        if (!response.ok) throw new Error('字体数据读取失败');
        buffer = await response.arrayBuffer();
      } catch (error) {
        throw new Error('字体文件读取失败：' + (familyNames[0] || font.assetId || 'unknown'));
      }
      for (const family of familyNames) {
        try {
          const face = new FontFace(family, buffer.slice(0));
          await face.load();
          document.fonts.add(face);
          window.__loadedCustomFonts = window.__loadedCustomFonts || {};
          window.__loadedCustomFonts[family] = true;
        } catch (error) {
          throw new Error('字体加载失败：' + family);
        }
      }
    }
    await document.fonts.ready;
  }, bundle);
}
async function renderBundle(bundle, scale) {
  validateBundle(bundle);
  if (!browser || !browser.isConnected()) browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1600, height: 1000 },
    deviceScaleFactor: scale,
    serviceWorkers: 'block'
  });
  const page = await context.newPage();
  page.setDefaultTimeout(60000);
  const consoleErrors = [];
  const blockedExternalRequests = [];
  const localOrigin = 'http://' + HOST + ':' + server.address().port;
  await context.route('**/*', route => {
    const requestUrl = new URL(route.request().url());
    if (requestUrl.origin === localOrigin || requestUrl.protocol === 'data:' || requestUrl.protocol === 'blob:') {
      return route.continue();
    }
    blockedExternalRequests.push(requestUrl.origin);
    return route.abort('blockedbyclient');
  });
  page.on('pageerror', error => consoleErrors.push(String(error.message || error)));
  try {
    await page.goto('http://' + HOST + ':' + server.address().port + '/index.html', {
      waitUntil: 'domcontentloaded', timeout: 60000
    });
    await page.waitForFunction(async () => {
      if (!window.state || typeof window.renderCanvas !== 'function' || !document.querySelector('.canvas-container')) return false;
      if (!window.__brandManagerReady || typeof window.__brandManagerReady.then !== 'function') return false;
      const brandReady = await window.__brandManagerReady;
      if (brandReady !== true) throw new Error('BrandManager 初始化失败');
      if (!window.__stickersModuleReady || typeof window.__stickersModuleReady.then !== 'function') return false;
      const stickersReady = await window.__stickersModuleReady;
      if (stickersReady !== true) throw new Error('贴纸资产模块初始化失败');
      if (!window.__fontManagerReady || typeof window.__fontManagerReady.then !== 'function') return false;
      const fontsReady = await window.__fontManagerReady;
      if (fontsReady !== true) throw new Error('字体模块初始化失败');
      // 等待应用自己的 AssetRegistry 完成 DB schema 初始化与初始缓存读取，
      // 避免渲染服务抢先创建一个缺少项目索引的同版本数据库。
      if (!window.AssetRegistry || typeof AssetRegistry.init !== 'function') return false;
      await AssetRegistry.init();
      if (!window.__backdropWorkshopReady || typeof window.__backdropWorkshopReady.then !== 'function') return false;
      const backdropWorkshopReady = await window.__backdropWorkshopReady;
      if (backdropWorkshopReady !== true) throw new Error('自定义底衬工坊初始化失败');
      if (!window.__effectsLibraryReady || typeof window.__effectsLibraryReady.then !== 'function') return false;
      const effectsReady = await window.__effectsLibraryReady;
      if (effectsReady !== true) throw new Error('特效库初始化失败');
      return AssetRegistry.isReady();
    }, null, { timeout: 60000 });
    await installResources(page, bundle);
    const result = await page.evaluate(async (data) => {
      const clone = value => JSON.parse(JSON.stringify(value));
      state.background = clone(data.background || {});
      if (data.brand && window.BrandManager) BrandManager.data = clone(data.brand);
      state.pages = clone(data.pages);
      // AssetRegistry 的资产在新 Chromium 上下文中有新的 Blob 生命周期。
      // 先按持久 assetId 取回原始 data，再让原生 renderCanvas 渲染，绝不沿用旧上下文 blob: URL。
      let hydratedAssetCount = 0;
      for (const page of state.pages) {
        for (const layer of (page.layers || [])) {
          if (!layer || !layer.assetId) continue;
          if (!window.AssetRegistry || typeof AssetRegistry.get !== 'function') {
            throw new Error('图层引用了资产，但 AssetRegistry 不可用：' + layer.assetId);
          }
          const asset = await AssetRegistry.get(layer.assetId);
          if (!asset || typeof asset.data !== 'string' || !asset.data) {
            throw new Error('图层引用的资产不存在或内容为空：' + layer.assetId);
          }
          layer.content = asset.data;
          hydratedAssetCount++;
        }
      }
      // createBackdropElement 先同步读取 backdropCache；把本次 bundle 的底衬快照预热到该缓存，
      // 避免 renderCanvas 后异步 IndexedDB 回调晚于截图时机。
      if (typeof backdropCache !== 'undefined' && Array.isArray(data.backdrops)) {
        for (const item of data.backdrops) {
          if (item && item.customId != null && item.dataUrl) backdropCache[item.customId] = item.dataUrl;
        }
      }
      state.currentPageId = data.pages[0].id;
      state.guides = [];
      state.selectedLayerId = null;
      state.selectedLayerIds = [];
      state.editingLayerId = null;
      state.history.stack = [];
      state.history.pointer = -1;
      if (typeof renderCanvas !== 'function') throw new Error('renderCanvas 不可用');
      renderCanvas();
      // PNG 形状蒙版可能需要异步解码后着色；必须等原应用的异步回调真正写入背景图，
      // 否则截图可能只得到底色而丢失蒙版形状。
      for (const p of data.pages) {
        for (const layer of (p.layers || [])) {
          if (!layer || !layer.backdrop || layer.backdrop.type !== 'custom' || !layer.backdrop.isMask) continue;
          const selector = '.canvas-layer[data-id="' + CSS.escape(layer.id) + '"] .layer-backdrop';
          const backdrop = document.querySelector(selector);
          if (!backdrop) throw new Error('自定义蒙版底衬未生成：' + layer.id);
          const deadline = performance.now() + 10000;
          while (getComputedStyle(backdrop).backgroundImage === 'none') {
            if (performance.now() >= deadline) throw new Error('自定义蒙版底衬着色超时：' + layer.id);
            await new Promise(resolve => requestAnimationFrame(resolve));
          }
        }
      }
      await document.fonts.ready;
      for (const font of (data.fonts || [])) {
        const names = [font.family, ...(font.aliases || [])].filter(Boolean);
        for (const family of names) {
          if (!document.fonts.check('16px ' + JSON.stringify(family))) {
            throw new Error('字体加载未生效：' + family);
          }
        }
      }
      // draw 图层由 Doodle 在独立 Canvas 上绘制；明确触发重绘并等待帧完成。
      const hasDrawLayers = data.pages.some(p => (p.layers || []).some(layer => layer && layer.type === 'draw'));
      if (hasDrawLayers) {
        if (!window.Doodle || typeof Doodle.redrawDrawLayers !== 'function') {
          throw new Error('项目包含涂鸦图层，但 Doodle 渲染模块不可用');
        }
        Doodle.redrawDrawLayers();
      }
      const images = Array.from(document.querySelectorAll('.cover-canvas img'));
      await Promise.all(images.map(img => img.decode().catch(() => {
        throw new Error('图片加载失败：' + (img.currentSrc || img.src || 'unknown'));
      })));
      // assetId-backed sticker layers must reach the actual editor DOM as decoded images.
      for (const p of data.pages) {
        for (const layer of (p.layers || [])) {
          if (!layer) continue;
          const layerEl = document.querySelector('.canvas-layer[data-id="' + CSS.escape(layer.id) + '"]');
          if (layer.type === 'sticker' && layer.assetId && layer.stickerType !== 'emoji') {
            const image = layerEl && layerEl.querySelector('img');
            if (!image || !image.complete || !image.naturalWidth) {
              throw new Error('贴纸资产未进入实际画布：' + layer.id);
            }
          }
          if (layer.backdrop && layer.backdrop.type === 'custom') {
            const backdrop = layerEl && layerEl.querySelector('.layer-backdrop');
            if (!backdrop || getComputedStyle(backdrop).backgroundImage === 'none') {
              throw new Error('自定义底衬未进入实际画布：' + layer.id);
            }
          }
          if (layer.backdrop && layer.backdrop.type === 'custom-css') {
            const backdrop = layerEl && layerEl.querySelector('.layer-backdrop[data-custom-backdrop-style]');
            const style = backdrop && getComputedStyle(backdrop);
            if (!backdrop || !style || (style.backgroundImage === 'none' && style.backgroundColor === 'rgba(0, 0, 0, 0)')) {
              throw new Error('自定义 CSS 底衬未进入实际画布：' + layer.id);
            }
          }
          if (layer.effectClass && typeof renderEffectCss === 'function') {
            const effectCss = renderEffectCss(layer.effectClass, (layer.effectParams || {})[layer.effectClass] || {});
            if (/text-shadow\\s*:/.test(effectCss)) {
              const text = layerEl && layerEl.querySelector('.text-content-editable');
              if (!text || getComputedStyle(text).textShadow === 'none') {
                throw new Error('自定义文字特效未应用：' + layer.effectClass);
              }
            }
          }
        }
      }
      if (data.background && data.background.type === 'image') {
        const bg = document.querySelector('.cover-canvas .canvas-bg');
        if (!bg || getComputedStyle(bg).backgroundImage === 'none') {
          throw new Error('自定义背景图片未进入实际画布');
        }
      }
      // 背景图、底衬、蒙版常通过 CSS background-image 绘制，不在 img 集合内。
      const cssImageUrls = new Set();
      const collectCssImageUrls = (style) => {
        if (!style) return;
        for (const property of ['backgroundImage', 'maskImage', 'webkitMaskImage', 'borderImageSource', 'listStyleImage', 'content', 'clipPath', 'filter']) {
          const value = style[property] || '';
          const pattern = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^'")\s][^)]*))\s*\)/gi;
          for (const match of value.matchAll(pattern)) {
            const src = match[1] || match[2] || match[3];
            if (src && !src.startsWith('#')) cssImageUrls.add(src);
          }
        }
      };
      document.querySelectorAll('.cover-canvas, .cover-canvas *').forEach(node => {
        collectCssImageUrls(getComputedStyle(node));
        collectCssImageUrls(getComputedStyle(node, '::before'));
        collectCssImageUrls(getComputedStyle(node, '::after'));
      });
      document.querySelectorAll('.cover-canvas svg image').forEach(node => {
        const href = node.getAttribute('href') || node.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
        if (href) cssImageUrls.add(href);
      });
      await Promise.all([...cssImageUrls].map(src => new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = resolve;
        image.onerror = () => reject(new Error('背景或底衬图片加载失败：' + src.slice(0, 120)));
        image.src = src;
        if (image.complete && image.naturalWidth > 0) resolve();
      })));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if (data.brand && window.BrandManager && BrandManager.data.activePaletteId !== data.brand.activePaletteId) {
        throw new Error('品牌数据在渲染期间被覆盖，已停止导出');
      }
      const output = [];
      for (const p of data.pages) {
        const wrapper = document.querySelector('.canvas-page-wrapper[data-page-id="' + CSS.escape(p.id) + '"]');
        const canvas = wrapper && wrapper.querySelector('.cover-canvas');
        if (!canvas) throw new Error('页面画布未生成：' + p.id);
        const rect = canvas.getBoundingClientRect();
        if (Math.abs(rect.width - 360) > 0.5 || Math.abs(rect.height - 640) > 0.5) {
          throw new Error('页面画布布局尺寸异常：' + p.id + '（实际 ' + rect.width + ' × ' + rect.height + '，预期 360 × 640）。已停止导出，避免截取编辑器界面。');
        }
        // A narrow viewport can make the editor's fixed side panels overlap the canvas.
        // Refuse the export if any editor chrome intersects the actual screenshot target.
        for (const selector of ['.app-header', '.left-rail', '.sidebar-left', '.sidebar-right']) {
          const chrome = document.querySelector(selector);
          if (!chrome) continue;
          const other = chrome.getBoundingClientRect();
          const overlaps = rect.left < other.right && rect.right > other.left &&
            rect.top < other.bottom && rect.bottom > other.top;
          if (overlaps) throw new Error('编辑器界面与画布发生重叠（' + selector + '），已停止导出，避免把工具栏混入 PNG。');
        }
        if ((p.layers || []).some(layer => layer && layer.type === 'draw')) {
          const doodle = canvas.querySelector('canvas.doodle-canvas');
          if (!doodle || !doodle.width || !doodle.height) throw new Error('涂鸦画布未生成：' + p.id);
          const ctx = doodle.getContext('2d');
          const pixels = ctx.getImageData(0, 0, doodle.width, doodle.height).data;
          let visible = false;
          for (let alpha = 3; alpha < pixels.length; alpha += 4) {
            if (pixels[alpha] > 0) { visible = true; break; }
          }
          if (!visible) throw new Error('涂鸦图层没有绘制出可见笔迹：' + p.id);
        }
        output.push({ pageId: p.id, selector: '.canvas-page-wrapper[data-page-id="' + CSS.escape(p.id) + '"] .cover-canvas' });
      }
      return { pages: output, width: 360, height: 640, hydratedAssetCount };
    }, bundle);
    if (blockedExternalRequests.length) {
      throw new Error('为保护本地项目隐私，渲染过程禁止访问外网；检测到外部资源请求：' + [...new Set(blockedExternalRequests)].join(', '));
    }
    if (consoleErrors.length) throw new Error('渲染页面脚本异常：' + consoleErrors.join('; ').slice(0, 1000));
    for (const item of result.pages) {
      const locator = page.locator(item.selector);
      item.data = (await locator.screenshot({ type: 'png', scale: 'device', animations: 'disabled' })).toString('base64');
    }
    return result;
  } finally {
    await context.close();
  }
}
const server = http.createServer(async (req, res) => {
  const port = server.address()?.port;
  if (!port || !allowedHost(req, port) || !allowedOrigin(req)) {
    res.writeHead(403, { 'Cache-Control': 'no-store' }); res.end(); return;
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      ...cors(req), 'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Max-Age': '300'
    }); res.end(); return;
  }
  const url = new URL(req.url, 'http://' + HOST);
  if (url.pathname === '/heartbeat') {
    if (!authorized(req)) { send(res, 401, { code: 'UNAUTHORIZED' }, cors(req)); return; }
    lastClientHeartbeat = Date.now();
    send(res, 200, { ok: true }, cors(req)); return;
  }
  if (url.pathname === '/health') {
    send(res, 200, { ok: true }, cors(req)); return;
  }
  if (url.pathname === '/auth-check') {
    if (!authorized(req)) { send(res, 401, { code: 'UNAUTHORIZED' }, cors(req)); return; }
    send(res, 200, { authenticated: true }, cors(req)); return;
  }
  if (url.pathname === '/ai/config') {
    if (!authorized(req)) { send(res, 401, { code: 'UNAUTHORIZED' }, cors(req)); return; }
    let submittedApiKey = '';
    try {
      if (req.method === 'GET') {
        send(res, 200, await aiSecrets.status(), cors(req)); return;
      }
      if (req.method === 'PUT') {
        const body = await readJson(req, 8192);
        submittedApiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
        const result = await aiSecrets.save(body.apiKey, body.model, body.maxOutputTokens);
        send(res, 200, result, cors(req)); return;
      }
      if (req.method === 'DELETE') {
        await aiSecrets.clear();
        send(res, 200, { configured: false }, cors(req)); return;
      }
      res.writeHead(405, { Allow: 'GET, PUT, DELETE' }); res.end(); return;
    } catch (error) {
      send(res, error.status || 400, {
        code: 'AI_CONFIG_FAILED',
        reason: sanitizeDiagnostic(error.message || 'AI 配置操作失败', [submittedApiKey])
      }, cors(req)); return;
    }
  }
  if (url.pathname === '/ai/chat' && req.method === 'POST') {
    if (!authorized(req)) { send(res, 401, { code: 'UNAUTHORIZED' }, cors(req)); return; }
    let timer;
    let apiKey = '';
    try {
      const body = await readJson(req, AI_BODY_MAX);
      if (!Array.isArray(body.messages) || body.messages.length < 1 || body.messages.length > 4 ||
          body.messages.some(message => !message || !['system', 'user'].includes(message.role) ||
            typeof message.content !== 'string' || message.content.length > 300000)) {
        throw Object.assign(new Error('AI 请求内容格式无效或超出限制'), { status: 400 });
      }
      const config = await aiSecrets.getCredentials();
      if (!config.configured) throw Object.assign(new Error('尚未配置 DeepSeek API Key'), { status: 409 });
      apiKey = config.apiKey;
      const maxTokens = Math.max(1, Math.min(config.maxOutputTokens,
        Math.floor(Number(body.maxTokens) || config.maxOutputTokens)));
      const temperature = Number.isFinite(Number(body.temperature))
        ? Math.max(0, Math.min(2, Number(body.temperature))) : 0.35;
      const controller = new AbortController();
      const timeoutMs = Math.max(10000, Math.min(300000, Number(body.timeoutMs) || 300000));
      timer = setTimeout(() => controller.abort(), timeoutMs);
      const upstream = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        redirect: 'error',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + apiKey
        },
        body: JSON.stringify({
          model: config.model,
          messages: body.messages,
          temperature,
          max_tokens: maxTokens,
          stream: false
        })
      });
      const raw = await upstream.text();
      let data = null;
      try { data = raw ? JSON.parse(raw) : null; } catch {}
      if (!upstream.ok) {
        send(res, 502, {
          code: 'AI_UPSTREAM_ERROR',
          upstreamStatus: upstream.status,
          reason: 'DeepSeek API 请求失败（HTTP ' + upstream.status + '）；请检查余额、Key 和模型配置。'
        }, cors(req)); return;
      }
      const choice = data && data.choices && data.choices[0] || {};
      let content = choice.message && choice.message.content || '';
      if (Array.isArray(content)) {
        content = content.map(part => part && part.text ? part.text : '').join('');
      }
      if (!content) {
        send(res, 502, { code: 'AI_EMPTY_RESPONSE', reason: 'DeepSeek API 返回为空' }, cors(req)); return;
      }
      send(res, 200, {
        content: String(content),
        usage: data.usage || null,
        model: config.model,
        finishReason: choice.finish_reason || '',
        truncated: choice.finish_reason === 'length'
      }, cors(req));
    } catch (error) {
      const timeout = error && error.name === 'AbortError';
      send(res, error.status || (timeout ? 504 : 502), {
        code: timeout ? 'AI_TIMEOUT' : (error.status === 409 ? 'AI_NOT_CONFIGURED' : (error.status ? 'AI_REQUEST_INVALID' : 'AI_REQUEST_FAILED')),
        reason: timeout ? 'DeepSeek 请求超时，请稍后重试' : sanitizeDiagnostic(error.message || 'AI 请求失败', [apiKey])
      }, cors(req));
    } finally {
      if (timer) clearTimeout(timer);
    }
    return;
  }
  if (url.pathname === '/export' && req.method === 'POST') {
    if (!authorized(req)) { send(res, 401, { code: 'UNAUTHORIZED' }, cors(req)); return; }
    try {
      const body = await readJson(req);
      const scale = Math.max(1, Math.min(3, Math.floor(Number(body.scale) || 2)));
      const result = await renderBundle(body.bundle, scale);
      send(res, 200, result, cors(req));
    } catch (error) {
      send(res, error.status || 500, {
        code: error.status === 422 ? 'MISSING_RESOURCE' : 'EXPORT_RENDER_FAILED',
        reason: sanitizeDiagnostic(error.message || '渲染失败'),
        ...(error.details ? { missing: error.details } : {})
      }, cors(req));
    }
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' }); res.end(); return;
  }
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); } catch { res.writeHead(400); res.end(); return; }
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const pathParts = relative.split(/[\\/]+/);
  const blockedNames = new Set(['.git', '.github', 'tools', 'node_modules', 'backup', 'backups', 'exports', 'secrets']);
  const extension = path.extname(relative).toLowerCase();
  const allowedExtensions = new Set(['.html', '.js', '.css', '.json', '.svg', '.png', '.jpg', '.jpeg', '.webp', '.woff', '.woff2', '.ttf', '.otf', '.gif', '.avif', '.ico']);
  const target = path.resolve(ROOT, relative);
  if ((!target.startsWith(ROOT + path.sep) && target !== path.join(ROOT, 'index.html')) ||
      pathParts.some(part => !part || part.startsWith('.') || blockedNames.has(part.toLowerCase())) ||
      !allowedExtensions.has(extension)) {
    res.writeHead(403); res.end(); return;
  }
  let stat;
  try {
    const real = fs.realpathSync(target);
    if (!real.startsWith(ROOT + path.sep) && real !== path.join(ROOT, 'index.html')) { res.writeHead(403); res.end(); return; }
    stat = fs.statSync(real);
  } catch { res.writeHead(404); res.end(); return; }
  if (!stat.isFile()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, {
    'Content-Type': MIME.get(path.extname(target).toLowerCase()) || 'application/octet-stream',
    'Content-Length': stat.size, 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  if (req.method === 'HEAD') res.end(); else fs.createReadStream(target).pipe(res);
});
server.listen(0, HOST, () => {
  const address = server.address();
  process.stdout.write(JSON.stringify({
    event: 'native-renderer-ready', host: HOST, port: address.port, token: TOKEN, clientQuery: '?nativeExportPort=' + address.port + '&nativeExportToken=' + TOKEN
  }) + '\n');
});
async function shutdown() {
  if (closing) return;
  closing = true;
  try { if (browser) await browser.close(); } catch {}
  server.close(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
const idleWatchdog = setInterval(() => {
  if (Date.now() - lastClientHeartbeat > IDLE_SHUTDOWN_MS) {
    clearInterval(idleWatchdog);
    shutdown();
  }
}, 15000);
idleWatchdog.unref();
