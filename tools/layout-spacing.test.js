'use strict';
const assert = require('node:assert/strict');
const LayoutSpacing = require('../js/layout-spacing.js');

const SAFE_TOP = 46;
const GAP = 20;

function isPageNumber(layer) {
  return layer._isPageNumber === true ||
    (Number(layer.y) >= 500 && /^\d{1,2}\s*\/\s*\d{1,2}$/.test(String(layer.content || '')));
}

function text(y, height, extra) {
  return Object.assign({ type: 'text', content: '文字', x: 28, y: y, width: 304, height: height, rotation: 0 }, extra || {});
}
function pageNum(y) {
  return text(y, 16, { content: '01 / 04', heightMode: 'fixed' });
}

function resolve(pages, opts) {
  return LayoutSpacing.resolveSpec({ pages: pages }, Object.assign({
    distribute: true,
    isAnchorLayer: isPageNumber,
    measure: function (l) { return Number(l.height) || 0; }
  }, opts || {}));
}

function contentLayers(page) {
  return page.layers.filter(function (l) { return !isPageNumber(l); });
}

function assertBalanced(page, tolerance) {
  const tol = tolerance == null ? 1.5 : tolerance;
  const content = contentLayers(page);
  assert.ok(content.length >= 1, 'page must have content layers');
  const footer = page.layers.find(isPageNumber);
  const contentBottom = footer ? Number(footer.y) - GAP : 578;
  const ys = content.map(function (l) { return Number(l.y); }).sort(function (a, b) { return a - b; });
  const topPad = ys[0] - SAFE_TOP;
  const visualBottom = Math.max.apply(null, content.map(function (l) {
    return Number(l.y) + Number(l.height) + (Number(l.bgPadding) || 0) * 2;
  }));
  const bottomPad = contentBottom - visualBottom;
  assert.ok(ys[0] >= SAFE_TOP - 0.5, 'top must not exceed safe top: ' + ys[0]);
  assert.ok(visualBottom <= contentBottom + 0.5, 'bottom must not exceed content bottom: ' + visualBottom + ' > ' + contentBottom);
  assert.ok(Math.abs(topPad - bottomPad) <= tol,
    'top/bottom padding must be balanced: top=' + topPad + ' bottom=' + bottomPad);
  return { topPad: topPad, bottomPad: bottomPad, ys: ys };
}

// 1) 1 / 2 / 3 / 4 个元素都在安全区内均衡分布
[1, 2, 3, 4].forEach(function (n) {
  const layers = [];
  for (let i = 0; i < n; i++) layers.push(text(60 + i * 60, 40));
  layers.push(pageNum(562));
  const page = { layers: layers };
  const r = resolve([page]);
  assert.equal(r.ok, true, n + ' elements should resolve ok');
  const m = assertBalanced(page, 3);
  assert.equal(m.ys.length, n);
  assert.equal(Number(page.layers[page.layers.length - 1].y), 562, 'page number must stay anchored');
  for (let i = 1; i < m.ys.length; i++) {
    const gap = m.ys[i] - (m.ys[i - 1] + 40);
    assert.ok(gap >= GAP - 0.5, 'gap must be >= ' + GAP + ', got ' + gap);
    assert.ok(gap <= 96 + 0.5, 'gap must respect maxGap, got ' + gap);
  }
});

// 2) 单个元素垂直居中
{
  const page = { layers: [text(60, 60), pageNum(562)] };
  resolve([page]);
  const m = assertBalanced(page, 1.5);
  assert.ok(Math.abs(m.topPad - m.bottomPad) <= 1.5, 'single element must be vertically centered');
}

// 3) 页码锚定层不参与分布、y 不变
{
  const page = { layers: [text(70, 80), text(180, 90), pageNum(562)] };
  resolve([page]);
  assert.equal(Number(page.layers[2].y), 562, 'page number y must not move');
  assertBalanced(page, 1.5);
}

// 4) 装不下时退化为原防溢出/压缩，不产生越界、不强行分布
{
  // 4 个112px内容层 + 页码：4*112 + 3*20 = 508，压缩间距至16px后正好装入496px
  const page = { layers: [
    text(46, 112), text(166, 112), text(286, 112), text(406, 112), pageNum(562)
  ] };
  const r = resolve([page]);
  assert.equal(r.ok, true, 'tight case should compress within safe area');
  assert.ok(!r.distributed, 'no positive remainder -> distribution must not trigger');
  const content = contentLayers(page);
  content.forEach(function (l) {
    assert.ok(Number(l.y) + Number(l.height) <= 542 + 1, 'no content may exceed content bottom');
  });
  // 极端物理装不下：不强行分布，且尽量不越安全底
  const extreme = { layers: [text(40, 200), text(260, 200), text(480, 200), pageNum(562)] };
  const re = resolve([extreme]);
  assert.ok(!re.distributed, 'physically impossible layout must not distribute');
}

// 5) 确定性：同一输入两次结果一致
{
  const mk = function () {
    return { layers: [text(65, 80), text(175, 115), text(330, 23), pageNum(562)] };
  };
  const a = mk(), b = mk();
  resolve([a]); resolve([b]);
  assert.equal(JSON.stringify(a), JSON.stringify(b), 'distribution must be deterministic');
}

// 6) 默认 distribute:false 保持旧行为（不改变 y）
{
  const page = { layers: [text(65, 80), text(175, 115), pageNum(562)] };
  LayoutSpacing.resolveSpec({ pages: [page] }, { measure: function (l) { return Number(l.height) || 0; } });
  assert.equal(Number(page.layers[0].y), 65, 'non-distribute mode must not move y');
  assert.equal(Number(page.layers[1].y), 175, 'non-distribute mode must not move y');
}

