'use strict';
const assert = require('node:assert/strict');
const LayoutSpacing = require('../js/layout-spacing.js');

const SAFE_TOP = 30;
const GAP = 20;

function isPageNumber(layer) {
  return layer._isPageNumber === true ||
    (Number(layer.y) >= 500 && /^\d{1,2}\s*\/\s*\d{1,2}$/.test(String(layer.content || '')));
}

function text(y, height, extra) {
  return Object.assign({ type: 'text', content: '文字', x: 28, y: y, width: 304, height: height, rotation: 0 }, extra || {});
}
function pageNum(y) {
  return text(y, 19, { content: '01 / 04', heightMode: 'fixed' });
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
  const contentBottom = footer ? Number(footer.y) - GAP : 546;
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
  layers.push(pageNum(527));
  const page = { layers: layers };
  const r = resolve([page]);
  assert.equal(r.ok, true, n + ' elements should resolve ok');
  const m = assertBalanced(page, 3);
  assert.equal(m.ys.length, n);
  assert.equal(Number(page.layers[page.layers.length - 1].y), 527, 'page number must stay anchored');
  for (let i = 1; i < m.ys.length; i++) {
    const gap = m.ys[i] - (m.ys[i - 1] + 40);
    assert.ok(gap >= GAP - 0.5, 'gap must be >= ' + GAP + ', got ' + gap);
    assert.ok(gap <= 96 + 0.5, 'gap must respect maxGap, got ' + gap);
  }
});

// 2) 单个元素垂直居中
{
  const page = { layers: [text(60, 60), pageNum(527)] };
  resolve([page]);
  const m = assertBalanced(page, 1.5);
  assert.ok(Math.abs(m.topPad - m.bottomPad) <= 1.5, 'single element must be vertically centered');
}

// 3) 页码锚定层不参与分布、y 不变
{
  const page = { layers: [text(70, 80), text(180, 90), pageNum(527)] };
  resolve([page]);
  assert.equal(Number(page.layers[2].y), 527, 'page number y must not move');
  assertBalanced(page, 1.5);
}

// 4) 装不下时退化为原防溢出/压缩，不产生越界、不强行分布
{
  // 4 个 100px 内容层 + 页码：4*100 + 3*20 = 460，接近 477 但边距紧，压缩后可装下
  const page = { layers: [
    text(40, 100), text(160, 100), text(280, 100), text(400, 100), pageNum(527)
  ] };
  const r = resolve([page]);
  assert.equal(r.ok, true, 'tight case should compress within safe area');
  assert.ok(!r.distributed, 'no positive remainder -> distribution must not trigger');
  const content = contentLayers(page);
  content.forEach(function (l) {
    assert.ok(Number(l.y) + Number(l.height) <= 507 + 1, 'no content may exceed content bottom');
  });
  // 极端物理装不下：不强行分布，且尽量不越安全底
  const extreme = { layers: [text(40, 200), text(260, 200), text(480, 200), pageNum(527)] };
  const re = resolve([extreme]);
  assert.ok(!re.distributed, 'physically impossible layout must not distribute');
}

// 5) 确定性：同一输入两次结果一致
{
  const mk = function () {
    return { layers: [text(65, 80), text(175, 115), text(330, 23), pageNum(527)] };
  };
  const a = mk(), b = mk();
  resolve([a]); resolve([b]);
  assert.equal(JSON.stringify(a), JSON.stringify(b), 'distribution must be deterministic');
}

