import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('end-to-end: Chromium renders the real editor canvas to PNG', { timeout: 180000 }, async () => {
  const serverPath = fileURLToPath(new URL('./server.mjs', import.meta.url));
  const child = spawn(process.execPath, [serverPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout });
  const config = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('renderer startup timeout')), 30000);
    lines.once('line', line => {
      clearTimeout(timer);
      try { resolve(JSON.parse(line)); } catch (error) { reject(error); }
    });
    child.once('error', reject);
    child.once('exit', code => reject(new Error('renderer exited before ready: ' + code)));
  });
  try {
    const headers = { Authorization: 'Bearer ' + config.token };
    const unauthenticated = await fetch('http://127.0.0.1:' + config.port + '/auth-check');
    assert.equal(unauthenticated.status, 401);
    const auth = await fetch('http://127.0.0.1:' + config.port + '/auth-check', { headers });
    assert.equal(auth.status, 200);
    const fileOriginAuth = await fetch('http://127.0.0.1:' + config.port + '/auth-check', {
      headers: { ...headers, Origin: 'null' }
    });
    assert.equal(fileOriginAuth.status, 200, 'the original file:// editor origin must authenticate with its bearer token');

    // Exercise the exact browser handoff used by open-designer.ps1: preserve the editor's file://
    // storage origin, pass credentials in the URL fragment, and authenticate to the loopback API.
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      const editorUrl = pathToFileURL(fileURLToPath(new URL('../../index.html', import.meta.url))).href +
        '#nativeExportPort=' + config.port + '&nativeExportToken=' + encodeURIComponent(config.token);
      await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForFunction(() => window.NativeExport && typeof window.NativeExport.available === 'function', null, { timeout: 30000 });
      const connected = await page.evaluate(async () => ({
        configured: window.NativeExport.isConfigured(),
        available: await window.NativeExport.available(),
        query: window.location.search,
        hash: window.location.hash,
        protocol: window.location.protocol,
        origin: window.location.origin
      }));
      assert.equal(connected.configured, true);
      assert.equal(connected.available, true);
      assert.equal(connected.query, '');
      assert.equal(connected.hash, '', 'one-time renderer credentials must be removed from the address bar');
      assert.equal(connected.protocol, 'file:', 'the editor must retain its existing local storage origin');

      const badContext = await browser.newContext();
      const badPage = await badContext.newPage();
      await badPage.goto(pathToFileURL(fileURLToPath(new URL('../../index.html', import.meta.url))).href +
        '#nativeExportPort=' + config.port + '&nativeExportToken=' + '0'.repeat(64),
        { waitUntil: 'domcontentloaded', timeout: 30000 });
      await badPage.waitForFunction(() => window.NativeExport && typeof window.NativeExport.available === 'function', null, { timeout: 30000 });
      const rejected = await badPage.evaluate(() => window.NativeExport.available());
      assert.equal(rejected, false, 'invalid bearer token must fail the frontend connection check');
      await badContext.close();
      await context.close();
    } finally {
      await browser.close();
    }
    const blocked = await fetch('http://127.0.0.1:' + config.port + '/export', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundle: { version: 1, pages: [{ id: 'bad', layers: [] }], missing: [{ kind: 'font', family: 'MissingFont' }] } })
    });
    assert.equal(blocked.status, 422);
    assert.equal((await blocked.json()).code, 'MISSING_RESOURCE');
    const unsafeCss = await fetch('http://127.0.0.1:' + config.port + '/export', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundle: {
        version: 1, pages: [{ id: 'unsafe-css', layers: [{
          id: 'unsafe-layer', type: 'text', content: 'unsafe',
          backdrop: { type: 'custom-css', customStyleId: 'bcs-unsafe-css-01' }
        }] }],
        customBackdropStyles: [{ id: 'bcs-unsafe-css-01', name: 'unsafe', css: 'background-image:url(https://example.com/x.png)' }],
        missing: []
      } })
    });
    assert.equal(unsafeCss.status, 400, 'renderer must reject external CSS resources');
    const payload = {
        scale: 2,
        bundle: {
          version: 1,
          brand: {
            palettes: [{ id: 'e2e-brand', name: 'E2E Brand', colors: ['#123456', '#FFFFFF'], bgPresets: [] }],
            activePaletteId: 'e2e-brand', fonts: [], logos: [],
            strictMode: false, strictColors: false, strictFonts: false
          },
          background: { type: 'image', customImageId: 77, imageUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/S7sAAAAASUVORK5CYII=', fit: 'cover', scale: 1, positionX: 50, positionY: 50 },
          pages: [{
            id: 'e2e-page-1',
            title: 'Renderer test',
            layers: [{
              id: 'e2e-text-1', type: 'text', content: 'Chromium render test',
              fontSize: '32px', fontFamily: 'Arial', color: '#ffffff',
              bgColor: 'transparent', bold: true, align: 'center',
              effectClass: 'e2e-custom-glow',
              effectClasses: ['e2e-custom-glow', 'e2e-custom-stroke'],
              effectParams: {
                'e2e-custom-glow': { color: '#ffcc55' },
                'e2e-custom-stroke': { width: 2, color: '#123456' }
              },
              backdrop: { type: 'custom', customId: 42, color: '#ff2442', opacity: 1, padding: 10, rotate: 0, isMask: true, sizeMode: 'cover' },
              textMark: { kind: 'circle', color: '#123456', width: 4, padding: 12, opacity: 1, rotate: 0 },
              x: 30, y: 160, width: 300, height: 90, opacity: 1
            }, {
              id: 'e2e-css-backdrop-layer', type: 'text', content: 'CSS backdrop renderer test',
              fontSize: '26px', fontFamily: 'Arial', color: '#ffffff',
              bgColor: 'transparent', bold: true, align: 'center',
              backdrop: { type: 'custom-css', customStyleId: 'bcs-e2e-fixture-01', opacity: 1, padding: 10, rotate: 0 },
              textMark: { kind: 'box', color: '#123456', width: 4, padding: 12, opacity: 1, rotate: 0 },
              x: 30, y: 260, width: 320, height: 72, opacity: 1
            }, {
              id: 'e2e-mark-underline', type: 'text', content: 'Underline mark',
              fontSize: '22px', fontFamily: 'Arial', color: '#ffffff',
              textMark: { kind: 'underline', color: '#123456', width: 4, padding: 8, opacity: 1, rotate: 0 },
              x: 30, y: 360, width: 300, height: 36, opacity: 1
            }, {
              id: 'e2e-mark-highlight', type: 'text', content: 'Highlight mark',
              fontSize: '22px', fontFamily: 'Arial', color: '#ffffff',
              textMark: { kind: 'highlight', color: '#123456', width: 4, padding: 8, opacity: 1, rotate: 0 },
              x: 30, y: 405, width: 300, height: 36, opacity: 1
            }, {
              id: 'e2e-mark-block', type: 'text', content: 'Block mark',
              fontSize: '22px', fontFamily: 'Arial', color: '#ffffff',
              textMark: { kind: 'block', color: '#123456', width: 4, padding: 8, opacity: 1, rotate: 0 },
              x: 30, y: 450, width: 300, height: 36, opacity: 1
            }, {
              id: 'e2e-mark-marker', type: 'text', content: 'Marker mark',
              fontSize: '22px', fontFamily: 'Arial', color: '#ffffff',
              textMark: { kind: 'marker', color: '#123456', width: 4, padding: 8, opacity: 1, rotate: 0 },
              x: 30, y: 495, width: 300, height: 36, opacity: 1
            }, {
              id: 'e2e-sticker-1', type: 'sticker', content: 'blob:old-context-sticker',
              assetId: 'e2e-image-asset', stickerType: 'uploaded',
              x: 120, y: 300, width: 96, height: 96, opacity: 1
            }, {
              id: 'e2e-draw-1', type: 'draw', x: 0, y: 0, width: 360, height: 640,
              rotation: 0, opacity: 1, mode: 'pen', color: '#ff2442', strokeWidth: 12,
              segments: [{ type: 'free', points: [{ x: 20, y: 30, pressure: 1 }, { x: 180, y: 320, pressure: 1 }, { x: 330, y: 600, pressure: 1 }] }]
            }]
          }, {
            id: 'e2e-page-2',
            title: 'Renderer test page 2',
            layers: [{
              id: 'e2e-text-2', type: 'text', content: 'Second page',
              fontSize: '28px', fontFamily: 'Arial', color: '#ffcc55',
              bgColor: 'transparent', bold: false, align: 'center',
              x: 30, y: 200, width: 300, height: 80, opacity: 1
            }]
          }],
          fonts: [], assets: [{ id: 'e2e-image-asset', type: 'image', name: 'E2E asset', data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/S7sAAAAASUVORK5CYII=' }], backdrops: [{ customId: 42, name: 'E2E backdrop', dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/S7sAAAAASUVORK5CYII=', isMask: true }], customBackdropStyles: [{ id: 'bcs-e2e-fixture-01', name: 'E2E CSS backdrop', css: 'background:linear-gradient(90deg,#ff2442,#ffcc55);border-radius:12px;box-shadow:0 2px 6px rgba(0,0,0,.2)', before: 'inset:0;background:repeating-linear-gradient(45deg,transparent 0,rgba(255,255,255,.2) 1px,transparent 2px,transparent 5px)', after: '' }], backgroundImages: [{ customImageId: 77, dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/S7sAAAAASUVORK5CYII=' }],
          effects: [
            { id: 'e2e-custom-glow', name: 'E2E glow', template: 'text-shadow: 0 0 6px {color}', params: { color: { default: '#ffffff' } } },
            { id: 'e2e-custom-stroke', name: 'E2E stroke', template: '-webkit-text-stroke: {width}px {color}', params: { width: { default: 2 }, color: { default: '#123456' } } }
          ],
          missing: [], warnings: []
        }
      };
    const response = await fetch('http://127.0.0.1:' + config.port + '/export', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(result.pages.length, 2);
    assert.equal(result.hydratedAssetCount, 1, 'assetId-backed layer should hydrate from AssetRegistry before renderCanvas');
    assert.deepEqual(result.textMarks.map(item => item.kind).sort(),
      ['block','box','circle','highlight','marker','underline'].sort(),
      'all six independent whole-layer marks must reach the actual Chromium export DOM');
    assert.ok(result.textMarks.some(item => item.layerId === 'e2e-text-1' && item.kind === 'circle'),
      'custom image backdrop and whole-layer mark must coexist in export');
    assert.ok(result.textMarks.some(item => item.layerId === 'e2e-css-backdrop-layer' && item.kind === 'box'),
      'custom CSS backdrop and whole-layer mark must coexist in export');
    const stackedEffects = result.effectStacks.find(item => item.layerId === 'e2e-text-1');
    assert.ok(stackedEffects, 'the native Chromium export must verify the complete effect stack');
    assert.deepEqual(stackedEffects.ids, ['e2e-custom-glow', 'e2e-custom-stroke']);
    assert.ok(stackedEffects.verified.some(item => item.id === 'e2e-custom-glow' && item.properties.includes('text-shadow')));
    assert.ok(stackedEffects.verified.some(item => item.id === 'e2e-custom-stroke' && item.properties.includes('-webkit-text-stroke')));

    assert.equal(result.pages[0].pageId, 'e2e-page-1');
    assert.equal(result.pages[1].pageId, 'e2e-page-2');
    // The renderer must use a desktop-sized viewport so fixed editor sidebars cannot
    // collapse/overlap the canvas before the canvas-only locator screenshot.
    const png = Buffer.from(result.pages[0].data, 'base64');
    assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.ok(png.length > 1000, 'PNG output should contain rendered content');
    assert.equal(png.readUInt32BE(16), 720, 'scale=2 should produce a 720px wide image');
    assert.equal(png.readUInt32BE(20), 1280, 'scale=2 should produce a 1280px tall image');
    assert.ok(Buffer.from(result.pages[1].data, 'base64').length > 1000);
    // A missing effect in an otherwise valid stack must fail closed; it must never be silently omitted.
    const invalidEffectBundle = structuredClone(payload.bundle);
    invalidEffectBundle.pages[0].layers[0].effectClasses = [
      'e2e-custom-glow', 'e2e-missing-effect'
    ];
    const invalidEffectResponse = await fetch('http://127.0.0.1:' + config.port + '/export', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, bundle: invalidEffectBundle })
    });
    const invalidEffect = await invalidEffectResponse.json();
    assert.equal(invalidEffectResponse.status, 500);
    assert.equal(invalidEffect.code, 'EXPORT_RENDER_FAILED');
    assert.match(invalidEffect.reason, /特效定义缺失或未应用/);

    const invalidFontResponse = await fetch('http://127.0.0.1:' + config.port + '/export', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, bundle: { ...payload.bundle, fonts: [{ family: 'BrokenFixtureFont', aliases: [], data: 'data:font/ttf;base64,AAAA' }] } })
    });
    const invalidFont = await invalidFontResponse.json();
    assert.equal(invalidFontResponse.status, 500);
    assert.match(invalidFont.reason, /字体加载失败/);

    for (const scale of [1, 3]) {
      const scaledResponse = await fetch('http://127.0.0.1:' + config.port + '/export', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, scale })
      });
      const scaled = await scaledResponse.json();
      assert.equal(scaledResponse.status, 200, JSON.stringify(scaled));
      const scaledPng = Buffer.from(scaled.pages[0].data, 'base64');
      assert.equal(scaledPng.readUInt32BE(16), 360 * scale);
      assert.equal(scaledPng.readUInt32BE(20), 640 * scale);
    }
  } finally {
    child.kill('SIGTERM');
    lines.close();
  }
});
