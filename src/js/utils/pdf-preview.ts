import { showAlert } from '../ui.js';
import { downloadFile, formatBytes } from './helpers.js';
import * as pdfjsLib from 'pdfjs-dist';

let previewedPdf: { blob: Blob; fileName: string } | null = null;
let previewDoc: pdfjsLib.PDFDocumentProxy | null = null;
let pageObserver: IntersectionObserver | null = null;
const nearbyPages = new Set<HTMLElement>();

export function clearPreview() {
    pageObserver?.disconnect();
    nearbyPages.clear();
    previewDoc?.destroy();
    pageObserver = null;
    previewDoc = null;
    previewedPdf = null;
    document.getElementById('pdf-preview-pages')?.replaceChildren();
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
async function showPages(container: HTMLElement, pdfBytes: Uint8Array) {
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
        // In a damaged PDF, a page that cannot be read should not hide the others.
        const page = await previewDoc.getPage(i).catch(() => null);
        const { width, height } = page?.getViewport({ scale: 1 }) ?? { width: 210, height: 297 };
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

/**
 * Shows a new PDF in the preview panel of the tool, and offers it for download.
 * The panel has to be visible, because the pages are measured to render them.
 */
export async function showPreview(pdfBytes: Uint8Array<ArrayBuffer>, fileName: string, describe = (summary: string) => summary) {
    // The blob is a copy. It has to be made first, because pdf.js takes over the bytes.
    const blob = new Blob([pdfBytes], { type: 'application/pdf' });
    const container = document.getElementById('pdf-preview-pages');
    await showPages(container, pdfBytes);

    const pageCount = previewDoc.numPages;
    document.getElementById('pdf-preview-text').textContent =
        describe(`${pageCount} ${pageCount === 1 ? 'page' : 'pages'}, ${formatBytes(blob.size)}`);
    container.scrollTop = 0;
    previewedPdf = { blob, fileName };
}

export function downloadPreviewedPdf() {
    if (!previewedPdf) {
        showAlert('No Document', 'Please upload a document first.');
        return;
    }
    downloadFile(previewedPdf.blob, previewedPdf.fileName);
}