// 6a) 封面保留人工/AI 构图，普通内容页采用紧凑分组分布
{
  const cover = { layers: [text(92, 52), text(210, 30), pageNum(527)] };
  const body = { layers: [text(60, 40), text(160, 40), text(300, 40), pageNum(527)] };
  const result = LayoutSpacing.resolveSpec({ pages: [cover, body] }, {
    gap: 20,
    safeTop: 30,
    safeBottom: 546,
    measure: function (l) { return Number(l.height) || 0; },
    isAnchorLayer: isPageNumber,
    pageOptions: function (_page, index) {
      return index === 0
        ? { distribute: false, gap: 20, minGap: 8 }
        : { distribute: true, gap: 20, minGap: 6, outerShare: 0.72, maxGap: 26, topBias: 0.38 };
    }
  });
  assert.equal(Number(cover.layers[0].y), 92, 'cover composition must not be evenly redistributed');
  assert.equal(Number(cover.layers[1].y), 210, 'cover supporting line must retain its designed position');
  assert.equal(result.pages[0].distributed, false, 'cover must not use body distribution');
  assert.equal(result.pages[1].distributed, true, 'body page must use compact distribution');
  const bodyYs = body.layers.filter(function (l) { return !isPageNumber(l); }).map(function (l) { return Number(l.y); }).sort(function (a,b) { return a-b; });
  for (let i = 1; i < bodyYs.length; i++) {
    const gap = bodyYs[i] - (bodyYs[i - 1] + 40);
    assert.ok(gap >= 20 - 0.5, 'body gap must retain readability minimum');
    assert.ok(gap <= 26 + 0.5, 'body gap must stay compact');
  }
  assert.equal(Number(body.layers[3].y), 527, 'body page number remains anchored');
}

// 6b) 普通页采用上部聚焦：不把稀疏信息组平均摊满整页
{
  const page = { layers: [text(60, 40), text(160, 40), text(260, 40), pageNum(527)] };
  const result = LayoutSpacing.resolveSpec({ pages: [page] }, {
    gap: 20,
    minGap: 6,
    safeTop: 30,
    safeBottom: 546,
    measure: function (layer) { return Number(layer.height) || 0; },
    isAnchorLayer: isPageNumber,
    pageOptions: function () {
      return { distribute: true, gap: 20, minGap: 6, outerShare: 0.72, maxGap: 26, topBias: 0.22 };
    }
  });
  assert.equal(result.ok, true, 'compact content page should resolve');
  const content = contentLayers(page);
  const firstTop = Math.min.apply(null, content.map(function (l) { return Number(l.y); }));
  assert.ok(firstTop >= SAFE_TOP, 'content must remain inside the top safe area');
  assert.ok(firstTop <= 116, 'sparse content should stay visually anchored near the upper reading area');
  for (let i = 1; i < content.length; i++) {
    const previousBottom = Number(content[i - 1].y) + Number(content[i - 1].height);
    assert.ok(Number(content[i].y) - previousBottom <= 26.5, 'content groups must remain compact');
  }
  assert.equal(Number(page.layers[3].y), 527, 'page number remains anchored');
}

