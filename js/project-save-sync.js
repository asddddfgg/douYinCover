// Keep the active contenteditable text layer in sync before any project snapshot.
(function (root) {
    'use strict';

    function syncActiveTextEditor(appState, doc) {
        if (!appState || !appState.editingLayerId || !doc ||
            typeof doc.querySelectorAll !== 'function') return false;

        const layerId = appState.editingLayerId;
        const editors = Array.from(doc.querySelectorAll('.canvas-layer .text-content-editable'));
        const editor = editors.find((candidate) => {
            if (!candidate || typeof candidate.closest !== 'function') return false;
            const layerElement = candidate.closest('.canvas-layer');
            if (!layerElement || !layerElement.dataset || layerElement.dataset.id !== layerId) return false;
            return candidate.isContentEditable === true ||
                (typeof candidate.getAttribute === 'function' &&
                    candidate.getAttribute('contenteditable') === 'true');
        });
        if (!editor) return false;

        let layer = null;
        if (typeof appState.findLayerById === 'function') {
            layer = appState.findLayerById(layerId);
        }
        if (!layer && Array.isArray(appState.pages)) {
            for (const page of appState.pages) {
                layer = (page.layers || []).find(item => item && item.id === layerId) || null;
                if (layer) break;
            }
        }
        if (!layer) return false;

        const liveContent = editor.innerHTML;
        if (layer.content === liveContent) return false;
        layer.content = liveContent;
        return true;
    }

    root.ProjectSaveSync = Object.freeze({ syncActiveTextEditor });
})(window);
