/* Renders legacy text emphasis marks. These are text annotations, not backdrop assets. */
(function (w) {
    'use strict';

    const KINDS = new Set(['circle', 'box', 'underline', 'highlight', 'block', 'marker']);

    function safeColor(value) {
        return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : '#FF2442';
    }
    function rgba(hex, alpha) {
        const value = parseInt(hex.slice(1), 16);
        return 'rgba(' + ((value >> 16) & 255) + ',' + ((value >> 8) & 255) + ',' + (value & 255) + ',' + alpha + ')';
    }
    function bounded(value, fallback, min, max) {
        const number = Number(value);
        return Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : fallback;
    }

    function createElement(layer) {
        const bd = layer && layer.backdrop;
        if (!bd || bd.type !== 'mark' || !KINDS.has(bd.markKind)) return null;
        const doc = w.document;
        if (!doc || typeof doc.createElement !== 'function') return null;

        const color = safeColor(bd.markColor);
        const width = bounded(bd.markWidth, 4, 1, 20);
        const padding = bounded(bd.padding, Math.max(8, width * 3), 0, 80);
        const opacity = bounded(bd.opacity, 1, 0, 1);
        const rotate = bounded(bd.rotate, 0, -15, 15);
        const el = doc.createElement('div');

        el.className = 'layer-backdrop backdrop-mark';
        if (el.dataset) el.dataset.markKind = bd.markKind;
        Object.assign(el.style, {
            position: 'absolute',
            zIndex: '0',
            pointerEvents: 'none',
            boxSizing: 'border-box',
            left: (-padding) + 'px',
            top: (-padding) + 'px',
            right: (-padding) + 'px',
            bottom: (-padding) + 'px',
            opacity: String(opacity),
            transform: 'rotate(' + rotate + 'deg)',
            backgroundColor: 'transparent',
            backgroundImage: 'none',
            border: '0',
            borderRadius: '0'
        });

        switch (bd.markKind) {
            case 'circle':
                el.style.border = width + 'px solid ' + color;
                el.style.borderRadius = '999px';
                break;
            case 'box':
                el.style.border = width + 'px solid ' + color;
                el.style.borderRadius = '6px';
                break;
            case 'underline':
                el.style.borderBottom = width + 'px solid ' + color;
                break;
            case 'highlight':
                el.style.backgroundColor = rgba(color, 0.35);
                el.style.borderRadius = '3px';
                break;
            case 'block':
                el.style.backgroundColor = color;
                el.style.borderRadius = '3px';
                break;
            case 'marker':
                el.style.backgroundImage = 'linear-gradient(100deg,' +
                    rgba(color, 0.18) + ' 0%,' + rgba(color, 0.45) + ' 12%,' +
                    rgba(color, 0.45) + ' 88%,' + rgba(color, 0.18) + ' 100%)';
                el.style.borderRadius = '2px';
                break;
        }
        return el;
    }

    w.TextMarkRenderer = Object.freeze({ createElement });
})(window);
