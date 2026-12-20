import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const window = {
  DesignConstants: {
    CANVAS: { width: 360, height: 640 },
    SAFE: { left: 28, right: 28, top: 46, bottom: 62 },
    FONT_TOKENS: {}
  }
};
const context = vm.createContext({ window });
vm.runInContext(await readFile(resolve(here, '../../js/layout-spacing.js'), 'utf8'), context);
vm.runInContext(await readFile(resolve(here, '../../js/ai-v2-layout.js'), 'utf8'), context);

test('AI V2 layout passes custom backdrop padding into spacing calculation', () => {
  const plan = {
    id: 'A',
    pages: [{
      id: 'A-1',
      layers: [
        { id: 'with-backdrop', type: 'text', content: '标题', geometry: { x: 28, y: 100, width: 304, height: 40, rotation: 0 }, style: { fontSize: 10, lineHeight: 1.2 }, backdrop: { type: 'custom', customId: 7, padding: 20 } },
        { id: 'without-backdrop', type: 'text', content: '正文', geometry: { x: 28, y: 160, width: 304, height: 40, rotation: 0 }, style: { fontSize: 10, lineHeight: 1.2 } }
      ]
    }]
  };
  const result = window.AIV2Layout.layoutPlan(plan, { safeArea: { left: 28, right: 28, top: 46, bottom: 62 } });
  assert.equal(result.plan.pages[0].layers[1].geometry.y, 180);
  assert.equal(result.report.issues.some(issue => issue.code === 'BACKDROP_GEOMETRY_UNKNOWN'), false);
});

test('horizontal backdrop padding participates in collision detection', () => {
  const layers = [
    { id: 'left', type: 'text', x: 10, y: 100, width: 100, height: 40, backdrop: { type: 'custom', customId: 1, padding: 20 } },
    { id: 'right', type: 'text', x: 115, y: 100, width: 100, height: 40 }
  ];
  const result = window.LayoutSpacing.resolveLayers(layers, { gap: 20, minGap: 6, safeTop: 0, safeBottom: 600 });
  assert.ok(layers[1].y > 100, 'expanded backdrop should make the two text layers horizontally overlap');
  assert.equal(result.ok, true);
});

test('shape-mask sizeScale and its render offset expand the visual collision box', () => {
  const layers = [
    { id: 'mask', type: 'text', x: 10, y: 100, width: 100, height: 40, backdrop: { type: 'custom', customId: 2, isMask: true, sizeScale: 4, padding: 0 } },
    { id: 'nearby', type: 'text', x: 200, y: 100, width: 100, height: 40 }
  ];
  window.LayoutSpacing.resolveLayers(layers, { gap: 20, minGap: 6, safeTop: 0, safeBottom: 600 });
  assert.ok(layers[1].y > 100, 'mask visual bounds should include sizeScale and the renderer x offset');
});

test('rotated custom backdrop uses the rotated expanded bounding box', () => {
  const layers = [
    { id: 'rotated', type: 'text', x: 10, y: 100, width: 100, height: 40, rotation: 90, backdrop: { type: 'custom', customId: 3, padding: 10 } },
    { id: 'adjacent', type: 'text', x: 80, y: 100, width: 100, height: 40 }
  ];
  window.LayoutSpacing.resolveLayers(layers, { gap: 20, minGap: 6, safeTop: 0, safeBottom: 600 });
  assert.ok(layers[1].y > 100, 'rotated backdrop bounds should participate in horizontal collision detection');
});

test('CSS backdrop without declared geometry reports a manual-preview warning', () => {
  const result = window.LayoutSpacing.resolveLayers([
    { id: 'css-layer', type: 'text', x: 28, y: 100, width: 304, height: 40, backdrop: { type: 'custom-css', customStyleId: 'bcs-12345678', padding: 12 } }
  ]);
  assert.equal(result.geometryWarnings.length, 1);
  assert.equal(result.geometryWarnings[0].layerId, 'css-layer');
});

test('model-authored CSS geometry is ignored and cannot suppress the manual-preview warning', () => {
  const result = window.LayoutSpacing.resolveLayers([
    { id: 'css-layer', type: 'text', x: 28, y: 100, width: 304, height: 40, backdrop: {
      type: 'custom-css', customStyleId: 'bcs-12345678',
      geometry: { left: 0, right: 0, top: 0, bottom: 0 }
    } }
  ]);
  assert.equal(result.geometryWarnings.length, 1);
  assert.equal(result.boxes[0].left, 16);
  assert.equal(result.boxes[0].right, 344);
});

test('CSS geometry is accepted only from a trusted local resolver', () => {
  const layer = { id: 'css-layer', type: 'text', x: 28, y: 100, width: 304, height: 40,
    backdrop: { type: 'custom-css', customStyleId: 'bcs-12345678', padding: 12 } };
  const result = window.LayoutSpacing.resolveLayers([layer], {
    resolveBackdropInsets: () => ({ left: 24, right: 30, top: 18, bottom: 22 })
  });
  assert.equal(result.geometryWarnings.length, 0);
  assert.equal(result.boxes[0].left, 4);
  assert.equal(result.boxes[0].right, 362);
});

test('backdrop-specific rotation expands its bounds before parent layer rotation', () => {
  const layers = [
    { id: 'rotated-backdrop', type: 'text', x: 10, y: 100, width: 100, height: 40,
      backdrop: { type: 'custom', customId: 4, padding: 0, rotate: 30 } },
    { id: 'adjacent', type: 'text', x: 112, y: 100, width: 100, height: 40 }
  ];
  window.LayoutSpacing.resolveLayers(layers, { gap: 20, minGap: 6, safeTop: 0, safeBottom: 600 });
  assert.ok(layers[1].y > 100, 'the backdrop own rotation should expand its visual horizontal bounds');
});

test('AI V2 image and mask references are translated to trusted visual geometry', () => {
  const plan = {
    id: 'A',
    pages: [{
      id: 'A-1',
      layers: [
        { id: 'mask-v2', type: 'text', role: 'headline', content: '标题',
          geometry: { x: 10, y: 100, width: 100, height: 40, rotation: 0 },
          style: { fontSize: 10, lineHeight: 1.2 },
          backdrop: { type: 'custom', id: 'image:13', kind: 'mask' } },
        { id: 'nearby-v2', type: 'text', role: 'body', content: '正文',
          geometry: { x: 200, y: 100, width: 100, height: 40, rotation: 0 },
          style: { fontSize: 10, lineHeight: 1.2 },
          backdrop: { type: 'none' } }
      ]
    }]
  };
  const result = window.AIV2Layout.layoutPlan(plan, { safeArea: { left: 28, right: 28, top: 46, bottom: 62 } });
  assert.ok(result.plan.pages[0].layers[1].geometry.y > 100,
    'V2 mask references must use the same expanded geometry as the local mask renderer');
});

test('AI V2 CSS reference is treated as custom CSS with unknown geometry warning', () => {
  const result = window.AIV2Layout.layoutPlan({
    id: 'A',
    pages: [{
      id: 'A-1',
      layers: [{
        id: 'css-v2', type: 'text', role: 'headline', content: '标题',
        geometry: { x: 28, y: 100, width: 304, height: 40, rotation: 0 },
        style: { fontSize: 10, lineHeight: 1.2 },
        backdrop: { type: 'custom', id: 'css:bcs-12345678', kind: 'css' }
      }]
    }]
  }, { safeArea: { left: 28, right: 28, top: 46, bottom: 62 } });
  assert.equal(result.report.issues.some(issue => issue.code === 'BACKDROP_GEOMETRY_UNKNOWN'), true);
});
