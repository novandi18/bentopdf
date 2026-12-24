import { showLoader, hideLoader, showAlert } from '../ui.js';
import { downloadFile, formatBytes } from '../utils/helpers.js';
import { ConversionError, convertToPdf, disposeLibreOffice } from '../utils/libreoffice.js';
import type { ConversionFailure } from '../utils/libreoffice.js';
import { state } from '../state.js';
import { isOutdated } from '../pwa.js';
import * as pdfjsLib from 'pdfjs-dist';

const SUPPORTED_EXTENSIONS = ['doc', 'docx', 'odt', 'rtf'];

const FAILURE_ALERTS: Record<Exclude<ConversionFailure, 'unsupported'>, [title: string, message: string]> = {
    download: ['Download Failed', 'The converter could not be downloaded. Please check your connection and try again.'],
    document: ['Could Not Open Document', 'The file may be corrupted, password-protected, or too large for the available memory. Try opening it in Word and saving a new copy without a password.'],
    timeout: ['Conversion Took Too Long', 'The conversion was stopped because it took too long. Try a smaller document, or use a faster device.'],
    engine: ['Converter Stopped', 'The converter stopped working, most likely because it ran out of memory. Close some tabs, or try a device with more memory.'],
};

let convertedPdf: { blob: Blob; fileName: string } | null = null;
let previewDoc: pdfjsLib.PDFDocumentProxy | null = null;
let pageObserver: IntersectionObserver | null = null;
const nearbyPages = new Set<HTMLElement>();

function clearResult() {
    pageObserver?.disconnect();
    nearbyPages.clear();
    previewDoc?.destroy();
    pageObserver = null;
    previewDoc = null;
    convertedPdf = null;
}

function closeTool() {
    clearResult();
    disposeLibreOffice();
}

function showFailure(error: unknown) {
    console.error(error);
    const reason = error instanceof ConversionError ? error.reason : 'document';
    if (reason === 'download' && isOutdated()) {
        showAlert('Reload Needed', 'BentoPDF was updated. Please reload the page, then try again.');
    } else if (reason !== 'unsupported') {
        showAlert(...FAILURE_ALERTS[reason]);
    } else if (!window.isSecureContext) {
        showAlert('Secure Connection Required', 'Browsers only allow this converter on secure pages. Please open this site over HTTPS, or on localhost.');
    } else {
        showAlert('Converter Not Available', 'This converter needs a recent browser, and a server that sends the Cross-Origin-Opener-Policy and Cross-Origin-Embedder-Policy headers.');
    }
}

async function renderPage(holder: HTMLElement, pageNum: number) {
    // Pages that are only scrolled past are skipped. Rendering them all would fill
    // the memory and keep the page the user stops at blank for a long time.
    await new Promise(resolve => setTimeout(resolve, 200));
    if (!nearbyPages.has(holder)) return;

    const page = await previewDoc.getPage(pageNum);
    const scale = (holder.clientWidth * window.devicePixelRatio) / page.getViewport({ scale: 1 }).width;
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    canvas.className = 'block w-full h-full';
    await page.render({ canvasContext: canvas.getContext('2d'), viewport, canvas }).promise;
    if (nearbyPages.has(holder)) holder.replaceChildren(canvas);
}

/** Lists all pages, but only keeps the ones near the visible area rendered. */
async function showPreview(pdfBytes: Uint8Array) {
    const container = document.getElementById('word-preview-pages');
    previewDoc = await pdfjsLib.getDocument({ data: pdfBytes }).promise;

    pageObserver = new IntersectionObserver(entries => {
        entries.forEach(({ target, isIntersecting }) => {
            const holder = target as HTMLElement;
            const pageNum = Number(holder.dataset.pageNumber);
            if (isIntersecting) {
                nearbyPages.add(holder);
                renderPage(holder, pageNum).catch(e => console.warn(`Could not preview page ${pageNum}:`, e));
            } else {
                nearbyPages.delete(holder);
                holder.replaceChildren();
            }
        });
    }, { root: container, rootMargin: '400px' });

    for (let i = 1; i <= previewDoc.numPages; i++) {
        const { width, height } = (await previewDoc.getPage(i)).getViewport({ scale: 1 });
        const holder = document.createElement('div');
        holder.className = 'w-full max-w-2xl mx-auto bg-white rounded shadow-lg overflow-hidden';
        holder.style.aspectRatio = `${width} / ${height}`;
        holder.dataset.pageNumber = i.toString();
        holder.setAttribute('role', 'img');
        holder.setAttribute('aria-label', `Page ${i}`);
        container.appendChild(holder);
        pageObserver.observe(holder);
    }
}

export async function setupWordToPdfTool() {
    const optionsPanel = document.getElementById('word-to-pdf-options');
    const container = document.getElementById('word-preview-pages');

    // This runs again for every uploaded file, so the last result goes first.
    clearResult();
    container.textContent = '';
    optionsPanel.classList.add('hidden');
    document.getElementById('back-to-grid')?.addEventListener('click', closeTool, { once: true });

    const file: File = state.files[0];
    const [, baseName, extension] = file.name.match(/^(.*)\.([^.]+)$/) || [];
    if (!SUPPORTED_EXTENSIONS.includes(extension?.toLowerCase())) {
        showAlert('Unsupported File', 'Please upload a DOC, DOCX, ODT, or RTF file.');
        return;
    }

    // The loader only blocks the mouse. Without this, the keyboard could still
    // close the tool or pick another file in the middle of a conversion.
    const toolInterface = document.getElementById('tool-interface');
    toolInterface.inert = true;
    showLoader('Loading converter...');
    try {
        const pdfBytes = await convertToPdf(file, showLoader);
        // Copied into the blob first, because pdf.js takes over the original bytes.
        const blob = new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' });
        // The panel has to be visible for the pages to be measured and rendered.
        optionsPanel.classList.remove('hidden');
        await showPreview(pdfBytes);

        const pageCount = previewDoc.numPages;
        document.getElementById('word-preview-text').textContent =
            `${pageCount} ${pageCount === 1 ? 'page' : 'pages'}, ${formatBytes(blob.size)}`;
        container.scrollTop = 0;
        convertedPdf = { blob, fileName: `${baseName}.pdf` };
    } catch (e) {
        clearResult();
        optionsPanel.classList.add('hidden');
        showFailure(e);
    } finally {
        hideLoader();
        toolInterface.inert = false;
        document.getElementById('file-input')?.focus({ preventScroll: true });
    }
}

export function downloadConvertedPdf() {
    if (!convertedPdf) {
        showAlert('No Document', 'Please upload a document first.');
        return;
    }
    downloadFile(convertedPdf.blob, convertedPdf.fileName);
}