// 5b) 竖版单列硬约束：横向错位不能形成并排双列，必须转为纵向阅读顺序
{
  const page = { layers: [
    text(100, 54, { content: '主标题', x: 24, width: 150 }),
    text(160, 42, { content: '错位说明', x: 190, width: 145 }),
    text(230, 36, { content: '第三信息组', x: 70, width: 220 }),
    pageNum(527)
  ] };
  const r = LayoutSpacing.resolveSpec({ pages: [page] }, {
    distribute: false,
    gap: 20,
    safeTop: 30,
    safeBottom: 546,
    measure: function (l) { return Number(l.height) || 0; }
  });
  assert.equal(r.ok, true, 'offset text blocks must resolve into one vertical flow');
  const first = page.layers[0], second = page.layers[1], third = page.layers[2];
  assert.ok(Number(second.y) >= Number(first.y) + Number(first.height) + 20 - 0.5,
    'horizontally offset text blocks must stack vertically, never sit side by side');
  assert.ok(Number(third.y) >= Number(second.y) + Number(second.height) + 20 - 0.5,
    'alternating horizontal offsets must preserve one continuous vertical reading order');
}


 // 5c) 相同 groupId 的标题/标签/说明作为整体移动，组内相对位置必须保持
{
  const title = text(100, 48, { content: '标题', groupId: 'hero' });
  const tag = text(112, 20, { content: '主题标签', x: 190, width: 110, groupId: 'hero' });
  const body = text(138, 42, { content: '说明', groupId: 'body' });
  const container = { type: 'shape', y: 98, x: 176, width: 130, height: 60, groupId: 'hero' };
  const containerOffset = Number(container.y) - Number(title.y);
  const page = { layers: [title, tag, body, container] };
  const titleOffset = Number(tag.y) - Number(title.y);
  const result = LayoutSpacing.resolveSpec({ pages: [page] }, {
    distribute: false,
    gap: 20,
    minGap: 6,
    safeTop: 30,
    safeBottom: 546,
    measure: function (layer) { return Number(layer.height) || 0; }
  });
  assert.equal(result.ok, true, 'grouped AI layers should resolve');
  assert.equal(Number(tag.y) - Number(title.y), titleOffset,
    'layers in the same visual group must retain their relative y offset');
  assert.equal(Number(container.y) - Number(title.y), containerOffset,
    'same-group non-text containers must move with the text composition');
  assert.ok(Number(body.y) >= Math.max(
    Number(title.y) + Number(title.height),
    Number(tag.y) + Number(tag.height),
    Number(container.y) + Number(container.height)
  ) + 20 - 0.5, 'the next semantic group must follow the complete visual group');
}


// 5e) 视觉容器顶部早于组内文字时，完整视觉组仍按容器边界参与纵向排序
{
  const heroTitle = text(200, 40, { content: '主标题', groupId: 'hero' });
  const heroPanel = { type: 'shape', y: 100, height: 140, x: 20, width: 320, groupId: 'hero' };
  const body = text(140, 40, { content: '正文说明', groupId: 'body' });
  const page = { layers: [heroTitle, body, heroPanel] };
  const result = LayoutSpacing.resolveSpec({ pages: [page] }, {
    distribute: false,
    gap: 20,
    minGap: 6,
    safeTop: 30,
    safeBottom: 546,
    measure: function (layer) { return Number(layer.height) || 0; }
  });
  assert.equal(result.ok, true, 'container-led visual group should resolve');
  assert.ok(Number(body.y) >= Number(heroPanel.y) + Number(heroPanel.height) + 20 - 0.5,
    'the next group must follow the full container boundary, even when the container starts above its text');
  assert.equal(Number(heroTitle.y), 200, 'cover hero text should retain its designed position when already safe');
  assert.equal(Number(heroPanel.y), 100, 'the visual container must remain attached to its hero group');
}

 // 5d) 单个封面文字组越过安全区时只校正边界，不做居中重排
{
  const coverTitle = text(590, 600, { groupId: 'cover-hero' });
  const page = { layers: [coverTitle] };
  const result = LayoutSpacing.resolveSpec({ pages: [page] }, {
    distribute: false,
    safeTop: 30,
    safeBottom: 546,
    measure: function (layer) { return Number(layer.height) || 0; }
  });
  assert.equal(result.ok, false, 'a visual group taller than the available safe area must be rejected');
  assert.ok(Number(coverTitle.y) >= 30, 'single cover layer must not remain above the safe top');
}

// 6) 默认 distribute:false 保持旧行为（不改变 y）
{
  const page = { layers: [text(65, 80), text(175, 115), pageNum(527)] };
  LayoutSpacing.resolveSpec({ pages: [page] }, { measure: function (l) { return Number(l.height) || 0; } });
  assert.equal(Number(page.layers[0].y), 65, 'non-distribute mode must not move y');
  assert.equal(Number(page.layers[1].y), 175, 'non-distribute mode must not move y');
}

