/* Strict image DataURL validation for style-pack dependency closure.
 * Raster assets are checked against decoded file signatures. SVG is accepted only
 * for explicitly marked BackdropDB masks and only after the app's SVG sanitizer.
 */
(function (root) {
  'use strict';

  const PREFIX_SVG = 'data:image/svg+xml;utf8,';
  const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const BASE64_VALUES = new Int16Array(128);
  BASE64_VALUES.fill(-1);
  for (let i = 0; i < BASE64.length; i++) BASE64_VALUES[BASE64.charCodeAt(i)] = i;

  const SIGNATURES = Object.freeze({
    png: Object.freeze({ length: 8, bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] }),
    jpeg: Object.freeze({ length: 3, bytes: [0xff, 0xd8, 0xff] }),
    webp: Object.freeze({ length: 12, bytes: [0x52, 0x49, 0x46, null, null, null, null, null, 0x57, 0x45, 0x42, 0x50] }),
    gif: Object.freeze({ length: 6, bytes: [0x47, 0x49, 0x46, 0x38, null, 0x61] })
  });

  const fail = message => { throw new Error(message); };

  function inspectBase64(payload, maxChars) {
    if (typeof payload !== 'string' || payload.length === 0) fail('图片Base64数据为空。');
    if (payload.length > maxChars) fail('图片Base64数据超过大小上限。');

    let padding = 0;
    if (payload.endsWith('==')) padding = 2;
    else if (payload.endsWith('=')) padding = 1;
    const bodyLength = payload.length - padding;
    const remainder = bodyLength % 4;

    if (padding && (payload.length % 4 !== 0 ||
        (padding === 2 && remainder !== 2) ||
        (padding === 1 && remainder !== 3))) {
      fail('图片Base64填充格式无效。');
    }
    if (!padding && remainder === 1) fail('图片Base64长度无效。');

    for (let i = 0; i < bodyLength; i++) {
      const code = payload.charCodeAt(i);
      if (code >= BASE64_VALUES.length || BASE64_VALUES[code] < 0) {
        fail('图片Base64包含非法字符。');
      }
    }
    for (let i = bodyLength; i < payload.length; i++) {
      if (payload.charCodeAt(i) !== 61) fail('图片Base64填充位置无效。');
    }

    if (remainder === 2 && (BASE64_VALUES[payload.charCodeAt(bodyLength - 1)] & 15) !== 0) {
      fail('图片Base64尾部填充位无效。');
    }
    if (remainder === 3 && (BASE64_VALUES[payload.charCodeAt(bodyLength - 1)] & 3) !== 0) {
      fail('图片Base64尾部填充位无效。');
    }

    const byteLength = Math.floor(bodyLength * 3 / 4);
    return {
      byteLength,
      prefix(length) {
        const output = new Uint8Array(Math.min(length, byteLength));
        let out = 0;
        for (let offset = 0; offset < bodyLength && out < output.length; offset += 4) {
          const a = BASE64_VALUES[payload.charCodeAt(offset)];
          const b = BASE64_VALUES[payload.charCodeAt(offset + 1)];
          const c = offset + 2 < bodyLength ? BASE64_VALUES[payload.charCodeAt(offset + 2)] : 0;
          const d = offset + 3 < bodyLength ? BASE64_VALUES[payload.charCodeAt(offset + 3)] : 0;
          if (out < output.length) output[out++] = (a << 2) | (b >>> 4);
          if (out < output.length && offset + 2 < bodyLength) output[out++] = ((b & 15) << 4) | (c >>> 2);
          if (out < output.length && offset + 3 < bodyLength) output[out++] = ((c & 3) << 6) | d;
        }
        return output;
      }
    };
  }

  function validateRasterDataUrl(dataUrl, options) {
    options = options || {};
    if (typeof dataUrl !== 'string') fail('图片DataURL必须是字符串。');
    const match = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/=]+)$/i.exec(dataUrl);
    if (!match) fail('图片DataURL格式或MIME类型不受支持。');

    const mime = match[1].toLowerCase();
    const signature = SIGNATURES[mime];
    const maxBase64Chars = options.maxBase64Chars === undefined ? 512 * 1024 * 1024 : options.maxBase64Chars;
    if (!Number.isSafeInteger(maxBase64Chars) || maxBase64Chars < 1) fail('图片Base64大小限制参数无效。');
    const info = inspectBase64(match[2], maxBase64Chars);
    if (info.byteLength < signature.length) fail('图片数据被截断，文件签名不完整。');
    const prefix = info.prefix(signature.length);
    if (mime === 'gif' && prefix[4] !== 0x37 && prefix[4] !== 0x39) {
      fail('GIF文件签名版本无效。');
    }
    for (let i = 0; i < signature.length; i++) {
      if (signature.bytes[i] !== null && prefix[i] !== signature.bytes[i]) {
        fail('图片MIME类型与真实文件签名不一致。');
      }
    }
    return Object.freeze({
      kind: 'raster',
      mime: 'image/' + mime,
      byteLength: info.byteLength
    });
  }

  function validateSvgMaskDataUrl(dataUrl, options) {
    options = options || {};
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith(PREFIX_SVG)) {
      fail('SVG形状蒙版DataURL格式无效。');
    }
    const maxChars = options.maxSvgChars === undefined ? 2 * 1024 * 1024 : options.maxSvgChars;
    const maxNodes = options.maxSvgNodes === undefined ? 10000 : options.maxSvgNodes;
    const maxDepth = options.maxSvgDepth === undefined ? 64 : options.maxSvgDepth;
    if (!Number.isSafeInteger(maxChars) || maxChars < 1 ||
        !Number.isSafeInteger(maxNodes) || maxNodes < 1 ||
        !Number.isSafeInteger(maxDepth) || maxDepth < 1) {
      fail('SVG形状蒙版边界参数无效。');
    }
    const encoded = dataUrl.slice(PREFIX_SVG.length);
    if (!encoded || encoded.length > maxChars * 12) fail('SVG形状蒙版超过大小上限。');

    let source;
    try { source = decodeURIComponent(encoded); }
    catch (_) { fail('SVG形状蒙版URI编码损坏。'); }
    if (!source || source.length > maxChars || encodeURIComponent(source) !== encoded) {
      fail('SVG形状蒙版URI编码不规范或超过大小上限。');
    }
    if (/<!DOCTYPE|<!ENTITY|<\?xml|<\?xml-stylesheet/i.test(source)) {
      fail('SVG形状蒙版不允许DOCTYPE、实体或处理指令。');
    }

    if (typeof DOMParser !== 'function') fail('当前环境不支持安全SVG解析，拒绝恢复形状蒙版。');
    let documentNode;
    try { documentNode = new DOMParser().parseFromString(source, 'image/svg+xml'); }
    catch (_) { fail('SVG形状蒙版XML解析失败。'); }
    if (!documentNode || documentNode.querySelector('parsererror')) fail('SVG形状蒙版XML解析失败。');
    const svg = documentNode.documentElement;
    if (!svg || String(svg.localName || svg.tagName).toLowerCase() !== 'svg') {
      fail('SVG形状蒙版根节点无效。');
    }
    const allowedTags = new Set([
      'svg', 'g', 'defs', 'path', 'image', 'circle', 'ellipse', 'rect',
      'polygon', 'polyline', 'line', 'lineargradient', 'radialgradient', 'stop', 'text', 'tspan', 'title', 'desc'
    ]);
    const allowedAttrs = new Set([
      'xmlns', 'viewbox', 'preserveaspectratio', 'd', 'fill', 'stroke',
      'stroke-width', 'stroke-linejoin', 'stroke-linecap', 'fill-opacity',
      'stroke-opacity', 'opacity', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy',
      'r', 'rx', 'ry', 'points', 'transform', 'id', 'gradientunits', 'offset',
      'stop-color', 'stop-opacity', 'font-size', 'font-family', 'font-weight',
      'text-anchor', 'dominant-baseline'
    ]);
    const stack = [{ node: svg, depth: 0 }];
    const definedIds = new Set();
    const referencedIds = [];
    let nodes = 0;
    while (stack.length) {
      const current = stack.pop();
      const node = current.node;
      nodes++;
      if (nodes > maxNodes) fail('SVG形状蒙版节点数超过上限。');
      if (current.depth > maxDepth) fail('SVG形状蒙版嵌套深度超过上限。');

      if (node.nodeType === 1) {
        if (node.namespaceURI !== 'http://www.w3.org/2000/svg') {
          fail('SVG形状蒙版包含非SVG命名空间元素。');
        }
        const tag = String(node.localName || node.tagName).toLowerCase();
        if (!allowedTags.has(tag) || tag === 'foreignobject') {
          fail('SVG形状蒙版包含不允许的标签：' + tag);
        }
        let rasterHrefCount = 0;
        for (const attr of Array.from(node.attributes || [])) {
          const name = String(attr.name).toLowerCase();
          const value = String(attr.value || '');
          if (name.startsWith('on') || name === 'style' || name === 'src' || name === 'srcset') {
            fail('SVG形状蒙版包含事件、样式或外部引用属性。');
          }
          if (name === 'href' || name === 'xlink:href') {
            if (tag !== 'image') fail('SVG形状蒙版只允许image元素引用内嵌栅格图片。');
            validateRasterDataUrl(value, 'SVG形状蒙版内嵌图片无效：');
            rasterHrefCount++;
            continue;
          }
          if (!allowedAttrs.has(name)) fail('SVG形状蒙版包含不允许的属性：' + name);
          if (name === 'xmlns') {
            if (value !== 'http://www.w3.org/2000/svg') fail('SVG形状蒙版命名空间无效。');
          } else if (name === 'id') {
            if (!/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(value) || definedIds.has(value)) {
              fail('SVG形状蒙版包含无效或重复的内部ID。');
            }
            definedIds.add(value);
          } else if (/url\s*\(|javascript:|https?:\/\/|data:/i.test(value)) {
            const internalUrl = /^url\(\s*#([A-Za-z_][A-Za-z0-9_.:-]*)\s*\)$/i.exec(value);
            if (!internalUrl || (name !== 'fill' && name !== 'stroke')) {
              fail('SVG形状蒙版属性值包含外部资源或主动内容。');
            }
            referencedIds.push(internalUrl[1]);
          }
        }
        if (tag === 'image' && rasterHrefCount !== 1) {
          fail('SVG形状蒙版image元素必须且只能引用一个经过签名校验的内嵌栅格图片。');
        }
      } else if (node.nodeType === 3) {
        const parentTag = node.parentNode && String(node.parentNode.localName || '').toLowerCase();
        if (String(node.nodeValue || '').trim() && parentTag !== 'text' && parentTag !== 'tspan' && parentTag !== 'title' && parentTag !== 'desc') {
          fail('SVG形状蒙版包含不允许的文本节点。');
        }
      } else {
        fail('SVG形状蒙版包含不允许的XML节点。');
      }

      for (const child of Array.from(node.childNodes || [])) {
        stack.push({ node: child, depth: current.depth + 1 });
      }
    }

    for (const id of referencedIds) {
      if (!definedIds.has(id)) fail('SVG形状蒙版引用了不存在的内部渐变ID：' + id);
    }
    return Object.freeze({ kind: 'svg-mask', mime: 'image/svg+xml', characterLength: source.length });
  }

  function validateBackdropDataUrl(dataUrl, isMask, options) {
    if (typeof isMask !== 'boolean') fail('底衬蒙版标记无效。');
    if (isMask && typeof dataUrl === 'string' && dataUrl.startsWith(PREFIX_SVG)) {
      return validateSvgMaskDataUrl(dataUrl, options);
    }
    return validateRasterDataUrl(dataUrl, options);
  }

  root.StylePackImageData = Object.freeze({
    validateRasterDataUrl,
    validateSvgMaskDataUrl,
    validateBackdropDataUrl
  });
})(window);