// 7) 用户提供的三份真实 spec 回归：所有页不越界、上下留白均衡、页码不动
// 保留真实的 y / height / 水平结构与页码；装饰属性（rotation/bgPadding）置默认，
// 使测试口径与 measure(height) 一致，纯粹验证垂直分布命题。
const realSpecs = [
  { name: 'A', pages: [
    { layers: [text(110, 180, { content: '封面主标题' }), text(340, 23, { content: '教育自白', x: 105, width: 150 }), text(562, 19, { content: '01 / 04', heightMode: 'fixed' })] },
    { layers: [text(65, 80, { content: '标题' }), text(175, 115, { content: '三问', x: 38, width: 284 }), text(330, 23, { content: '环境是第三位老师', x: 90, width: 180 }), text(562, 19, { content: '02 / 04', heightMode: 'fixed' })] },
    { layers: [text(80, 95, { content: '潜移默化' }), text(200, 115, { content: '正文', x: 38, width: 284 }), text(562, 19, { content: '03 / 04', heightMode: 'fixed' })] },
    { layers: [text(80, 95, { content: '人格结论' }), text(225, 28, { content: '我觉得这就是教育', width: 150 }), text(562, 19, { content: '04 / 04', heightMode: 'fixed' })] }
  ] },
  { name: 'B', pages: [
    { layers: [text(120, 170, { content: '封面主标题' }), text(325, 23, { content: '一位园长的教育自白', x: 95, width: 170 }), text(562, 19, { content: '01 / 03', heightMode: 'fixed' })] },
    { layers: [text(70, 60, { content: '标题' }), text(155, 78, { content: '正文', x: 38, width: 284 }), text(562, 19, { content: '02 / 03', heightMode: 'fixed' })] },
    { layers: [text(70, 100, { content: '标题' }), text(200, 80, { content: '正文', x: 38, width: 284 }), text(310, 24, { content: '我觉得这就是教育', width: 160 }), text(562, 19, { content: '03 / 03', heightMode: 'fixed' })] }
  ] },
  { name: 'C', pages: [
    { layers: [text(130, 170, { content: '封面主标题' }), text(325, 23, { content: '660天·隐形课程', x: 110, width: 140 }), text(562, 19, { content: '01 / 04', heightMode: 'fixed' })] },
    { layers: [text(65, 80, { content: '标题' }), text(175, 115, { content: '三问', x: 38, width: 284 }), text(330, 23, { content: '环境是第三位老师', x: 90, width: 180 }), text(562, 19, { content: '02 / 04', heightMode: 'fixed' })] },
    { layers: [text(85, 95, { content: '潜移默化' }), text(205, 115, { content: '正文', x: 38, width: 284 }), text(562, 19, { content: '03 / 04', heightMode: 'fixed' })] },
    { layers: [text(80, 95, { content: '人格结论' }), text(225, 28, { content: '我觉得这就是教育', width: 150 }), text(562, 19, { content: '04 / 04', heightMode: 'fixed' })] }
  ] }
];
realSpecs.forEach(function (s) {
  const r = resolve(s.pages);
  assert.equal(r.ok, true, 'real spec ' + s.name + ' must resolve ok');
  s.pages.forEach(function (page, pi) {
    assertBalanced(page, 3);
    const footer = page.layers.find(isPageNumber);
    if (footer) assert.equal(Number(footer.y), 562, s.name + ' P' + (pi + 1) + ' page number must stay anchored');
  });
});


// 8) 单页没有页码时释放页脚空间；多页页码仍作为固定锚点
{
  const single = { layers: [text(60, 60)] };
  resolve([single]);
  assert.ok(Math.abs(Number(single.layers[0].y) - 282) <= 1,
    'single page content should center in 46..578, without a reserved footer');

  const multi = { layers: [text(60, 60), pageNum(562)] };
  resolve([multi]);
  assert.ok(Math.abs(Number(multi.layers[0].y) - 264) <= 1,
    'multi-page content should center in 46..542, above the page number');
  assert.equal(Number(multi.layers[1].y), 562, 'multi-page footer must remain anchored');
}


 // 9) 强制单列：原本左右分离的文字框归到同一中心轴，页码锚点不移动
 {
   const left = text(60, 60, { x: 28, width: 120 });
   const right = text(200, 60, { x: 212, width: 120 });
   const footer = pageNum(562);
   const result = LayoutSpacing.resolveLayers([left, right, footer], {
     forceSingleColumn: true, safeLeft: 28, safeRight: 332,
     safeTop: 46, safeBottom: 542, distribute: true,
     isAnchorLayer: isPageNumber,
     measure: function (layer) { return Number(layer.height) || 0; }
   });
   assert.equal(result.ok, true, 'single-column normalization should resolve two side-by-side text layers');
   assert.equal(left.x, 120, 'left text box should center on the shared column');
   assert.equal(right.x, 120, 'right text box should center on the shared column');
   assert.ok(left.y + left.height + GAP <= right.y + 1 ||
     right.y + right.height + GAP <= left.y + 1,
     'content layers should become vertically stacked');
   assert.equal(footer.y, 562, 'footer anchor must not move');
 }

console.log('LayoutSpacing vertical distribution tests passed (1/2/3/4 elements, anchor, overflow, determinism, real A/B/C specs)');
