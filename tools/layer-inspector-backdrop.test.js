'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const inspector = fs.readFileSync(__dirname + '/../js/layer-inspector.js', 'utf8');
const panel = fs.readFileSync(__dirname + '/../js/backdrop-panel.js', 'utf8');
const library = fs.readFileSync(__dirname + '/../js/backdrop-library.js', 'utf8');

// The inspector must use the same user-created catalogue and application API as the main panel.
assert.match(inspector, /BackdropLibrary\.getAllBackdropsMaster\(\)/);
assert.match(inspector, /BackdropLibrary\.applyBackdropToLayer\(draft, id\)/);
assert.match(inspector, /BackdropLibrary\.applyBackdropToLayer\(draft, 'none'\)/);
assert.doesNotMatch(inspector, /BACKDROP_PRESETS/);
assert.doesNotMatch(inspector, /type:\s*['"](?:sticky|kraft|paper|grid)['"]/);

// Async application is staged on a clone, then committed only to the originally captured page/layer.
assert.match(inspector, /var draft = Object\.assign\(\{\}, layer\)/);
assert.match(inspector, /backdropLayerIsAttached\(page, layer\)/);
assert.match(inspector, /JSON\.stringify\(layer\.backdrop\)/);
assert.match(inspector, /generation !== backdropRenderGeneration/);
assert.match(inspector, /底衬目录读取失败，未修改图层数据/);
assert.match(inspector, /图层底衬已发生变化，本次操作已取消/);

// Legacy references are informational only; color editing is restricted to an applied custom mask.
assert.match(inspector, /不会自动转换/);
assert.match(inspector, /layer\.backdrop\.type !== 'custom' \|\| layer\.backdrop\.isMask !== true/);
assert.match(inspector, /delete layer\.backdrop/);

// The format help must document only the two supported custom schemas.
assert.doesNotMatch(panel, /"type":\s*"kraft"/);
assert.match(panel, /"type":\s*"custom"/);
assert.match(panel, /"type":\s*"custom-css"/);
assert.match(panel, /"customStyleId":\s*"bcs-12345678"/);
assert.match(library, /async function applyBackdropToLayer\(layer, id\)/);
assert.match(library, /if \(id === 'none'\)/);

console.log('PASS layer-inspector custom backdrop regression checks');
