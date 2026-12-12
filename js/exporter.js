// ============================================================
// exporter.js ?导出系统（P3：从 app.js 迁出?// 职责边界?//   ?负责：exportElementToPNG（html2canvas 导出核心?//            _buildOnCloneForExport（onclone 预处理：行内 invert / padding 补偿 / 波浪线栅格化 / risky 文字栅格化）
//            _needsRasterize / _parseEffectStyle / _parseLinearGradient / _drawTextToDataUrl /
//            _isBgBoxEffectClass / isBgBoxLayer / _rasterizeByOffscreenHtml2Canvas /
//            _rasterizeTextNodeIntoClone / _rasterizeRiskyText / _invertCssColor
//            导出面板：openExportPanel / closeExportPanel / runExportFromPanel / initExportPanel / exportAllPagesAsPNG
//   ?不负责：画布渲染（在 app.js ?renderCanvas?//   ?不负责：特效定义（在 effects.js?//   ?不负责：选区 / 字体 / 背景（各自模块）
// 依赖：state / html2canvas（CDN? getAllEffectsMaster / renderEffectCss 等全局
// 被依赖：app.js ?DOMContentLoaded ?initExportPanel()
//          app.js ?DOMContentLoaded 里保?initExportPanel() 调用（函数声明会提升到全局?// 加载顺序：必须晚?app.js（本文件函数声明覆盖 app.js 同名旧声明）
// ============================================================

window.__EXPORTER_READY__ = true;
console.log('[Exporter] module ready');

// ============================================================
// ?1 批：_needsRasterize / _parseEffectStyle / _parseLinearGradient
// ============================================================

function _needsRasterize(effectClass) {
    if (!effectClass) return false;
    let eff = null;
    try {
        if (typeof getAllEffectsMaster === 'function') {
            eff = getAllEffectsMaster().find(e => e.id === effectClass);
        }
    } catch (e) {
        if (window.Utils && Utils.log) Utils.log.warn('[Exporter] 读取特效定义失败', effectClass, e);
    }
    if (!eff || !eff.css) return false;
    const c = eff.css.toLowerCase();
    if (c.includes('background-clip: text') || c.includes('-webkit-background-clip: text')) return true;
    if (c.includes('-webkit-text-fill-color')) return true;
    if (c.includes('-webkit-text-stroke')) return true;
    if (/(^|;|\s)text-shadow\s*:/.test(c)) return true;
    if (/(^|;|\s)animation\s*:/.test(c)) return true;
    if (/(^|;|\s)filter\s*:/.test(c)) return true;
    if (c.includes('backdrop-filter')) return true;
    if (c.includes('clip-path')) return true;
    if (c.includes('mix-blend-mode')) return true;
    const hasBg = /(^|;|\s)background(-color)?\s*:/.test(c) && !c.includes('background-clip');
    if (hasBg) return true;
    const risky = ['my_custom_eff_10','my_custom_eff_11','my_custom_eff_12','my_custom_eff_13','my_custom_eff_14','my_custom_eff_15','my_custom_eff_16','my_custom_eff_17','my_custom_eff_18','my_custom_eff_19','my_custom_eff_20','my_custom_eff_26','my_custom_eff_27','my_custom_eff_28','my_custom_eff_29','my_custom_eff_30','my_custom_eff_87','my_custom_eff_88','my_custom_eff_89','my_custom_eff_90','my_custom_eff_91','my_custom_eff_92','my_custom_eff_93','my_custom_eff_94','my_custom_eff_95','my_custom_eff_99','my_custom_eff_100','my_custom_eff_74','my_custom_eff_75','my_custom_eff_76','my_custom_eff_77','my_custom_eff_78','my_custom_eff_60','my_custom_eff_61','my_custom_eff_41','my_custom_eff_42','my_custom_eff_43','my_custom_eff_44','my_custom_eff_45','my_custom_eff_46','my_custom_eff_47','my_custom_eff_48','my_custom_eff_49','my_custom_eff_50','my_custom_eff_51','my_custom_eff_52','my_custom_eff_97','my_custom_eff_98'];
    return risky.includes(effectClass);
}

function _parseEffectStyle(effectClass, computedStyle) {
    const cs = computedStyle;
    const out = { fill: cs.color || '#ffffff', stroke: null, strokeWidth: 0, shadow: null, backgroundGradient: null };
    const ts = cs.textShadow;
    if (ts && ts !== 'none') out.shadow = ts;
    // 自定义特效/描边不一定在固定 id 表里，优先使用浏览器实际计算出的描边值。
    const computedStrokeWidth = parseFloat(cs.webkitTextStrokeWidth) || 0;
    if (computedStrokeWidth > 0) {
        out.stroke = cs.webkitTextStrokeColor || out.fill;
        out.strokeWidth = computedStrokeWidth;
    }
    if (/^my_custom_eff_2[6-9]$/.test(effectClass) || effectClass === 'my_custom_eff_30') {
        const strokeMap = {
            my_custom_eff_26: { color: '#000', width: 1 },
            my_custom_eff_27: { color: '#ff0000', width: 2 },
            my_custom_eff_28: { color: '#0088ff', width: 2 },
            my_custom_eff_29: { color: '#ffd700', width: 2 },
            my_custom_eff_30: { color: null, width: 2 }
        };
        const s = strokeMap[effectClass];
        if (s) { out.stroke = s.color; out.strokeWidth = s.width; }
    }
    if (cs.backgroundImage && cs.backgroundImage.includes('gradient')) {
        out.backgroundGradient = cs.backgroundImage;
        out.fill = null;
    }
    return out;
}

function _parseLinearGradient(cssGradient) {
    const m = cssGradient.match(/linear-gradient\(\s*([\d.]+)deg\s*,(.+)\)\s*$/i);
    if (!m) return null;
    const angleDeg = parseFloat(m[1]);
    const rest = m[2];
    const stops = [];
    let depth = 0, cur = '';
    for (let i = 0; i < rest.length; i++) {
        const ch = rest[i];
        if (ch === '(') depth++;
        else if (ch === ')') depth--;
        if (ch === ',' && depth === 0) { stops.push(cur.trim()); cur = ''; }
        else { cur += ch; }
    }
    if (cur.trim()) stops.push(cur.trim());
    const parsed = [];
    stops.forEach((s, idx) => {
        const mm = s.match(/^(rgba?\([^)]+\))(?:\s+([\d.]+%))?/i);
        if (!mm) return;
        const color = mm[1];
        const pos = mm[2] ? parseFloat(mm[2]) / 100 : (idx / Math.max(1, stops.length - 1));
        parsed.push({ color, pos });
    });
    return parsed.length >= 2 ? { angleDeg, stops: parsed } : null;
}

console.log('[Exporter] module ready');

// ============================================================
// ?2 批：_drawTextToDataUrl
// ============================================================

