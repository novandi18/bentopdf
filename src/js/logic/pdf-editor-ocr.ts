import { createIcons, icons } from 'lucide';
import { showAlert } from '../ui.js';
import { trackTask } from '../pwa.js';
import { downloadFile } from '../utils/helpers.js';
import { describePages, rememberedLanguages, setupOcrControls } from '../ocr/controls.js';
import type { OcrSettings } from '../ocr/controls.js';
import { EXPORT_TYPES, exportAs } from '../ocr/export.js';
import type { ExportFormat } from '../ocr/export.js';
import { describeError, describeProgress, describeResult, findSuspects } from '../ocr/messages.js';
import {
    analyzeDocument, applyTextLayer, isAbortError, recognizeDocument, recognizeImage, removeTextLayers, selectPages,
} from '../ocr/pipeline.js';
import { mountReview } from '../ocr/review.js';
import { pageText } from '../ocr/text.js';
import type { OcrResult, PageInfo } from '../ocr/types.js';
import type { EditorSession } from './pdf-editor.js';

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const show = (id: string, isShown: boolean) => byId(id).classList.toggle('hidden', !isShown);

function openDialog(id: string) {
    const dialog = byId<HTMLDialogElement>(id);
    if (!dialog.open) dialog.showModal();
    return dialog;
}

