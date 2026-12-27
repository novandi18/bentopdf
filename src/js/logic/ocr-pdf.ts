import { createIcons, icons } from 'lucide';
import { showAlert } from '../ui.js';
import { state } from '../state.js';
import { trackTask } from '../pwa.js';
import { downloadFile, readFileAsArrayBuffer } from '../utils/helpers.js';
import { setupOcrControls } from '../ocr/controls.js';
import type { OcrControls, OcrSettings } from '../ocr/controls.js';
import { toText } from '../ocr/export.js';
import { forget, forgetOld } from '../ocr/checkpoint.js';
import { describeError, describeLeft, describeProgress, describeResult, describeStopped, findSuspects } from '../ocr/messages.js';
import { analyzeDocument, applyTextLayer, inspectPdf, isAbortError, recognizeDocument, selectPages, SIGNED_WARNING } from '../ocr/pipeline.js';
import { mountReview } from '../ocr/review.js';
import type { Review } from '../ocr/review.js';
import { exportFile, offerTableFormats } from '../ocr/tables.js';
import type { OcrPage, OcrResult, PageInfo } from '../ocr/types.js';

/** What belongs to the tool as it is open now. Opening it again makes new page elements. */
interface Tool {
    root: HTMLElement;
    controls: OcrControls;
    file?: File;
    bytes?: Promise<Uint8Array>;
    analysis?: Promise<PageInfo[]>;
    running?: AbortController;
    result?: OcrResult;
    settings?: OcrSettings;
    /** The pages that were to be read and were not, when the result is of work that was stopped. */
    left?: number;
    /** What was read when someone stopped the work, of all the pages that were to be read. */
    partial?: { read: OcrResult; settings: OcrSettings; total: number };
    review?: Review;
}

let tool: Tool | null = null;

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const show = (id: string, isShown: boolean) => byId(id)?.classList.toggle('hidden', !isShown);
const baseName = (file: File) => file.name.replace(/\.pdf$/i, '');

function showProgress(text: string, fraction: number) {
    const status = byId('progress-status');
    if (!status) return;
    status.textContent = text;
    byId('progress-bar').style.width = `${Math.round(Math.min(1, fraction) * 100)}%`;
}

function updateButton() {
    const button = byId<HTMLButtonElement>('process-btn');
    if (button) button.disabled = !tool?.file || !tool.controls.getSettings();
}

/** Looks at the pages of the file as soon as it is chosen, to tell what OCR would do. */
function loadFile(current: Tool, file: File) {
    current.file = file;
    current.partial = undefined;
    show('ocr-stopped', false);
    current.controls.showAnalysis(null);
    current.bytes = readFileAsArrayBuffer(file).then(buffer => new Uint8Array(buffer as ArrayBuffer));
    current.analysis = current.bytes.then(bytes => analyzeDocument(bytes)).catch((e) => {
        // Without knowing more, every page is taken to be a scan.
        console.warn('The pages could not be analyzed.', e);
        return Array.from({ length: state.pdfDoc?.getPageCount() ?? 0 }, (_, pageIndex): PageInfo =>
            ({ pageIndex, kind: 'scanned', textLength: 0, imageCoverage: 1, isOwn: false }));
    });
    Promise.all([current.analysis, current.bytes]).then(([infos, bytes]) => {
        if (tool !== current || current.file !== file) return;
        current.controls.showAnalysis(infos, inspectPdf(bytes).isSigned ? SIGNED_WARNING : '');
        // While someone makes the settings: which languages the scans are in.
        const scans = infos.filter(({ kind }) => kind === 'scanned').map(({ pageIndex }) => pageIndex);
        // Loaded when it is needed, as the engines are.
        const look = async (signal: AbortSignal, selected: string[]) =>
            (await import('../ocr/suggest.js')).suggestLanguages(bytes, scans, { signal, selected });
        current.controls.suggest(scans.length ? look : null);
    });
}

function showResult(current: Tool) {
    const { result } = current;
    byId('ocr-summary').textContent = [describeResult(result), current.left ? describeLeft(current.left) : ''].filter(Boolean).join(' ');
    byId<HTMLTextAreaElement>('ocr-text-output').value = toText(result);
    offerTableFormats(byId<HTMLSelectElement>('ocr-export-format'), result);
    const suspects = findSuspects(result).length;
    show('ocr-review-panel', suspects > 0 || Boolean(current.review));
    byId('ocr-review-title').textContent = `Check Uncertain Words (${suspects})`;
}

