import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createServer } from 'node:http';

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
    const start = projects.indexOf('function serializeState() {');
    const end = projects.indexOf('function captureThumbnail()', start);
    assert.ok(start >= 0 && end > start, 'serializeState must exist');
    const serialize = projects.slice(start, end);
    assert.match(serialize, /ProjectSaveSync\.syncActiveTextEditor\(state, document\)/);
    assert.ok(serialize.indexOf('ProjectSaveSync.syncActiveTextEditor') <
        serialize.indexOf('JSON.parse(JSON.stringify(state.pages))'),
        'live editor must sync before pages are cloned');
    assert.match(index, /<script src="js\/project-save-sync\.js"><\/script>[\s\S]*?<script src="js\/projects\.js"><\/script>/);
});


test('end-to-end: Ctrl+S saves text while the contenteditable editor still has focus', async () => {
    const { chromium } = await import('playwright');
    const server = createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><div class="canvas-layer" data-id="layer-1"><div class="text-content-editable" contenteditable="true"><p>旧文字</p></div></div></body></html>');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const browser = await chromium.launch({ headless: true });
    try {
        const page = await browser.newPage();
        await page.goto(`http://127.0.0.1:${port}/`);
        await page.addScriptTag({ path: helperPath });
        await page.evaluate(() => {
            window.state = {
                editingLayerId: 'layer-1',
                background: { color: '#000' },
                pages: [{ id: 'page-1', layers: [{ id: 'layer-1', type: 'text', content: '<p>旧文字</p>' }] }],
                currentPageId: 'page-1',
                guides: [],
                snapEnabled: true,
                saveState() {}
            };
        });
        await page.addScriptTag({ path: projectsPath });
        await page.evaluate(() => ProjectManager.init());

        const shortcutPrevented = await page.evaluate(() => {
            const editor = document.querySelector('.text-content-editable');
            editor.focus();
            editor.innerHTML = '<p>Ctrl+S 新文字</p>';
            const event = new KeyboardEvent('keydown', {
                key: 's', ctrlKey: true, bubbles: true, cancelable: true
            });
            document.dispatchEvent(event);
            return event.defaultPrevented;
        });
        assert.equal(shortcutPrevented, true, 'Ctrl+S must suppress the browser Save Page action');

        await page.waitForFunction(() =>
            document.querySelector('#project-toast')?.textContent.includes('项目已保存')
        );
        const persisted = await page.evaluate(async () => {
            const db = await new Promise((resolve, reject) => {
                const request = indexedDB.open('douyin_cover_projects_db', 1);
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
            const id = ProjectManager.getCurrentId();
            const record = await new Promise((resolve, reject) => {
                const request = db.transaction('projects', 'readonly').objectStore('projects').get(id);
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
            return {
                id,
                stillFocused: document.activeElement === document.querySelector('.text-content-editable'),
                content: record && record.data.pages[0].layers[0].content
            };
        });
        assert.ok(persisted.id, 'a project record must be created');
        assert.equal(persisted.stillFocused, true, 'test must save before blur');
        assert.equal(persisted.content, '<p>Ctrl+S 新文字</p>',
            'the IndexedDB project record must contain the live edited text');

        // Reload the page and open the saved project through the real project manager.
        await page.reload();
        await page.addScriptTag({ path: helperPath });
        await page.evaluate(() => {
            window.state = {
                editingLayerId: null,
                background: { color: '#000' },
                pages: [{ id: 'placeholder', layers: [] }],
                currentPageId: 'placeholder',
                guides: [],
                snapEnabled: true,
                selectedLayerId: null,
                selectedLayerIds: [],
                history: {
                    stack: [], pointer: -1,
                    record() { this.stack.push('snapshot'); this.pointer = this.stack.length - 1; }
                }
            };
            window.normalizeBackground = value => value;
            window.renderAll = () => {};
            window.buildNativeExportBundle = async () => ({ missing: [] });
        });
        await page.addScriptTag({ path: projectsPath });
        const reopened = await page.evaluate(async id => {
            const opened = await ProjectManager.openProject(id);
            return {
                opened,
                content: state.pages[0].layers[0].content
            };
        }, persisted.id);
        assert.equal(reopened.opened, true, 'the saved project must reopen successfully');
        assert.equal(reopened.content, '<p>Ctrl+S 新文字</p>',
            'reopening the project must restore the latest edited text');
        await page.close();
    } finally {
        await browser.close();
        await new Promise(resolve => server.close(resolve));
    }
});
