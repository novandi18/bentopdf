import { createIcons, icons } from 'lucide';
import { showAlert } from '../ui.js';
import { trackTask } from '../pwa.js';
import { downloadFile } from '../utils/helpers.js';
import { describePages, rememberedLanguages, setupOcrControls } from '../ocr/controls.js';
import { unlockSession } from './pdf-editor-lock.js';
import { setupTextEditing } from './pdf-editor-text.js';
import type { OcrSettings } from '../ocr/controls.js';
import { forget, forgetOld } from '../ocr/checkpoint.js';
import { describeError, describeLeft, describeProgress, describeResult, describeStopped, findSuspects } from '../ocr/messages.js';
import {
    analyzeDocument, applyTextLayer, inspectPdf, isAbortError, ProtectedPdfError, readStoredResult, recognizeDocument,
    recognizeImage, removeTextLayers, selectPages, SIGNED_WARNING,
} from '../ocr/pipeline.js';
import { describePage, groupPages, isUnread, markRecognized, rangeText } from '../ocr/page-status.js';
import { mountReview } from '../ocr/review.js';
import { exportFile, offerTableFormats, pageTablesToTabs } from '../ocr/tables.js';
import { pageText } from '../ocr/text.js';
import type { OcrPage, OcrResult, PageInfo } from '../ocr/types.js';
import type { EditorSession } from './pdf-editor.js';

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

/** The pictures of the buttons in the toolbar of the editor: the icons "scan-text" and "text-cursor-input" of Lucide. */
const RECOGNIZE_ICON = 'M3 7V5a2 2 0 0 1 2-2h2 M17 3h2a2 2 0 0 1 2 2v2 M21 17v2a2 2 0 0 1-2 2h-2 M7 21H5a2 2 0 0 1-2-2v-2 M7 8h8 M7 12h10 M7 16h6';
const EDIT_ICON = 'M12 20h-1a2 2 0 0 1-2-2 2 2 0 0 1-2 2H6 M13 8h7a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-7 M5 16H4a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h1 M6 4h1a2 2 0 0 1 2 2 2 2 0 0 1 2-2h1 M9 6v12';
/** A long document has no end of them. The rest is counted. */
const MOST_RANGES = 24;
const show = (id: string, isShown: boolean) => byId(id).classList.toggle('hidden', !isShown);

function openDialog(id: string) {
    const dialog = byId<HTMLDialogElement>(id);
    if (!dialog.open) dialog.showModal();
    return dialog;
}

/**
 * Asks before a PDF is changed that should not be changed without a thought. Resolves
 * with whether to go on.
 */
export function confirmChange(message: string, title = 'Change This PDF?', yes = 'Change It') {
    const dialog = byId<HTMLDialogElement>('editor-confirm-dialog');
    byId('editor-confirm-title').textContent = title;
    byId('editor-confirm-text').textContent = message;
    byId('editor-confirm-yes').textContent = yes;
    return new Promise<boolean>((resolve) => {
        const finish = new AbortController();
        const answer = (isYes: boolean) => {
            finish.abort();
            if (dialog.open) dialog.close();
            resolve(isYes);
        };
        byId('editor-confirm-yes').addEventListener('click', () => answer(true), { signal: finish.signal });
        byId('editor-confirm-no').addEventListener('click', () => answer(false), { signal: finish.signal });
        // Closed with the Escape key.
        dialog.addEventListener('close', () => answer(false), { signal: finish.signal });
        dialog.showModal();
    });
}

/**
 * Asks for the password of a protected PDF, with a sentence that says why. Resolves with
 * what was typed, or with nothing when the question is closed, or the editor is.
 */
export function askPassword(message: string, signal: AbortSignal) {
    const dialog = byId<HTMLDialogElement>('editor-password-dialog');
    const input = byId<HTMLInputElement>('editor-password');
    byId('editor-password-text').textContent = message;
    input.value = '';
    return new Promise<string | null>((resolve) => {
        const finish = new AbortController();
        const answer = (password: string | null) => {
            finish.abort();
            signal.removeEventListener('abort', close);
            if (dialog.open) dialog.close();
            // Not kept where the page can be read.
            input.value = '';
            resolve(password);
        };
        const close = () => answer(null);
        byId('editor-password-form').addEventListener('submit', (event) => {
            event.preventDefault();
            answer(input.value);
        }, { signal: finish.signal });
        byId('editor-password-no').addEventListener('click', close, { signal: finish.signal });
        // Closed with the Escape key.
        dialog.addEventListener('close', close, { signal: finish.signal });
        signal.addEventListener('abort', close);
        dialog.showModal();
        input.focus();
    });
}

