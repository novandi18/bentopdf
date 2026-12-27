import pdfiumUrl from '@embedpdf/snippet/dist/pdfium.wasm?url';
import { showAlert } from '../ui.js';
import { fetchFile } from '../utils/helpers.js';
import { isOutdated } from '../pwa.js';
import { fontFallback } from '../config/editor-fonts.js';

// Both are loaded by styles.css. Without these settings the editor asks Google for its fonts.
const FONTS = {
    ui: { family: "'DM Sans', system-ui, sans-serif", stylesheetUrl: null },
    signature: {
        fonts: ['Dancing Script', 'Great Vibes', 'Kalam'].map(name => ({ name, family: `'${name}', cursive` })),
        stylesheetUrl: null,
    },
};

/** The stamps that the editor offers. Part of this site: by default, the editor gets them from a CDN. */
const STAMPS = [{
    url: `${new URL(import.meta.env.BASE_URL, location.href).href}pdf-stamps/${import.meta.env.EDITOR_STAMPS_VERSION}/{locale}/manifest.json`,
    fallbackLocale: 'en',
}];

/** Sharp enough to recognize the text in an area that is captured. The editor's own default is for screens. */
const CAPTURE_SCALE = 3;

/** A button of this app in the toolbar of the editor. */
export interface ToolbarButton {
    /** Short, and of small letters and hyphens: "edit-text". */
    id: string;
    /** What the button does, in two or three words. Shown when the pointer rests on it. */
    label: string;
    /** Its picture: the lines of an SVG of 24 by 24, as the "d" of one path. */
    icon: string;
    onClick(): void;
}

/** The toolbar at the top of the editor, and the group at its right end that holds the search button. */
const TOOLBAR = 'main-toolbar';
const BUTTON_GROUP = 'right-group';
const OWN = 'bentopdf';

/** The editor as it is open, for the code that works on its PDF. */
export interface EditorSession {
    file: File;
    /** Aborted when the editor is closed, or shows another file. */
    signal: AbortSignal;
    /** The PDF as it is in the editor now, with the changes that were made there. */
    getBytes(): Promise<Uint8Array>;
    /**
     * Shows this PDF in place of the one that is open: at the same page, or at this one
     * (counted from 0). With the password of a protected PDF, the editor does not ask for it.
     */
    replaceDocument(bytes: Uint8Array, page?: number, password?: string): Promise<void>;
    /** The page that is shown, counted from 0. */
    currentPage(): Promise<number>;
    showPage(page: number): Promise<void>;
    /** The program of the engine that shows the pages (PDFium). Other code can run it a second time, without downloading it again. */
    engine: ArrayBuffer;
    /** Lets the user draw a box on a page. Resolves with a picture of what is in it. */
    captureArea(signal: AbortSignal): Promise<Blob>;
    /**
     * Puts buttons into the toolbar of the editor, before its search button. Rejects when
     * the toolbar is not built as this code knows it: the editor works without them.
     */
    addButtons(buttons: ToolbarButton[]): Promise<void>;
    /** Calls the listener with the page that is shown (counted from 0), whenever it is another one. Returns the function that ends this. */
    onPage(listener: (page: number) => void): () => void;
}

/** The picture in the box in which the editor shows an area that was captured. */
const CAPTURED_PICTURE = 'img[alt="Captured PDF area"]';
const HIDDEN_BOX = 'data-bentopdf-hidden';
/** How long the editor may take to show that box, and to close it, in milliseconds. */
const CAPTURE_BOX_TIME = 3000;

/**
 * The editor shows every captured area in a box of its own, to download it as a
 * picture. When the area is captured to read its text, that box is in the way. It
 * cannot be turned off, so it is kept out of sight, and closed in the way the Escape
 * key closes it.
 *
 * Returns the function to call once the area is captured, or will not be.
 */
function hideCaptureBox(root: ShadowRoot | null) {
    if (!root) return () => {};
    const style = document.createElement('style');
    style.textContent = `div.fixed:has(${CAPTURED_PICTURE}), [${HIDDEN_BOX}] { display: none !important; }`;
    root.append(style);

    return (isCaptured: boolean) => {
        if (!isCaptured) return style.remove();
        const start = Date.now();
        let wasShown = false;
        const timer = setInterval(() => {
            const box = root.querySelector(CAPTURED_PICTURE)?.closest('div.fixed');
            wasShown ||= !!box;
            // The box loses its picture at once, and then fades away. It stays marked.
            box?.setAttribute(HIDDEN_BOX, '');
            if (box) document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
            if ((wasShown && !root.querySelector(`[${HIDDEN_BOX}]`)) || Date.now() - start > CAPTURE_BOX_TIME) {
                clearInterval(timer);
                style.remove();
            }
        }, 50);
        return undefined;
    };
}

/** The element of the editor, with what this code uses of it. */
type Viewer = HTMLElement & {
    registry: Promise<any>;
    registerIcon(name: string, icon: { path: string }): void;
};

/** The engine of the editor runs away from the page, where addresses need their host. */
function absolute(fallback: ReturnType<typeof fontFallback>) {
    if (!fallback) return null;
    const fonts = Object.fromEntries(Object.entries(fallback.fonts).map(([charset, variants]) =>
        [charset, variants.map(variant => ({ ...variant, url: new URL(variant.url, location.href).href }))]));
    return { fonts };
}

const toBuffer = (bytes: Uint8Array) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

/**
 * The editor is a closed box with its own toolbar. What other code can do with it goes
 * through the parts ("plugins") that it is built from.
 */