async function run() {
    const current = tool;
    const settings = current.controls.getSettings();
    if (!settings) {
        showAlert('No Languages Selected', 'Please select at least one language for OCR.');
        return;
    }
    const isClosed = () => !current.root.isConnected; // Closing the tool removes its page elements.
    const controller = new AbortController();
    current.running = controller;
    // The engine needs the memory and the processor now.
    current.controls.suggest(null);
    // Told page by page, so that what was read is not lost when someone stops the work.
    const read: OcrPage[] = [];
    let total = 0;
    current.partial = undefined;
    show('ocr-stopped', false);

    show('ocr-options', false);
    show('ocr-progress', true);
    showProgress('Looking at the pages...', 0);
    try {
        const [bytes, infos] = await Promise.all([current.bytes, current.analysis]);
        if (isClosed() || controller.signal.aborted) return;
        const pages = selectPages(infos, settings);
        if (!pages.length) {
            showAlert('Nothing to Recognize', 'No page is a scan without text. To recognize other pages too, enter their numbers under "Pages".');
            return;
        }
        total = pages.length;
        const result = await trackTask(recognizeDocument(bytes, { ...settings, pages }, {
            signal: controller.signal,
            resume: true,
            onPage: page => read.push(page),
            onProgress: (progress) => {
                if (isClosed()) controller.abort();
                else showProgress(describeProgress(progress).text, describeProgress(progress).fraction);
            },
        }));
        if (isClosed()) return;
        current.result = result;
        current.settings = settings;
        current.left = 0;
        show('ocr-progress', false);
        show('ocr-results', true);
        showResult(current);
        createIcons({ icons });
    } catch (e) {
        if (isClosed()) return;
        if (isAbortError(e)) {
            // The Cancel button. What was read until then can still be used.
            if (read.length) {
                const done = [...read].sort((a, b) => a.pageIndex - b.pageIndex);
                current.partial = { read: { engine: settings.engine, languages: settings.languages, pages: done, failed: [] }, settings, total };
                byId('ocr-stopped-text').textContent = describeStopped(done.length, total);
                byId('ocr-use-partial').textContent = done.length === 1 ? 'Use the Page That Was Read' : `Use the ${done.length} Pages That Were Read`;
                show('ocr-stopped', true);
            }
            return;
        }
        console.error(e);
        const { title, message } = describeError(e);
        showAlert(title, message);
    } finally {
        current.running = undefined;
        if (!isClosed() && !current.result) {
            show('ocr-progress', false);
            show('ocr-options', true);
        }
    }
}

async function downloadPdf() {
    const { file, bytes, result, settings } = tool;
    try {
        const applied = await applyTextLayer(await bytes, result, { fixOrientation: settings.autoRotate });
        downloadFile(new Blob([applied.bytes as BlobPart], { type: 'application/pdf' }), `${baseName(file)}-searchable.pdf`);
        // The text is in a PDF: what was kept to go on with the work is not needed any more.
        forget(result.pages);
    } catch (e) {
        console.error(e);
        const { title, message } = describeError(e);
        showAlert(title, message);
    }
}

function copyText(button: HTMLElement) {
    navigator.clipboard.writeText(byId<HTMLTextAreaElement>('ocr-text-output').value).then(() => {
        const setIcon = (name: string, color: string) => {
            const icon = document.createElement('i');
            icon.setAttribute('data-lucide', name);
            icon.className = `w-4 h-4 ${color}`;
            button.replaceChildren(icon);
            createIcons({ icons });
        };
        setIcon('check', 'text-green-400');
        setTimeout(() => button.isConnected && setIcon('clipboard-copy', 'text-gray-300'), 2000);
    });
}

function startOver() {
    tool.review?.destroy();
    tool.review = undefined;
    tool.result = undefined;
    byId<HTMLDetailsElement>('ocr-review-panel').open = false;
    show('ocr-results', false);
    show('ocr-options', true);
}

/** Shows what was read before the work was stopped, as the result. */
function usePartial() {
    const current = tool;
    const { read, settings, total } = current.partial;
    current.partial = undefined;
    current.result = read;
    current.settings = settings;
    current.left = total - read.pages.length;
    show('ocr-stopped', false);
    show('ocr-options', false);
    show('ocr-results', true);
    showResult(current);
    createIcons({ icons });
}

/** Called when the tool is opened, and again each time a PDF was chosen. */
export function setupOcrTool() {
    const root = byId('ocr-options');
    if (tool?.root !== root) {
        tool?.running?.abort();
        const current: Tool = { root, controls: setupOcrControls(root) };
        tool = current;
        current.controls.onChange(updateButton);
        // What was read of other files, and nobody went on with. Not waited for.
        forgetOld();

        byId('process-btn').addEventListener('click', run);
        byId('ocr-cancel').addEventListener('click', () => current.running?.abort());
        byId('ocr-use-partial').addEventListener('click', usePartial);
        byId('ocr-discard-partial').addEventListener('click', () => {
            forget(current.partial.read.pages);
            current.partial = undefined;
            show('ocr-stopped', false);
        });
        // Leaving the tool stops the work at once, not only after the page it is on.
        document.getElementById('back-to-grid')?.addEventListener('click', () => {
            current.running?.abort();
            current.controls.suggest(null);
        });
        byId('download-searchable-pdf').addEventListener('click', downloadPdf);
        byId('copy-text-btn').addEventListener('click', e => copyText(e.currentTarget as HTMLElement));
        byId('ocr-export-btn').addEventListener('click', () => {
            exportFile(byId<HTMLSelectElement>('ocr-export-format').value, current.result)
                .then(({ file, extension }) => downloadFile(file, `${baseName(current.file)}.${extension}`))
                .catch((e) => {
                    console.error(e);
                    showAlert('Export Failed', 'The file could not be made.');
                });
        });
        byId('ocr-again-btn').addEventListener('click', startOver);
        // The pictures of the lines are only made when someone wants to see them.
        byId('ocr-review-panel').addEventListener('toggle', async () => {
            if (!byId<HTMLDetailsElement>('ocr-review-panel').open || current.review) return;
            current.review = mountReview(byId('ocr-review'), await current.bytes, current.result, () => showResult(current));
        });
    }
    const file = state.files[0];
    if (file && file !== tool.file) loadFile(tool, file);
    updateButton();
}
