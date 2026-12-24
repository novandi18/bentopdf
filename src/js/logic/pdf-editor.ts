import pdfiumUrl from '@embedpdf/snippet/dist/pdfium.wasm?url';
import { showAlert } from '../ui.js';
import { fetchFile } from '../utils/helpers.js';
import { isOutdated } from '../pwa.js';

// Both are loaded by styles.css. Without these settings the editor asks Google for its fonts.
const FONTS = {
    ui: { family: "'DM Sans', system-ui, sans-serif", stylesheetUrl: null },
    signature: {
        fonts: ['Dancing Script', 'Great Vibes', 'Kalam'].map(name => ({ name, family: `'${name}', cursive` })),
        stylesheetUrl: null,
    },
};

let closeEditor = () => {};

/** Shows the PDF in the embedded editor, replacing the one that was open. */
export async function openPdfEditor(file: File) {
    const wrapper = document.getElementById('embed-pdf-wrapper');
    const container = document.getElementById('embed-pdf-container');

    closeEditor();
    const controller = new AbortController();
    const { signal } = controller;
    const urls = [URL.createObjectURL(file)];
    closeEditor = () => controller.abort();
    signal.addEventListener('abort', () => urls.forEach(url => URL.revokeObjectURL(url)));
    document.getElementById('back-to-grid').addEventListener('click', closeEditor, { signal });

    const fail = (error: unknown) => {
        if (signal.aborted) return; // Closed, replaced, or already reported.
        console.error('Could not load the PDF editor:', error);
        closeEditor();
        container.textContent = '';
        wrapper.classList.add('hidden');
        showAlert('Could Not Open the Editor', isOutdated()
            ? 'BentoPDF was updated. Please reload the page, then try again.'
            : 'The editor could not be loaded. Please check your connection and try again.');
    };

    container.textContent = '';
    wrapper.classList.remove('hidden');
    // When a part of its engine is missing, the editor itself only shows an endless
    // spinner. So its largest file is loaded here, and Vite reports missing scripts.
    window.addEventListener('vite:preloadError', e => fail(e.payload), { signal });
    try {
        const [{ default: EmbedPDF }, engine] = await Promise.all([
            import('@embedpdf/snippet'),
            fetchFile(pdfiumUrl).then(response => response.arrayBuffer()),
        ]);
        if (signal.aborted) return;
        urls.push(URL.createObjectURL(new Blob([engine], { type: 'application/wasm' })));
        EmbedPDF.init({
            type: 'container',
            target: container,
            src: urls[0],
            wasmUrl: urls[1],
            fonts: FONTS,
            theme: { preference: 'dark' },
        });
    } catch (e) {
        fail(e);
    }
}
