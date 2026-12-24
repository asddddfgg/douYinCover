import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';
const WEBP = 'data:image/webp;base64,UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v89WAAAAA==';
const GIF = 'data:image/gif;base64,R0lGODlh';
const JPEG = 'data:image/jpeg;base64,/9j/';

async function withPage(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'style-pack-image-data-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>image data validation</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    await page.evaluate(() => {
      window.SVG_ALLOWED_TAGS = new Set(['svg', 'g', 'path', 'image', 'circle', 'ellipse', 'rect', 'polygon', 'polyline', 'line', 'text', 'tspan', 'title', 'desc']);
      window.SVG_ALLOWED_ATTRS = new Set(['xmlns', 'viewbox', 'preserveaspectratio', 'd', 'fill', 'stroke', 'stroke-width', 'stroke-linejoin', 'stroke-linecap', 'fill-opacity', 'stroke-opacity', 'opacity', 'width', 'height', 'x', 'y', 'cx', 'cy', 'r', 'rx', 'ry', 'points', 'transform']);
    });
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/backdrop-panel.js') });
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/style-pack-image-data.js') });
    await run(page);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('accepts PNG, JPEG, WebP and GIF only when decoded file signatures match their MIME', async () => {
  await withPage(async page => {
    const result = await page.evaluate(({ png, jpeg, webp, gif }) => [
      StylePackImageData.validateRasterDataUrl(png),
      StylePackImageData.validateRasterDataUrl(jpeg),
      StylePackImageData.validateRasterDataUrl(webp),
      StylePackImageData.validateRasterDataUrl(gif)
    ], { png: PNG, jpeg: JPEG, webp: WEBP, gif: GIF });
    assert.deepEqual(result.map(x => x.mime), ['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
    assert.ok(result.every(x => x.kind === 'raster' && x.byteLength > 0));
  });
});

test('rejects MIME spoofing, truncated signatures, malformed Base64 and non-canonical padding bits', async () => {
  await withPage(async page => {
    const errors = await page.evaluate(({ png, jpeg }) => {
      const capture = value => {
        try { StylePackImageData.validateRasterDataUrl(value); return ''; }
        catch (error) { return error.message; }
      };
      return {
        spoofed: capture('data:image/jpeg;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='),
        truncated: capture('data:image/png;base64,AAAA'),
        invalidGifVersion: capture('data:image/gif;base64,R0lGODhh'),
        invalidCharacter: capture('data:image/png;base64,AA*A'),
        misplacedPadding: capture('data:image/png;base64,AA=A'),
        invalidPadBits: capture('data:image/png;base64,AB=='),
        whitespace: capture('data:image/png;base64,AA AA'),
        svgAsRaster: capture('data:image/png;base64,' + 'A'.repeat(8))
      };
    }, { png: PNG, jpeg: JPEG });
    assert.match(errors.spoofed, /MIME类型与真实文件签名不一致/);
    assert.match(errors.truncated, /签名不完整/);
    assert.match(errors.invalidGifVersion, /GIF文件签名版本无效/);
    assert.match(errors.invalidCharacter, /非法字符|格式或MIME类型不受支持/);
    assert.match(errors.misplacedPadding, /非法字符|填充/);
    assert.match(errors.invalidPadBits, /填充位无效/);
    assert.match(errors.whitespace, /格式或MIME类型不受支持/);
    assert.match(errors.svgAsRaster, /格式或MIME类型不受支持|签名不完整/);
  });
});

test('accepts safe sanitized SVG only for BackdropDB shape masks', async () => {
  await withPage(async page => {
    const result = await page.evaluate(() => {
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M0 0L100 100" fill="#fff"/></svg>';
      const dataUrl = 'data:image/svg+xml;utf8,' + encodeURIComponent(svg);
      return {
        mask: StylePackImageData.validateBackdropDataUrl(dataUrl, true),
        rasterMask: StylePackImageData.validateBackdropDataUrl('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', true),
        ordinary: (() => {
          try { StylePackImageData.validateBackdropDataUrl(dataUrl, false); return ''; }
          catch (error) { return error.message; }
        })()
      };
    });
    assert.equal(result.mask.kind, 'svg-mask');
    assert.equal(result.mask.mime, 'image/svg+xml');
    assert.equal(result.rasterMask.kind, 'raster');
    assert.match(result.ordinary, /格式或MIME类型不受支持/);
  });
});

test('preserves the existing safe SVG gradient vocabulary and internal references', async () => {
  await withPage(async page => {
    const result = await page.evaluate(() => {
      const wrap = svg => 'data:image/svg+xml;utf8,' + encodeURIComponent(svg);
      const safe = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><linearGradient id="g1" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="100" y2="100"><stop offset="0%" stop-color="#fff"/><stop offset="100%" stop-color="#000"/></linearGradient></defs><path d="M0 0L100 100" fill="url(#g1)"/></svg>';
      const dangling = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0" fill="url(#missing)"/></svg>';
      const capture = value => {
        try { StylePackImageData.validateSvgMaskDataUrl(wrap(value)); return ''; }
        catch (error) { return error.message; }
      };
      return { safe: capture(safe), dangling: capture(dangling) };
    });
    assert.equal(result.safe, '');
    assert.match(result.dangling, /不存在的内部渐变ID/);
  });
});

test('rejects active, external, malformed and oversized SVG mask content', async () => {
  await withPage(async page => {
    const errors = await page.evaluate(() => {
      const wrap = source => 'data:image/svg+xml;utf8,' + encodeURIComponent(source);
      const capture = (url, options) => {
        try { StylePackImageData.validateSvgMaskDataUrl(url, options); return ''; }
        catch (error) { return error.message; }
      };
      const safe = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0L1 1"/></svg>';
      return {
        script: capture(wrap('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>')),
        event: capture(wrap('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><path d="M0 0"/></svg>')),
        embeddedHref: capture(wrap('<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/png;base64,AAAA"/></svg>')),
        validEmbeddedRaster: capture(wrap('<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII="/></svg>')),
        nestedSvg: capture(wrap('<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/svg+xml;utf8,%3Csvg%2F%3E"/></svg>')),
        externalValue: capture(wrap('<svg xmlns="http://www.w3.org/2000/svg"><path fill="url(https://example.invalid/a)"/></svg>')),
        doctype: capture(wrap('<!DOCTYPE svg [<!ENTITY x "x">]><svg xmlns="http://www.w3.org/2000/svg"/>')),
        style: capture(wrap('<svg xmlns="http://www.w3.org/2000/svg"><path style="fill:red"/></svg>')),
        badEncoding: capture('data:image/svg+xml;utf8,%ZZ'),
        tooLarge: capture(wrap(safe), { maxSvgChars: 8 }),
        tooManyNodes: capture(wrap(safe), { maxSvgNodes: 1 })
      };
    });
    assert.match(errors.script, /不允许的标签|主动或外部内容/);
    assert.match(errors.event, /事件属性|事件、样式/);
    assert.match(errors.embeddedHref, /签名不完整/);
    assert.equal(errors.validEmbeddedRaster, '');
    assert.match(errors.nestedSvg, /格式或MIME类型不受支持/);
    assert.match(errors.externalValue, /属性值包含外部资源/);
    assert.match(errors.doctype, /DOCTYPE|解析失败/);
    assert.match(errors.style, /不允许的属性|事件、样式/);
    assert.match(errors.badEncoding, /URI编码损坏/);
    assert.match(errors.tooLarge, /大小上限/);
    assert.match(errors.tooManyNodes, /节点数超过上限/);
  });
});

test('fails closed when secure XML parsing is unavailable', async () => {
  await withPage(async page => {
    const message = await page.evaluate(() => {
      const parser = window.DOMParser;
      window.DOMParser = undefined;
      const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
      let result = '';
      try { StylePackImageData.validateSvgMaskDataUrl('data:image/svg+xml;utf8,' + encodeURIComponent(svg)); }
      catch (error) { result = error.message; }
      window.DOMParser = parser;
      return result;
    });
    assert.match(message, /不支持安全SVG解析/);
  });
});