/** Whether a PDF may be changed: always when it is not signed, else when someone agrees. */
export async function mayChange(bytes: Uint8Array) {
    return !inspectPdf(bytes).isSigned || confirmChange(`${SIGNED_WARNING} Do you want to change it?`);
}

/** The text recognition of the PDF editor: the buttons above the editor, and what they do. */
export function setupEditorOcr(editor: EditorSession) {
    const { signal } = editor;
    // A protected PDF is read without its protection, and written with it.
    const session = unlockSession(editor, message => askPassword(message, signal));
    // What was read of other files, and nobody went on with. Not waited for.
    forgetOld();
    const controls = setupOcrControls(byId('editor-ocr-options'));
    const baseName = session.file.name.replace(/\.pdf$/i, '');

    /** The pages as they were when someone last opened the settings, and the PDF they are from. */
    let analysis: { bytes: Uint8Array; infos: PageInfo[] } | null = null;
    /** Everything that was recognized since the file was opened, and what was kept in the file from earlier times. */
    let result: OcrResult | null = null;
    /** The PDF has text that this app recognized, also when its words are not known any more. */
    let hasOwnText = false;
    /** What is known of the pages: as they were last looked at, with what was recognized since. */
    let pages: PageInfo[] | null = null;
    /** The page that the editor shows, counted from 0. */
    let shownPage = 0;
    /** The words that an earlier time kept in the PDF were looked for. */
    let wasRecalled = false;
    /** The tables of the area that was read last, for pasting into a spreadsheet. */
    let areaTables = '';
    let running: AbortController | null = null;
    /** The pages that were read when someone stopped the work, of all that were to be read. Their text is not in the PDF. */
    let partial: { read: OcrResult; settings: OcrSettings; total: number } | null = null;
    /** The text of the PDF is being changed (pdf-editor-text.ts), in the place of the editor. */
    let isEditing = false;

    const setStatus = (text: string) => { byId('editor-ocr-status').textContent = text; };
    const setProgress = (fraction: number | null) => {
        show('editor-ocr-progress', fraction !== null);
        byId('editor-ocr-bar').style.width = `${Math.round((fraction ?? 0) * 100)}%`;
    };
    const refresh = () => {
        // What the other buttons do would change the PDF under the text that is being changed.
        const isBusy = running !== null || isEditing;
        byId<HTMLButtonElement>('editor-ocr-start').disabled = isBusy;
        byId<HTMLButtonElement>('editor-ocr-snip').disabled = isBusy;
        byId<HTMLButtonElement>('editor-text-start').disabled = isBusy;
        byId<HTMLButtonElement>('editor-ocr-this').disabled = isBusy;
        // While the text is changed, the pages of the editor are out of sight.
        show('editor-ocr-pages', !isEditing && Boolean(pages?.[shownPage]));
        show('editor-ocr-cancel', running !== null);
        show('editor-ocr-partial', !isBusy && Boolean(partial));
        show('editor-ocr-discard', !isBusy && Boolean(partial));
        const count = partial?.read.pages.length;
        byId('editor-ocr-partial').textContent = count === 1 ? 'Add the Text of 1 Page' : `Add the Text of ${count} Pages`;
        show('editor-ocr-review', !isBusy && Boolean(result) && findSuspects(result).length > 0);
        show('editor-ocr-export', !isBusy && Boolean(result));
        offerTableFormats(byId<HTMLSelectElement>('editor-ocr-format'), result);
        show('editor-ocr-undo', !isBusy && (Boolean(result) || hasOwnText));
        byId<HTMLButtonElement>('editor-ocr-run').disabled = !analysis || !controls.getSettings()
            || !selectPages(analysis.infos, controls.getSettings()).length;
    };

    /** Tells what the page is that the editor shows, and lists all pages by what they are. */
    const showPages = () => {
        const known = pages ?? [];
        byId('editor-ocr-page').textContent = describePage(known, shownPage);
        show('editor-ocr-this', isUnread(known[shownPage]));
        show('editor-ocr-all', known.length > 1);
        byId('editor-ocr-page-list').replaceChildren(...groupPages(known).map((group) => {
            const item = document.createElement('li');
            item.append(`${group.name} (${group.count}): `);
            group.ranges.slice(0, MOST_RANGES).forEach((range, index) => {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'text-indigo-300 hover:text-indigo-200 underline';
                button.dataset.page = `${range.from}`;
                button.textContent = rangeText(range);
                button.title = `Show page ${range.from + 1}`;
                item.append(index ? ', ' : '', button);
            });
            if (group.ranges.length > MOST_RANGES) item.append(` and ${group.ranges.length - MOST_RANGES} more`);
            return item;
        }));
        refresh();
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
        // What was read before belongs to the PDF as it was then.
        partial = null;
        refresh();
        try {
            await trackTask(task(controller.signal));
        } catch (e) {
            if (isAbortError(e) && !signal.aborted) setStatus(partial ? describeStopped(partial.read.pages.length, partial.total) : 'Stopped.');
            // The alert tells what went wrong. The line would go on naming the step that failed.
            else if (!signal.aborted) setStatus('');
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
        const { isSigned, isEncrypted } = inspectPdf(bytes);
        // Known now, and not after the pages were recognized: the text cannot be added to such a PDF.
        if (isEncrypted) throw new ProtectedPdfError();
        const infos = await analyzeDocument(bytes, { signal });
        analysis = { bytes, infos };
        pages = infos;
        hasOwnText = infos.some(info => info.isOwn);
        controls.showAnalysis(infos, isSigned ? SIGNED_WARNING : '');
        showPages();
        // Not waited for: what the pages are is known now.
        recall(bytes, infos).catch(e => signal.aborted || console.warn('The words that were recognized before could not be read.', e));
        return infos;
    }

    /**
     * The words of an earlier time are kept in the PDF. With them, they can be checked
     * and exported again. Looked for once: when the file is opened, or, in a protected
     * PDF, when its password is known.
     */
    async function recall(bytes: Uint8Array, infos: PageInfo[]) {
        if (wasRecalled || !infos.some(info => info.isOwn)) return;
        wasRecalled = true;
        const stored = await readStoredResult(bytes);
        if (stored && !result && !signal.aborted) {
            result = stored;
            refresh();
        }
    }

    /** Writes recognized text into the PDF that is open, and shows the PDF with it. */
    async function apply(recognized: OcrResult, fixOrientation: boolean) {
        // Read again: the PDF may have been changed while its text was recognized.
        const applied = await applyTextLayer(await session.getBytes(), recognized, { fixOrientation });
        if (!signal.aborted) await session.replaceDocument(applied.bytes);
        analysis = null;
        hasOwnText ||= applied.written.length > 0;
        if (pages && !signal.aborted) {
            pages = markRecognized(pages, applied.written);
            showPages();
        }
        return applied;
    }

    /** Adds what was recognized to the PDF that is open, and tells what was found. */
    async function add(found: OcrResult, settings: OcrSettings, left = 0) {
        setStatus('Adding the text to the PDF...');
        const applied = await apply(found, settings.autoRotate);
        // The text is in the PDF: what was kept to go on with the work is not needed any more.
        forget(found.pages);
        const summary = describeResult(found, applied.skipped);
        // Pages that are recognized again replace what was there of them. They are
        // kept as they are in the PDF now: a page that was turned upright is not
        // turned again when its text is written again.
        const kept = (result?.pages ?? []).filter(page => !found.pages.some(({ pageIndex }) => pageIndex === page.pageIndex));
        result = { ...found, pages: [...kept, ...applied.pages].sort((a, b) => a.pageIndex - b.pageIndex) };
        setStatus([
            applied.written.length ? `${summary} The text is now part of the PDF: it can be searched, selected and copied.` : summary,
            left ? describeLeft(left) : '',
        ].filter(Boolean).join(' '));
    }

    async function recognize(settings: OcrSettings) {
        const { bytes, infos } = analysis;
        const pages = selectPages(infos, settings);
        // Told page by page, so that what was read is not lost when someone stops the work.
        const read: OcrPage[] = [];
        await work(async (stop) => {
            setStatus('Starting...');
            setProgress(0);
            const found = await recognizeDocument(bytes, { ...settings, pages }, {
                signal: stop,
                resume: true,
                onPage: page => read.push(page),
                onProgress: (progress) => {
                    const { text, fraction } = describeProgress(progress);
                    setStatus(text);
                    setProgress(fraction);
                },
            }).catch((e) => {
                if (isAbortError(e) && read.length) {
                    const done = [...read].sort((a, b) => a.pageIndex - b.pageIndex);
                    partial = { read: { engine: settings.engine, languages: settings.languages, pages: done, failed: [] }, settings, total: pages.length };
                }
                throw e;
            });
            await add(found, settings);
            // The pages were chosen for this one time.
            controls.setRange('');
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
                if (!await mayChange(await session.getBytes())) return setStatus('The corrections are not saved in the PDF.');
                setStatus('Saving the corrections in the PDF...');
                result = { ...result, pages: (await apply(result, false)).pages };
                setStatus('The corrections are saved in the PDF.');
            });
        }, { once: true });
    }

    function removeText() {
        work(async () => {
            const bytes = await session.getBytes();
            if (!await mayChange(bytes)) return;
            setStatus('Removing the recognized text...');
            const cleaned = await removeTextLayers(bytes);
            if (cleaned && !signal.aborted) await session.replaceDocument(cleaned);
            result = null;
            hasOwnText = false;
            analysis = null;
            setStatus('The recognized text was removed from the PDF.');
            // The pages are scans again, or what they were before. Not knowing it is no failure of the removal.
            if (cleaned && !signal.aborted) await analyze(cleaned).catch(e => isAbortError(e) || console.warn('The pages could not be looked at again.', e));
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
            areaTables = pageTablesToTabs(page);
            show('editor-ocr-snip-table', Boolean(areaTables));
            openDialog('editor-ocr-snip-dialog');
        });
    }

    byId('editor-ocr-start').addEventListener('click', async () => {
        openDialog('editor-ocr-dialog');
        try {
            const infos = await analyze(await session.getBytes());
            // While someone makes the settings: which languages the scans are in.
            const scans = infos.filter(({ kind }) => kind === 'scanned').map(({ pageIndex }) => pageIndex);
            const { bytes } = analysis;
            const isOpen = byId<HTMLDialogElement>('editor-ocr-dialog').open;
            // Loaded when it is needed, as the engines are.
            const look = async (stop: AbortSignal, selected: string[]) =>
                (await import('../ocr/suggest.js')).suggestLanguages(bytes, scans, { signal: stop, selected });
            controls.suggest(scans.length && isOpen ? look : null);
        } catch (e) {
            byId<HTMLDialogElement>('editor-ocr-dialog').close();
            fail(e);
        }
    }, { signal });
    byId('editor-ocr-close').addEventListener('click', () => byId<HTMLDialogElement>('editor-ocr-dialog').close(), { signal });
    // Also when the pages are about to be recognized: the engine needs the memory and the processor.
    byId('editor-ocr-dialog').addEventListener('close', () => controls.suggest(null), { signal });
    signal.addEventListener('abort', () => controls.suggest(null));
    byId('editor-ocr-run').addEventListener('click', () => {
        const settings = controls.getSettings();
        if (!settings || !analysis) return;
        byId<HTMLDialogElement>('editor-ocr-dialog').close();
        recognize(settings);
    }, { signal });
    byId('editor-ocr-cancel').addEventListener('click', () => running?.abort(), { signal });
    byId('editor-ocr-partial').addEventListener('click', () => {
        const { read, settings, total } = partial;
        work(() => add(read, settings, total - read.pages.length));
    }, { signal });
    byId('editor-ocr-discard').addEventListener('click', () => {
        forget(partial.read.pages);
        partial = null;
        setStatus('What was read is removed from this device.');
        refresh();
    }, { signal });
    byId('editor-ocr-review').addEventListener('click', () => review().catch(fail), { signal });
    byId('editor-ocr-review-close').addEventListener('click', () => byId<HTMLDialogElement>('editor-ocr-review-dialog').close(), { signal });
    byId('editor-ocr-undo').addEventListener('click', removeText, { signal });
    byId('editor-ocr-snip').addEventListener('click', readArea, { signal });
    byId('editor-ocr-snip-close').addEventListener('click', () => byId<HTMLDialogElement>('editor-ocr-snip-dialog').close(), { signal });
    const copy = (button: HTMLElement, text: string) => {
        const label = button.textContent;
        navigator.clipboard.writeText(text).then(() => {
            button.textContent = 'Copied';
            setTimeout(() => { button.textContent = label; }, 2000);
        });
    };
    byId('editor-ocr-snip-copy').addEventListener('click', e => copy(e.currentTarget as HTMLElement, byId<HTMLTextAreaElement>('editor-ocr-snip-text').value), { signal });
    // Only the tables of the area, with a tab between the cells: a spreadsheet puts each cell in its own.
    byId('editor-ocr-snip-table').addEventListener('click', e => copy(e.currentTarget as HTMLElement, areaTables), { signal });
    byId('editor-ocr-download').addEventListener('click', () => {
        exportFile(byId<HTMLSelectElement>('editor-ocr-format').value, result)
            .then(({ file, extension }) => downloadFile(file, `${baseName}.${extension}`))
            .catch(fail);
    }, { signal });
    controls.onChange(refresh);

    // The page that is shown: what it is, and the way to recognize only this one.
    const showPage = (page: number) => {
        shownPage = page;
        controls.showPage(page);
        showPages();
    };
    session.onPage(showPage);
    session.currentPage().then(page => signal.aborted || showPage(page)).catch(() => {});
    byId('editor-ocr-this').addEventListener('click', () => {
        controls.setRange(`${shownPage + 1}`);
        byId('editor-ocr-start').click();
    }, { signal });
    byId('editor-ocr-page-list').addEventListener('click', (e) => {
        const page = (e.target as HTMLElement).closest<HTMLElement>('[data-page]')?.dataset.page;
        if (page) session.showPage(Number(page)).catch(fail);
    }, { signal });

    // The same two buttons where the tools of the editor are. They do what the buttons above it do, when these can be used.
    const press = (id: string) => () => {
        const button = byId<HTMLButtonElement>(id);
        if (button && !button.disabled && !button.classList.contains('hidden')) button.click();
    };
    session.addButtons([
        { id: 'recognize-text', label: 'Recognize Text (OCR)', icon: RECOGNIZE_ICON, onClick: press('editor-ocr-start') },
        { id: 'edit-text', label: 'Edit Text', icon: EDIT_ICON, onClick: press('editor-text-start') },
    ]).catch(e => signal.aborted || console.warn('The buttons could not be added to the toolbar of the editor.', e));

    // Loaded when the editor is: it starts the engine of the editor a second time, on the first click.
    setupTextEditing({
        session,
        getResult: () => result,
        setResult: (changed) => {
            result = changed;
            hasOwnText = true;
            analysis = null;
        },
        getPages: () => pages,
        mayChange,
        confirm: confirmChange,
        work,
        onEditing: (isOpen) => {
            isEditing = isOpen;
            if (!signal.aborted) refresh();
        },
        recognize: () => byId('editor-ocr-start').click(),
    });

    show('editor-ocr', true);
    createIcons({ icons });
    refresh();

    // Tells at once whether there is something to recognize, from the file as it was opened.
    setStatus('Looking at the pages...');
    session.file.arrayBuffer()
        .then(async (buffer) => {
            const bytes = new Uint8Array(buffer);
            const infos = await analyze(bytes);
            const hasScans = infos.some(info => info.kind === 'scanned');
            setStatus(`${describePages(infos)}${hasScans ? ' Recognize their text to search, select and copy it.' : ''}`);
        })
        .catch((e) => {
            if (signal.aborted || isAbortError(e)) return;
            console.warn('The pages could not be analyzed.', e);
            setStatus(e instanceof ProtectedPdfError ? 'This PDF is protected. To recognize or change its text, you are asked for its password.' : '');
        });
}