// 7) 用户提供的三份真实 spec 回归：所有页不越界、上下留白均衡、页码不动
// 保留真实的 y / height / 水平结构与页码；装饰属性（rotation/bgPadding）置默认，
// 使测试口径与 measure(height) 一致，纯粹验证垂直分布命题。
const realSpecs = [
  { name: 'A', pages: [
    { layers: [text(110, 180, { content: '封面主标题' }), text(340, 23, { content: '教育自白', x: 105, width: 150 }), text(527, 19, { content: '01 / 04', heightMode: 'fixed' })] },
    { layers: [text(65, 80, { content: '标题' }), text(175, 115, { content: '三问', x: 38, width: 284 }), text(330, 23, { content: '环境是第三位老师', x: 90, width: 180 }), text(527, 19, { content: '02 / 04', heightMode: 'fixed' })] },
    { layers: [text(80, 95, { content: '潜移默化' }), text(200, 115, { content: '正文', x: 38, width: 284 }), text(527, 19, { content: '03 / 04', heightMode: 'fixed' })] },
    { layers: [text(80, 95, { content: '人格结论' }), text(225, 28, { content: '我觉得这就是教育', width: 150 }), text(527, 19, { content: '04 / 04', heightMode: 'fixed' })] }
  ] },
  { name: 'B', pages: [
    { layers: [text(120, 170, { content: '封面主标题' }), text(325, 23, { content: '一位园长的教育自白', x: 95, width: 170 }), text(527, 19, { content: '01 / 03', heightMode: 'fixed' })] },
    { layers: [text(70, 60, { content: '标题' }), text(155, 78, { content: '正文', x: 38, width: 284 }), text(527, 19, { content: '02 / 03', heightMode: 'fixed' })] },
    { layers: [text(70, 100, { content: '标题' }), text(200, 80, { content: '正文', x: 38, width: 284 }), text(310, 24, { content: '我觉得这就是教育', width: 160 }), text(527, 19, { content: '03 / 03', heightMode: 'fixed' })] }
  ] },
  { name: 'C', pages: [
    { layers: [text(130, 170, { content: '封面主标题' }), text(325, 23, { content: '660天·隐形课程', x: 110, width: 140 }), text(527, 19, { content: '01 / 04', heightMode: 'fixed' })] },
    { layers: [text(65, 80, { content: '标题' }), text(175, 115, { content: '三问', x: 38, width: 284 }), text(330, 23, { content: '环境是第三位老师', x: 90, width: 180 }), text(527, 19, { content: '02 / 04', heightMode: 'fixed' })] },
    { layers: [text(85, 95, { content: '潜移默化' }), text(205, 115, { content: '正文', x: 38, width: 284 }), text(527, 19, { content: '03 / 04', heightMode: 'fixed' })] },
    { layers: [text(80, 95, { content: '人格结论' }), text(225, 28, { content: '我觉得这就是教育', width: 150 }), text(527, 19, { content: '04 / 04', heightMode: 'fixed' })] }
  ] }
];
realSpecs.forEach(function (s) {
  const r = resolve(s.pages);
  assert.equal(r.ok, true, 'real spec ' + s.name + ' must resolve ok');
  s.pages.forEach(function (page, pi) {
    assertBalanced(page, 3);
    const footer = page.layers.find(isPageNumber);
    if (footer) assert.equal(Number(footer.y), 527, s.name + ' P' + (pi + 1) + ' page number must stay anchored');
  });
});