function _drawTextToDataUrl(el, layerStyle) {
    let styleTarget = el;
    const innerSpan = el.querySelector('span[data-effect-span], span[class*="eff"], span[class*="effect"]');
    if (innerSpan) {
        styleTarget = innerSpan;
    }
    const cs = window.getComputedStyle(styleTarget);

    const fontSize = parseFloat(cs.fontSize) || 28;
    let fontFamily = cs.fontFamily || 'sans-serif';
    let fontWeight = cs.fontWeight || 'normal';
    let fontStyle = cs.fontStyle || 'normal';
    if (cs.fontSynthesis === 'none') {
        if (fontWeight === 'bold' || parseInt(fontWeight, 10) >= 600) fontWeight = 'normal';
        if (fontStyle === 'italic' || fontStyle === 'oblique') fontStyle = 'normal';
    }

    // Resolve the real font from layer data first, then ancestor chain, then computed style.
    (function resolveRealFont() {
        const generic = /^(serif|sans-serif|monospace|cursive|fantasy|system-ui|-apple-system|inherit|initial|unset)$/i;

        // 1) 优先从图层数据取
        const layerEl = el.closest && el.closest('.canvas-layer');
        if (layerEl && layerEl.dataset && layerEl.dataset.id && window.state) {
            const layerId = layerEl.dataset.id;
            let layer = null;
            for (const p of (state.pages || [])) {
                const found = (p.layers || []).find(l => l.id === layerId);
                if (found) { layer = found; break; }
            }
            if (layer && layer.fontFamily) {
                const safe = (typeof window._safeFontFamily === 'function')
                    ? window._safeFontFamily(layer.fontFamily)
                    : layer.fontFamily;
                fontFamily = safe;
                return;
            }
        }

        // fallback: ancestor chain
        const first = fontFamily.split(',')[0].replace(/["']/g, '').trim();
        if (!generic.test(first)) return;
        let node = el;
        while (node && node !== document.body) {
            const ncs = window.getComputedStyle(node);
            const nf = (ncs.fontFamily || '').split(',')[0].replace(/["']/g, '').trim();
            if (nf && !generic.test(nf)) {
                fontFamily = ncs.fontFamily;
                return;
            }
            if (node === layerEl) break;
            node = node.parentElement;
        }
    })();
    const letterSpacing = parseFloat(cs.letterSpacing) || 0;
    const lineHeightRaw = cs.lineHeight;
    let lineHeight = fontSize * 1.2;
    if (lineHeightRaw && lineHeightRaw !== 'normal') lineHeight = parseFloat(lineHeightRaw);
    const align = cs.textAlign || 'left';

    const rawText = el.innerText || '';
    const lines = rawText.split('\n');

    const measureCanvas = document.createElement('canvas');
    const mctx = measureCanvas.getContext('2d');
    const fontStr = `${fontStyle} ${fontWeight} ${fontSize}px ${fontFamily}`;
    mctx.font = fontStr;
    const shadowList = _parseTextShadowList(layerStyle.shadow, cs.color)
        .concat(_parseFilterShadows(cs.filter, cs.color));

    function measureLineWidth(line) {
        const base = mctx.measureText(line).width;
        const spacing = letterSpacing > 0 ? Math.max(0, line.length - 1) * letterSpacing : 0;
        return base + spacing;
    }
    let maxWidth = 0;
    lines.forEach(line => {
        const w = measureLineWidth(line);
        if (w > maxWidth) maxWidth = w;
    });
    // Keep the canvas size aligned with the DOM text box; pad is compensated by negative margin.
    const elW = Math.max(1, el.offsetWidth || 0);
    const elH = Math.max(1, el.offsetHeight || 0);
    let shadowPad = 0;
    shadowList.forEach(s => {
        shadowPad = Math.max(shadowPad, Math.abs(s.x) + Math.abs(s.y) + s.blur);
    });
    const pad = Math.ceil((layerStyle.strokeWidth || 0) + shadowPad + 4); // Slightly more pad for safety but consistent
    const contentW = Math.max(elW, Math.ceil(maxWidth));
    const contentH = Math.max(elH, Math.ceil(lines.length * lineHeight));
    const canvasW = Math.ceil(contentW + pad * 2);
    const canvasH = Math.ceil(contentH + pad * 2);

    const scale = _rasterScale();
    const canvas = document.createElement('canvas');
    canvas.width = canvasW * scale;
    canvas.height = canvasH * scale;
    const ctx = canvas.getContext('2d');
    ctx.scale(scale, scale);

    // Ensure background matches DOM
    if (cs.backgroundColor && cs.backgroundColor !== 'rgba(0, 0, 0, 0)' && cs.backgroundColor !== 'transparent') {
        ctx.fillStyle = cs.backgroundColor;
        ctx.fillRect(pad, pad, contentW, contentH); // Only fill the content area
    }
    ctx.font = fontStr;
    ctx.textBaseline = 'alphabetic';
    const fontMetrics = (function () {
        try { return mctx.measureText(lines[0] || '国'); } catch (e) { return null; }
    })();
    
    // Xiaolai-Regular specific baseline fix:
    // Browser rendering of Xiaolai-Regular often has a different baseline offset 
    // compared to standard fonts. We use fontBoundingBox if available, 
    // otherwise fallback to a more aggressive ascent to lift the text.
    const fontAscent = (fontMetrics && isFinite(fontMetrics.fontBoundingBoxAscent))
        ? fontMetrics.fontBoundingBoxAscent
        : (fontMetrics && isFinite(fontMetrics.actualBoundingBoxAscent)
            ? fontMetrics.actualBoundingBoxAscent + (fontSize * 0.05) // Add slight lift
            : fontSize * 0.85); // Slightly higher default ascent

    const fontDescent = (fontMetrics && isFinite(fontMetrics.fontBoundingBoxDescent))
        ? fontMetrics.fontBoundingBoxDescent
        : (fontMetrics && isFinite(fontMetrics.actualBoundingBoxDescent)
            ? fontMetrics.actualBoundingBoxDescent
            : fontSize * 0.15);

    // ROOT CAUSE FIX: DOM centers text within the lineHeight.
    // To match this in Canvas, we must place the baseline at:
    // Middle of the line (lineHeight / 2) + offset from middle to baseline.
    // For standard fonts, the baseline is roughly (ascent - descent)/2 below the middle.
    const middleToBaseline = (fontAscent - fontDescent) / 2;
    const firstBaseline = pad + (lineHeight / 2) + middleToBaseline;
    
    ctx.textAlign = 'left';

    let fillStyle = layerStyle.fill || cs.color || '#ffffff';
    if (layerStyle.backgroundGradient) {
        const g = _parseLinearGradient(layerStyle.backgroundGradient);
        if (g) {
            const rad = (g.angleDeg - 90) * Math.PI / 180;
            const cx = canvasW / 2, cy = canvasH / 2;
            const len = Math.abs(canvasW * Math.cos(rad)) + Math.abs(canvasH * Math.sin(rad));
            const x0 = cx - Math.cos(rad) * len / 2;
            const y0 = cy - Math.sin(rad) * len / 2;
            const x1 = cx + Math.cos(rad) * len / 2;
            const y1 = cy + Math.sin(rad) * len / 2;
            const grad = ctx.createLinearGradient(x0, y0, x1, y1);
            g.stops.forEach(s => grad.addColorStop(s.pos, s.color));
            fillStyle = grad;
        }
    }

    if (layerStyle.shadow) {
        // 每个 text-shadow 层后面单独绘制；真正的绘制在字符循环中完成。
    }

    lines.forEach((line, i) => {
        const w = measureLineWidth(line);
        let x = pad;
        if (align === 'center') x = pad + (contentW - w) / 2;
        else if (align === 'right') x = pad + (contentW - w);
        const y = firstBaseline + i * lineHeight;

        const chars = Array.from(line);
        let charX = x;
        chars.forEach((ch, ci) => {
            shadowList.forEach(s => {
                ctx.shadowColor = s.color;
                ctx.shadowOffsetX = s.x;
                ctx.shadowOffsetY = s.y;
                ctx.shadowBlur = s.blur;
                ctx.fillStyle = fillStyle;
                ctx.fillText(ch, charX, y);
            });
            ctx.shadowColor = 'transparent';
            ctx.shadowOffsetX = 0;
            ctx.shadowOffsetY = 0;
            ctx.shadowBlur = 0;
            if (layerStyle.strokeWidth > 0) {
                if (layerStyle.stroke) {
                    ctx.lineWidth = layerStyle.strokeWidth * 2;
                    ctx.strokeStyle = layerStyle.stroke;
                    ctx.lineJoin = 'round';
                    ctx.strokeText(ch, charX, y);
                } else if (layerStyle.backgroundGradient) {
                    const g = _parseLinearGradient(layerStyle.backgroundGradient);
                    if (g) {
                        const rad = (g.angleDeg - 90) * Math.PI / 180;
                        const cx = canvasW / 2, cy = canvasH / 2;
                        const len = Math.abs(canvasW * Math.cos(rad)) + Math.abs(canvasH * Math.sin(rad));
                        const grad2 = ctx.createLinearGradient(
                            cx - Math.cos(rad) * len / 2, cy - Math.sin(rad) * len / 2,
                            cx + Math.cos(rad) * len / 2, cy + Math.sin(rad) * len / 2
                        );
                        g.stops.forEach(s => grad2.addColorStop(s.pos, s.color));
                        ctx.lineWidth = layerStyle.strokeWidth * 2;
                        ctx.strokeStyle = grad2;
                        ctx.lineJoin = 'round';
                        ctx.strokeText(ch, charX, y);
                    }
                }
            }

            ctx.fillStyle = fillStyle;
            ctx.fillText(ch, charX, y);

            charX += mctx.measureText(ch).width + (letterSpacing > 0 ? letterSpacing : 0);
        });
        const deco = cs.textDecorationLine || cs.textDecoration || '';
        if (deco && deco !== 'none') {
            const decoColor = _spanColor(cs.textDecorationColor, cs.color);
            const decoStyle = cs.textDecorationStyle || 'solid';
            const decoOffset = _spanPx(cs.textUnderlineOffset);
            const decoThickness = _spanPx(cs.textDecorationThickness) || Math.max(1, fontSize / 16);
            const decoAmp = Math.max(1, decoThickness * 0.8);
            const solidCenter = y + decoOffset - fontSize * 0.033;
            const wavyCenter = y + fontSize * 0.06 + decoOffset;
            ctx.strokeStyle = decoColor;
            ctx.fillStyle = decoColor;
            ctx.lineWidth = decoThickness;
            if (decoStyle === 'wavy') {
                ctx.beginPath();
                let guard = 0;
                for (let xx = x; xx < x + w && guard < 20000; xx += 1, guard++) {
                    const yy = wavyCenter + Math.sin((xx - x) / 2) * decoAmp;
                    xx === x ? ctx.moveTo(xx, yy) : ctx.lineTo(xx, yy);
                }
                ctx.stroke();
            } else if (decoStyle === 'dotted') {
                const step = Math.max(2, decoThickness * 2);
                let guard = 0;
                for (let xx = x; xx < x + w && guard < 20000; xx += step, guard++) {
                    ctx.beginPath();
                    ctx.arc(xx, solidCenter, Math.max(0.5, decoThickness / 2), 0, Math.PI * 2);
                    ctx.fill();
                }
            } else if (decoStyle === 'double') {
                ctx.beginPath();
                ctx.moveTo(x, solidCenter - decoThickness); ctx.lineTo(x + w, solidCenter - decoThickness);
                ctx.moveTo(x, solidCenter + decoThickness); ctx.lineTo(x + w, solidCenter + decoThickness);
                ctx.stroke();
            } else {
                const yLine = deco.includes('line-through') ? (y - fontSize * 0.36) : solidCenter;
                ctx.beginPath();
                ctx.moveTo(x, yLine);
                ctx.lineTo(x + w, yLine);
                ctx.stroke();
            }
        }
    });

    const rasterMeta = {
        width: canvasW,
        height: canvasH,
        pad: pad,
        contentW: contentW,
        contentH: contentH
    };
    window.__lastTextRasterMeta = rasterMeta;
    try {
        window.__effectRasterDebug = window.__effectRasterDebug || [];
        window.__effectRasterDebug.push({
            kind: 'drawText',
            fontSize: fontSize,
            lineHeight: lineHeight,
            fontAscent: fontAscent,
            fontDescent: fontDescent,
            halfLeading: halfLeading,
            pad: pad,
            firstBaseline: firstBaseline,
            elW: elW,
            elH: elH,
            lineCount: lines.length
        });
    } catch (e) { }

    const filterCss = cs.filter;
    if (filterCss && filterCss !== 'none') {
        const filtered = document.createElement('canvas');
        filtered.width = canvas.width;
        filtered.height = canvas.height;
        const fctx = filtered.getContext('2d');
        fctx.filter = filterCss;
        fctx.drawImage(canvas, 0, 0);
        return filtered.toDataURL('image/png');
    }

    return canvas.toDataURL('image/png');
}

console.log('[Exporter] module ready');

// ============================================================
// ?3 ?A：_isBgBoxEffectClass / isBgBoxLayer
// ============================================================

function _isBgBoxEffectClass(effectClass) {
    // 判定逻辑唯一实现?effects.js ?isEffectBgBox（带 CSS 级缓存）
    if (!effectClass) return false;
    if (typeof window.isEffectBgBox === 'function') return window.isEffectBgBox(effectClass);
    return false;
}

function isBgBoxLayer(node) {
    if (!node) return false;
    const layerEl = node.closest('.canvas-layer');
    if (!layerEl) return false;
    const layerId = layerEl.dataset.id;
    const layer = (state.findLayerById ? state.findLayerById(layerId) : null) ||
        (state.layers ? state.layers.find(l => l.id === layerId) : null);
    if (!layer || !layer.effectClass) return false;
    return _isBgBoxEffectClass(layer.effectClass);
}

console.log('[Exporter] module ready');

// ============================================================
// ?3 ?B：_rasterizeByOffscreenHtml2Canvas
// ============================================================

async function _rasterizeByOffscreenHtml2Canvas(originalNode, clonedNode) {
    if (document.fonts && document.fonts.ready) {
        try { await document.fonts.ready; } catch (e) {
            if (window.Utils && Utils.log) Utils.log.warn('[Exporter] 等待字体 ready 失败', e);
        }
    }
    const measureNode = (originalNode.classList && originalNode.classList.contains('canvas-layer'))
        ? originalNode
        : (originalNode.closest('.canvas-layer') || originalNode);
    const ownW = measureNode.offsetWidth || 1;
    const ownH = measureNode.offsetHeight || 1;
    const backdrops = measureNode.querySelectorAll('.layer-backdrop');
    const prevOverflows = [];
    let overflowLeft = 0, overflowTop = 0, overflowRight = 0, overflowBottom = 0;
    backdrops.forEach(bd => {
        const bdLeft = parseFloat(bd.style.left) || 0;
        const bdTop = parseFloat(bd.style.top) || 0;
        const bdW = bd.offsetWidth || 0;
        const bdH = bd.offsetHeight || 0;
        if (bdW === 0 || bdH === 0) return;
        overflowLeft = Math.min(overflowLeft, bdLeft);
        overflowTop = Math.min(overflowTop, bdTop);
        overflowRight = Math.max(overflowRight, bdLeft + bdW);
        overflowBottom = Math.max(overflowBottom, bdTop + bdH);
        prevOverflows.push({ el: bd.parentElement, old: bd.parentElement.style.overflow });
        bd.parentElement.style.overflow = 'visible';
    });
    const boxLeft = Math.min(0, overflowLeft);
    const boxTop = Math.min(0, overflowTop);
    const boxRight = Math.max(ownW, overflowRight);
    const boxBottom = Math.max(ownH, overflowBottom);
    const w = Math.max(1, Math.round(boxRight - boxLeft));
    const h = Math.max(1, Math.round(boxBottom - boxTop));
    let dataUrl = '';
    const maskBackdrops = originalNode.querySelectorAll('.layer-backdrop');
    const prevBgSizes = [];
    maskBackdrops.forEach(bd => {
        const bs = bd.style.backgroundSize;
        if (bs && bs.includes('%')) {
            const parts = bs.split(/\s+/);
            const boxW = bd.offsetWidth;
            const boxH = bd.offsetHeight;
            const wPct = parseFloat(parts[0]) || 100;
            const hPct = parts[1] ? (parseFloat(parts[1]) || 100) : 100;
            prevBgSizes.push({ el: bd, old: bs });
            bd.style.backgroundSize = (boxW * wPct / 100) + 'px ' + (boxH * hPct / 100) + 'px';
        }
    });
    const prevTransform = measureNode.style.transform;
    const prevTransformOrigin = measureNode.style.transformOrigin;
    measureNode.style.transform = 'none';
    measureNode.style.transformOrigin = 'center center';
    try {
        const c = await html2canvas(measureNode, {
            scale: _rasterScale(), backgroundColor: null, logging: false,
            useCORS: true, allowTaint: true,
            x: boxLeft,
            y: boxTop,
            width: w,
            height: h,
            onclone: (clonedDoc) => {
                clonedDoc.querySelectorAll('input[type="color"]').forEach(el => {
                    const span = clonedDoc.createElement('span');
                    span.style.cssText = el.style.cssText;
                    if (el.parentNode) el.parentNode.replaceChild(span, el);
                });
            }
        });
        dataUrl = c.toDataURL('image/png');
    } catch (e) {
        console.warn('离屏截图失败，退回原逻辑:', e);
        measureNode.style.transform = prevTransform;
        measureNode.style.transformOrigin = prevTransformOrigin;
        prevBgSizes.forEach(({ el, old }) => { el.style.backgroundSize = old; });
        prevOverflows.forEach(({ el, old }) => { el.style.overflow = old; });
        return;
    }
    measureNode.style.transform = prevTransform;
    measureNode.style.transformOrigin = prevTransformOrigin;
    prevBgSizes.forEach(({ el, old }) => { el.style.backgroundSize = old; });
    prevOverflows.forEach(({ el, old }) => { el.style.overflow = old; });
    if (!dataUrl) return;
    const isLayerNode = originalNode.classList && originalNode.classList.contains('canvas-layer');
    const img = document.createElement('img');
    img.src = dataUrl;
    img.style.width = w + 'px';
    img.style.height = h + 'px';
    img.style.display = 'block';
    img.style.objectFit = 'fill';
    img.crossOrigin = 'anonymous';
    img.dataset.offscreenRasterized = '1';
    if (isLayerNode) {
        const cs = window.getComputedStyle(originalNode);
        const baseLeftPx = parseFloat(originalNode.style.left || cs.left) || 0;
        const baseTopPx = parseFloat(originalNode.style.top || cs.top) || 0;
        img.style.position = 'absolute';
        img.style.left = (baseLeftPx + boxLeft) + 'px';
        img.style.top = (baseTopPx + boxTop) + 'px';
        img.style.marginLeft = '0px';
        img.style.marginTop = '0px';
        img.style.transformOrigin = originalNode.style.transformOrigin || cs.transformOrigin;
        img.style.opacity = originalNode.style.opacity || cs.opacity;
        img.style.zIndex = originalNode.style.zIndex || cs.zIndex;
        if (originalNode.classList) {
            originalNode.classList.forEach(cls => {
                if (cls === 'selected' || cls === 'editing') return;
                img.classList.add(cls);
            });
        }
    }
    if (clonedNode && clonedNode.parentNode) {
        clonedNode.parentNode.replaceChild(img, clonedNode);
        return _waitForImageLoad(img);
    }
    return _waitForImageLoad(img);
}

console.log('[Exporter] module ready');

// ============================================================
// ?4 ?A：_rasterizeTextNodeIntoClone / _rasterizeRiskyText / _invertCssColor
// ============================================================

function _waitForImageLoad(img) {
    if (!img) return Promise.resolve();
    if (img.complete && img.naturalWidth > 0) return Promise.resolve();
    return new Promise(resolve => {
        let done = false;
        let timer = null;
        const finish = () => {
            if (done) return;
            done = true;
            if (timer) clearTimeout(timer);
            resolve();
        };
        img.onload = finish;
        img.onerror = finish;
        timer = setTimeout(finish, 800);
    });
}

function _copyTextStackingStyle(originalNode, img) {
    if (!originalNode || !img) return;
    const cs = window.getComputedStyle(originalNode);
    const pos = cs.position && cs.position !== 'static' ? cs.position : 'relative';
    // 必须保留原文字层的层叠位置：bgColor 的 .layer-fill 是 z-index:0，
    // 替换成无定位的 <img> 会被底色盖住，表现就是导出后文字消失。
    img.style.position = pos;
    img.style.zIndex = cs.zIndex && cs.zIndex !== 'auto' ? cs.zIndex : '1';
}

async function _rasterizeTextNodeIntoClone(originalNode, clonedNode, effectClass) {
    if (!originalNode || !clonedNode) return;
    try {
        if (originalNode.querySelector('span, b, i, u, s, strong, em')) {
            return Promise.resolve();
        }
        const w = originalNode.offsetWidth || 0;
        const h = originalNode.offsetHeight || 0;
        if (w === 0 || h === 0) return Promise.resolve();

        let styleNode = originalNode;
        const innerSpan = originalNode.querySelector('span[data-effect-span], span[class*="eff"], span[class*="effect"]');
        if (innerSpan) styleNode = innerSpan;
        const computed = window.getComputedStyle(styleNode);
        const layerStyle = _parseEffectStyle(effectClass, computed);
        const dataUrl = _drawTextToDataUrl(originalNode, layerStyle);
        if (!dataUrl) return Promise.resolve();
        const meta = window.__lastTextRasterMeta || {};
        window.__lastTextRasterMeta = null;

        const img = document.createElement('img');
        img.src = dataUrl;
        img.style.width = (meta.width || w) + 'px';
        img.style.height = (meta.height || h) + 'px';
        img.style.marginLeft = (-(meta.pad || 0)) + 'px';
        img.style.marginTop = (-(meta.pad || 0)) + 'px';
        img.style.marginRight = (-(meta.pad || 0)) + 'px';
        img.style.marginBottom = (-(meta.pad || 0)) + 'px';
        img.style.verticalAlign = 'top'; // Ensure no extra baseline gap in DOM
        img.style.display = 'block';
        img.style.objectFit = 'fill';
        img.crossOrigin = 'anonymous';
        _copyTextStackingStyle(originalNode, img);

        if (clonedNode.parentNode) {
            clonedNode.parentNode.replaceChild(img, clonedNode);
        }
        await _waitForImageLoad(img);
    } catch (e) {
        console.warn('rasterize text into clone failed:', e);
    }
}

async function _rasterizeRiskyText(originalNode, clonedNode, effectClass) {
    if (!originalNode || !clonedNode) return;
    if (originalNode.querySelector('span[data-effect-span]')) {
        return;
    }

    const layerEl = originalNode.closest('.canvas-layer');
    if (layerEl && layerEl.querySelector('.layer-backdrop')) {
        const clonedLayerEl = clonedNode.closest('.canvas-layer');
        if (clonedLayerEl) {
            await _rasterizeTextNodeIntoClone(originalNode, clonedNode, effectClass);
            return _rasterizeByOffscreenHtml2Canvas(layerEl, clonedLayerEl);
        }
    }

    if (isBgBoxLayer(originalNode)) {
        return _rasterizeByOffscreenHtml2Canvas(originalNode, clonedNode);
    }

    if (originalNode.querySelector('span, b, i, u, s, strong, em')) return;

    try {
        let styleNode = originalNode;
        const innerSpan = originalNode.querySelector('span[data-effect-span], span[class*="eff"], span[class*="effect"]');
        if (innerSpan) styleNode = innerSpan;
        const computed = window.getComputedStyle(styleNode);
        const layerStyle = _parseEffectStyle(effectClass, computed);
        const dataUrl = _drawTextToDataUrl(originalNode, layerStyle);
        if (!dataUrl) return;
        const meta = window.__lastTextRasterMeta || {};
        window.__lastTextRasterMeta = null;

        const img = document.createElement('img');
        img.src = dataUrl;
        img.style.width = (meta.width || originalNode.offsetWidth) + 'px';
        img.style.height = (meta.height || originalNode.offsetHeight) + 'px';
        img.style.marginLeft = (-(meta.pad || 0)) + 'px';
        img.style.marginTop = (-(meta.pad || 0)) + 'px';
        img.style.marginRight = (-(meta.pad || 0)) + 'px';
        img.style.marginBottom = (-(meta.pad || 0)) + 'px';
        img.style.display = 'block';
        img.style.objectFit = 'fill';
        img.crossOrigin = 'anonymous';
        _copyTextStackingStyle(originalNode, img);

        try {
            window.__effectRasterDebug = window.__effectRasterDebug || [];
            const or = originalNode.getBoundingClientRect();
            const cr = clonedNode.getBoundingClientRect();
            window.__effectRasterDebug.push({
                kind: 'risky',
                effectClass: effectClass,
                origTop: or.top,
                cloneTop: cr.top,
                metaPad: meta.pad,
                metaW: meta.width,
                metaH: meta.height
            });
        } catch (e) { }

        clonedNode.parentNode.replaceChild(img, clonedNode);
        await _waitForImageLoad(img);
    } catch (e) {
        console.warn('rasterize text failed:', e);
    }
}

function _invertCssColor(cssColor) {
    if (!cssColor || cssColor === 'transparent' || cssColor === 'rgba(0, 0, 0, 0)') {
        return cssColor || 'transparent';
    }
    const ctx = _invertCssColor._ctx || (_invertCssColor._ctx = (() => {
        const c = document.createElement('canvas');
        c.width = 1; c.height = 1;
        return c.getContext('2d');
    })());
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = '#000';
    ctx.fillStyle = cssColor;
    const resolved = ctx.fillStyle;
    if (resolved.startsWith('#')) {
        const r = parseInt(resolved.slice(1, 3), 16);
        const g = parseInt(resolved.slice(3, 5), 16);
        const b = parseInt(resolved.slice(5, 7), 16);
        const to2 = n => (255 - n).toString(16).padStart(2, '0');
        return '#' + to2(r) + to2(g) + to2(b);
    }
    const m = resolved.match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?\s*\)/);
    if (m) {
        const r = 255 - parseInt(m[1], 10);
        const g = 255 - parseInt(m[2], 10);
        const b = 255 - parseInt(m[3], 10);
        const a = m[4] !== undefined ? m[4] : 1;
        return `rgba(${r}, ${g}, ${b}, ${a})`;
    }
    return cssColor;
}

console.log('[Exporter] module ready');

// ============================================================
// ?4 ?B：行内特效栅格化（统一按“实测基?+ 自绘”输出）
// ============================================================

function _spanPx(v) {
    const n = parseFloat(v);
    return isFinite(n) ? n : 0;
}

// 取元素自身的 computedStyle（克隆节点可能在 html2canvas ?iframe 文档里）
function _getCS(el) {
    try {
        const view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
        return view.getComputedStyle(el);
    } catch (e) {
        try { return window.getComputedStyle(el); } catch (e2) { return null; }
    }
}

// 行内/图层特效栅格化分辨率跟随导出倍率?~4x），避免 3x 导出?2x 图片拉糊
function _rasterScale() {
    const s = Number(window.__currentExportScale || window._exportScale) || 2;
    return Math.max(2, Math.min(4, s));
}

function _spanFinite(v, fallback) {
    return (typeof v === 'number' && isFinite(v)) ? v : fallback;
}

function _spanColor(c, fallback) {
    if (!c || c === 'currentcolor' || c === 'currentColor') return fallback;
    return c;
}

function _roundRectPath(ctx, x, y, w, h, r) {
    const rr = Math.max(0, Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2));
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.lineTo(x + w - rr, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
    ctx.lineTo(x + w, y + h - rr);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
    ctx.lineTo(x + rr, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
    ctx.lineTo(x, y + rr);
    ctx.quadraticCurveTo(x, y, x + rr, y);
    ctx.closePath();
}

function _parseTextShadowList(raw, fallbackColor) {
    if (!raw || raw === 'none') return [];
    const parts = String(raw).split(/,(?![^(]*\))/).map(s => s.trim()).filter(Boolean);
    const out = [];
    parts.forEach(part => {
        const colorMatch = part.match(/rgba?\([^)]*\)|hsla?\([^)]*\)|#[0-9a-fA-F]{3,8}|\b(?:transparent|currentcolor|[a-zA-Z]+)\b/i);
        const color = colorMatch ? colorMatch[0] : (fallbackColor || '#000');
        const rest = colorMatch ? part.replace(colorMatch[0], '').trim() : part;
        const nums = (rest.match(/-?[\d.]+(?:px)?/g) || []).map(parseFloat);
        if (nums.length < 2) return;
        out.push({
            x: nums[0] || 0,
            y: nums[1] || 0,
            blur: nums[2] || 0,
            color
        });
    });
    return out;
}

function _parseFilterShadows(raw, fallbackColor) {
    if (!raw || raw === 'none') return [];
    const out = [];
    const re = /drop-shadow\(([^)]*)\)/gi;
    let match;
    while ((match = re.exec(String(raw)))) {
        const parsed = _parseTextShadowList(match[1], fallbackColor);
        if (parsed[0]) out.push(parsed[0]);
    }
    return out;
}

function _firstTextShadow(cs) {
    const list = _parseTextShadowList(cs && cs.textShadow, cs && cs.color);
    return list[0] || null;
}

// 用零?inline-block 探针量出“span 边框盒顶??文字基线”的真实距离
function _measureSpanBaseline(sp) {
    let marker = null;
    try {
        marker = document.createElement('i');
        marker.style.cssText = 'display:inline-block;width:0;height:0;vertical-align:baseline;';
        sp.appendChild(marker);
        const sr = sp.getBoundingClientRect();
        const mr = marker.getBoundingClientRect();
        const value = mr.bottom - sr.top;
        marker.remove();
        return isFinite(value) ? value : null;
    } catch (e) {
        if (marker && marker.parentNode) marker.parentNode.removeChild(marker);
        return null;
    }
}

function _spanHasLocalShadowOrStroke(sp, cs) {
    try {
        const parent = sp.parentElement;
        const pcs = parent ? window.getComputedStyle(parent) : null;
        const ts = cs.textShadow || 'none';
        const pts = pcs ? (pcs.textShadow || 'none') : 'none';
        if (ts !== pts) return true;
        const sw = _spanPx(cs.webkitTextStrokeWidth);
        const psw = pcs ? _spanPx(pcs.webkitTextStrokeWidth) : 0;
        if (sw !== psw) return true;
        return false;
    } catch (e) {
        return true;
    }
}

function _isSimpleBorderBottomSpan(sp) {
    try {
        const cs = _getCS(sp);
        const otherSides = ['Top', 'Right', 'Left'];
        if (otherSides.some(side => {
            const w = _spanPx(cs['border' + side + 'Width']);
            const st = cs['border' + side + 'Style'];
            return w > 0 && st && st !== 'none';
        })) return false;
        const bb = _spanPx(cs.borderBottomWidth);
        if (!(bb > 0) || !cs.borderBottomStyle || cs.borderBottomStyle === 'none') return false;
        if (cs.backgroundColor && cs.backgroundColor !== 'transparent' && cs.backgroundColor !== 'rgba(0, 0, 0, 0)') return false;
        if (cs.backgroundImage && cs.backgroundImage !== 'none') return false;
        if ((cs.textDecorationLine || 'none') !== 'none') return false;
        if (_spanHasLocalShadowOrStroke(sp, cs)) return false;
        if (cs.filter && cs.filter !== 'none') return false;
        return true;
    } catch (e) {
        return false;
    }
}

// 跨行/单行下划线：保留文字，只按每?client rect 补一条绝对定位线
function _decorateBorderBottomInClone(osp, csp, clonedTextEl) {
    try {
        if (!osp || !csp || !clonedTextEl) return false;
        const cs = _getCS(osp);
        const bw = _spanPx(cs.borderBottomWidth);
        if (!(bw > 0)) return false;
        const color = _spanColor(cs.borderBottomColor, cs.color);
        const rects = Array.from(osp.getClientRects()).filter(r => r.width > 0 && r.height > 0);
        if (!rects.length) return false;
        const originEl = osp.closest('.text-content-editable') || clonedTextEl;
        const teRect = originEl.getBoundingClientRect();
        const teCs = _getCS(clonedTextEl);
        if (teCs.position === 'static') clonedTextEl.style.position = 'relative';
        csp.style.setProperty('border-bottom', 'none', 'important');
        csp.style.setProperty('padding-bottom', '0px', 'important');
        rects.forEach(rect => {
            const line = document.createElement('div');
            line.setAttribute('data-export-underline', '1');
            line.style.cssText =
                'position:absolute;pointer-events:none;z-index:3;' +
                'left:' + (rect.left - teRect.left) + 'px;' +
                'top:' + (rect.bottom - teRect.top - bw) + 'px;' +
                'width:' + rect.width + 'px;' +
                'height:' + bw + 'px;' +
                'background:' + color + ';';
            clonedTextEl.appendChild(line);
        });
        return true;
    } catch (e) {
        return false;
    }
}

function _isSimpleTextDecorationSpan(sp) {
    try {
        const cs = _getCS(sp);
        const deco = cs.textDecorationLine || 'none';
        if (!/underline|line-through/.test(deco)) return false;
        if (cs.writingMode && /^vertical/.test(cs.writingMode)) return false;
        const layer = sp.closest('.canvas-layer');
        if (layer) {
            const lcs = window.getComputedStyle(layer);
            if (lcs.transform && lcs.transform !== 'none') return false;
        }
        const sides = ['Top', 'Right', 'Bottom', 'Left'];
        if (sides.some(side => {
            const w = _spanPx(cs['border' + side + 'Width']);
            const st = cs['border' + side + 'Style'];
            return w > 0 && st && st !== 'none';
        })) return false;
        if (cs.backgroundColor && cs.backgroundColor !== 'transparent' && cs.backgroundColor !== 'rgba(0, 0, 0, 0)') return false;
        if (cs.backgroundImage && cs.backgroundImage !== 'none') return false;
        if (_spanHasLocalShadowOrStroke(sp, cs)) return false;
        if (cs.filter && cs.filter !== 'none') return false;
        if (cs.mixBlendMode && cs.mixBlendMode !== 'normal') return false;
        return true;
    } catch (e) {
        return false;
    }
}

// 简单下划线/删除线：保留文字，按每个行片段补线（波浪用密集圆点近似）
function _decorateTextDecorationInClone(osp, csp, clonedTextEl) {
    try {
        if (!osp || !csp || !clonedTextEl) return false;
        const cs = _getCS(osp);
        const deco = cs.textDecorationLine || '';
        if (!/underline|line-through/.test(deco)) return false;
        const rects = Array.from(osp.getClientRects()).filter(r => r.width > 0 && r.height > 0);
        if (!rects.length) return false;
        const fontSize = parseFloat(cs.fontSize) || 16;
        const fontFamily = cs.fontFamily || 'sans-serif';
        const fontWeight = cs.fontWeight || 'normal';
        const fontStyle = cs.fontStyle || 'normal';
        const mctx = document.createElement('canvas').getContext('2d');
        mctx.font = fontStyle + ' ' + fontWeight + ' ' + fontSize + 'px ' + fontFamily;
        const fm = mctx.measureText(osp.textContent || '国');
        const fontAsc = _spanFinite(fm.fontBoundingBoxAscent,
            _spanFinite(fm.actualBoundingBoxAscent, fontSize * 0.8));
        const thickness = _spanPx(cs.textDecorationThickness) || Math.max(1, fontSize / 16);
        const offset = _spanPx(cs.textUnderlineOffset);
        const color = _spanColor(cs.textDecorationColor, cs.color);
        const decoStyle = cs.textDecorationStyle || 'solid';
        const originEl = osp.closest('.text-content-editable') || clonedTextEl;
        const teRect = originEl.getBoundingClientRect();
        const teCs = _getCS(clonedTextEl);
        if (teCs.position === 'static') clonedTextEl.style.position = 'relative';
        csp.style.setProperty('text-decoration', 'none', 'important');

        const addLine = (left, width, center, wavy) => {
            if (wavy) {
                if (width <= 0) return;
                const amp = Math.max(1, thickness * 0.8);
                const hCss = amp * 2 + thickness;
                const scale = _rasterScale();
                const cw = Math.max(1, Math.round(width * scale));
                const ch = Math.max(1, Math.round(hCss * scale));
                const wc = document.createElement('canvas');
                wc.width = cw;
                wc.height = ch;
                const g = wc.getContext('2d');
                g.scale(scale, scale);
                g.strokeStyle = color;
                g.lineWidth = thickness;
                g.lineCap = 'round';
                g.beginPath();
                for (let x = 0; x <= width; x += 1) {
                    const y = hCss / 2 + Math.sin(x / 2) * amp;
                    if (x === 0) g.moveTo(x, y);
                    else g.lineTo(x, y);
                }
                g.stroke();
                const line = document.createElement('div');
                line.style.cssText =
                    'position:absolute;pointer-events:none;z-index:3;' +
                    'left:' + left + 'px;' +
                    'top:' + (center - teRect.top - hCss / 2) + 'px;' +
                    'width:' + width + 'px;height:' + hCss + 'px;' +
                    'background-image:url(' + wc.toDataURL('image/png') + ');' +
                    'background-repeat:no-repeat;background-size:' + width + 'px ' + hCss + 'px;';
                clonedTextEl.appendChild(line);
            } else {
                const line = document.createElement('div');
                line.style.cssText =
                    'position:absolute;pointer-events:none;z-index:3;' +
                    'left:' + left + 'px;' +
                    'top:' + (center - teRect.top - thickness / 2) + 'px;' +
                    'width:' + width + 'px;height:' + thickness + 'px;' +
                    'background:' + color + ';';
                clonedTextEl.appendChild(line);
            }
        };

        rects.forEach(rect => {
            const left = rect.left - teRect.left;
            const width = rect.width;
            const baseline = rect.top + fontAsc;
            if (/underline/.test(deco)) {
                const center = baseline + (decoStyle === 'wavy'
                    ? fontSize * 0.06 + offset
                    : offset - fontSize * 0.033);
                addLine(left, width, center, decoStyle === 'wavy');
            }
            if (/line-through/.test(deco)) {
                addLine(left, width, baseline - fontSize * 0.36, decoStyle === 'wavy');
            }
        });
        return true;
    } catch (e) {
        return false;
    }
}

function _isSimpleBackgroundSpan(sp) {
    try {
        const cs = _getCS(sp);
        if ((cs.textDecorationLine || 'none') !== 'none') return false;
        const sides = ['Top', 'Right', 'Bottom', 'Left'];
        if (sides.some(side => {
            const w = _spanPx(cs['border' + side + 'Width']);
            const st = cs['border' + side + 'Style'];
            return w > 0 && st && st !== 'none';
        })) return false;
        const bg = cs.backgroundColor && cs.backgroundColor !== 'transparent' && cs.backgroundColor !== 'rgba(0, 0, 0, 0)';
        const bgImg = cs.backgroundImage && cs.backgroundImage !== 'none';
        if (!bg && !bgImg) return false;
        if (_spanHasLocalShadowOrStroke(sp, cs)) return false;
        if (cs.filter && cs.filter !== 'none') return false;
        if (cs.mixBlendMode && cs.mixBlendMode !== 'normal') return false;
        return true;
    } catch (e) {
        return false;
    }
}

function _decorateBackgroundInClone(osp, csp, clonedTextEl) {
    try {
        const cs = _getCS(osp);
        const rects = Array.from(osp.getClientRects()).filter(r => r.width > 0 && r.height > 0);
        if (!rects.length) return false;
        const originEl = osp.closest('.text-content-editable') || clonedTextEl;
        const teRect = originEl.getBoundingClientRect();
        const teCs = _getCS(clonedTextEl);
        if (teCs.position === 'static') clonedTextEl.style.position = 'relative';
        if (!clonedTextEl.style.zIndex) clonedTextEl.style.zIndex = '1';
        const radius = Math.max(
            _spanPx(cs.borderTopLeftRadius),
            _spanPx(cs.borderTopRightRadius),
            _spanPx(cs.borderBottomRightRadius),
            _spanPx(cs.borderBottomLeftRadius)
        );
        const bg = cs.backgroundColor;
        const bgImg = cs.backgroundImage;
        csp.style.setProperty('background-color', 'transparent', 'important');
        csp.style.setProperty('background-image', 'none', 'important');
        rects.forEach(rect => {
            const div = document.createElement('div');
            let css = 'position:absolute;pointer-events:none;z-index:-1;box-sizing:border-box;' +
                'left:' + (rect.left - teRect.left) + 'px;' +
                'top:' + (rect.top - teRect.top) + 'px;' +
                'width:' + rect.width + 'px;height:' + rect.height + 'px;' +
                'border-radius:' + radius + 'px;';
            if (bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)') css += 'background-color:' + bg + ';';
            if (bgImg && bgImg !== 'none') {
                css += 'background-image:' + bgImg + ';' +
                    'background-size:' + (cs.backgroundSize || 'auto') + ';' +
                    'background-position:' + (cs.backgroundPosition || '0% 0%') + ';' +
                    'background-repeat:' + (cs.backgroundRepeat || 'repeat') + ';';
            }
            div.style.cssText = css;
            clonedTextEl.appendChild(div);
        });
        return true;
    } catch (e) {
        return false;
    }
}

function _isSimpleBorderBoxSpan(sp) {
    try {
        const cs = _getCS(sp);
        if ((cs.textDecorationLine || 'none') !== 'none') return false;
        const sides = ['Top', 'Right', 'Bottom', 'Left'];
        const any = sides.some(side => {
            const w = _spanPx(cs['border' + side + 'Width']);
            const st = cs['border' + side + 'Style'];
            return w > 0 && st && st !== 'none';
        });
        if (!any) return false;
        if (_spanHasLocalShadowOrStroke(sp, cs)) return false;
        if (cs.filter && cs.filter !== 'none') return false;
        if (cs.mixBlendMode && cs.mixBlendMode !== 'normal') return false;
        return true;
    } catch (e) {
        return false;
    }
}

function _decorateBorderBoxInClone(osp, csp, clonedTextEl) {
    try {
        const cs = _getCS(osp);
        const rects = Array.from(osp.getClientRects()).filter(r => r.width > 0 && r.height > 0);
        if (!rects.length) return false;
        const originEl = osp.closest('.text-content-editable') || clonedTextEl;
        const teRect = originEl.getBoundingClientRect();
        const teCs = _getCS(clonedTextEl);
        if (teCs.position === 'static') clonedTextEl.style.position = 'relative';
        if (!clonedTextEl.style.zIndex) clonedTextEl.style.zIndex = '1';
        const radius = Math.max(
            _spanPx(cs.borderTopLeftRadius),
            _spanPx(cs.borderTopRightRadius),
            _spanPx(cs.borderBottomRightRadius),
            _spanPx(cs.borderBottomLeftRadius)
        );
        const bw = Math.max(
            _spanPx(cs.borderTopWidth),
            _spanPx(cs.borderRightWidth),
            _spanPx(cs.borderBottomWidth),
            _spanPx(cs.borderLeftWidth)
        ) || 1;
        const color = _spanColor(cs.borderTopColor, cs.color);
        const bg = cs.backgroundColor;
        const bgImg = cs.backgroundImage;
        csp.style.setProperty('border-color', 'transparent', 'important');
        csp.style.setProperty('background-color', 'transparent', 'important');
        csp.style.setProperty('background-image', 'none', 'important');
        rects.forEach(rect => {
            if (bg || bgImg) {
                const fill = document.createElement('div');
                let fcss = 'position:absolute;pointer-events:none;z-index:-1;box-sizing:border-box;' +
                    'left:' + (rect.left - teRect.left) + 'px;' +
                    'top:' + (rect.top - teRect.top) + 'px;' +
                    'width:' + rect.width + 'px;height:' + rect.height + 'px;' +
                    'border-radius:' + radius + 'px;';
                if (bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)') fcss += 'background-color:' + bg + ';';
                if (bgImg && bgImg !== 'none') fcss += 'background-image:' + bgImg + ';';
                fill.style.cssText = fcss;
                clonedTextEl.appendChild(fill);
            }
            const bd = document.createElement('div');
            bd.style.cssText =
                'position:absolute;pointer-events:none;z-index:2;box-sizing:border-box;' +
                'left:' + (rect.left - teRect.left) + 'px;' +
                'top:' + (rect.top - teRect.top) + 'px;' +
                'width:' + rect.width + 'px;height:' + rect.height + 'px;' +
                'border:' + bw + 'px solid ' + color + ';' +
                'border-radius:' + radius + 'px;';
            clonedTextEl.appendChild(bd);
        });
        return true;
    } catch (e) {
        return false;
    }
}

function _isSimpleStrokeSpan(sp) {
    try {
        const cs = _getCS(sp);
        if (!(_spanPx(cs.webkitTextStrokeWidth) > 0)) return false;
        if ((cs.textDecorationLine || 'none') !== 'none') return false;
        // 同时带 text-shadow（发光/描边光晕）时必须走完整栅格化，否则 html2canvas 会丢光晕。
        if (cs.textShadow && cs.textShadow !== 'none') return false;
        const sides = ['Top', 'Right', 'Bottom', 'Left'];
        if (sides.some(side => {
            const w = _spanPx(cs['border' + side + 'Width']);
            const st = cs['border' + side + 'Style'];
            return w > 0 && st && st !== 'none';
        })) return false;
        if (cs.backgroundColor && cs.backgroundColor !== 'transparent' && cs.backgroundColor !== 'rgba(0, 0, 0, 0)') return false;
        if (cs.backgroundImage && cs.backgroundImage !== 'none') return false;
        if (cs.filter && cs.filter !== 'none') return false;
        if (cs.mixBlendMode && cs.mixBlendMode !== 'normal') return false;
        return true;
    } catch (e) {
        return false;
    }
}

function _decorateStrokeInClone(osp, csp) {
    try {
        const cs = _getCS(osp);
        const w = _spanPx(cs.webkitTextStrokeWidth);
        if (!(w > 0)) return false;
        const color = _spanColor(cs.webkitTextStrokeColor, cs.color);
        const shadows = [];
        const dirs = [[-w, 0], [w, 0], [0, -w], [0, w], [-w, -w], [w, -w], [-w, w], [w, w]];
        dirs.forEach(([dx, dy]) => shadows.push(dx + 'px ' + dy + 'px 0 ' + color));
        const existing = cs.textShadow && cs.textShadow !== 'none' ? cs.textShadow + ',' : '';
        csp.style.setProperty('-webkit-text-stroke', '0px transparent', 'important');
        csp.style.setProperty('text-shadow', existing + shadows.join(','), 'important');
        return true;
    } catch (e) {
        return false;
    }
}

function _shouldRasterizeInlineSpan(sp) {
    if (!sp || !sp.parentNode || !sp.closest('.canvas-layer')) return false;
    if (sp.children && sp.children.length > 0) return false;
    const text = sp.textContent || '';
    if (!text || !text.trim()) return false;
    if (text.indexOf('\n') >= 0) return false;
    let rects = null;
    try { rects = sp.getClientRects(); } catch (e) { rects = null; }
    if (!rects || rects.length !== 1) return false;
    const cs = _getCS(sp);
    if (/invert\s*\(/i.test(cs.filter || '')) return false;
    // Gradient text / filters are left to html2canvas or layer effects.
    if (cs.backgroundClip === 'text' || cs.webkitBackgroundClip === 'text') return false;
    if (cs.webkitTextFillColor === 'transparent' || cs.webkitTextFillColor === 'rgba(0, 0, 0, 0)') return false;
    const filterRaw = cs.filter || 'none';
    const filterShadow = /drop-shadow\(/i.test(filterRaw);
    if (filterRaw !== 'none' && !filterShadow) return false;
    if (cs.mixBlendMode && cs.mixBlendMode !== 'normal') return false;
    const sides = ['Top', 'Right', 'Bottom', 'Left'];
    const hasBorder = sides.some(side => {
        const w = _spanPx(cs['border' + side + 'Width']);
        const st = cs['border' + side + 'Style'];
        return w > 0 && st && st !== 'none';
    });
    const bg = cs.backgroundColor && cs.backgroundColor !== 'transparent' && cs.backgroundColor !== 'rgba(0, 0, 0, 0)';
    const bgImg = cs.backgroundImage && cs.backgroundImage !== 'none';
    const deco = (cs.textDecorationLine || 'none') !== 'none';
    const strokeW = _spanPx(cs.webkitTextStrokeWidth);
    const shadow = cs.textShadow && cs.textShadow !== 'none';
    // 任意 text-shadow（包括从图层继承来的发光）都必须走完整栅格化，
    // 不能走“简单下划线/简单描边”分支，否则 html2canvas 会丢掉多层光晕。
    if (shadow || filterShadow) return true;
    if (_isSimpleBorderBottomSpan(sp)) return false;
    if (_isSimpleTextDecorationSpan(sp)) return false;
    if (_isSimpleBackgroundSpan(sp)) return false;
    if (_isSimpleBorderBoxSpan(sp)) return false;
    if (_isSimpleStrokeSpan(sp)) return false;
    return hasBorder || bg || bgImg || deco || strokeW > 0 || !!shadow || filterShadow;
}

function _renderInlineSpanToImage(sp) {
    const cs = _getCS(sp);
    const fillColor = _spanColor(cs.webkitTextFillColor, cs.color) || cs.color;
    const rect = sp.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const boxH = Math.max(1, Math.round(rect.height));
    const text = sp.textContent || '';
    if (!text) return null;

    const fontSize = parseFloat(cs.fontSize) || 16;
    const fontFamily = cs.fontFamily || 'sans-serif';
    let fontWeight = cs.fontWeight || 'normal';
    let fontStyle = cs.fontStyle || 'normal';
    if (cs.fontSynthesis === 'none') {
        if (fontWeight === 'bold' || parseInt(fontWeight, 10) >= 600) fontWeight = 'normal';
        if (fontStyle === 'italic' || fontStyle === 'oblique') fontStyle = 'normal';
    }
    const fontStr = fontStyle + ' ' + fontWeight + ' ' + fontSize + 'px ' + fontFamily;
    const letterSpacing = _spanPx(cs.letterSpacing);

    const measureCanvas = document.createElement('canvas');
    const mctx = measureCanvas.getContext('2d');
    mctx.font = fontStr;
    const fullMeasure = mctx.measureText(text);
    const chars = Array.from(text);
    const inkAsc = _spanFinite(fullMeasure.actualBoundingBoxAscent, fontSize * 0.8);
    const inkDesc = _spanFinite(fullMeasure.actualBoundingBoxDescent, fontSize * 0.2);
    const fontAsc = _spanFinite(fullMeasure.fontBoundingBoxAscent, inkAsc);
    const fontDesc = _spanFinite(fullMeasure.fontBoundingBoxDescent, inkDesc);
    let textW = fullMeasure.width;
    if (letterSpacing && chars.length > 1) textW += (chars.length - 1) * letterSpacing;

    // 真实基线：优先用探针实测，拿不到再用字体度量兜底
    let baseline = _measureSpanBaseline(sp);
    if (baseline === null || !isFinite(baseline)) {
        const lineHeightPx = parseFloat(cs.lineHeight);
        const lh = isFinite(lineHeightPx) && lineHeightPx > 0 ? lineHeightPx : fontSize * 1.2;
        baseline = _spanPx(cs.borderTopWidth) + _spanPx(cs.paddingTop) +
            (lh - (fontAsc + fontDesc)) / 2 + fontAsc;
    }

    const borderTop = _spanPx(cs.borderTopWidth);
    const borderRight = _spanPx(cs.borderRightWidth);
    const borderBottom = _spanPx(cs.borderBottomWidth);
    const borderLeft = _spanPx(cs.borderLeftWidth);
    const padTop = _spanPx(cs.paddingTop);
    const padRight = _spanPx(cs.paddingRight);
    const padBottom = _spanPx(cs.paddingBottom);
    const padLeft = _spanPx(cs.paddingLeft);

    const decoLineRaw = cs.textDecorationLine || 'none';
    const hasWavy = /wavy/i.test(cs.textDecorationStyle || '') &&
        /underline|line-through/i.test(decoLineRaw);
    const decoThickness = _spanPx(cs.textDecorationThickness) || Math.max(1, fontSize / 16);
    const decoAmp = Math.max(1, decoThickness * 0.8);
    const underlineOffset = _spanPx(cs.textUnderlineOffset);
    const underlineCenter = baseline + (hasWavy
        ? fontSize * 0.06 + underlineOffset
        : underlineOffset - fontSize * 0.033);
    const strikeCenter = baseline - fontSize * 0.36;

    let decoBottom = baseline + fontDesc;
    if (/underline/i.test(decoLineRaw)) {
        decoBottom = Math.max(decoBottom, underlineCenter + (hasWavy ? decoAmp + decoThickness / 2 : decoThickness / 2));
    }
    if (/line-through/i.test(decoLineRaw)) {
        decoBottom = Math.max(decoBottom, strikeCenter + decoThickness / 2);
    }
    const shadows = _parseTextShadowList(cs.textShadow, fillColor || cs.color)
        .concat(_parseFilterShadows(cs.filter, fillColor || cs.color));
    shadows.forEach(s => {
        decoBottom = Math.max(decoBottom, baseline + inkDesc + s.y + s.blur);
    });
    const extraBottom = Math.max(0, Math.ceil(decoBottom - boxH) + 2);
    const strokeW = _spanPx(cs.webkitTextStrokeWidth);
    let shadowPad = 0;
    shadows.forEach(s => {
        shadowPad = Math.max(shadowPad, Math.ceil(Math.abs(s.x) + s.blur), Math.ceil(Math.abs(s.y) + s.blur));
    });
    shadowPad = Math.max(shadowPad, Math.ceil(strokeW));
    const origin = shadowPad;
    const baseImgH = boxH + extraBottom;
    const imgW = w + origin * 2;
    const imgH = baseImgH + origin * 2;
    const scale = _rasterScale();

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(imgW * scale));
    canvas.height = Math.max(1, Math.round(imgH * scale));
    const ctx = canvas.getContext('2d');
    ctx.scale(scale, scale);

    // ---- 背景 ----
    const radius = Math.max(
        _spanPx(cs.borderTopLeftRadius),
        _spanPx(cs.borderTopRightRadius),
        _spanPx(cs.borderBottomRightRadius),
        _spanPx(cs.borderBottomLeftRadius)
    );
    const bgColor = cs.backgroundColor;
    const bgImage = cs.backgroundImage;
    let painted = false;
    if (bgImage && bgImage !== 'none') {
        const g = (typeof _parseLinearGradient === 'function') ? _parseLinearGradient(bgImage) : null;
        if (g) {
            const rad = (g.angleDeg - 90) * Math.PI / 180;
            const cx = origin + w / 2, cy = origin + boxH / 2;
            const len = Math.abs(w * Math.cos(rad)) + Math.abs(boxH * Math.sin(rad));
            const grad = ctx.createLinearGradient(
                cx - Math.cos(rad) * len / 2, cy - Math.sin(rad) * len / 2,
                cx + Math.cos(rad) * len / 2, cy + Math.sin(rad) * len / 2
            );
            g.stops.forEach(s => grad.addColorStop(s.pos, s.color));
            _roundRectPath(ctx, origin, origin, w, boxH, radius);
            ctx.fillStyle = grad;
            ctx.fill();
            painted = true;
        }
    }
    if (!painted && bgColor && bgColor !== 'transparent' && bgColor !== 'rgba(0, 0, 0, 0)') {
        _roundRectPath(ctx, origin, origin, w, boxH, radius);
        ctx.fillStyle = bgColor;
        ctx.fill();
    }

    // ---- 边框 ----
    const hasTopBorder = borderTop > 0 && cs.borderTopStyle !== 'none';
    const hasRightBorder = borderRight > 0 && cs.borderRightStyle !== 'none';
    const hasBottomBorder = borderBottom > 0 && cs.borderBottomStyle !== 'none';
    const hasLeftBorder = borderLeft > 0 && cs.borderLeftStyle !== 'none';
    const fullBorder = hasTopBorder && hasRightBorder && hasBottomBorder && hasLeftBorder;
    if (fullBorder) {
        const bw = Math.max(borderTop, borderRight, borderBottom, borderLeft);
        _roundRectPath(ctx, origin + bw / 2, origin + bw / 2, w - bw, boxH - bw, Math.max(0, radius - bw / 2));
        ctx.lineWidth = bw;
        ctx.strokeStyle = _spanColor(cs.borderTopColor, cs.color);
        ctx.stroke();
    } else {
        if (hasTopBorder) {
            ctx.fillStyle = _spanColor(cs.borderTopColor, cs.color);
            ctx.fillRect(origin, origin, w, borderTop);
        }
        if (hasBottomBorder) {
            ctx.fillStyle = _spanColor(cs.borderBottomColor, cs.color);
            ctx.fillRect(origin, origin + boxH - borderBottom, w, borderBottom);
        }
        if (hasLeftBorder) {
            ctx.fillStyle = _spanColor(cs.borderLeftColor, cs.color);
            ctx.fillRect(origin, origin, borderLeft, boxH);
        }
        if (hasRightBorder) {
            ctx.fillStyle = _spanColor(cs.borderRightColor, cs.color);
            ctx.fillRect(origin + w - borderRight, origin, borderRight, boxH);
        }
    }

    // ---- 文字 ----
    ctx.font = fontStr;
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    ctx.fillStyle = fillColor;
    ctx.lineJoin = 'round';
    const innerLeft = borderLeft + padLeft;
    const innerW = w - borderLeft - borderRight - padLeft - padRight;
    let textX = innerLeft + origin;
    if (cs.textAlign === 'center') textX = innerLeft + origin + (innerW - textW) / 2;
    else if (cs.textAlign === 'right') textX = innerLeft + origin + innerW - textW;

    const textBaseline = baseline + origin;
    function paintText(mode) {
        let xx = textX;
        for (let i = 0; i < chars.length; i++) {
            const ch = chars[i];
            if (mode === 'stroke') ctx.strokeText(ch, xx, textBaseline);
            else ctx.fillText(ch, xx, textBaseline);
            xx += mctx.measureText(ch).width + letterSpacing;
        }
    }
    // Canvas 的 shadow 一次只能设置一层；CSS 发光通常是多层 text-shadow，逐层绘制。
    shadows.forEach(s => {
        ctx.shadowColor = s.color;
        ctx.shadowOffsetX = s.x;
        ctx.shadowOffsetY = s.y;
        ctx.shadowBlur = s.blur;
        ctx.fillStyle = fillColor;
        paintText('fill');
    });
    ctx.shadowColor = 'transparent';
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 0;
    ctx.shadowBlur = 0;
    if (strokeW > 0) {
        ctx.lineWidth = strokeW;
        ctx.strokeStyle = _spanColor(cs.webkitTextStrokeColor, cs.color);
        paintText('stroke');
    }
    ctx.fillStyle = fillColor;
    paintText('fill');

    // ---- 文本装饰?----
    const decoColor = _spanColor(cs.textDecorationColor, cs.color);
    const decoStart = textX;
    const decoEnd = textX + textW;
    const decoStyle = cs.textDecorationStyle || 'solid';
    function drawDeco(center) {
        if (decoEnd <= decoStart) return;
        if (!isFinite(decoStart) || !isFinite(decoEnd) || !isFinite(center)) return;
        ctx.strokeStyle = decoColor;
        ctx.fillStyle = decoColor;
        ctx.lineWidth = decoThickness;
        if (decoStyle === 'wavy') {
            ctx.beginPath();
            let guard = 0;
            for (let x = decoStart; x <= decoEnd && guard < 20000; x += 1, guard++) {
                const y = center + Math.sin((x - decoStart) / 2) * decoAmp;
                if (x === decoStart) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
            }
            ctx.stroke();
        } else if (decoStyle === 'dotted') {
            const step = Math.max(2, decoThickness * 2);
            let guard = 0;
            for (let x = decoStart; x <= decoEnd && guard < 20000; x += step, guard++) {
                ctx.beginPath();
                ctx.arc(x, center, Math.max(0.5, decoThickness / 2), 0, Math.PI * 2);
                ctx.fill();
            }
        } else if (decoStyle === 'double') {
            ctx.beginPath();
            ctx.moveTo(decoStart, center - decoThickness);
            ctx.lineTo(decoEnd, center - decoThickness);
            ctx.moveTo(decoStart, center + decoThickness);
            ctx.lineTo(decoEnd, center + decoThickness);
            ctx.stroke();
        } else {
            ctx.fillRect(decoStart, center - decoThickness / 2, decoEnd - decoStart, decoThickness);
        }
    }
    if (/underline/i.test(decoLineRaw)) drawDeco(underlineCenter + origin);
    if (/line-through/i.test(decoLineRaw)) drawDeco(strikeCenter + origin);

    return {
        dataUrl: canvas.toDataURL('image/png'),
        width: imgW,
        height: imgH,
        baseline: baseline + origin,
        pad: origin
    };
}

function _findClonedLayer(root, layerId) {
    if (!root) return null;
    try {
        if (root.matches && root.matches(`.canvas-layer[data-id="${layerId}"]`)) return root;
    } catch (e) { }
    return root.querySelector ? root.querySelector(`.canvas-layer[data-id="${layerId}"]`) : null;
}

function _buildOnCloneForExport(originalCanvasNode) {
    return async function (clonedDoc, clonedCanvasEl) {
        try {
            const origTextElsAll = originalCanvasNode.querySelectorAll('.text-content-editable');
            origTextElsAll.forEach(origEl => {
                const layerEl0 = origEl.closest('.canvas-layer');
                if (!layerEl0) return;
                const layerId0 = layerEl0.dataset.id;
                const clonedLayer0 = clonedCanvasEl.querySelector(`.canvas-layer[data-id="${layerId0}"]`);
                if (!clonedLayer0) return;
                const clonedTextEl0 = clonedLayer0.querySelector('.text-content-editable');
                if (!clonedTextEl0) return;

                const origSpans = origEl.querySelectorAll('span[data-effect-span]');
                const cloneSpans = clonedTextEl0.querySelectorAll('span[data-effect-span]');
                const sn = Math.min(origSpans.length, cloneSpans.length);
                for (let si = 0; si < sn; si++) {
                    const osp = origSpans[si];
                    const csp = cloneSpans[si];
                    const inlineStyle = osp.getAttribute('style') || '';
                    const cs = _getCS(osp);
                    const hasInvert = /filter\s*:\s*invert\s*\(/i.test(inlineStyle) || /filter\s*:\s*invert\s*\(/i.test(cs.filter);
                    if (!hasInvert) continue;
                    const rawColor = osp.style.color || cs.color;
                    const rawBg = osp.style.background || osp.style.backgroundColor || cs.backgroundColor;
                    const invColor = _invertCssColor(rawColor);
                    const invBg = _invertCssColor(rawBg);
                    csp.style.setProperty('color', invColor, 'important');
                    csp.style.setProperty('-webkit-text-fill-color', invColor, 'important');
                    csp.style.setProperty('background-color', invBg, 'important');
                    csp.style.setProperty('background-image', 'none', 'important');
                    csp.style.setProperty('background-clip', 'border-box', 'important');
                    csp.style.setProperty('-webkit-background-clip', 'border-box', 'important');
                    csp.style.setProperty('filter', 'none', 'important');
                    csp.style.setProperty('padding', cs.padding, 'important');
                    const _padTop = parseFloat(cs.paddingTop) || 0;
                    const _padBottom = parseFloat(cs.paddingBottom) || 0;
                    const _disp = cs.display || '';
                    if (_disp === 'inline-block' && (_padTop > 0 || _padBottom > 0)) {
                        const _lift = Math.max(1, Math.round((_padTop + _padBottom) * 0.4));
                        csp.style.setProperty('vertical-align', '-' + _lift + 'px', 'important');
                    } else {
                        csp.style.setProperty('vertical-align', 'baseline', 'important');
                    }
                }
            });
        } catch (e) {
            console.warn('处理行内 invert 失败:', e);
        }

        try {
            const origTextElsAll2 = originalCanvasNode.querySelectorAll('.text-content-editable');
            origTextElsAll2.forEach(origEl => {
                const layerEl0 = origEl.closest('.canvas-layer');
                if (!layerEl0) return;
                const layerId0 = layerEl0.dataset.id;
                const clonedLayer0 = clonedCanvasEl.querySelector(`.canvas-layer[data-id="${layerId0}"]`);
                if (!clonedLayer0) return;
                const clonedTextEl0 = clonedLayer0.querySelector('.text-content-editable');
                if (!clonedTextEl0) return;
                const origSpans = origEl.querySelectorAll('span[data-effect-span]');
                const cloneSpans = clonedTextEl0.querySelectorAll('span[data-effect-span]');
                const sn2 = Math.min(origSpans.length, cloneSpans.length);
                for (let si = 0; si < sn2; si++) {
                    const osp = origSpans[si];
                    const csp = cloneSpans[si];
                    if (_isSimpleBorderBoxSpan(osp) || _isSimpleBackgroundSpan(osp) ||
                        _isSimpleBorderBottomSpan(osp) || _isSimpleTextDecorationSpan(osp)) {
                        continue;
                    }
                    const cs2 = _getCS(osp);
                    const disp2 = cs2.display || '';
                    const pTop = parseFloat(cs2.paddingTop) || 0;
                    const pBottom = parseFloat(cs2.paddingBottom) || 0;
                    const borderTop = parseFloat(cs2.borderTopWidth) || 0;
                    const borderBottom = parseFloat(cs2.borderBottomWidth) || 0;
                    if ((disp2 === 'inline-block') && (pTop + pBottom + borderTop + borderBottom > 0)) {
                        const lift = Math.max(1, Math.round((pTop + pBottom + borderTop + borderBottom) * 0.4));
                        csp.style.setProperty('vertical-align', '-' + lift + 'px', 'important');
                    } else if (disp2 === 'inline-block') {
                        csp.style.setProperty('vertical-align', 'baseline', 'important');
                    }
                }
            });
        } catch (e) {
            console.warn('inline-block padding 补偿失败:', e);
        }

        try {
            window.__inlineRasterDebug = [];
            const inlineRasterWaits = [];
            const origInlineEls = originalCanvasNode.querySelectorAll('.text-content-editable');
            origInlineEls.forEach(origEl => {
                const layerEl = origEl.closest('.canvas-layer');
                if (!layerEl) return;
                const layerId = layerEl.dataset.id;
                const clonedLayer = _findClonedLayer(clonedCanvasEl, layerId);
                if (!clonedLayer) return;
                const clonedTextEl = clonedLayer.querySelector('.text-content-editable');
                if (!clonedTextEl) return;
                const origSpans = origEl.querySelectorAll('span');
                const clonedSpans = clonedTextEl.querySelectorAll('span');
                for (let i = 0; i < Math.min(origSpans.length, clonedSpans.length); i++) {
                    const osp = origSpans[i];
                    const csp = clonedSpans[i];
                    const simpleUnderline = _isSimpleBorderBottomSpan(osp);
                    const simpleDeco = _isSimpleTextDecorationSpan(osp);
                    const simpleBg = _isSimpleBackgroundSpan(osp);
                    const simpleBox = _isSimpleBorderBoxSpan(osp);
                    const simpleStroke = _isSimpleStrokeSpan(osp);
                    const should = _shouldRasterizeInlineSpan(osp);
                    try {
                        const dcs = _getCS(osp);
                        let rects = 0;
                        try { rects = osp.getClientRects().length; } catch (e) { rects = -1; }
                        const dbg = {
                            layerId: layerId,
                            text: osp.textContent,
                            should: should,
                            simpleUnderline: simpleUnderline,
                            simpleDeco: simpleDeco,
                            simpleBg: simpleBg,
                            simpleBox: simpleBox,
                            simpleStroke: simpleStroke,
                            rects: rects,
                            font: dcs.fontFamily,
                            fontSize: dcs.fontSize,
                            display: dcs.display,
                            borderBottom: dcs.borderBottom,
                            deco: dcs.textDecorationLine,
                            decoStyle: dcs.textDecorationStyle,
                            textShadow: dcs.textShadow,
                            filter: dcs.filter,
                            webkitTextStroke: dcs.webkitTextStroke,
                            whiteSpace: dcs.whiteSpace,
                            inline: osp.getAttribute('style')
                        };
                        if (window.__inlineRasterDebug) window.__inlineRasterDebug.push(dbg);
                    } catch (e) { }
                    if (!should && simpleUnderline) {
                        _decorateBorderBottomInClone(csp, csp, clonedTextEl);
                        continue;
                    }
                    if (!should && simpleDeco) {
                        if (_decorateTextDecorationInClone(csp, csp, clonedTextEl)) continue;
                    }
                    let handled = false;
                    if (!should && (simpleBg || simpleBox)) {
                        // Leave background/border on the clone span: html2canvas paints them
                        // together with the text, so they cannot drift vertically.
                        continue;
                    }
                    if (handled) continue;
                    if (!should && simpleStroke) {
                        if (_decorateStrokeInClone(csp, csp)) continue;
                    }
                    if (!should) continue;
                    try {
                        const rendered = _renderInlineSpanToImage(osp);
                        if (!rendered) continue;
                        if (window.__inlineRasterDebug && window.__inlineRasterDebug.length) {
                            window.__inlineRasterDebug[window.__inlineRasterDebug.length - 1].render = {
                                width: rendered.width,
                                height: rendered.height,
                                baseline: rendered.baseline,
                                marginBottom: rendered.baseline - rendered.height
                            };
                        }
                        const img = document.createElement('img');
                        const pad = rendered.pad || 0;
                        img.src = rendered.dataUrl;
                        img.style.width = rendered.width + 'px';
                        img.style.height = rendered.height + 'px';
                        img.style.display = 'inline-block';
                        img.style.verticalAlign = 'baseline';
                        img.style.marginLeft = (-pad) + 'px';
                        img.style.marginRight = (-pad) + 'px';
                        img.style.marginTop = (-pad) + 'px';
                        img.style.marginBottom = (rendered.baseline - rendered.height) + 'px';
                        img.dataset.inlineRasterized = '1';
                        if (csp.parentNode) csp.parentNode.replaceChild(img, csp);
                        inlineRasterWaits.push(_waitForImageLoad(img));
                    } catch (e) {
                        console.warn('[InlineRaster] rasterize failed:', e);
                    }
                }
            });
            if (inlineRasterWaits.length) await Promise.all(inlineRasterWaits);
        } catch (e) {
                        console.warn('[InlineRaster] rasterize failed:', e);
        }

        // 保留普通字体/颜色/底衬，只对真正需要离屏栅格化的特效图层处理。
        const originalTextEls = originalCanvasNode.querySelectorAll('.text-content-editable');
        const tasks = [];
        originalTextEls.forEach(origEl => {
            const layerEl = origEl.closest('.canvas-layer');
            if (!layerEl) return;
            const layerId = layerEl.dataset.id;
            const layer = (state.findLayerById ? state.findLayerById(layerId) : null) ||
                state.layers.find(l => l.id === layerId);
            if (!layer || !layer.effectClass) return;
            if (!_needsRasterize(layer.effectClass)) return;
            const clonedLayer = _findClonedLayer(clonedCanvasEl, layerId);
            if (!clonedLayer) return;
            const clonedTextEl = clonedLayer.querySelector('.text-content-editable');
            if (!clonedTextEl) return;
            try {
                const ret = _rasterizeRiskyText(origEl, clonedTextEl, layer.effectClass);
                if (ret && typeof ret.then === 'function') {
                    tasks.push(ret);
                }
            } catch (err) {
                console.warn('rasterize risky text failed:', err);
            }
        });
        if (tasks.length > 0) {
            await Promise.all(tasks.map(p => Promise.resolve(p).catch(err => {
                console.warn('rasterize task failed:', err);
            })));
        }
    };
}

console.log('[Exporter] module ready');

// ============================================================
// ?5 ?A：exportElementToPNG
// ============================================================

async function _waitForExportResources(root, timeoutMs) {
    const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : 1200;
    const waits = [];
    const timeout = new Promise(resolve => setTimeout(resolve, limit));
    try {
        if (document.fonts && document.fonts.ready) {
            waits.push(Promise.race([document.fonts.ready.catch(() => null), timeout]));
        }
        const images = Array.from((root && root.querySelectorAll ? root.querySelectorAll('img') : []));
        images.forEach(img => {
            if (!img) return;
            const src = img.currentSrc || img.src || '';
            // 远程图片离线时只会拖慢导出；不再为它等待，交给 html2canvas 的短 imageTimeout 处理。
            if (/^https?:/i.test(src)) return;
            if (img.complete && img.naturalWidth > 0) {
                if (img.decode) waits.push(img.decode().catch(() => null));
                return;
            }
            waits.push(new Promise(resolve => {
                let done = false;
                const finish = () => {
                    if (done) return;
                    done = true;
                    resolve();
                };
                img.addEventListener('load', finish, { once: true });
                img.addEventListener('error', finish, { once: true });
                setTimeout(finish, limit);
            }));
        });
        if (waits.length) await Promise.race([Promise.all(waits), timeout]);
    } catch (e) { }
}

const _bgCompositeCache = new Map();
function _bgCompositeCacheKey(bgEl, overlayEl, W, H) {
    const read = (el) => {
        if (!el) return '';
        const cs = window.getComputedStyle(el);
        return ['background', 'backgroundImage', 'backgroundSize', 'backgroundPosition',
            'backgroundRepeat', 'backgroundColor', 'filter', 'transform', 'opacity']
            .map(p => cs.getPropertyValue(p)).join('|');
    };
    const raw = W + 'x' + H + '|' + read(bgEl) + '|' + read(overlayEl);
    let hash = 2166136261;
    for (let i = 0; i < raw.length; i++) {
        hash ^= raw.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
}

function _shouldComposeBackground(bgEl, overlayEl) {
    if (!bgEl) return false;
    try {
        const cs = window.getComputedStyle(bgEl);
        if (cs.filter && cs.filter !== 'none') return true;
        if (cs.transform && cs.transform !== 'none') return true;
        if (overlayEl) {
            const os = window.getComputedStyle(overlayEl);
            if (os.mixBlendMode && os.mixBlendMode !== 'normal') return true;
        }
    } catch (e) { }
    // 普通纯色/渐变/图片背景交给主 html2canvas 直接渲染，避免每页多截一次图。
    return false;
}

function _downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function _saveBlobToDirectory(directoryHandle, blob, filename) {
    const fileHandle = await directoryHandle.getFileHandle(filename, { create: true });
    const writable = await fileHandle.createWritable();
    try {
        await writable.write(blob);
    } finally {
        await writable.close();
    }
}

// ---------- 多页导出文件夹记忆 ----------
const EXPORT_PREFS_DB = 'douyin_export_prefs_v1';
const EXPORT_PREFS_STORE = 'prefs';
const EXPORT_DIR_HANDLE_KEY = 'exportDirectoryHandle';
let _exportPrefsDB = null;
let _exportDirectoryHandle = null;

function _openExportPrefsDB() {
    if (_exportPrefsDB) return Promise.resolve(_exportPrefsDB);
    return new Promise((resolve, reject) => {
        if (typeof indexedDB === 'undefined') return reject(new Error('IndexedDB 不可用'));
        const req = indexedDB.open(EXPORT_PREFS_DB, 1);
        req.onupgradeneeded = (e) => {
            const db = e.target.result;
            if (!db.objectStoreNames.contains(EXPORT_PREFS_STORE)) {
                db.createObjectStore(EXPORT_PREFS_STORE, { keyPath: 'id' });
            }
        };
        req.onsuccess = () => {
            _exportPrefsDB = req.result;
            resolve(_exportPrefsDB);
        };
        req.onerror = () => reject(req.error || new Error('打开导出偏好数据库失败'));
    });
}

async function _loadExportDirectoryHandle() {
    try {
        const db = await _openExportPrefsDB();
        return await new Promise((resolve) => {
            const tx = db.transaction(EXPORT_PREFS_STORE, 'readonly');
            const req = tx.objectStore(EXPORT_PREFS_STORE).get(EXPORT_DIR_HANDLE_KEY);
            req.onsuccess = () => resolve(req.result && req.result.handle ? req.result.handle : null);
            req.onerror = () => resolve(null);
        });
    } catch (e) {
        return null;
    }
}

async function _saveExportDirectoryHandle(handle) {
    try {
        const db = await _openExportPrefsDB();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(EXPORT_PREFS_STORE, 'readwrite');
            const req = tx.objectStore(EXPORT_PREFS_STORE).put({
                id: EXPORT_DIR_HANDLE_KEY,
                handle,
                name: handle && handle.name ? handle.name : '',
                savedAt: Date.now()
            });
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error);
        });
    } catch (e) {
        console.warn('[Exporter] 保存导出文件夹失败', e);
    }
}

function updateExportFolderUI() {
    const nameEl = document.getElementById('export-folder-name');
    const section = document.getElementById('export-folder-section');
    if (!nameEl) return;
    const handle = _exportDirectoryHandle || window.__exportDirHandle;
    nameEl.textContent = handle && handle.name
        ? `已记住：${handle.name}`
        : '未选择，首次多页导出时选择';
    if (section) {
        const rangeEl = document.querySelector('#export-panel input[name="export-range"]:checked');
        section.style.display = rangeEl && rangeEl.value === 'current' ? 'none' : 'block';
    }
}

// 必须在用户点击的同步调用链里调用 requestPermission，避免丢失用户手势。
async function _ensureExportDirectoryHandle() {
    let handle = _exportDirectoryHandle || window.__exportDirHandle;
    if (handle && typeof handle.requestPermission === 'function') {
        try {
            const permission = await handle.requestPermission({ mode: 'readwrite' });
            if (permission === 'granted') {
                _exportDirectoryHandle = handle;
                window.__exportDirHandle = handle;
                updateExportFolderUI();
                return handle;
            }
        } catch (e) {
            console.warn('[Exporter] 复用导出文件夹权限失败', e);
        }
        return null;
    }
    if (typeof window.showDirectoryPicker !== 'function') return null;
    const selected = await window.showDirectoryPicker({ mode: 'readwrite' });
    if (selected) {
        _exportDirectoryHandle = selected;
        window.__exportDirHandle = selected;
        updateExportFolderUI();
        _saveExportDirectoryHandle(selected);
    }
    return selected;
}

async function _pickExportDirectoryHandle() {
    if (typeof window.showDirectoryPicker !== 'function') {
        alert('当前浏览器不支持选择保存文件夹，将逐页下载多个文件。');
        return null;
    }
    const selected = await window.showDirectoryPicker({ mode: 'readwrite' });
    if (selected) {
        _exportDirectoryHandle = selected;
        window.__exportDirHandle = selected;
        updateExportFolderUI();
        _saveExportDirectoryHandle(selected);
    }
    return selected;
}

function exportElementToPNG(canvasDOMNode, filename, scale, options) {
    options = options || {};
    const exportScale = (typeof scale === 'number' && scale > 0) ? scale : 2;
    const pageWrapper = canvasDOMNode && canvasDOMNode.closest ? canvasDOMNode.closest('.canvas-page-wrapper') : null;
    const pageId = pageWrapper && pageWrapper.dataset ? pageWrapper.dataset.pageId : '';
    if (!pageId) {
        const msg = '无法识别要导出的画布页面，已停止导出。请刷新页面后重试。';
        if (!options.silent) alert(msg);
        return Promise.resolve(false);
    }
    // 所有正式画布导出都使用 Chromium；未配置服务时不回退到 html2canvas。
    return (async () => {
        const outcome = await _tryNativeExportBatch([pageId], exportScale, null, false, filename);
        return !!(outcome && outcome.handled && outcome.success);
    })();
}
    if (typeof html2canvas !== 'function') {
        const msg = '导出组件未加载：请确认 vendor/html2canvas.min.js 存在，或刷新页面后重试。';
        console.error('[Exporter]', msg);
        if (!options.silent) alert(msg);
        return Promise.resolve(false);
    }
    window.__currentExportScale = exportScale;
    const stats = {
        filename: filename || '(未命名).png',
        scale: exportScale,
        mode: options.download === false ? 'blob' : 'download',
        startedAt: Date.now(),
        startedAtPerf: performance.now()
    };
    window.__lastExportStats = stats;
    if (!Array.isArray(window.__exportStats)) window.__exportStats = [];
    window.__exportStats.push(stats);
    if (window.__exportTrace !== false) {
        console.log('[Exporter] 开始导出', stats.filename, 'scale=' + exportScale, 'mode=' + stats.mode);
    }
    return new Promise((resolve, reject) => {
        let cleanup = null;
        const _start = async () => {
        const guidesLayer = canvasDOMNode.querySelector('.custom-guides-layer');
        const snapLayer = canvasDOMNode.querySelector('.snap-lines-layer');
        const selectionBox = canvasDOMNode.querySelector('.selection-box');
        const safeAreaLayer = canvasDOMNode.querySelector('.safe-area-layer');
        const handles = canvasDOMNode.querySelectorAll('.resize-handle, .edge-handle, .rotate-handle');
        const selectedLayers = [...canvasDOMNode.querySelectorAll('.canvas-layer.selected')];

        const toHide = [guidesLayer, snapLayer, selectionBox, safeAreaLayer, ...handles].filter(Boolean);
        const prevDisplays = toHide.map(el => el.style.display);
        toHide.forEach(el => el.style.display = 'none');
        selectedLayers.forEach(el => el.classList.remove('selected'));

        const bgEl = canvasDOMNode.querySelector('.canvas-bg');
        const overlayEl = canvasDOMNode.querySelector('.canvas-bg-overlay');
        let bgReplaced = null;
        let overlayHidden = null;

        // 字体和图片只等一次；重试时跳过，避免同一页反复等待资源。
        const resourcesStart = performance.now();
        if (options.skipResourceWait) {
            stats.resourcesSkipped = true;
        } else {
            await _waitForExportResources(canvasDOMNode, 1200);
        }
        stats.resourcesMs = Math.round(performance.now() - resourcesStart);

        const _bgComposePromise = (async () => {
            if (!bgEl) return;
            if (!options.forceBgCompose && !_shouldComposeBackground(bgEl, overlayEl)) return;
            try {
                const rect = bgEl.getBoundingClientRect();
                const W = Math.round(rect.width) || 360;
                const H = Math.round(rect.height) || 640;
                if (W <= 0 || H <= 0) return;

                const cacheKey = _bgCompositeCacheKey(bgEl, overlayEl, W, H);
                let dataUrl = _bgCompositeCache.get(cacheKey) || '';
                if (dataUrl) stats.bgCacheHit = true;
                if (!dataUrl) {
                const tempWrap = document.createElement('div');
                tempWrap.style.cssText = `position:fixed;left:-99999px;top:0;width:${W}px;height:${H}px;overflow:hidden;`;
                const bgClone = bgEl.cloneNode(true);
                bgClone.style.cssText = bgEl.style.cssText;
                const cs = window.getComputedStyle(bgEl);
                ['background','backgroundImage','backgroundSize','backgroundPosition','backgroundRepeat','backgroundColor','filter','transform','transformOrigin','opacity','inset','position','left','top','width','height'].forEach(p => {
                    try { bgClone.style.setProperty(p, cs.getPropertyValue(p)); } catch (e) {
                        if (window.Utils && Utils.log) Utils.log.warn('[Exporter] 复制背景样式失败', p, e);
                    }
                });
                bgClone.style.position = 'absolute';
                bgClone.style.left = '0';
                bgClone.style.top = '0';
                bgClone.style.width = W + 'px';
                bgClone.style.height = H + 'px';
                bgClone.style.visibility = 'visible';
                bgClone.style.zIndex = '0';
                tempWrap.appendChild(bgClone);

                if (overlayEl) {
                    const ovClone = overlayEl.cloneNode(true);
                    const ocs = window.getComputedStyle(overlayEl);
                    ovClone.style.cssText = overlayEl.style.cssText;
                    ['background','backgroundImage','opacity','inset','position','left','top','width','height'].forEach(p => {
                        try { ovClone.style.setProperty(p, ocs.getPropertyValue(p)); } catch (e) {
                            if (window.Utils && Utils.log) Utils.log.warn('[Exporter] 复制遮罩样式失败', p, e);
                        }
                    });
                    ovClone.style.position = 'absolute';
                    ovClone.style.left = '0';
                    ovClone.style.top = '0';
                    ovClone.style.width = W + 'px';
                    ovClone.style.height = H + 'px';
                    ovClone.style.zIndex = '1';
                    ovClone.style.pointerEvents = 'none';
                    tempWrap.appendChild(ovClone);
                }

                document.body.appendChild(tempWrap);
                await new Promise(r => requestAnimationFrame(r));

                const c = await html2canvas(tempWrap, {
                    scale: 1,
                    backgroundColor: null,
                    logging: false,
                    useCORS: true,
                    allowTaint: true,
                    width: W,
                    height: H,
                    onclone: (clonedDoc) => {
                        clonedDoc.querySelectorAll('input[type="color"]').forEach(el => {
                            const span = clonedDoc.createElement('span');
                            span.style.cssText = el.style.cssText;
                            if (el.parentNode) el.parentNode.replaceChild(span, el);
                        });
                    }
                });
                document.body.removeChild(tempWrap);

                dataUrl = c.toDataURL('image/png');
                if (_bgCompositeCache.size >= 12) {
                    const oldestKey = _bgCompositeCache.keys().next().value;
                    if (oldestKey !== undefined) _bgCompositeCache.delete(oldestKey);
                }
                _bgCompositeCache.set(cacheKey, dataUrl);
                }
                const imgEl = document.createElement('img');
                imgEl.src = dataUrl;
                imgEl.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:fill;z-index:0;pointer-events:none;';
                imgEl.className = 'canvas-bg-composited';
                bgEl.parentNode.insertBefore(imgEl, bgEl);
                await _waitForImageLoad(imgEl);
                bgEl.style.visibility = 'hidden';
                if (overlayEl) {
                    overlayHidden = { el: overlayEl, prev: overlayEl.style.visibility };
                    overlayEl.style.visibility = 'hidden';
                }
                bgReplaced = { img: imgEl, orig: bgEl };
            } catch (e) {
                console.warn('导出背景合成失败:', e);
            }
        })();

        const pageWrapper = canvasDOMNode.closest('.canvas-page-wrapper');
        const hadActive = pageWrapper ? pageWrapper.classList.contains('active-page') : false;
        if (pageWrapper) pageWrapper.classList.remove('active-page');

        // html2canvas 会克隆整个文档；导出目标页时先隐藏其它页，减少克隆和布局计算量。
        const otherPageWrappers = pageWrapper
            ? Array.from(document.querySelectorAll('.canvas-page-wrapper')).filter(w => w !== pageWrapper)
            : [];
        const prevOtherPageDisplays = otherPageWrappers.map(w => w.style.display);

        // html2canvas 对完全滚出视口的页面会明显变慢；导出前临时滚入视口，结束后恢复。
        const scrollParent = pageWrapper ? pageWrapper.parentElement : null;
        const prevScroll = {
            parentTop: scrollParent ? scrollParent.scrollTop : 0,
            parentLeft: scrollParent ? scrollParent.scrollLeft : 0,
            winX: window.scrollX,
            winY: window.scrollY
        };
        otherPageWrappers.forEach(w => { w.style.display = 'none'; });
        stats.hiddenPages = otherPageWrappers.length;
        if (pageWrapper) {
            const rect = pageWrapper.getBoundingClientRect();
            if (rect.top < 0 || rect.left < 0 || rect.bottom > window.innerHeight || rect.right > window.innerWidth) {
                pageWrapper.scrollIntoView({ block: 'center', inline: 'center' });
                await new Promise(r => requestAnimationFrame(() => r()));
            }
        }

        const orig = {
            border: canvasDOMNode.style.border,
            borderColor: canvasDOMNode.style.borderColor,
            boxShadow: canvasDOMNode.style.boxShadow,
            borderRadius: canvasDOMNode.style.borderRadius
        };
        canvasDOMNode.style.border = 'none';
        canvasDOMNode.style.borderColor = 'transparent';
        canvasDOMNode.style.boxShadow = 'none';
        canvasDOMNode.style.borderRadius = '0';

        document.body.classList.add('exporting');

        const cleanupFn = () => {
            document.body.classList.remove('exporting');
            toHide.forEach((el, i) => { el.style.display = prevDisplays[i] || ''; });
            selectedLayers.forEach(el => el.classList.add('selected'));
            if (pageWrapper && hadActive) pageWrapper.classList.add('active-page');
            canvasDOMNode.style.border = orig.border;
            canvasDOMNode.style.borderColor = orig.borderColor;
            canvasDOMNode.style.boxShadow = orig.boxShadow;
            canvasDOMNode.style.borderRadius = orig.borderRadius;
            otherPageWrappers.forEach((w, i) => { w.style.display = prevOtherPageDisplays[i]; });
            if (scrollParent) {
                scrollParent.scrollTop = prevScroll.parentTop;
                scrollParent.scrollLeft = prevScroll.parentLeft;
            }
            if (window.scrollX !== prevScroll.winX || window.scrollY !== prevScroll.winY) {
                window.scrollTo(prevScroll.winX, prevScroll.winY);
            }
            if (bgReplaced) {
                bgReplaced.orig.style.visibility = '';
                if (bgReplaced.img && bgReplaced.img.parentNode) bgReplaced.img.parentNode.removeChild(bgReplaced.img);
                bgReplaced = null;
            }
            if (overlayHidden) {
                overlayHidden.el.style.visibility = overlayHidden.prev || '';
                overlayHidden = null;
            }
        };
        cleanup = cleanupFn;

        const bgStart = performance.now();
        await _bgComposePromise;
        stats.bgComposeMs = Math.round(performance.now() - bgStart);

        stats.renderStart = performance.now();
        return html2canvas(canvasDOMNode, {
            scale: exportScale,
            useCORS: true,
            allowTaint: true,
            backgroundColor: null,
            logging: false,
            imageTimeout: 3000,
            onclone: async (clonedDoc, clonedEl) => {
                clonedDoc.querySelectorAll(
                    '.custom-guides-layer, .snap-lines-layer, .selection-box, ' +
                    '.safe-area-layer, .safe-area-handle, ' +
                    '.resize-handle, .edge-handle, .rotate-handle'
                ).forEach(el => el.style.display = 'none');
                clonedEl.querySelectorAll('.canvas-layer').forEach(el => {
                    el.classList.remove('selected');
                    el.style.background = 'transparent';
                    el.style.backgroundColor = 'transparent';
                    el.style.border = '1px solid transparent';
                    el.style.boxShadow = 'none';
                    el.style.outline = 'none';
                });
                clonedEl.querySelectorAll('.layer-fill').forEach(el => {
                    el.style.border = 'none';
                    el.style.boxShadow = 'none';
                    el.style.outline = 'none';
                });
                clonedDoc.querySelectorAll('input[type="color"]').forEach(el => {
                    const span = clonedDoc.createElement('span');
                    span.style.cssText = el.style.cssText;
                    if (el.parentNode) el.parentNode.replaceChild(span, el);
                });
                const fn = _buildOnCloneForExport(canvasDOMNode);
                await fn(clonedDoc, clonedEl);
            }
        }).then(canvas => {
            if (!canvas || canvas.width === 0 || canvas.height === 0) {
                throw new Error('html2canvas 渲染结果为空');
            }
            stats.renderMs = Math.round(performance.now() - stats.renderStart);
            stats.width = canvas.width;
            stats.height = canvas.height;
            const blobStart = performance.now();
            return new Promise((res, rej) => {
                canvas.toBlob(blob => {
                    stats.blobMs = Math.round(performance.now() - blobStart);
                    if (!blob || blob.size === 0) return rej(new Error('toBlob 返回空'));
                    stats.bytes = blob.size;
                    if (options.download !== false) {
                        _downloadBlob(blob, filename);
                    }
                    stats.totalMs = Math.round(performance.now() - stats.startedAtPerf);
                    stats.finishedAt = Date.now();
                    if (window.__exportTrace !== false) {
                        console.log('[Exporter] 导出完成', {
                            filename: stats.filename,
                            scale: stats.scale,
                            width: stats.width,
                            height: stats.height,
                            bytes: stats.bytes,
                            resourcesMs: stats.resourcesMs,
                            backgroundMs: stats.bgComposeMs,
                            renderMs: stats.renderMs,
                            blobMs: stats.blobMs,
                            totalMs: stats.totalMs,
                            mode: stats.mode
                        });
                    }
                    res(options.download === false ? blob : true);
                }, 'image/png');
            });
        }).then(result => {
            resolve(result);
        }).catch(err => {
            stats.error = err && err.message ? err.message : String(err);
            stats.totalMs = Math.round(performance.now() - stats.startedAtPerf);
            console.error('[Exporter] 导出失败', stats.filename, stats, err);
            if (!options.silent) {
                alert('导出失败：' + (err && err.message ? err.message : '未知错误'));
            }
            resolve(false);
        });
        };
        _start().catch(err => {
            console.error('导出失败:', err);
            if (!options.silent) {
                alert('导出失败：' + (err && err.message ? err.message : '未知错误'));
            }
            resolve(false);
        }).finally(() => {
            if (typeof cleanup === 'function') cleanup();
        });
    });
}

console.log('[Exporter] module ready');

// ============================================================
// ?5 ?B：导出面?// 注意：let _exportScale = 2; 仍由 app.js 声明，本文件读写全局 _exportScale
// ============================================================

function openExportPanel() {
    const panel = document.getElementById('export-panel');
    if (!panel) return;
    const rangeCurrent = panel.querySelector('input[name="export-range"][value="current"]');
    if (rangeCurrent) rangeCurrent.checked = true;
    // 不覆盖用户选择的分辨率；默认值由 index.html 的 checked 决定（2x）。
    updateExportFolderUI();
    const checkboxes = document.getElementById('export-page-checkboxes');
    if (checkboxes) checkboxes.style.display = 'none';
    const boxWrap = document.getElementById('export-page-checkboxes');
    if (boxWrap) {
        boxWrap.innerHTML = '';
        state.pages.forEach((page, index) => {
            const label = document.createElement('label');
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.value = page.id;
            cb.checked = true;
            label.appendChild(cb);
            label.appendChild(document.createTextNode(`第 ${index + 1} 页（${page.layers.length} 个图层）`));
            boxWrap.appendChild(label);
        });
    }
    panel.querySelectorAll('input[name="export-range"]').forEach(radio => {
        radio.addEventListener('change', () => {
            const val = panel.querySelector('input[name="export-range"]:checked').value;
            if (boxWrap) boxWrap.style.display = (val === 'custom') ? 'block' : 'none';
            updateExportFolderUI();
        });
    });
    panel.style.display = 'flex';
}

function closeExportPanel() {
    const panel = document.getElementById('export-panel');
    if (panel) panel.style.display = 'none';
}

async function _tryNativeExportBatch(targetPageIds, scale, directoryHandle, saveToDirectory, singleFilename) {
    if (!window.NativeExport || typeof window.NativeExport.isConfigured !== 'function') {
        alert('本机 Chromium 导出客户端未加载。请刷新页面后重试；未使用旧版渲染导出。');
        return { handled: true, success: false };
    }
    if (!window.NativeExport.isConfigured()) {
        alert('请先双击 tools/native-renderer/start.cmd 启动本机渲染服务，并使用终端输出的 clientQuery 重新打开当前编辑器页面。');
        return { handled: true, success: false };
    }
    let available = false;
    try { available = await window.NativeExport.available(); } catch (e) {}
    if (!available) {
        alert('本机 Chromium 渲染服务未连接或鉴权失败。为避免导出结果与预览不一致，已停止导出；请先启动本机渲染服务。');
        return { handled: true, success: false };
    }

    let bundle = null;
    try {
        bundle = await window.NativeExport.buildBundle({ pageIds: targetPageIds });
    } catch (e) {
        console.error('[NativeExport] bundle 构建失败，已停止导出', e);
        alert('导出资源整理失败，已停止导出，未切换到旧版渲染：\n' + (e && e.message ? e.message : String(e)));
        return { handled: true, success: false };
    }
    if (bundle && Array.isArray(bundle.missing) && bundle.missing.length) {
        const detail = bundle.missing.map(x => x.kind + ':' + (x.family || x.effectId || x.assetId || x.customId)).join('、');
        if (typeof showBgToast === 'function') showBgToast('原生导出缺少必要资源，未执行导出', 6000);
        alert('原生导出缺少必要资源：\n' + detail + '\n\n请先修复字体/图片/特效资源后再导出，已停止自动回退。');
        return { handled: true, success: false };
    }

    if (typeof showBgToast === 'function') showBgToast('正在使用原生 Chromium 导出…', 600000);
    const batchStarted = performance.now();
    let result = null;
    try {
        result = await window.NativeExport.exportBundle(bundle, { scale });
    } catch (e) {
        if (e && (e.code === 'MISSING_RESOURCE' || e.code === 'BAD_BUNDLE')) {
            const detail = (e.missing || []).map(x => x.kind + ':' + (x.family || x.effectId || x.assetId || x.customId)).join('、');
            alert('原生导出缺少必要资源：\n' + (detail || e.message));
            return { handled: true, success: false };
        }
        if (e && e.code === 'EXPORT_RENDER_FAILED') {
            alert('原生渲染失败，已停止导出：\n' + e.message);
            return { handled: true, success: false };
        }
        console.error('[NativeExport] Chromium 导出失败，已停止导出', e);
        alert('Chromium 导出失败，已停止导出，未切换到旧版渲染：\n' + (e && e.message ? e.message : String(e)));
        return { handled: true, success: false };
    }

    const exportedFiles = [];
    let successCount = 0;
    let failCount = 0;
    const pages = (result && result.pages) || [];
    const validPng = value => {
        if (typeof value !== 'string' || !/^iVBORw0KGgo/.test(value)) return false;
        return true;
    };
    if (pages.length !== targetPageIds.length ||
        pages.some((page, index) => !page || page.pageId !== targetPageIds[index] || !validPng(page.data))) {
        alert('Chromium 返回的页面数量、顺序或 PNG 数据不完整，已停止保存，避免生成缺页或损坏文件。');
        return { handled: true, success: false };
    }
    for (let i = 0; i < pages.length; i++) {
        const p = pages[i];
        const pageIndex = targetPageIds.indexOf(p.pageId);
        const globalPageIndex = state.pages.findIndex(x => x.id === p.pageId);
        const pageNum = (globalPageIndex >= 0 ? globalPageIndex : (pageIndex >= 0 ? pageIndex : i)) + 1;
        const safeName = value => String(value || '').replace(/[\\\\/:*?"<>|]/g, '_').replace(/[. ]+$/g, '').slice(0, 100);
        const projectName = safeName(bundle && bundle.projectName) || '未命名项目';
        const pageTitle = safeName((bundle.pages || []).find(x => x && x.id === p.pageId)?.title);
        const defaultName = pageTitle || `${projectName}_第${pageNum}页`;
        const requestedName = targetPageIds.length === 1 && singleFilename ? singleFilename : defaultName + `_${Date.now() + i}.png`;
        const filename = safeName(requestedName.replace(/\.png$/i, '')) + '.png';
        try {
            const blob = window.NativeExport.base64ToBlob(p.data, 'image/png');
            if (saveToDirectory) {
                await _saveBlobToDirectory(directoryHandle, blob, filename);
            } else {
                exportedFiles.push({ name: filename, blob });
            }
            successCount++;
        } catch (e) {
            failCount++;
            console.error('[NativeExport] 保存页面失败', p.pageId, e);
        }
    }
    if (!saveToDirectory && exportedFiles.length) {
        if (exportedFiles.length === 1) _downloadBlob(exportedFiles[0].blob, exportedFiles[0].name);
        else exportedFiles.forEach((f, idx) => setTimeout(() => _downloadBlob(f.blob, f.name), idx * 300));
    }
    const batchStats = {
        targetPages: targetPageIds.length,
        success: successCount,
        fail: failCount,
        totalMs: Math.round(performance.now() - batchStarted),
        saveToDirectory,
        folderName: directoryHandle ? directoryHandle.name : '',
        downloaded: exportedFiles.length,
        engine: 'native-chromium',
        scale,
        exported: exportedFiles.map(f => ({ name: f.name, bytes: f.blob.size }))
    };
    window.__lastBatchExportStats = batchStats;
    console.log('[NativeExport] 批量导出完成', batchStats);
    if (failCount === 0) {
        const locationText = saveToDirectory ? `，已保存到文件夹「${batchStats.folderName || '所选文件夹'}」` : '，已下载';
        const msg = successCount === 1 ? '页面导出成功！' : `全部 ${successCount} 页导出成功${locationText}！`;
        if (typeof showBgToast === 'function') showBgToast(msg, 3000);
        alert(msg);
    } else {
        alert(`原生导出完成：成功 ${successCount} 页，失败 ${failCount} 页。`);
    }
    return { handled: true, success: failCount === 0 };
}


async function runExportFromPanel() {

    const panel = document.getElementById('export-panel');
    if (!panel) return;
    const range = panel.querySelector('input[name="export-range"]:checked').value;
    const scale = parseInt(panel.querySelector('input[name="export-scale"]:checked').value, 10) || 2;
    window._exportScale = scale;
    let targetPageIds = [];
    if (range === 'current') {
        if (!state.currentPageId) { alert('当前没有可导出的页面！'); return; }
        targetPageIds = [state.currentPageId];
    } else if (range === 'all') {
        targetPageIds = state.pages.map(p => p.id);
    } else {
        const checked = panel.querySelectorAll('#export-page-checkboxes input[type="checkbox"]:checked');
        targetPageIds = Array.from(checked).map(cb => cb.value);
        if (targetPageIds.length === 0) { alert('请至少勾选一个页面！'); return; }
    }
    // 多页导出优先让用户选择一个文件夹，逐张写入；选择结果会记忆，后续优先复用。
    let directoryHandle = null;
    let saveToDirectory = false;
    if (targetPageIds.length > 1) {
        if (typeof window.showDirectoryPicker === 'function') {
            try {
                if (typeof showBgToast === 'function') showBgToast('正在检查保存文件夹…', 600000);
                directoryHandle = await _ensureExportDirectoryHandle();
                saveToDirectory = !!directoryHandle;
            } catch (e) {
                if (e && e.name === 'AbortError') {
                    closeExportPanel();
                    return;
                }
                console.warn('[Exporter] 无法使用保存文件夹，回退为逐页下载', e);
            }
        }
        if (!saveToDirectory) {
            const proceed = confirm('没有可用的保存文件夹，将逐页下载多个 PNG。浏览器若询问“下载多个文件”，请点击允许。是否继续？');
            if (!proceed) {
                closeExportPanel();
                return;
            }
        }
    }
    closeExportPanel();
    const nativeOutcome = await _tryNativeExportBatch(targetPageIds, scale, directoryHandle, saveToDirectory);
    if (nativeOutcome && nativeOutcome.handled) return;
    const batchStarted = performance.now();
    const exportedFiles = [];
    let successCount = 0;
    let failCount = 0;
    let pageCursor = 0;
    for (const pageId of targetPageIds) {
        pageCursor++;
        if (typeof showBgToast === 'function') {
            showBgToast(`正在导出第 ${pageCursor}/${targetPageIds.length} 页…`, 600000);
        }
        // 页面 DOM 偶尔尚未重建；最多尝试补渲染 3 次，避免整页直接判失败。
        let wrapper = document.querySelector(`.canvas-page-wrapper[data-page-id="${pageId}"]`);
        for (let attempt = 0; !wrapper && attempt < 3; attempt++) {
            try { if (typeof renderCanvas === 'function') renderCanvas(); } catch (e) { }
            await new Promise(r => setTimeout(r, attempt === 0 ? 0 : 120));
            wrapper = document.querySelector(`.canvas-page-wrapper[data-page-id="${pageId}"]`);
        }
        if (!wrapper) {
            console.warn('[Exporter] 找不到页面 DOM:', pageId);
            failCount++;
            continue;
        }
        let canvasNode = wrapper.querySelector('.cover-canvas');
        if (!canvasNode) {
            // 极少数情况下包装节点已存在但画布还没挂上，再补一次渲染。
            try { if (typeof renderCanvas === 'function') renderCanvas(); } catch (e) { }
            await new Promise(r => setTimeout(r, 120));
            wrapper = document.querySelector(`.canvas-page-wrapper[data-page-id="${pageId}"]`);
            canvasNode = wrapper ? wrapper.querySelector('.cover-canvas') : null;
        }
        if (!canvasNode) {
            console.warn('[Exporter] 找不到画布节点:', pageId);
            failCount++;
            continue;
        }
        const pageIndex = state.pages.findIndex(p => p.id === pageId);
        const pageNum = pageIndex >= 0 ? pageIndex + 1 : 1;
        const filename = `龙蛇变_第${pageNum}页_${Date.now()}.png`;
        // 先拿到 Blob；多页时写入文件夹，单页时最后只触发一次下载。
        let blob = await exportElementToPNG(canvasNode, filename, scale, { silent: true, download: false });
        if (!blob) {
            // 失败页先用强制背景合成重试、再降一级分辨率重试。
            console.warn('[Exporter] 第 ' + pageNum + ' 页首次失败，强制背景合成重试');
            blob = await exportElementToPNG(canvasNode, filename, scale, { silent: true, download: false, forceBgCompose: true, skipResourceWait: true });
            if (!blob && scale > 1) {
                blob = await exportElementToPNG(canvasNode, filename, Math.max(1, scale - 1), { silent: true, download: false, skipResourceWait: true });
            }
        }
        if (blob && typeof blob === 'object' && blob.size > 0) {
            if (saveToDirectory) {
                try {
                    await _saveBlobToDirectory(directoryHandle, blob, filename);
                    successCount++;
                } catch (e) {
                    failCount++;
                    console.error('[Exporter] 写入文件夹失败:', filename, e);
                }
            } else {
                exportedFiles.push({ name: filename, blob });
                successCount++;
            }
        } else {
            failCount++;
        }
        if (targetPageIds.length > 1) {
            await new Promise(r => setTimeout(r, 80));
        }
    }

    const batchStats = {
        targetPages: targetPageIds.length,
        success: successCount,
        fail: failCount,
        totalMs: Math.round(performance.now() - batchStarted),
        saveToDirectory,
        folderName: directoryHandle ? directoryHandle.name : '',
        downloaded: exportedFiles.length,
        exported: exportedFiles.map(f => ({ name: f.name, bytes: f.blob.size }))
    };
    window.__lastBatchExportStats = batchStats;

    // 不支持文件夹选择时，逐页触发下载；只有多页时 Chrome 才可能询问“多个文件”。
    if (!saveToDirectory && exportedFiles.length > 0) {
        if (exportedFiles.length === 1) {
            _downloadBlob(exportedFiles[0].blob, exportedFiles[0].name);
        } else {
            exportedFiles.forEach((f, i) => setTimeout(() => _downloadBlob(f.blob, f.name), i * 300));
        }
    }

    if (window.__exportTrace !== false) {
        console.log('[Exporter] 批量导出完成', batchStats);
    }

    if (failCount === 0) {
        if (successCount === 1) {
            const idx = state.pages.findIndex(p => p.id === targetPageIds[0]);
            const msg = `第 ${idx + 1} 页导出成功！`;
            if (typeof showBgToast === 'function') showBgToast(`第 ${idx + 1} 页导出成功 ✓`, 3000);
            alert(msg);
        } else {
            const locationText = saveToDirectory
                ? `，已保存到文件夹「${batchStats.folderName || '所选文件夹'}」`
                : '，已逐页下载';
            const msg = `全部 ${successCount} 页导出成功${locationText}！`;
            if (typeof showBgToast === 'function') showBgToast(`全部 ${successCount} 页导出成功 ✓`, 3000);
            alert(msg);
        }
    } else {
        const extra = successCount > 1
            ? (saveToDirectory ? '，成功页已保存到所选文件夹' : '，成功页已逐页下载')
            : '';
        const msg = `导出完成：成功 ${successCount} 页，失败 ${failCount} 页${extra}。`;
        if (typeof showBgToast === 'function') showBgToast(msg, 4000);
        alert(msg);
    }
}

function initExportPanel() {
    // ?P1-2：导出前后背景重应用统一?BG（若已收口则用命名空间）
    window.__reapplyBackground = function () {
        const applyBg = (window.BG && BG.applyBackgroundToCanvases) || window.applyBackgroundToCanvases;
        if (typeof applyBg === 'function' && window.state) {
            applyBg(state.background);
        }
    };
    const btnExport = document.getElementById('btn-export');
    if (btnExport) {
        const newBtn = btnExport.cloneNode(true);
        btnExport.replaceWith(newBtn);
        newBtn.addEventListener('click', openExportPanel);
    }
    const btnClose = document.getElementById('export-panel-close');
    if (btnClose) btnClose.addEventListener('click', closeExportPanel);
    const btnCancel = document.getElementById('export-panel-cancel');
    if (btnCancel) btnCancel.addEventListener('click', closeExportPanel);
    const btnFolder = document.getElementById('export-folder-change');
    if (btnFolder) {
        btnFolder.addEventListener('click', async () => {
            try {
                const handle = await _pickExportDirectoryHandle();
                if (handle && typeof showBgToast === 'function') {
                    showBgToast(`已记住导出文件夹：${handle.name}`, 2500);
                }
            } catch (e) {
                if (e && e.name !== 'AbortError') {
                    console.warn('[Exporter] 更换导出文件夹失败', e);
                    alert('选择导出文件夹失败，请重试。');
                }
            }
        });
    }
    const btnConfirm = document.getElementById('export-panel-confirm');
    if (btnConfirm) btnConfirm.addEventListener('click', runExportFromPanel);
    const panel = document.getElementById('export-panel');
    if (panel) {
        panel.addEventListener('click', (e) => {
            if (e.target === panel) closeExportPanel();
        });
    }
    // 提前从 IndexedDB 恢复上次的文件夹句柄，点击导出时就不必先 await 数据库。
    _loadExportDirectoryHandle().then(handle => {
        if (handle) {
            _exportDirectoryHandle = handle;
            window.__exportDirHandle = handle;
            updateExportFolderUI();
        }
    });
}

async function exportAllPagesAsPNG() {
    openExportPanel();
}

// ?P1-2：exporter.js 收口?window.EXPORT
(function exposeExporterNamespace() {
    if (!window.EXPORT) return;
    EXPORT.exportElementToPNG = exportElementToPNG;
    EXPORT.openExportPanel = openExportPanel;
    EXPORT.closeExportPanel = closeExportPanel;
    EXPORT.runExportFromPanel = runExportFromPanel;
    EXPORT.initExportPanel = initExportPanel;
    EXPORT.exportAllPagesAsPNG = exportAllPagesAsPNG;
    console.log('[EXPORT] exporter.js namespace ready');
})();

console.log('[Exporter] module ready');
console.log('[Exporter] module ready');


