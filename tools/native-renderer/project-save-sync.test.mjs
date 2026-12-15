import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const helperPath = path.resolve(here, '../../js/project-save-sync.js');
const projectsPath = path.resolve(here, '../../js/projects.js');
const indexPath = path.resolve(here, '../../index.html');
const helperSource = await readFile(helperPath, 'utf8');

function createEditor(layerId, html) {
    const layerElement = { dataset: { id: layerId } };
    return {
        innerHTML: html,
        isContentEditable: true,
        closest(selector) { return selector === '.canvas-layer' ? layerElement : null; }
    };
}

function loadSync() {
    const window = {};
    vm.runInNewContext(helperSource, { window, Object, Array });
    return window.ProjectSaveSync.syncActiveTextEditor;
}

test('active text editor content is copied into the matching project layer before snapshot', () => {
    const sync = loadSync();
    const activeEditor = createEditor('layer-active', '<p>刚刚输入的新文字</p>');
    const otherEditor = createEditor('layer-other', '<p>其他图层</p>');
    const state = {
        editingLayerId: 'layer-active',
        pages: [{ layers: [
            { id: 'layer-active', content: '<p>旧文字</p>' },
            { id: 'layer-other', content: '<p>其他图层</p>' }
        ] }]
    };
    const doc = { querySelectorAll: () => [activeEditor, otherEditor] };

    assert.equal(sync(state, doc), true);
    assert.equal(state.pages[0].layers[0].content, '<p>刚刚输入的新文字</p>');
    assert.equal(state.pages[0].layers[1].content, '<p>其他图层</p>');
});

test('unchanged editor does not report a mutation; missing or non-editable editor is safe', () => {
    const sync = loadSync();
    const editor = createEditor('layer-1', '<p>一致</p>');
    const state = { editingLayerId: 'layer-1', pages: [{ layers: [{ id: 'layer-1', content: '<p>一致</p>' }] }] };
    assert.equal(sync(state, { querySelectorAll: () => [editor] }), false);
    editor.isContentEditable = false;
    assert.equal(sync(state, { querySelectorAll: () => [editor] }), false);
    assert.equal(sync({ editingLayerId: 'missing', pages: [{ layers: [] }] },
        { querySelectorAll: () => [editor] }), false);
});

test('all project snapshots synchronize the live editor before cloning state', async () => {
    const projects = await readFile(projectsPath, 'utf8');
    const index = await readFile(indexPath, 'utf8');
    const serialize = projects.match(/function serializeState\(\)\s*\{([\s\S]*?)\n\s*\}/);
    assert.ok(serialize, 'serializeState must exist');
    assert.match(serialize[1], /ProjectSaveSync\.syncActiveTextEditor\(state, document\)/);
    assert.ok(serialize[1].indexOf('ProjectSaveSync.syncActiveTextEditor') <
        serialize[1].indexOf('JSON.parse(JSON.stringify(state.pages))'),
        'live editor must sync before pages are cloned');
    assert.match(index, /<script src="js\/project-save-sync\.js"><\/script>[\s\S]*?<script src="js\/projects\.js"><\/script>/);
});