// 10) 同组旋转形状容器按真实旋转包围盒参与边界和组间距计算
{
  const hero = text(100, 30, { content: '视觉组标题', groupId: 'rotated-panel' });
  const panel = {
    type: 'shape', x: 60, y: 90, width: 240, height: 60,
    rotation: 30, groupId: 'rotated-panel'
  };
  const following = text(150, 40, { content: '下一信息组', groupId: 'following' });
  const page = { layers: [hero, following, panel] };
  const visualHeight = Number(panel.width) * Math.sin(Math.PI / 6)
    + Number(panel.height) * Math.cos(Math.PI / 6);
  const visualBottom = Number(panel.y) + Number(panel.height) / 2 + visualHeight / 2;
  const result = LayoutSpacing.resolveSpec({ pages: [page] }, {
    distribute: false,
    gap: 20,
    minGap: 6,
    safeTop: 30,
    safeBottom: 546,
    measure: function (layer) { return Number(layer.height) || 0; }
  });
  assert.equal(result.ok, true, 'rotated visual group should resolve');
  assert.ok(Number(following.y) >= visualBottom + 20 - 0.5,
    'the next group must clear the rotated container visual bottom plus the required gap');
  assert.equal(Number(panel.rotation), 30, 'layout must preserve the container rotation');
  assert.equal(Number(panel.y) - Number(hero.y), -10,
    'the rotated container must preserve its original offset from the group title');
}

console.log('LayoutSpacing vertical distribution tests passed (1/2/3/4 elements, anchor, overflow, determinism, real A/B/C specs)');

// 8) 普通页组间距按相邻视觉组高度形成轻微节奏变化，而非机械等距
{
  const page = { layers: [
    text(55, 80, { content: '短信息组 A', groupId: 'group-a' }),
    text(155, 80, { content: '短信息组 B', groupId: 'group-b' }),
    text(255, 120, { content: '较长信息组 C', groupId: 'group-c' }),
    text(395, 80, { content: '短信息组 D', groupId: 'group-d' }),
    pageNum(527)
  ] };
  const result = resolve([page], {
    outerShare: 0.72,
    maxGap: 26,
    topBias: 0.22
  });
  assert.equal(result.ok, true, 'variable rhythm must still fit inside the safe area');
  const groups = contentLayers(page);
  const gaps = [];
  for (let i = 1; i < groups.length; i++) {
    gaps.push(Number(groups[i].y) - (Number(groups[i - 1].y) + Number(groups[i - 1].height)));
  }
  assert.ok(gaps[1] > gaps[0] + 0.1,
    'the boundary next to the taller information group should receive more breathing room');
  gaps.forEach(function (gap) {
    assert.ok(gap >= GAP - 0.5, 'variable group gap must not fall below the readable minimum');
    assert.ok(gap <= 26 + 0.5, 'variable group gap must respect the compact maximum');
  });
  assert.equal(Number(page.layers[4].y), 527, 'page number remains anchored');
}

// 9) 组间距权重使用完整视觉组高度：较高的容器组合获得更多呼吸空间
{
  const heroText = text(75, 80, { groupId: 'hero-panel' });
  const heroShape = { type: 'shape', x: 20, y: 65, width: 320, height: 120, groupId: 'hero-panel' };
  const detail = text(220, 80, { groupId: 'detail' });
  const note = text(330, 80, { groupId: 'note' });
  const page = { layers: [heroText, heroShape, detail, note, pageNum(527)] };
  const result = resolve([page], { outerShare: 0.72, maxGap: 26, topBias: 0.22 });
  assert.equal(result.ok, true, 'container-led groups must remain inside the safe area');

  const heroBottom = Math.max(
    Number(heroText.y) + Number(heroText.height),
    Number(heroShape.y) + Number(heroShape.height)
  );
  const gapAfterHero = Number(detail.y) - heroBottom;
  const gapAfterDetail = Number(note.y) - (Number(detail.y) + Number(detail.height));
  assert.ok(gapAfterHero > gapAfterDetail + 0.1,
    'a taller container-led visual group should receive more space after it');
  assert.equal(Number(heroShape.y) - Number(heroText.y), -10,
    'the container must preserve its offset while the whole group is repositioned');
  [gapAfterHero, gapAfterDetail].forEach(function (gap) {
    assert.ok(gap >= GAP - 0.5, 'visual group spacing must preserve the 20px minimum');
    assert.ok(gap <= 26 + 0.5, 'visual group spacing must respect the 26px maximum');
  });
  assert.equal(Number(page.layers[4].y), 527, 'page number remains anchored');
}
