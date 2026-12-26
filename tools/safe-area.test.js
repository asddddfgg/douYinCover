'use strict';
const assert = require('node:assert/strict');

global.window = {};
require('../js/design-constants.js');
const DC = window.DesignConstants;

global.DesignConstants = DC;
const AutoDesignCore = require('../js/auto-design-core.js');
assert.equal(AutoDesignCore.SAFE.t, DC.SAFE.top, 'auto-design must consume canonical safe top');
assert.equal(AutoDesignCore.SAFE.b, DC.SAFE.bottom, 'auto-design must consume canonical safe bottom');
assert.equal(AutoDesignCore.SAFE.l, DC.SAFE.left, 'auto-design must consume canonical safe left');
assert.equal(AutoDesignCore.SAFE.r, DC.SAFE.right, 'auto-design must consume canonical safe right');

assert.equal(AutoDesignCore.CONTENT_H, 532, 'auto-design single-page base content height');
assert.equal(AutoDesignCore.contentHeightFor(1), 532, 'single page must use full safe area');
assert.equal(AutoDesignCore.contentHeightFor(2), 496, 'multi-page content must reserve the page number gap');

const singleDesign = AutoDesignCore.buildAll('这是一段用于验证单页完整内容区域的短文。', { title: '单页安全区测试' });
assert.equal(singleDesign.plans.A.pages.length, 1, 'short auto-design content should stay on one page');
['A', 'B', 'C'].forEach(function (id) {
  singleDesign.plans[id].pages.forEach(function (page) {
    (page.layers || []).filter(function (layer) { return layer.type === 'text'; }).forEach(function (layer) {
      assert.ok(layer.y >= 46 && layer.y + layer.height <= 578,
        id + ' single-page text must remain inside 46..578');
    });
    assert.ok(!(page.layers || []).some(function (layer) { return layer._role === 'footer'; }),
      id + ' single-page layout must not create a page-number footer');
  });
});

const longText = Array.from({ length: 20 }, function (_, i) {
  return '第' + (i + 1) + '段说明：动态安全区必须根据页码状态计算，正文内容不能被删除。';
}).join('。');
const multiDesign = AutoDesignCore.buildAll(longText, {
  title: '多页安全区测试', charsPerPage: 48, maxLines: 6
});
['A', 'B', 'C'].forEach(function (id) {
  const plan = multiDesign.plans[id];
  assert.ok(plan.pages.length > 1, id + ' long content should paginate');
  plan.pages.forEach(function (page, pi) {
    (page.layers || []).filter(function (layer) { return layer.type === 'text'; }).forEach(function (layer) {
      if (layer._role === 'footer') {
        assert.equal(layer.y, 562, id + ' footer y must match canonical page number');
        assert.equal(layer.height, 16, id + ' footer height must match canonical page number');
        assert.ok(layer.y + layer.height <= 578, id + ' footer must remain inside platform safe boundary');
      } else {
        assert.ok(layer.y >= 46 && layer.y + layer.height <= 542,
          id + ' P' + (pi + 1) + ' content must stay above the page-number gap');
      }
    });
  });
});

require('../js/ai-v2-layout.js');
const v2Loose = window.AIV2Layout.getSafeArea({ safeArea: { left: 20, right: 20, top: 30, bottom: 40 } });
assert.deepEqual(v2Loose, { left: 28, top: 46, right: 332, bottom: 578 },
  'AI V2 must not allow model-provided constraints to loosen platform safe bounds');
const v2Strict = window.AIV2Layout.getSafeArea({ safeArea: { left: 36, right: 36, top: 50, bottom: 70 } });
assert.deepEqual(v2Strict, { left: 36, top: 50, right: 324, bottom: 570 },
  'AI V2 may apply stricter safe bounds');

assert.ok(DC, 'DesignConstants must load');
assert.deepEqual(
  { top: DC.SAFE.top, bottom: DC.CANVAS.height - DC.SAFE.bottom, left: DC.SAFE.left, right: DC.CANVAS.width - DC.SAFE.right },
  { top: 46, bottom: 578, left: 28, right: 332 },
  'one canonical platform-safe boundary'
);

// Single page: no automatic page number, so the full safe content area is usable.
{
  const b = DC.getContentBounds({ layers: [] }, { pageCount: 1 });
  assert.equal(b.top, 46);
  assert.equal(b.bottom, 578);
  assert.equal(b.height, 532);
  assert.equal(b.hasPageNumber, false);
}

// Multi-page: reserve 20px above the default page number (y=562).
{
  const b = DC.getContentBounds({ layers: [] }, { pageCount: 2 });
  assert.equal(b.top, 46);
  assert.equal(b.bottom, 542);
  assert.equal(b.height, 496);
  assert.equal(b.hasPageNumber, true);
}

// Explicitly disabled automatic page numbers release the reserved footer space.
{
  const b = DC.getContentBounds({ _autoPageNumbers: false, layers: [] }, { pageCount: 4 });
  assert.equal(b.bottom, 578);
  assert.equal(b.hasPageNumber, false);
}

// A user-customized page number anchors the content boundary at its actual position.
{
  const b = DC.getContentBounds({
    layers: [{ type: 'text', content: '01 / 04', x: 28, y: 540, width: 304, height: 18, _isPageNumber: true }]
  }, { pageCount: 4 });
  assert.equal(b.bottom, 520);
  assert.equal(b.height, 474);
  assert.equal(b.hasPageNumber, true);
}

// Recognize legacy page-number text without relying on a generated internal ID.
{
  const b = DC.getContentBounds({
    layers: [{ type: 'text', content: '02 / 05', x: 28, y: 550, width: 304, height: 16 }]
  }, { pageCount: 5 });
  assert.equal(b.bottom, 530);
}


{
  const b = DC.getContentBounds({
    layers: [{
      type: 'text', content: '03 / 05', x: 28, y: 540, width: 304, height: 16,
      rotation: 90, backdrop: { type: 'custom', padding: 4 }, _isPageNumber: true
    }]
  }, { pageCount: 5 });
  assert.equal(b.bottom, 372, 'custom rotated and padded page number must reserve its real visual top plus 20px');
}

console.log('Dynamic safe-area tests passed (single page, multi-page, disabled footer, custom footer, legacy footer).');