function createSession(file: File, signal: AbortSignal, viewer: Viewer, engine: ArrayBuffer): EditorSession {
    const part = async (id: string) => (await viewer.registry).getPlugin(id).provides();
    const swapDocument = async (bytes: Uint8Array, page?: number, password?: string) => {
        const [documents, scroll] = await Promise.all([part('document-manager'), part('scroll')]);
        const previous: string | null = documents.getActiveDocumentId();
        const pageNumber: number = page === undefined ? scroll.getCurrentPage() : page + 1;
        const { documentId, task } = await documents.openDocumentBuffer({ buffer: toBuffer(bytes), name: file.name, autoActivate: true, password }).toPromise();
        // The page can only be shown once the editor has laid the new pages out.
        const stopWaiting = scroll.onLayoutReady((event: { documentId: string }) => {
            if (event.documentId !== documentId) return;
            stopWaiting();
            scroll.forDocument(documentId).scrollToPage({ pageNumber, behavior: 'instant' });
        });
        signal.addEventListener('abort', stopWaiting);
        await task.toPromise();
        if (previous && previous !== documentId) await documents.closeDocument(previous).toPromise();
    };
    return {
        file,
        signal,
        engine,
        async currentPage() {
            return Math.max(0, (await part('scroll')).getCurrentPage() - 1);
        },
        async showPage(page) {
            (await part('scroll')).scrollToPage({ pageNumber: page + 1, behavior: 'instant' });
        },
        async getBytes() {
            return new Uint8Array(await (await part('export')).saveAsCopy().toPromise());
        },
        async replaceDocument(bytes, page, password) {
            try {
                await swapDocument(bytes, page, password);
            } catch (e) {
                // Opening the editor anew always works. It only forgets the page and the zoom.
                console.warn('The PDF could not be replaced in the open editor.', e);
                await openPdfEditor(new File([bytes as BlobPart], file.name, { type: 'application/pdf' }));
            }
        },
        async addButtons(buttons) {
            const [commands, ui] = await Promise.all([part('commands'), part('ui')]);
            const toolbar = ui.getSchema().toolbars?.[TOOLBAR];
            const group = toolbar?.items.find((item: { id: string }) => item.id === BUTTON_GROUP);
            if (!Array.isArray(group?.items)) throw new Error('The toolbar of the editor has no place for buttons.');
            // The same editor can be asked twice. Its toolbar then has the buttons already.
            const isNew = (button: ToolbarButton) => !group.items.some((item: { id: string }) => item.id === `${OWN}-${button.id}`);
            const added = buttons.filter(isNew).map((button) => {
                viewer.registerIcon(`${OWN}-${button.id}`, { path: button.icon });
                commands.registerCommand({
                    id: `${OWN}:${button.id}`,
                    label: button.label,
                    icon: `${OWN}-${button.id}`,
                    // A button of an editor that was closed does nothing.
                    action: () => signal.aborted || button.onClick(),
                });
                return { type: 'command-button', id: `${OWN}-${button.id}`, commandId: `${OWN}:${button.id}`, variant: 'icon' };
            });
            if (!added.length) return;
            const divider = { type: 'divider', id: `${OWN}-divider`, orientation: 'vertical' };
            const hasDivider = group.items.some((item: { id: string }) => item.id === divider.id);
            const items = toolbar.items.map((item: unknown) => item !== group ? item
                : { ...group, items: [...added, ...(hasDivider ? [] : [divider]), ...group.items] });
            ui.mergeSchema({ toolbars: { [TOOLBAR]: { ...toolbar, items } } });
        },
        onPage(listener) {
            let stop = () => {};
            let isOver = false;
            const end = () => {
                isOver = true;
                stop();
                signal.removeEventListener('abort', end);
            };
            signal.addEventListener('abort', end);
            part('scroll').then((scroll) => {
                if (isOver) return;
                stop = scroll.onPageChange((event: { pageNumber: number }) => listener(Math.max(0, event.pageNumber - 1)));
            }).catch(e => console.warn('The editor does not tell which page is shown.', e));
            return end;
        },
        async captureArea(stop) {
            const capture = await part('capture');
            return new Promise<Blob>((resolve, reject) => {
                const showCaptureBox = hideCaptureBox(viewer.shadowRoot);
                const finish = (isCaptured: boolean) => {
                    stopListening();
                    capture.disableMarqueeCapture();
                    showCaptureBox(isCaptured);
                    stop.removeEventListener('abort', cancel);
                    signal.removeEventListener('abort', cancel);
                };
                const cancel = () => {
                    finish(false);
                    reject(new DOMException('The capture was stopped.', 'AbortError'));
                };
                const stopListening = capture.onCaptureArea(({ blob }: { blob: Blob }) => {
                    finish(true);
                    resolve(blob);
                });
                stop.addEventListener('abort', cancel);
                signal.addEventListener('abort', cancel);
                capture.enableMarqueeCapture();
            });
        },
    };
}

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
        const viewer = EmbedPDF.init({
            type: 'container',
            target: container,
            src: urls[0],
            wasmUrl: urls[1],
            fonts: FONTS,
            // Without fonts in this build, text whose font is missing is drawn by the engine as well as it can.
            fontFallback: absolute(fontFallback()),
            stamp: { manifests: STAMPS },
            theme: { preference: 'dark' },
            capture: { scale: CAPTURE_SCALE },
        });
        // The editor works without it. So it is loaded after the editor, and a failure is not one of the editor.
        import('./pdf-editor-ocr.js')
            .then(({ setupEditorOcr }) => signal.aborted || setupEditorOcr(createSession(file, signal, viewer, engine)))
            .catch(e => console.error('Could not load the text recognition of the editor:', e));
    } catch (e) {
        fail(e);
    }
}
