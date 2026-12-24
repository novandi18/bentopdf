import { showLoader, hideLoader, showAlert } from '../ui.js';
import { downloadFile, formatBytes } from '../utils/helpers.js';
import { ConversionError, convertDocument, disposeLibreOffice } from '../utils/libreoffice.js';
import type { ConversionFailure, ProgressCallback } from '../utils/libreoffice.js';
import { csvToXlsx, fitColumns, fitOdsColumns } from '../utils/spreadsheet.js';
import { state } from '../state.js';
import { isOutdated } from '../pwa.js';
import * as pdfjsLib from 'pdfjs-dist';

const TOOLS = {
    'word-to-pdf': {
        app: 'Word',
        extensions: ['doc', 'docx', 'odt', 'rtf'],
        formats: 'DOC, DOCX, ODT, or RTF',
        convert: convertDocument,
    },
    'excel-to-pdf': {
        app: 'Excel',
        extensions: ['xls', 'xlsx', 'xlsm', 'ods', 'csv'],
        formats: 'XLS, XLSX, XLSM, ODS, or CSV',
        convert: convertSpreadsheet,
    },
    'powerpoint-to-pdf': {
        app: 'PowerPoint',
        extensions: ['ppt', 'pptx', 'odp'],
        formats: 'PPT, PPTX, or ODP',
        convert: convertPresentation,
    },
};
export type OfficeToolId = keyof typeof TOOLS;

const FAILURE_ALERTS: Record<Exclude<ConversionFailure, 'unsupported' | 'document'>, [title: string, message: string]> = {
    download: ['Download Failed', 'The converter could not be downloaded. Please check your connection and try again.'],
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

type FileKind = 'zip' | 'old-office' | 'other';

/** LibreOffice turns any file it does not recognize into a PDF full of its raw contents. */
async function readKind(file: File): Promise<FileKind> {
    const start = [...new Uint8Array(await file.slice(0, 4).arrayBuffer())].join();
    if (start === '80,75,3,4') return 'zip'; // DOCX, XLSX, PPTX, and OpenDocument files.
    if (start === '208,207,17,224') return 'old-office'; // Also used for new files with a password.
    return 'other';
}

async function checkKind(file: File) {
    const kind = await readKind(file);
    // Old formats are not checked, because many programs save web pages or plain text as XLS.
    if (kind === 'other' && !/\.(xls|ppt)$/i.test(file.name)) {
        throw new ConversionError('document', 'The contents do not match the file extension.');
    }
    return kind;
}

async function convertPresentation(file: File, onProgress: ProgressCallback) {
    await checkKind(file);
    return convertDocument(file, onProgress);
}

async function convertSpreadsheet(file: File, onProgress: ProgressCallback) {
    const layout = (document.getElementById('sheet-layout') as HTMLSelectElement).value;
    const { language } = navigator;
    const asXlsx = (data: BlobPart) => new File([data], 'workbook.xlsx');

    let workbook = file;
    if (/\.csv$/i.test(file.name)) workbook = asXlsx(await csvToXlsx(file));
    const kind = await checkKind(workbook);

    if (layout !== 'file') {
        const isLandscape = layout === 'landscape';
        const isOds = /\.ods$/i.test(file.name);
        const fittedOds = isOds && kind === 'zip' && await fitOdsColumns(workbook, isLandscape);
        if (fittedOds) {
            workbook = new File([fittedOds], 'workbook.ods');
        } else {
            if (isOds || kind !== 'zip') {
                workbook = asXlsx(new Uint8Array(await convertDocument(workbook, onProgress, { format: 'xlsx', language })));
            }
            workbook = asXlsx(await fitColumns(workbook, isLandscape));
        }
    }
    return convertDocument(workbook, onProgress, { language });
}

function showFailure(error: unknown, app: string) {
    console.error(error);
    const reason = error instanceof ConversionError ? error.reason : 'document';
    if (reason === 'download' && isOutdated()) {
        showAlert('Reload Needed', 'BentoPDF was updated. Please reload the page, then try again.');
    } else if (reason === 'document') {
        showAlert('Could Not Open Document', `The file may be corrupted, password-protected, or too large for the available memory. Try opening it in ${app} and saving a new copy without a password.`);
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
    const container = document.getElementById('office-preview-pages');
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

/** Converts the uploaded file. Runs again for every upload, and when the page layout changes. */
export async function setupOfficeToPdfTool(toolId: OfficeToolId, isLayoutChange = false) {
    const { app, extensions, formats, convert } = TOOLS[toolId];
    const optionsPanel = document.getElementById(`${toolId}-options`);
    const container = document.getElementById('office-preview-pages');
    const layoutSelect = document.getElementById('sheet-layout'); // Only in Excel to PDF.

    clearResult();
    container.textContent = '';
    optionsPanel.classList.toggle('hidden', !isLayoutChange);
    document.getElementById('back-to-grid')?.addEventListener('click', closeTool, { once: true });
    if (layoutSelect) layoutSelect.onchange = () => setupOfficeToPdfTool(toolId, true);

    const file: File = state.files[0];
    const [, baseName, extension] = file.name.match(/^(.*)\.([^.]+)$/) || [];
    if (!extensions.includes(extension?.toLowerCase())) {
        showAlert('Unsupported File', `Please upload a ${formats} file.`);
        return;
    }

    // The loader only blocks the mouse. Without this, the keyboard could still
    // close the tool or pick another file in the middle of a conversion.
    const toolInterface = document.getElementById('tool-interface');
    toolInterface.inert = true;
    showLoader('Loading converter...');
    try {
        const pdfBytes = await convert(file, showLoader);
        // Copied into the blob first, because pdf.js takes over the original bytes.
        const blob = new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' });
        // The panel has to be visible for the pages to be measured and rendered.
        optionsPanel.classList.remove('hidden');
        await showPreview(pdfBytes);

        const pageCount = previewDoc.numPages;
        document.getElementById('office-preview-text').textContent =
            `${pageCount} ${pageCount === 1 ? 'page' : 'pages'}, ${formatBytes(blob.size)}`;
        container.scrollTop = 0;
        convertedPdf = { blob, fileName: `${baseName}.pdf` };
    } catch (e) {
        clearResult();
        optionsPanel.classList.add('hidden');
        showFailure(e, app);
    } finally {
        hideLoader();
        toolInterface.inert = false;
        const isPanelShown = !optionsPanel.classList.contains('hidden');
        const control = isLayoutChange && isPanelShown ? layoutSelect : document.getElementById('file-input');
        control?.focus({ preventScroll: true });
    }
}

export function downloadConvertedPdf() {
    if (!convertedPdf) {
        showAlert('No Document', 'Please upload a document first.');
        return;
    }
    downloadFile(convertedPdf.blob, convertedPdf.fileName);
}
