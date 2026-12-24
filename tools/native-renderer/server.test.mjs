import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const source = await readFile(new URL('./server.mjs', import.meta.url), 'utf8');
const exporter = await readFile(new URL('../../js/exporter.js', import.meta.url), 'utf8');
const effects = await readFile(new URL('../../js/effects.js', import.meta.url), 'utf8');
const bundle = await readFile(new URL('../../js/native-export-bundle.js', import.meta.url), 'utf8');
const client = await readFile(new URL('../../js/native-export-client.js', import.meta.url), 'utf8');
const launcher = await readFile(new URL('./start.ps1', import.meta.url), 'utf8');
const launcherCmd = await readFile(new URL('./start.cmd', import.meta.url), 'utf8');
const openLauncher = await readFile(new URL('./open-designer.ps1', import.meta.url), 'utf8');
const openLauncherVbs = await readFile(new URL('../../打开设计器.vbs', import.meta.url), 'utf8');
const brandManager = await readFile(new URL('../../js/brand-manager.js', import.meta.url), 'utf8');
const app = await readFile(new URL('../../js/app.js', import.meta.url), 'utf8');
const stickersSource = (await readFile(new URL('../../js/stickers.js', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
const fontManager = await readFile(new URL('../../js/font-manager.js', import.meta.url), 'utf8');

test('renderer binds only to loopback and chooses a random port', () => {
  assert.match(source, /server\.listen\(0, HOST/);
  assert.match(source, /const HOST = '127\.0\.0\.1'/);
});
test('Windows launcher keeps npm, Chromium, and temp caches on D drive without cleanup', () => {
  assert.ok(launcher.includes("$cacheRoot = 'D:\\douyinCover-cache'"));
  assert.ok(launcher.includes('$env:PLAYWRIGHT_BROWSERS_PATH'));
  assert.ok(launcher.includes('$env:npm_config_cache'));
  assert.ok(launcher.includes('$env:TEMP'));
  assert.ok(launcher.includes('$env:TMP'));
  assert.doesNotMatch(launcher, /Remove-Item|Clear-Content|Clear-Item|Format-Volume/i);
  assert.ok(launcherCmd.includes('ExecutionPolicy Bypass'));
  assert.ok(launcherCmd.includes('open-designer.ps1'));
  assert.doesNotMatch(launcherCmd, /start\.ps1/);
  assert.doesNotMatch(launcherCmd, /npm start/);
  assert.ok(launcher.includes('Set-Location $rendererRoot'));
  assert.ok(launcher.includes('npm install --no-audit --no-fund'));
  assert.ok(launcher.includes('npm exec -- playwright install chromium'));
  assert.ok(launcher.includes('npm start'));
  assert.ok(!launcher.includes('--prefix'));
});

test('one-click launcher preserves the file origin and passes credentials in the URL fragment', () => {
  assert.ok(openLauncher.includes('Get-Command npm.cmd'));
  assert.ok(openLauncher.includes('$npmCommand.Source install --no-audit --no-fund'));
  assert.ok(openLauncher.includes('$npmCommand.Source exec -- playwright install chromium'));
  assert.ok(openLauncher.includes('playwright-install-'));
  assert.ok(openLauncher.includes('$installOutput | Set-Content'));
  assert.ok(openLauncher.includes('Select-Object -Last 12'));
  assert.ok(openLauncher.includes('npm.ps1 can be blocked'));
  assert.ok(openLauncher.includes('native-renderer-ready'));
  assert.ok(openLauncher.includes('ReadLineAsync()'));
  assert.ok(openLauncher.includes('FromSeconds(30)'));
  assert.ok(openLauncher.includes('RedirectStandardError = $true'));
  assert.ok(openLauncher.includes('StandardError.ReadToEnd()'));
  assert.ok(openLauncher.includes('本机 Chromium 服务启动超时'));
  assert.ok(openLauncher.includes('$service.Kill()'));
  assert.ok(openLauncher.includes('$ready.clientQuery'));
  assert.ok(openLauncher.includes('$ready.token'));
  assert.ok(openLauncher.includes("$fileUrl + '#' + $ready.clientQuery.TrimStart('?')"));
  assert.ok(openLauncher.includes("existing file:// origin"));
  assert.ok(openLauncher.includes('nativeExportPort='));
  assert.ok(openLauncher.includes('$port -gt 65535'));
  assert.ok(openLauncher.includes('$browserStart.FileName = $browserPath'));
  assert.ok(openLauncher.includes("$browserStart.Arguments = '--new-window \"' + $launchUrl + '\"'"));
  assert.ok(openLauncher.includes('[System.Diagnostics.Process]::Start($browserStart)'));
  assert.doesNotMatch(openLauncher, /ComSpec|cmd\.exe|startCommand|quotedLaunchUrl/);
  assert.ok(openLauncherVbs.includes('Run') && openLauncherVbs.includes(', 0, False'));
  assert.ok(openLauncherVbs.includes('shell.CurrentDirectory = projectRoot'));
  assert.ok(openLauncherVbs.includes('SystemRoot'));
  assert.ok(openLauncherVbs.includes('WindowsPowerShell\\v1.0\\powershell.exe'));
  assert.doesNotMatch(openLauncherVbs, /[^\x00-\x7F]/, 'VBScript source must remain ASCII-only for Windows Script Host compatibility');
  assert.ok(openLauncherVbs.includes('Function DecodeUnicode'));
  assert.ok(openLauncherVbs.includes('ChrW(CLng("&H" & parts(i)))'));
  assert.ok(source.includes("url.pathname === '/heartbeat'"));
  assert.ok(source.includes('IDLE_SHUTDOWN_MS = 180000'));
  assert.ok(client.includes("request('/heartbeat'"));
});

test('all export entry points direct users to the one-click launcher, never manual clientQuery copying', () => {
  assert.doesNotMatch(exporter, /请先双击 tools\/native-renderer\/start\.cmd 启动本机渲染服务/);
  assert.match(exporter, /双击项目根目录中的“打开设计器\.vbs”/);
  assert.match(launcherCmd, /open-designer\.ps1/);
});

test('native client removes its one-time bearer token from the URL on startup', () => {
  assert.ok(client.includes('q.delete(\'nativeExportToken\')'));
  assert.ok(client.includes('readConfig();'));
  assert.ok(client.includes('})(window);'));
});


test('Chromium reads renderer credentials from a real file URL fragment and stores them before cleaning the address', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'douyin-native-url-'));
  const htmlPath = path.join(tempRoot, 'handoff-test.html');
  const clientUrl = new URL('../../js/native-export-client.js', import.meta.url).href;
  const token = 'a'.repeat(64);
  const port = '45678';
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(htmlPath, '<!doctype html><html><head></head><body><script src="' + clientUrl + '"></script></body></html>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(htmlPath).href + '#nativeExportPort=' + port + '&nativeExportToken=' + token);
    const result = await page.evaluate(() => ({
      configured: window.NativeExport.isConfigured(),
      config: window.NativeExport.readConfig(),
      search: window.location.search,
      hash: window.location.hash,
      storedPort: window.sessionStorage.getItem('douyin_native_export_port'),
      storedToken: window.sessionStorage.getItem('douyin_native_export_token')
    }));
    assert.equal(result.configured, true);
    assert.equal(result.config.port, Number(port));
    assert.equal(result.config.token, token);
    assert.equal(result.search, '');
    assert.equal(result.hash, '');
    assert.equal(result.storedPort, port);
    assert.equal(result.storedToken, token);
  } finally {
    await browser.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('renderer redacts data and blob URLs from returned diagnostics', () => {
  assert.match(source, /function sanitizeDiagnostic/);
  assert.ok(source.includes("'data:[redacted]'"));
  assert.ok(source.includes("'blob:[redacted]'"));
  assert.match(source, /sanitizeDiagnostic\(error\.message/);
});
test('renderer uses a cryptographically random bearer token', () => {
  assert.match(source, /crypto\.randomBytes\(32\)/);
  assert.match(source, /crypto\.timingSafeEqual/);
});
test('renderer enforces host, origin, and bounded request size', () => {
  assert.match(source, /allowedHost\(req, port\)/);
  assert.match(source, /allowedOrigin\(req\)/);
  assert.match(source, /origin === 'null'/, 'the file:// editor needs explicit opaque-origin CORS for its bearer-authenticated requests');
  assert.match(source, /blockedExternalRequests/);
  assert.match(source, /route\.abort\('blockedbyclient'\)/);
  assert.match(source, /MAX_BODY = 96 \* 1024 \* 1024/);
});
test('renderer rejects known missing resources instead of exporting incomplete images', () => {
  assert.match(source, /MISSING_RESOURCE/);
  assert.match(source, /项目资源不完整，已阻止导出/);
});
test('renderer waits for delayed BrandManager initialization before restoring the bundle brand', () => {
  assert.ok(brandManager.includes('window.__brandManagerReady = new Promise'));
  assert.ok(source.includes('await window.__brandManagerReady'));
  assert.ok(source.includes('品牌数据在渲染期间被覆盖'));
});

test('renderer waits for custom font module startup before loading bundle fonts', () => {
  assert.ok(fontManager.includes('window.__fontManagerReady = Promise.resolve(loadCachedCustomFonts(fontSelect))'));
  assert.ok(source.includes('await window.__fontManagerReady'));
});

test('renderer waits for built-in sticker asset seeding before resolving assetId layers', () => {
  assert.ok(app.includes('window.__stickersModuleReady = Promise.resolve(initStickersModule())'));
  assert.ok(source.includes('await window.__stickersModuleReady'));
  assert.ok(source.includes('贴纸资产模块初始化失败'));
});

test('built-in sticker seeding repairs missing IndexedDB rows even when the legacy seed flag is set', () => {
  const start = stickersSource.indexOf('async function seedBuiltinStickers()');
  const end = stickersSource.indexOf('\n}\n\n// ---------- 面板拖动', start);
  const block = stickersSource.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.doesNotMatch(block, /STICKER_BUILTIN_SEED_KEY\) === 'done'\) return/);
  assert.ok(block.includes('await AssetRegistry.registerBatch(list)'));
  assert.ok(block.includes("localStorage.setItem(STICKER_BUILTIN_SEED_KEY, 'done')"));
});

test('renderer refreshes the AssetRegistry memory cache after installing the portable bundle', () => {
  const install = source.indexOf('await installResources(page, bundle)');
  const refresh = source.indexOf('await AssetRegistry.refresh()', install);
  const hydrate = source.indexOf('const asset = await AssetRegistry.get(layer.assetId)', refresh);
  assert.ok(install >= 0 && refresh > install && hydrate > refresh,
    'portable IndexedDB records must be reloaded into the exact registry used by layer hydration');
  assert.ok(source.includes("typeof AssetRegistry.refresh !== 'function'"));
  assert.ok(source.includes('原生渲染端 AssetRegistry 刷新后未就绪'));
});

test('AssetRegistry cache refresh rejects read failures instead of reporting a false ready state', () => {
  const start = stickersSource.indexOf('function loadAllIntoCache()');
  const end = stickersSource.indexOf('\n  async function register(', start);
  const block = stickersSource.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.match(block, /req\.onerror = \(\) => reject\(/);
  assert.match(block, /tx\.onabort = \(\) => reject\(/);
  assert.match(block, /catch \(error\) \{\s*reject\(error\);/);
  const registryStart = stickersSource.indexOf('const AssetRegistry = (function () {');
  const getStart = stickersSource.indexOf('  async function get(id) {', registryStart);
  const getEnd = stickersSource.indexOf('\n  async function list(', getStart);
  const getBlock = stickersSource.slice(getStart, getEnd);
  assert.ok(getStart >= 0 && getEnd > getStart);
  assert.match(getBlock, /req\.onerror = \(\) => reject\(/);
  assert.match(getBlock, /tx\.onabort = \(\) => reject\(/);
});

test('renderer fails closed when font or effect libraries fail startup initialization', () => {
  assert.ok(source.includes('const fontsReady = await window.__fontManagerReady'));
  assert.ok(source.includes('if (fontsReady !== true) throw new Error'));
  assert.ok(source.includes('const effectsReady = await window.__effectsLibraryReady'));
  assert.ok(source.includes('if (effectsReady !== true) throw new Error'));
  assert.ok(effects.includes('return true;') && effects.includes('return false;'));
});

test('renderer waits for the application effect library before restoring custom effects', () => {
  assert.ok(source.includes('window.__effectsLibraryReady'));
  assert.ok(source.includes('await window.__effectsLibraryReady'));
  assert.ok(effects.includes('window.__effectsLibraryReady = loadEffectsFromDB()'));
});

test('native bundle preserves the requested page order', () => {
  assert.ok(bundle.includes('pageIds.map(id => allPages.find(p => p && p.id === id))'));
});

test('native bundle recovers missing registry assets from portable inline sticker content', () => {
  assert.ok(bundle.includes('const inlineAssetFallbacks = new Map()'));
  assert.ok(bundle.includes('inlineAssetFallbacks.set(layer.assetId'));
  assert.ok(bundle.includes('/^data:image\\//i.test(inline)'));
  assert.ok(bundle.includes('recoveredFromLayerContent: !(asset && asset.data)'));
  assert.ok(bundle.includes('且图层未保留可独立传输的内嵌资源'));
  // The isolated renderer installs bundled assets before resolving each layer's persistent assetId.
  assert.ok(source.includes("await putAll('douyin_assets_db', 'assets', assets, 'id')"));
  assert.ok(source.includes('const asset = await AssetRegistry.get(layer.assetId)'));
});

test('native bundle waits for sticker registry seeding before resolving referenced assets', async () => {
  let finishSeeding;
  let registryRead = false;
  const seedReady = new Promise(resolve => { finishSeeding = resolve; });
  const context = {
    state: { pages: [{ id: 'p1', layers: [
      { id: 'sun', type: 'sticker', assetId: 'asset:sun-ray', stickerType: 'svg', content: '' }
    ] }] },
    window: {
      __stickersModuleReady: seedReady,
      AssetRegistry: { get: async id => {
        registryRead = true;
        return id === 'asset:sun-ray' ? {
          id, type: 'svg', name: 'sun-ray',
          data: 'data:image/svg+xml;charset=utf-8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%20100%20100%22%3E%3Cpath%20d%3D%22M50%204%20L57%2035%20L88%2020%20L65%2048%20L96%2055%20L64%2061%20L82%2089%20L54%2070%20L42%2098%20L39%2066%20L8%2078%20L31%2053%20L4%2038%20L37%2041%20Z%22%20fill%3D%22%23F5B942%22%2F%3E%3C%2Fsvg%3E'
        } : null;
      } },
      ProjectManager: { getCurrentId: () => 'test-project', getName: () => 'test' }
    },
    Date, Set, Map, Promise, JSON, String, Math
  };
  runInNewContext(bundle, context);
  const pending = context.window.buildNativeExportBundle({});
  await Promise.resolve();
  assert.equal(registryRead, false);
  finishSeeding();
  const result = await pending;
  assert.equal(registryRead, true);
  assert.equal(result.missing.length, 0);
  assert.equal(result.assets[0].id, 'asset:sun-ray');
});

test('native bundle preserves embedded SVG payloads when registry rows are missing', async () => {
  const sunData = 'data:image/svg+xml;charset=utf-8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org/2000/svg%22%20viewBox%3D%220%200%20100%20100%22%3E%3Cpath%20d%3D%22M50%204%20L57%2035%20L88%2020%20L65%2048%20L96%2055%20L64%2061%20L82%2089%20L54%2070%20L42%2098%20L39%2066%20L8%2078%20L31%2053%20L4%2038%20L37%2041%20Z%22%20fill%3D%22%23F5B942%22%2F%3E%3C%2Fsvg%3E';
  const leafData = 'data:image/svg+xml;charset=utf-8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org/2000/svg%22%20viewBox%3D%220%200%20100%20100%22%3E%3Cpath%20d%3D%22M18%2082%20C24%2030%2062%2010%2087%2013%20C86%2048%2064%2076%2018%2082%20Z%22%20fill%3D%22%233E8B57%22%2F%3E%3Cpath%20d%3D%22M20%2080%20L79%2020%22%20stroke%3D%22%231F5A36%22%20stroke-width%3D%224%22%2F%3E%3C%2Fsvg%3E';
  const context = {
    state: { pages: [{ id: 'p1', layers: [
      { id: 'sun', type: 'sticker', assetId: 'asset:sun-ray', stickerType: 'svg', content: sunData },
      { id: 'leaf', type: 'sticker', assetId: 'asset:leaf-sprig', stickerType: 'svg', content: leafData }
    ] }] },
    window: {
      localStorage: { getItem: () => null },
      AssetRegistry: { get: async () => null },
      ProjectManager: { getCurrentId: () => 'test-project', getName: () => 'test' }
    },
    Date, Set, Map, Promise, JSON, String, Math
  };
  runInNewContext(bundle, context);
  const result = await context.window.buildNativeExportBundle({});
  assert.equal(result.missing.length, 0);
  assert.equal(result.assets.map(x => x.id).sort().join(','), 'asset:leaf-sprig,asset:sun-ray');
  assert.ok(result.assets.every(x => x.recoveredFromLayerContent === true));
  const byId = new Map(result.assets.map(x => [x.id, x.data]));
  assert.equal(byId.get('asset:sun-ray'), sunData);
  assert.equal(byId.get('asset:leaf-sprig'), leafData);
});

test('native bundle restores a missing registry row from a same-origin local image path', async () => {
  const pngBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]).buffer;
  const context = {
    state: { pages: [{ id: 'p1', layers: [
      { id: 'legacy-sun', type: 'sticker', assetId: 'asset:legacy-sun', stickerType: 'image', content: 'vendor/stickers/sun-ray.png' }
    ] }] },
    window: {
      localStorage: { getItem: () => null },
      AssetRegistry: { get: async () => null },
      fetch: async (url, options) => {
        assert.equal(url, 'vendor/stickers/sun-ray.png');
        assert.equal(options.credentials, 'same-origin');
        return { ok: true, blob: async () => ({
          type: 'image/png', size: 12, arrayBuffer: async () => pngBytes
        }) };
      },
      Uint8Array,
      btoa: value => Buffer.from(value, 'binary').toString('base64'),
      ProjectManager: { getCurrentId: () => 'test-project', getName: () => 'test' }
    },
    Date, Set, Map, Promise, JSON, String, Math
  };
  runInNewContext(bundle, context);
  const result = await context.window.buildNativeExportBundle({});
  assert.equal(result.missing.length, 0);
  assert.equal(result.assets.length, 1);
  assert.equal(result.assets[0].id, 'asset:legacy-sun');
  assert.equal(result.assets[0].data, 'data:image/png;base64,' + Buffer.from(pngBytes).toString('base64'));
  assert.equal(result.assets[0].recoveredFromLayerContent, true);
});

test('native export fails closed for a sibling file:// image that cannot be embedded safely', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'native-file-asset-boundary-'));
  const browser = await chromium.launch({ headless: true });
  try {
    const htmlPath = path.join(dir, 'index.html');
    const imagePath = path.join(dir, 'legacy-sun.png');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/S7sAAAAASUVORK5CYII=', 'base64');
    await writeFile(htmlPath, '<!doctype html><html><body></body></html>');
    await writeFile(imagePath, png);
    const page = await browser.newPage();
    await page.goto(pathToFileURL(htmlPath).href);
    await page.addScriptTag({ content: bundle });
    await page.evaluate(() => {
      window.state = {
        background: {},
        pages: [{ id: 'file-origin-page', layers: [{
          id: 'legacy-sun', type: 'sticker', assetId: 'asset:file-origin-sun',
          stickerType: 'image', content: 'legacy-sun.png'
        }] }]
      };
      window.AssetRegistry = { get: async () => null };
      window.ProjectManager = { getCurrentId: () => 'file-origin-test', getName: () => 'file-origin-test' };
    });
    const result = await page.evaluate(async () => window.buildNativeExportBundle({}));
    assert.equal(result.assets.length, 0, 'a file-origin image must not be claimed as portable when browser security prevents reading its pixels');
    assert.equal(result.missing.length, 1);
    assert.equal(result.missing[0].assetId, 'asset:file-origin-sun');
    assert.match(result.missing[0].reason, /图层内嵌资源恢复失败：浏览器 file:\/\/ 安全策略禁止|图层本地图片读取失败|图层资源地址读取失败/,
      'the export diagnostic must explain why the sibling file could not be embedded');
  } finally {
    await browser.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('native bundle propagates AssetRegistry read failures instead of misreporting missing assets', async () => {
  const context = {
    state: { pages: [{ id: 'p1', layers: [
      { id: 'sun', type: 'sticker', assetId: 'asset:db-error', stickerType: 'svg', content: '' }
    ] }] },
    window: {
      localStorage: { getItem: () => null },
      AssetRegistry: { get: async () => { throw new Error('IndexedDB transaction aborted'); } },
      ProjectManager: { getCurrentId: () => 'test-project', getName: () => 'test' }
    },
    Date, Set, Map, Promise, JSON, String, Math
  };
  runInNewContext(bundle, context);
  const result = await context.window.buildNativeExportBundle({});
  assert.equal(result.missing.length, 1);
  assert.equal(result.missing[0].assetId, 'asset:db-error');
  assert.match(result.missing[0].reason, /AssetRegistry 读取失败：读取 AssetRegistry 资源失败：asset:db-error；IndexedDB transaction aborted/);
});

test('native bundle reconciles and omits an orphaned sticker layer after its asset was permanently deleted', async () => {
  const cleanedReferences = [];
  const context = {
    state: { pages: [{ id: 'p1', layers: [
      { id: 'sun', type: 'sticker', assetId: 'sun-ray', stickerType: 'svg', content: '' },
      { id: 'body', type: 'text', content: '正文保留' }
    ] }] },
    window: {
      localStorage: { getItem: () => null },
      AssetRegistry: { get: async () => null },
      __removeAssetReferences: async id => { cleanedReferences.push(id); },
      ProjectManager: { getCurrentId: () => 'test-project', getName: () => 'test' }
    },
    Date, Set, Map, Promise, JSON, String, Math
  };
  runInNewContext(bundle, context);
  const result = await context.window.buildNativeExportBundle({});
  assert.equal(result.missing.length, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(result.pages[0].layers.map(layer => layer.id))), ['body']);
  assert.deepEqual(cleanedReferences, ['sun-ray']);
  assert.ok(result.warnings.some(item => item.kind === 'deletedAssetReference' && item.assetId === 'sun-ray'));
});

test('native bundle removes legacy asset identity strings instead of treating them as inline payloads', async () => {
  const cleanedReferences = [];
  const context = {
    state: { pages: [{ id: 'p1', layers: [
      { id: 'sun', type: 'sticker', assetId: 'sun-ray', stickerType: 'svg', content: 'asset:sun-ray' },
      { id: 'leaf', type: 'sticker', assetId: 'asset:leaf-sprig', stickerType: 'svg', content: 'asset:leaf-sprig' },
      { id: 'body', type: 'text', content: '正文保留' }
    ] }] },
    window: {
      localStorage: { getItem: () => null },
      AssetRegistry: { get: async () => null },
      __removeAssetReferences: async id => { cleanedReferences.push(id); },
      ProjectManager: { getCurrentId: () => 'test-project', getName: () => 'test' }
    },
    Date, Set, Map, Promise, JSON, String, Math
  };
  runInNewContext(bundle, context);
  const result = await context.window.buildNativeExportBundle({});
  assert.equal(result.missing.length, 0);
  assert.deepEqual(
    JSON.parse(JSON.stringify(result.pages[0].layers.map(layer => layer.id))),
    ['body'],
    'legacy resource identity strings must not survive as phantom image layers'
  );
  assert.deepEqual(cleanedReferences, ['asset:sun-ray', 'asset:leaf-sprig']);
  assert.equal(result.warnings.filter(item => item.kind === 'deletedAssetReference').length, 2);
});

test('native bundle prefers a real shared payload over another layer legacy asset identity', async () => {
  const cleanedReferences = [];
  const context = {
    state: { pages: [{ id: 'p1', layers: [
      { id: 'legacy', type: 'sticker', assetId: 'asset:sun-ray', stickerType: 'svg', content: 'asset:sun-ray' },
      { id: 'portable', type: 'sticker', assetId: 'asset:sun-ray', stickerType: 'image', content: 'data:image/png;base64,AA==' }
    ] }] },
    window: {
      localStorage: { getItem: () => null },
      AssetRegistry: { get: async () => null },
      __removeAssetReferences: async id => { cleanedReferences.push(id); },
      ProjectManager: { getCurrentId: () => 'test-project', getName: () => 'test' }
    },
    Date, Set, Map, Promise, JSON, String, Math
  };
  runInNewContext(bundle, context);
  const result = await context.window.buildNativeExportBundle({});
  assert.equal(result.missing.length, 0);
  assert.equal(result.assets.length, 1, 'a valid payload from any referencing layer must be retained');
  assert.equal(result.assets[0].data, 'data:image/png;base64,AA==');
  assert.deepEqual(cleanedReferences, [], 'do not clean an asset while another layer still carries its payload');
});

test('native bundle blocks export when deleted asset references cannot be durably cleaned', async () => {
  for (const cleanup of [null, async () => { throw new Error('ProjectDB write failed'); }]) {
    const context = {
      state: { pages: [{ id: 'p1', layers: [
        { id: 'sun', type: 'sticker', assetId: 'sun-ray', stickerType: 'svg', content: '' },
        { id: 'body', type: 'text', content: '正文保留' }
      ] }] },
      window: {
        localStorage: { getItem: () => null },
        AssetRegistry: { get: async () => null },
        ...(cleanup ? { __removeAssetReferences: cleanup } : {}),
        ProjectManager: { getCurrentId: () => 'test-project', getName: () => 'test' }
      },
      Date, Set, Map, Promise, JSON, String, Math
    };
    runInNewContext(bundle, context);
    const result = await context.window.buildNativeExportBundle({});
    assert.ok(result.missing.some(item =>
      item.kind === 'assetReferenceCleanup' && item.assetId === 'sun-ray'));
    assert.deepEqual(
      JSON.parse(JSON.stringify(result.pages[0].layers.map(layer => layer.id))),
      ['sun', 'body'],
      'do not silently omit the layer while persisted project references remain uncleared'
    );
  }
});

test('renderer loads the app and invokes its real renderCanvas entry point', () => {
  assert.match(source, /\/index\.html/);
  assert.match(source, /renderCanvas\(\)/);
  assert.match(source, /\.cover-canvas/);
  assert.match(source, /locator\.screenshot/);
  assert.match(source, /item\.data =/);
});

test('renderer redraws and validates vector doodle canvas layers', () => {
  assert.match(source, /Doodle\.redrawDrawLayers\(\)/);
  assert.match(source, /canvas\.doodle-canvas/);
  assert.match(source, /涂鸦图层没有绘制出可见笔迹/);
});
test('renderer waits for CSS background and backdrop image decoding', () => {
  assert.match(source, /collectCssImageUrls\(getComputedStyle\(node\)\)/);
  assert.match(source, /getComputedStyle\(node, '::before'\)/);
  assert.match(source, /getComputedStyle\(node, '::after'\)/);
  assert.match(source, /maskImage/);
  assert.ok(source.includes('const pattern = /url\\('));
  assert.ok(source.includes("'content', 'clipPath', 'filter'"));
  assert.ok(source.includes("querySelectorAll('.cover-canvas svg image')"));
  assert.ok(source.includes('document.fonts.check('));
  assert.match(source, /背景或底衬图片加载失败/);
});
test('direct page export and export-panel batches share the Chromium pipeline', () => {
  assert.ok(exporter.includes('_tryNativeExportBatch([pageId], exportScale, null, false, filename)'));
  assert.ok(exporter.includes('outcome && outcome.handled && outcome.success'));
  assert.ok(exporter.includes('const outcome = await _tryNativeExportBatch(targetPageIds, scale'));
  assert.ok(exporter.includes('singleFilename'));
  assert.ok(exporter.includes('bundle && bundle.projectName'));
});

test('all official page export paths require Chromium and never fall back to html2canvas', () => {
  const directStart = exporter.indexOf('function exportElementToPNG(');
  const directEnd = exporter.indexOf('function openExportPanel()', directStart);
  const direct = exporter.slice(directStart, directEnd);
  const batchStart = exporter.indexOf('async function runExportFromPanel()');
  const batchEnd = exporter.indexOf('function initExportPanel()', batchStart);
  const batch = exporter.slice(batchStart, batchEnd);
  assert.ok(directStart >= 0 && directEnd > directStart);
  assert.ok(batchStart >= 0 && batchEnd > batchStart);
  assert.ok(!direct.includes('html2canvas('));
  assert.ok(!batch.includes('html2canvas('));
  assert.ok(!batch.includes('exportElementToPNG('));
  assert.ok(exporter.includes('请关闭当前页面，双击项目根目录中的“打开设计器.vbs”重新启动设计器。'));
  assert.ok(exporter.includes('return { handled: true, success: false }'));
});

test('Chromium response validation checks PNG structure and reports the exact failed condition', () => {
  assert.ok(exporter.includes('value.length < 48'));
  assert.ok(exporter.includes("header.slice(12, 16) !== 'IHDR'"));
  assert.ok(exporter.includes('const width = readU32(16)'));
  assert.ok(exporter.includes('const height = readU32(20)'));
  assert.ok(exporter.includes('value.slice(-20)).slice(-12)'));
  assert.ok(exporter.includes("tail.slice(4, 8) !== 'IEND'"));
  assert.ok(exporter.includes('PNG Base64 签名不匹配'));
  assert.ok(exporter.includes('PNG 末尾缺少完整 IEND 块'));
  assert.ok(exporter.includes('pageDiagnostics'));
  assert.ok(exporter.includes('validationProblems'));
  assert.ok(exporter.includes('[NativeExport] 返回数据校验失败'));
  assert.ok(exporter.includes('prompt(\'Chromium 导出诊断结果')); 
});

test('configured Chromium export fails closed instead of silently using html2canvas', () => {
  assert.match(exporter, /本机 Chromium 渲染服务未连接或鉴权失败/);
  assert.match(exporter, /已停止导出，未切换到旧版渲染/);
  assert.match(exporter, /pages\.length !== targetPageIds\.length/);
  assert.match(exporter, /pageIdMatches:\s*!!page\s*&&\s*actualPageId\s*===\s*expectedPageId/);
});
test('multi-page export obtains the folder picker before asynchronous rendering begins', () => {
  const start = exporter.indexOf('async function runExportFromPanel()');
  const end = exporter.indexOf('\nfunction initExportPanel()', start);
  const flow = exporter.slice(start, end);
  const picker = flow.indexOf('await _ensureExportDirectoryHandle()');
  const render = flow.indexOf('await _tryNativeExportBatch(');
  assert.ok(picker > 0 && render > picker);
  assert.equal(flow.includes('await window.NativeExport.available()'), false);
  assert.ok(flow.includes('文件夹选择器必须在首次 await 之前'));
});

test('save failures retain filenames and actionable error details', () => {
  assert.ok(exporter.includes('const saveFailures = []'));
  assert.ok(exporter.includes('saveFailures.push({ pageId: p.pageId, filename, reason })'));
  assert.ok(exporter.includes('失败原因：'));
  assert.ok(exporter.includes('failures: saveFailures'));
});

test('PNG response validation accepts valid PNG Base64 with trailing padding', () => {
  const start = exporter.indexOf('function _inspectNativeExportPng(value)');
  const end = exporter.indexOf('\n}', start) + 2;
  assert.ok(start >= 0 && end > start);
  const inspect = runInNewContext('(' + exporter.slice(start, end) + ')', {
    atob: value => Buffer.from(value, 'base64').toString('binary')
  });
  const validPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/S7sAAAAASUVORK5CYII=';
  assert.equal(validPng.endsWith('='), true);
  assert.equal(inspect(validPng).valid, true, JSON.stringify(inspect(validPng)));
});


test('permanently deleting a sticker clears current and saved project layer references before deleting its asset', () => {
  assert.doesNotThrow(() => new Function(stickersSource), 'stickers.js must remain syntactically valid');
  const start = stickersSource.indexOf('async function removeStickerAssetReferences(assetId)');
  const end = stickersSource.indexOf('async function deleteUploadedSticker(assetId)', start);
  const cleanup = stickersSource.slice(start, end);
  const deletionStart = end;
  const deletionEnd = stickersSource.indexOf('// ---------- 贴纸改色', deletionStart);
  const deletion = stickersSource.slice(deletionStart, deletionEnd);
  assert.ok(start >= 0 && end > start && deletionEnd > deletionStart);
  assert.ok(cleanup.includes('window.ProjectDB'));
  assert.ok(cleanup.includes('projectDB.getAll()'));
  assert.ok(cleanup.includes('projectDB.put(project)'));
  assert.ok(cleanup.includes('currentState.pages'));
  assert.ok(cleanup.includes('currentState.history.stack'));
  assert.ok(cleanup.includes('currentState.saveState()'));
  assert.ok(cleanup.includes('window.ProjectManager.save(true)'));
  const registryStart = stickersSource.indexOf('  async function remove(id) {');
  const registryEnd = stickersSource.indexOf('  // 底衬永久删除专用', registryStart);
  const registryRemove = stickersSource.slice(registryStart, registryEnd);
  assert.ok(registryRemove.includes('w.__removeAssetReferences(id)'));
  assert.ok(registryRemove.indexOf('w.__removeAssetReferences(id)') <
    registryRemove.indexOf('store.delete(id)'),
    'every AssetRegistry.remove call must clean project references before physical deletion');
  const cleanupStart = stickersSource.indexOf('async function cleanupUnused(opts)');
  const cleanupEnd = stickersSource.indexOf('return {', cleanupStart);
  const cleanupUnused = stickersSource.slice(cleanupStart, cleanupEnd);
  assert.ok(cleanupUnused.includes('savedProjects = await window.ProjectDB.getAll()'));
  assert.ok(cleanupUnused.includes('collectLiveAssetIds(savedProjects)'),
    'orphan cleanup must protect assets referenced by closed historical projects');
  assert.ok(stickersSource.includes('snapshot && snapshot.pages'),
    'orphan cleanup must also protect assets still reachable through undo history');
  assert.ok(deletion.includes('AssetRegistry.remove(assetId)'));
});