/** The text recognition of the PDF editor: the buttons above the editor, and what they do. */
export function setupEditorOcr(session: EditorSession) {
    const { signal } = session;
    const controls = setupOcrControls(byId('editor-ocr-options'));
    const baseName = session.file.name.replace(/\.pdf$/i, '');

    /** The pages as they were when someone last opened the settings, and the PDF they are from. */
    let analysis: { bytes: Uint8Array; infos: PageInfo[] } | null = null;
    /** Everything that was recognized since the file was opened. */
    let result: OcrResult | null = null;
    let running: AbortController | null = null;

    const setStatus = (text: string) => { byId('editor-ocr-status').textContent = text; };
    const setProgress = (fraction: number | null) => {
        show('editor-ocr-progress', fraction !== null);
        byId('editor-ocr-bar').style.width = `${Math.round((fraction ?? 0) * 100)}%`;
    };
    const refresh = () => {
        const isBusy = running !== null;
        byId<HTMLButtonElement>('editor-ocr-start').disabled = isBusy;
        byId<HTMLButtonElement>('editor-ocr-snip').disabled = isBusy;
        show('editor-ocr-cancel', isBusy);
        show('editor-ocr-review', !isBusy && Boolean(result) && findSuspects(result).length > 0);
        show('editor-ocr-export', !isBusy && Boolean(result));
        show('editor-ocr-undo', !isBusy && Boolean(result));
        byId<HTMLButtonElement>('editor-ocr-run').disabled = !analysis || !controls.getSettings()
            || !selectPages(analysis.infos, controls.getSettings()).length;
    };

    const fail = (e: unknown) => {
        if (signal.aborted || isAbortError(e)) return;
        console.error(e);
        const { title, message } = describeError(e);
        showAlert(title, message);
    };

    /** Runs one piece of work at a time, which the Cancel button and closing the editor stop. */
    async function work(task: (stop: AbortSignal) => Promise<void>) {
        const controller = new AbortController();
        const stop = () => controller.abort();
        signal.addEventListener('abort', stop);
        running = controller;
        refresh();
        try {
            await trackTask(task(controller.signal));
        } catch (e) {
            if (isAbortError(e) && !signal.aborted) setStatus('Stopped.');
            fail(e);
        } finally {
            signal.removeEventListener('abort', stop);
            running = null;
            if (!signal.aborted) {
                setProgress(null);
                refresh();
            }
        }
    }

    /** Finds out which pages are scans. The PDF is the one in the editor, with the changes made there. */
    async function analyze(bytes: Uint8Array) {
        analysis = null;
        controls.showAnalysis(null);
        const infos = await analyzeDocument(bytes, { signal });
        analysis = { bytes, infos };
        controls.showAnalysis(infos);
        refresh();
        return infos;
    }

    /** Writes recognized text into the PDF that is open, and shows the PDF with it. */
    async function apply(pages: OcrResult, fixOrientation: boolean) {
        // Read again: the PDF may have been changed while its text was recognized.
        const applied = await applyTextLayer(await session.getBytes(), pages, { fixOrientation });
        if (!signal.aborted) await session.replaceDocument(applied.bytes);
        analysis = null;
        return applied;
    }

    async function recognize(settings: OcrSettings) {
        const { bytes, infos } = analysis;
        const pages = selectPages(infos, settings);
        await work(async (stop) => {
            setStatus('Starting...');
            setProgress(0);
            const found = await recognizeDocument(bytes, { ...settings, pages }, {
                signal: stop,
                onProgress: (progress) => {
                    const { text, fraction } = describeProgress(progress);
                    setStatus(text);
                    setProgress(fraction);
                },
            });
            setStatus('Adding the text to the PDF...');
            const applied = await apply(found, settings.autoRotate);
            const summary = describeResult(found, applied.skipped);
            // Pages that are recognized again replace what was there of them. They are
            // kept as they are in the PDF now: a page that was turned upright is not
            // turned again when its text is written again.
            const kept = (result?.pages ?? []).filter(page => !found.pages.some(({ pageIndex }) => pageIndex === page.pageIndex));
            result = { ...found, pages: [...kept, ...applied.pages].sort((a, b) => a.pageIndex - b.pageIndex) };
            setStatus(applied.written.length
                ? `${summary} The text is now part of the PDF: it can be searched, selected and copied.`
                : summary);
        });
    }

    async function review() {
        let isChanged = false;
        const dialog = openDialog('editor-ocr-review-dialog');
        const mounted = mountReview(byId('editor-ocr-review-body'), await session.getBytes(), result, () => { isChanged = true; });
        dialog.addEventListener('close', () => {
            mounted.destroy();
            if (!isChanged || signal.aborted) return refresh();
            work(async () => {
                setStatus('Saving the corrections in the PDF...');
                result = { ...result, pages: (await apply(result, false)).pages };
                setStatus('The corrections are saved in the PDF.');
            });
        }, { once: true });
    }

    function removeText() {
        work(async () => {
            setStatus('Removing the recognized text...');
            const cleaned = await removeTextLayers(await session.getBytes());
            if (cleaned && !signal.aborted) await session.replaceDocument(cleaned);
            result = null;
            analysis = null;
            setStatus('The recognized text was removed from the PDF.');
        });
    }

    function readArea() {
        const languages = rememberedLanguages();
        if (!languages.length) {
            showAlert('No Languages Selected', 'Please choose the languages first: open "Recognize Text (OCR)" and select them.');
            return;
        }
        work(async (stop) => {
            setStatus('Draw a box around the text on the page.');
            const picture = await session.captureArea(stop);
            setStatus('Reading the area...');
            const page = await recognizeImage(picture, { languages, engine: 'tesseract' }, {
                signal: stop,
                onProgress: progress => progress.stage === 'download' && setStatus(describeProgress(progress).text),
            });
            const text = pageText(page);
            setStatus(text ? '' : 'No text was found in the area.');
            if (!text) return;
            byId<HTMLTextAreaElement>('editor-ocr-snip-text').value = text;
            openDialog('editor-ocr-snip-dialog');
        });
    }

    byId('editor-ocr-start').addEventListener('click', async () => {
        openDialog('editor-ocr-dialog');
        try {
            await analyze(await session.getBytes());
        } catch (e) {
            byId<HTMLDialogElement>('editor-ocr-dialog').close();
            fail(e);
        }
    }, { signal });
    byId('editor-ocr-close').addEventListener('click', () => byId<HTMLDialogElement>('editor-ocr-dialog').close(), { signal });
    byId('editor-ocr-run').addEventListener('click', () => {
        const settings = controls.getSettings();
        if (!settings || !analysis) return;
        byId<HTMLDialogElement>('editor-ocr-dialog').close();
        recognize(settings);
    }, { signal });
    byId('editor-ocr-cancel').addEventListener('click', () => running?.abort(), { signal });
    byId('editor-ocr-review').addEventListener('click', () => review().catch(fail), { signal });
    byId('editor-ocr-review-close').addEventListener('click', () => byId<HTMLDialogElement>('editor-ocr-review-dialog').close(), { signal });
    byId('editor-ocr-undo').addEventListener('click', removeText, { signal });
    byId('editor-ocr-snip').addEventListener('click', readArea, { signal });
    byId('editor-ocr-snip-close').addEventListener('click', () => byId<HTMLDialogElement>('editor-ocr-snip-dialog').close(), { signal });
    byId('editor-ocr-snip-copy').addEventListener('click', (e) => {
        const button = e.currentTarget as HTMLElement;
        navigator.clipboard.writeText(byId<HTMLTextAreaElement>('editor-ocr-snip-text').value).then(() => {
            button.textContent = 'Copied';
            setTimeout(() => { button.textContent = 'Copy'; }, 2000);
        });
    }, { signal });
    byId('editor-ocr-download').addEventListener('click', () => {
        const format = byId<HTMLSelectElement>('editor-ocr-format').value as ExportFormat;
        downloadFile(exportAs(format, result), `${baseName}.${EXPORT_TYPES[format].extension}`);
    }, { signal });
    controls.onChange(refresh);

    show('editor-ocr', true);
    createIcons({ icons });
    refresh();

    // Tells at once whether there is something to recognize, from the file as it was opened.
    setStatus('Looking at the pages...');
    session.file.arrayBuffer()
        .then(buffer => analyze(new Uint8Array(buffer)))
        .then((infos) => {
            const hasScans = infos.some(info => info.kind === 'scanned');
            setStatus(`${describePages(infos)}${hasScans ? ' Recognize their text to search, select and copy it.' : ''}`);
        })
        .catch((e) => {
            if (signal.aborted || isAbortError(e)) return;
            console.warn('The pages could not be analyzed.', e);
            setStatus('');
        });
}
