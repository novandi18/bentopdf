import type { EditorSession } from './pdf-editor.js';
import { openEditClient, type EditClient } from '../edit/edit-client.js';
import { EditError, fontKey, type CoverChange, type FontChoice, type FontNeed, type LineChange, type PageInfo as ViewInfo, type Rect, type TextLine } from '../edit/edit-engine.js';
import type { Edit, EditOutcome, SharedChange } from '../edit/edit-session.js';
import { coverOf, lineText, rewriteLine, toViewRect, withoutEmptyLines } from '../edit/ocr-lines.js';
import { makePatch } from '../edit/scan-patch.js';
import { pickFont } from '../config/editor-fonts.js';
import { applyTextLayer, inspectPdf, readStoredResult, removeTextLayers } from '../ocr/pipeline.js';
import { UNCERTAIN } from '../ocr/messages.js';
import type { OcrLine, OcrResult, PageInfo } from '../ocr/types.js';
import { fetchFile } from '../utils/helpers.js';

/**
 * Changing the text of the PDF that is open in the editor. The editor cannot do that
 * itself, and its pages cannot be drawn on from outside. So this shows the pages
 * itself, in the place of the editor, for as long as text is changed: every line of
 * text can be clicked and typed over. "Done" hands the changed PDF to the editor.
 *
 * Text that is part of the PDF is changed in the PDF (src/js/edit/). Text that this
 * app recognized on a scan is not drawn: it is kept as words with their places, and
 * written into the PDF anew at the end. A line of a scan is changed in one of two
 * ways. Either its letters are painted over and the new text is written on the page,
 * as text of the PDF. Or only the words that a search finds are changed.
 */

/** What the text recognition of the editor shares with this. */
export interface TextEditHost {
    session: EditorSession;
    /** The recognized words of the PDF, when they are known here. */
    getResult(): OcrResult | null;
    setResult(result: OcrResult): void;
    /** What is known about the pages, such as which are scans. */
    getPages(): PageInfo[] | null;
    /** Asks before a signed PDF is changed. */
    mayChange(bytes: Uint8Array): Promise<boolean>;
    confirm(message: string, title: string, yes: string): Promise<boolean>;
    /** Runs one piece of work at a time, with the other buttons of the editor turned off. */
    work(task: (stop: AbortSignal) => Promise<void>): Promise<void>;
    /** Called when the text editing opens and closes. */
    onEditing(isEditing: boolean): void;
    /** Opens the settings of the text recognition. */
    recognize(): void;
}

/** A line as it is shown: of the PDF, or of the recognized words of a scan. */
type ShownLine =
    | { kind: 'pdf'; line: TextLine; box: Rect; text: string }
    | { kind: 'ocr'; index: number; line: OcrLine; box: Rect; text: string };

/** A change that can be taken back. */
type Step =
    /** With what was done to the other pages that draw the same text, when there are any. */
    | { kind: 'pdf'; page: number; edit: Edit; shared?: SharedChange }
    | { kind: 'ocr'; page: number; index: number; before: OcrLine; after: OcrLine }
    /** A line of a scan that was painted over: it is text of the PDF from then on, and no recognized line. */
    | { kind: 'scan'; page: number; index: number; before: OcrLine; edit: Edit };

/** What a change does to a line of a scan: it is written on the page, or only the text that a search finds changes. */
type ScanMode = 'page' | 'hidden';

type Color = [number, number, number];

/** How the letters of a line look, as far as it can be chosen here. */
interface Look {
    font: FontChoice;
    /** In points. */
    size: number;
    color: Color;
}

const FAMILIES: Record<Exclude<FontChoice, 'own'>, string> = {
    sans: 'Arial, Helvetica, sans-serif',
    serif: '"Times New Roman", Times, serif',
    mono: 'ui-monospace, "Courier New", monospace',
};
/** A font of more bytes than this is told about: it makes the PDF larger by as much. */
const LARGE_FONT = 1_500_000;
const SMALLEST_SIZE = 4;
const LARGEST_SIZE = 200;

const toHex = (color: Color) => `#${color.map(part => Math.round(part).toString(16).padStart(2, '0')).join('')}`;
const fromHex = (hex: string): Color => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16) || 0) as Color;
const isDark = ([red, green, blue]: Color | number[]) => red * 0.299 + green * 0.587 + blue * 0.114 < 128;

interface PageView {
    index: number;
    element: HTMLElement;
    canvas: HTMLCanvasElement;
    layer: HTMLElement;
    /** Counts up with every drawing, so that a slow one does not overwrite a newer one. */
    drawing: number;
    isShown: boolean;
    lines: ShownLine[];
}

const ZOOM_STEPS = [0.5, 0.67, 0.8, 1, 1.25, 1.5, 2, 3];
/** The largest picture of a page, in pixels. Larger ones fill the memory of a phone. */
const MOST_PIXELS = 16_000_000;
const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const show = (element: HTMLElement, isShown: boolean) => element.classList.toggle('hidden', !isShown);

const OBSTACLES: Record<string, string> = {
    direction: 'This text is turned, or not written from left to right. It cannot be changed here.',
    script: 'Text in this script cannot be changed here: its letters join, which needs a writing engine that this app does not have.',
    unknown: 'The PDF does not tell which letters these are. This text cannot be changed here.',
    letters: 'No font of this app has all of these letters:',
    page: 'This change would damage other parts of the page, so it was not made.',
    overflow: 'The text still exceeds the available space at 4 pt. Shorten the line to fit.',
};

/** What a change did, in words for the status line. */
function describeOutcome(outcome: Extract<EditOutcome, { status: 'done' }>, isFontChosen = false) {
    const notes: string[] = [];
    if (outcome.font === 'site' && !isFontChosen) notes.push('The font of this line does not have all the letters, so the line is written with another font.');
    if (outcome.fittedSize) notes.push(`Text reduced to ${outcome.fittedSize.toFixed(1)} pt to fit the line.`);
    else if (outcome.isTooLong) notes.push('The line is longer than its room, and may run over other text.');
    else if (outcome.squeezed < 1) notes.push('The letters were made a little narrower to fit the line.');
    return notes.join(' ') || 'Changed.';
}

/** The same for a line of a scan that was painted over. */
function describeCover(outcome: Extract<EditOutcome, { status: 'done' }>, hasText: boolean) {
    if (!hasText) return 'Removed from the page.';
    if (outcome.fittedSize) return describeOutcome(outcome, true);
    if (outcome.isTooLong) return 'Changed on the page. The line is longer than its room, and may run over other text.';
    if (outcome.squeezed < 1) return 'Changed on the page. The letters were made a little narrower to fit the line.';
    return 'Changed on the page.';
}

/** Why a line of a scan was not written on the page, when only its hidden text was changed. */
const NOT_DRAWN: Record<string, string> = {
    script: 'Text in this script cannot be written on the page here.',
    letters: 'No font of this app has all of these letters.',
    font: 'This app has no font to write this text on the page.',
};

export function setupTextEditing(host: TextEditHost) {
    const { session } = host;
    const { signal } = session;
    const root = byId('editor-text');
    const list = byId('editor-text-pages');
    const setStatus = (text: string) => { byId('editor-text-status').textContent = text; };

    let client: EditClient | null = null;
    let pages: PageView[] = [];
    let infos = new Map<number, ViewInfo>();
    /** The recognized words, as they are changed here. */
    let model: OcrResult | null = null;
    /** The PDF as it was opened here: without the recognized text, which is written anew at the end. */
    let opened: Uint8Array | null = null;
    let zoom = 1;
    let steps: Step[] = [];
    let undone: Step[] = [];
    let isBusy = false;
    /** The changed PDF is being handed to the editor. */
    let isSaving = false;
    /** A button of the bar was clicked, and waits for the change that is being made. */
    let isActing = false;
    let scanMode: ScanMode = 'page';
    /** The font for text that is written on a scan. A picture does not tell its font, so it is the one chosen last. */
    let scanFont: CoverChange['font'] = 'serif';
    let observer: IntersectionObserver | null = null;
    let closing = new AbortController();

    const refresh = () => {
        byId<HTMLButtonElement>('editor-text-undo').disabled = isBusy || !steps.length;
        byId<HTMLButtonElement>('editor-text-redo').disabled = isBusy || !undone.length;
        // Not turned off while a line is saved: a click on a button that is turned off between its two ends is lost.
        byId<HTMLButtonElement>('editor-text-done').disabled = isSaving;
        byId<HTMLButtonElement>('editor-text-zoom-out').disabled = zoom <= ZOOM_STEPS[0];
        byId<HTMLButtonElement>('editor-text-zoom-in').disabled = zoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1];
        byId('editor-text-zoom').textContent = `${Math.round(zoom * 100)}%`;
        root.setAttribute('aria-busy', String(isBusy));
    };

    /** One change at a time: the engine answers in the order in which it is asked, and the lines of a page change with every answer. */
    async function busy<T>(task: () => Promise<T>): Promise<T | undefined> {
        if (isBusy) return undefined;
        isBusy = true;
        refresh();
        try {
            return await task();
        } catch (e) {
            console.error(e);
            setStatus(e instanceof EditError && e.reason === 'line' ? 'This line could not be changed.' : 'The change could not be made.');
            return undefined;
        } finally {
            isBusy = false;
            refresh();
        }
    }

    const modelPage = (index: number) => model?.pages.find(page => page.pageIndex === index);

    async function viewInfo(index: number) {
        if (!infos.has(index)) infos.set(index, await client.info(index));
        return infos.get(index);
    }

    /** The lines of a page: those of the PDF, and the recognized ones of a scan. */
    async function readLines(index: number): Promise<ShownLine[]> {
        const [info, lines] = await Promise.all([viewInfo(index), client.lines(index)]);
        const recognized = modelPage(index);
        return [
            ...lines.map((line): ShownLine => ({ kind: 'pdf', line, box: line.box, text: line.text })),
            ...(recognized?.lines ?? []).flatMap((line, place): ShownLine[] => (line.words.length
                ? [{ kind: 'ocr', index: place, line, box: toViewRect(recognized, info.toView, line.box), text: lineText(line) }]
                : [])),
        ];
    }

    const place = (element: HTMLElement, { x, y, width, height }: Rect, grow = 0) => {
        Object.assign(element.style, {
            left: `${x * zoom - grow}px`, top: `${y * zoom - grow}px`, width: `${width * zoom + 2 * grow}px`, height: `${height * zoom + 2 * grow}px`,
        });
    };

    function drawLines(view: PageView) {
        // The line that the keyboard is on stays the one, though its button is made anew.
        const active = document.activeElement as HTMLElement | null;
        const focused = active?.classList.contains('editor-text-line') && view.layer.contains(active) ? active.dataset.order : undefined;
        view.layer.textContent = '';
        const recognized = modelPage(view.index);
        const info = infos.get(view.index);
        view.lines.forEach((shown, order) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'editor-text-line';
            button.dataset.kind = shown.kind;
            button.dataset.order = String(order);
            const obstacle = shown.kind === 'pdf' ? shown.line.obstacle : undefined;
            if (obstacle) button.dataset.obstacle = obstacle;
            button.title = obstacle ? OBSTACLES[obstacle] : shown.text;
            button.setAttribute('aria-label', `Change the text: ${shown.text}`);
            place(button, shown.box, 2);
            view.layer.append(button);

            if (shown.kind !== 'ocr' || !recognized || !info) return;
            // The words that the engine was not sure of.
            for (const word of shown.line.words) {
                if (word.corrected || word.confidence >= UNCERTAIN) continue;
                const mark = document.createElement('span');
                mark.className = 'editor-text-unsure';
                place(mark, toViewRect(recognized, info.toView, word.box));
                view.layer.append(mark);
            }
        });

        if (focused !== undefined) view.layer.querySelector<HTMLElement>(`[data-order="${focused}"]`)?.focus();

        const kind = host.getPages()?.[view.index]?.kind;
        const isUnread = !view.lines.length && (kind === 'scanned' || kind === 'mixed');
        view.element.querySelector('.editor-text-hint')?.remove();
        if (!isUnread) return;
        const hint = document.createElement('div');
        hint.className = 'editor-text-hint';
        hint.innerHTML = '<p>This page is a scan. Its text has to be recognized before it can be changed.</p>';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-semibold px-3 py-1.5 rounded-lg';
        button.textContent = 'Recognize Text';
        button.addEventListener('click', () => leave().then(left => left && host.recognize()));
        hint.append(button);
        view.element.append(hint);
    }

    function renderScale(view: PageView) {
        const { width, height } = client.sizes[view.index];
        const sharp = Math.min(window.devicePixelRatio || 1, 2);
        return Math.min(zoom * sharp, Math.sqrt(MOST_PIXELS / (width * height)));
    }

    /** Draws a page that is in sight, and puts its lines over it. */
    async function drawPage(view: PageView) {
        const turn = ++view.drawing;
        const [picture, lines] = await Promise.all([client.render(view.index, renderScale(view)), readLines(view.index)]);
        if (turn !== view.drawing || !view.isShown) return;
        view.canvas.width = picture.width;
        view.canvas.height = picture.height;
        view.canvas.getContext('2d').putImageData(new ImageData(picture.data as Uint8ClampedArray<ArrayBuffer>, picture.width, picture.height), 0, 0);
        view.lines = lines;
        drawLines(view);
    }

    const redraw = (index: number) => {
        const view = pages[index];
        if (!view?.isShown) return Promise.resolve();
        return drawPage(view).catch(e => console.error(`Page ${index + 1} could not be drawn.`, e));
    };
    /** After a change of a page, and of the other pages that the change reached. */
    const redrawWith = (index: number, shared?: SharedChange) => Promise.all([...new Set([index, ...(shared?.pages ?? [])])].map(redraw));

    function layout() {
        pages.forEach((view) => {
            const { width, height } = client.sizes[view.index];
            view.element.style.width = `${width * zoom}px`;
            view.element.style.height = `${height * zoom}px`;
        });
    }

    function buildPages() {
        list.textContent = '';
        observer?.disconnect();
        observer = new IntersectionObserver((entries) => {
            for (const entry of entries) {
                const view = pages[Number((entry.target as HTMLElement).dataset.page)];
                if (!view || view.isShown === entry.isIntersecting) continue;
                view.isShown = entry.isIntersecting;
                if (view.isShown) {
                    redraw(view.index);
                } else {
                    // Frees the picture of a page that is out of sight.
                    view.drawing++;
                    view.canvas.width = 0;
                    view.canvas.height = 0;
                    view.layer.textContent = '';
                }
            }
        }, { root: list, rootMargin: '60% 0px' });

        pages = client.sizes.map((_, index) => {
            const element = document.createElement('div');
            element.className = 'editor-text-page';
            element.dataset.page = String(index);
            element.setAttribute('aria-label', `Page ${index + 1}`);
            const canvas = document.createElement('canvas');
            const layer = document.createElement('div');
            layer.className = 'editor-text-layer';
            element.append(canvas, layer);
            list.append(element);
            return { index, element, canvas, layer, drawing: 0, isShown: false, lines: [] };
        });
        layout();
        pages.forEach(view => observer.observe(view.element));
    }

    /** Shows the pages at another size. The line that is typed in is saved first. */
    function setZoom(next: number) {
        if (!box && !isBusy) return applyZoom(next);
        return settle().then(() => { if (client && !box) applyZoom(next); });
    }

    function applyZoom(next: number) {
        const anchor = pages.find(view => view.element.offsetTop + view.element.offsetHeight > list.scrollTop) ?? pages[0];
        const within = anchor ? (list.scrollTop - anchor.element.offsetTop) / zoom : 0;
        zoom = next;
        layout();
        if (anchor) list.scrollTop = anchor.element.offsetTop + within * zoom;
        pages.filter(view => view.isShown).forEach(view => redraw(view.index));
        refresh();
    }

    /** The color of the paper next to a line, to type on. White when it cannot be told. */
    function paperAt(view: PageView, box: Rect) {
        try {
            const scale = view.canvas.width / (client.sizes[view.index].width || 1);
            const x = Math.max(0, Math.min(view.canvas.width - 1, Math.round((box.x - 3) * scale)));
            const y = Math.max(0, Math.min(view.canvas.height - 1, Math.round((box.y + box.height / 2) * scale)));
            const [red, green, blue] = view.canvas.getContext('2d').getImageData(x, y, 1, 1).data;
            return [red, green, blue] as Color;
        } catch {
            return [255, 255, 255] as Color;
        }
    }

    /** The color of the letters of a line of a scan, from the picture of the page. Black when it cannot be told. */
    function inkAt(view: PageView, box: Rect): Color {
        try {
            const scale = view.canvas.width / (client.sizes[view.index].width || 1);
            // With some paper around the line, which the letters are told from.
            const around = 8;
            const left = Math.max(0, Math.floor(box.x * scale) - around);
            const top = Math.max(0, Math.floor(box.y * scale) - around);
            const width = Math.min(view.canvas.width - left, Math.ceil(box.width * scale) + 2 * around);
            const height = Math.min(view.canvas.height - top, Math.ceil(box.height * scale) + 2 * around);
            const { data } = view.canvas.getContext('2d').getImageData(left, top, width, height);
            return makePatch({ width, height, data }, { x: around, y: around, width: width - 2 * around, height: height - 2 * around }).ink;
        } catch {
            return [0, 0, 0];
        }
    }

    const format = byId('editor-text-format');
    const fontSelect = byId<HTMLSelectElement>('editor-text-font');
    const sizeInput = byId<HTMLInputElement>('editor-text-size');
    const colorInput = byId<HTMLInputElement>('editor-text-color');

    /** Shows the look of the line that is typed in, to be changed. Without one, there is nothing to choose. */
    function showLook(look: Look | null, hasOwnFont = true) {
        for (const control of [fontSelect, sizeInput, colorInput]) control.disabled = !look;
        const own = fontSelect.querySelector<HTMLOptionElement>('option[value="own"]');
        // The letters of a scan are a picture: they have no font to keep.
        own.hidden = !hasOwnFont;
        own.disabled = !hasOwnFont;
        if (!look) return;
        fontSelect.value = look.font;
        sizeInput.value = String(Math.round(look.size * 10) / 10);
        colorInput.value = toHex(look.color);
    }

    /** Keep the input in the toolbar so it never covers the PDF preview. */
    let box: { input: HTMLInputElement; view: PageView; order: number; first: Look | null; look: Look | null; paper: Color } | null = null;
    let previewTimer: number;
    let renderingPreview = false;
    let revision = 0;
    const preview = document.createElement('canvas');
    preview.className = 'editor-text-preview';
    preview.setAttribute('aria-hidden', 'true');

    function clearPreview() {
        window.clearTimeout(previewTimer);
        revision++;
        preview.remove();
        preview.width = preview.height = 0;
    }

    function closeBox(isFocusKept = true) {
        if (!box) return;
        const { input, view, order } = box;
        clearPreview();
        view.layer.querySelector('[data-editing]')?.removeAttribute('data-editing');
        box = null;
        showLook(null);
        input.remove();
        if (isFocusKept) (view.layer.querySelector(`[data-order="${order}"]`) as HTMLElement | null)?.focus();
    }

    function openBox(view: PageView, order: number) {
        const shown = view.lines[order];
        if (!shown || isBusy) return;
        closeBox(false);
        if (shown.kind === 'pdf' && shown.line.obstacle && !shown.line.isHidden) {
            setStatus(OBSTACLES[shown.line.obstacle]);
            return;
        }
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'editor-text-box';
        input.value = shown.text;
        input.spellcheck = false;
        input.setAttribute('aria-label', 'Text of the line');
        // A line of a scan is typed as it will be written on the page, unless only its hidden text is changed.
        const isHidden = shown.kind === 'ocr' ? scanMode === 'hidden' : shown.line.isHidden;
        const recognized = modelPage(view.index);
        const info = infos.get(view.index);
        const points = shown.kind === 'pdf' ? shown.line.size
            : recognized && info ? coverOf(recognized, info.toView, shown.line, '').size : shown.box.height * 0.8;
        const paper = paperAt(view, shown.box);
        const first: Look | null = isHidden ? null : shown.kind === 'pdf'
            ? { font: 'own', size: points, color: [...shown.line.color] as Color }
            : { font: scanFont, size: points, color: inkAt(view, shown.box) };
        Object.assign(input.style, {
            // Text that is not drawn has no look of its own. It is shown as a note on the scan.
            background: isHidden ? '#fef9c3' : `rgb(${paper.join(', ')})`,
            color: '#111827',
        });
        if (shown.kind === 'pdf') {
            input.style.fontWeight = shown.line.isBold ? '700' : '400';
            input.style.fontStyle = shown.line.isItalic ? 'italic' : 'normal';
        }
        input.addEventListener('input', schedulePreview);
        input.addEventListener('keydown', (event) => {
            if (event.isComposing) return;
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                closeBox();
                setStatus('Click a line of text to change it.');
            } else if (event.key === 'Enter' || event.key === 'Tab') {
                event.preventDefault();
                commit(event.key === 'Tab' ? (event.shiftKey ? -1 : 1) : 0);
            } else if (event.key === 'F6' && first) {
                // To the font, the size and the color, for those who do not use a mouse.
                event.preventDefault();
                fontSelect.focus();
            }
        });
        input.addEventListener('blur', leaveBox);
        const selected = view.layer.querySelector<HTMLElement>(`[data-order="${order}"]`);
        selected?.setAttribute('data-editing', '');
        byId('editor-text-status').before(input);
        box = { input, view, order, first, look: first && { ...first }, paper };
        showLook(first, shown.kind === 'pdf');
        paintBox();
        input.focus();
        input.select();
        selected?.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
        setStatus(isHidden
            ? 'This text is not drawn on the page: it is what a search finds, and what is copied. Enter saves, Escape leaves it.'
            : shown.kind === 'ocr'
                ? 'The old letters are painted over, and what you type is written on the page. Enter saves, Escape leaves it.'
                : 'Enter saves, Escape leaves it. Tab goes to the next line.');
    }

    /**
     * Clicking elsewhere keeps what was typed. Not so the font, the size and the color:
     * they belong to the line. Where the focus went is looked at a moment later, because
     * not every browser tells it at once. And not while another window is in front: the
     * line is still open when this one is come back to.
     */
    function leaveBox() {
        const open = box;
        setTimeout(() => {
            if (!box || box !== open || !document.hasFocus()) return;
            const active = document.activeElement;
            if (active === box.input || format.contains(active)) return;
            commit(0, false);
        });
    }

    /** Shows what is typed with the font, the size and the color that were chosen, as near as the browser has them. */
    function paintBox() {
        if (!box?.look) return;
        const { input, view, order, look, paper } = box;
        const shown = view.lines[order];
        const kind = look.font !== 'own' ? look.font
            : shown?.kind === 'pdf' ? (shown.line.isMonospace ? 'mono' : shown.line.isSerif ? 'serif' : 'sans') : 'serif';
        input.style.fontFamily = FAMILIES[kind];
        // On dark paper, dark letters cannot be read while typing, and the same for light ones.
        input.style.color = isDark(paper) === isDark(look.color) ? (isDark(paper) ? '#ffffff' : '#111827') : `rgb(${look.color.join(', ')})`;
    }

    /** Whether the look of the line was chosen to be other than it was, and what of it. */
    function chosenLook(): Pick<LineChange, 'size' | 'color' | 'font'> {
        if (!box?.look || !box.first) return {};
        const { first, look } = box;
        return {
            ...(Math.abs(look.size - first.size) > 0.05 && { size: look.size }),
            ...(look.color.some((part, index) => part !== first.color[index]) && { color: look.color }),
            ...(look.font !== first.font && { font: look.font }),
        };
    }

    function visibleEdit(shown: ShownLine, view: PageView, text: string): Edit {
        const chosen = chosenLook();
        const page = view.index;
        if (shown.kind === 'pdf') return { kind: 'line', page, line: shown.line.index, change: { text, ...chosen } };
        const cover = coverOf(modelPage(page), infos.get(page).toView, shown.line, text);
        if (chosen.size) cover.originalSize = cover.size;
        for (const other of view.lines) {
            const area = other.box;
            if (area.x >= shown.box.x + shown.box.width && area.y < shown.box.y + shown.box.height
                && area.y + area.height > shown.box.y) {
                cover.rightEdge = Math.min(cover.rightEdge ?? Infinity, area.x - 2);
            }
        }
        const font = box.look.font === 'own' ? scanFont : box.look.font;
        return { kind: 'cover', page, cover: { ...cover, ...chosen, font } };
    }

    function schedulePreview() {
        if (!box?.look) return;
        const open = box;
        const { view, input, order } = open;
        const shown = view.lines[order];
        const text = input.value.replace(/\s+/g, ' ').trim();
        if (text === shown.text && !Object.keys(chosenLook()).length) {
            clearPreview();
            setStatus('Enter saves, Escape leaves it. Tab goes to the next line.');
            return;
        }
        window.clearTimeout(previewTimer);
        const turn = ++revision;
        const engine = client;
        const edit = visibleEdit(shown, view, text);
        const current = () => turn === revision && box === open && client === engine;
        setStatus('Updating preview…');
        const render = async () => {
            if (!current()) return;
            // A slow page should not queue a separate PDF rewrite for every pause in typing.
            if (renderingPreview) {
                previewTimer = window.setTimeout(render, 100);
                return;
            }
            renderingPreview = true;
            try {
                const scale = renderScale(view);
                let result = await engine.preview(edit, scale);
                if (!current()) return;
                if (result.outcome.status === 'font' && await loadFont(result.outcome.need, engine)) {
                    if (!current()) return;
                    result = await engine.preview(edit, scale);
                }
                if (!current()) return;
                const { picture, outcome } = result;
                if (!picture || outcome.status !== 'done') {
                    clearPreview();
                    setStatus(outcome.status === 'refused' ? OBSTACLES[outcome.reason] : 'No matching font is available.');
                    return;
                }
                preview.width = picture.width;
                preview.height = picture.height;
                preview.getContext('2d').putImageData(new ImageData(picture.data as Uint8ClampedArray<ArrayBuffer>, picture.width, picture.height), 0, 0);
                view.layer.before(preview);
                const note = describeOutcome(outcome, Boolean(chosenLook().font) || shown.kind === 'ocr');
                setStatus(`Preview · ${note === 'Changed.' ? '' : note + ' '}Enter saves, Escape cancels.`);
            } catch {
                if (!current()) return;
                clearPreview();
                setStatus('Preview unavailable. Press Enter to try applying this change.');
            } finally {
                if (engine === client) renderingPreview = false;
            }
        };
        previewTimer = window.setTimeout(render, 300);
    }

    /** Loads the font that a change asks for. Resolves with its size in bytes, or 0 when this app does not have such a font. */
    async function loadFont(need: FontNeed, engine = client) {
        // A build can leave out the serif and the monospaced fonts. Then the line is written with the plain one.
        const font = pickFont(need.group, need.isBold, need.isItalic)
            ?? (need.group === 'serif' || need.group === 'mono' ? pickFont('latin', need.isBold, need.isItalic) : null);
        if (!font) return 0;
        setStatus('Loading a font...');
        const bytes = await (await fetchFile(font.url)).arrayBuffer();
        // Read before the bytes are handed to the engine: they are gone from here then.
        const size = bytes.byteLength;
        if (engine !== client) return 0;
        await engine.addFont(fontKey(need), bytes);
        return size;
    }

    /** A font becomes part of the PDF whole. This tells of the large ones, such as those for Chinese, with the change that brought them. */
    let fontNote = '';

    /** The line that was clicked, with the place where it is on its page. */
    function lineAt(event: Event) {
        const button = (event.target as HTMLElement).closest<HTMLElement>('.editor-text-line');
        const view = pages[Number(button?.closest<HTMLElement>('.editor-text-page')?.dataset.page)];
        const order = Number(button?.dataset.order);
        return button && view?.lines[order] ? { view, order, at: view.lines[order].box } : null;
    }

    /** Opens a line to type in. The line that is typed in at that time is saved first. */
    function openLine(clicked: ReturnType<typeof lineAt>) {
        if (!clicked) return;
        const { view, at } = clicked;
        if (!box && !isBusy) {
            openBox(view, clicked.order);
            return;
        }
        // Saving can change the lines of the page. So the line is looked for by its place.
        settle().then(() => {
            if (!client || box) return;
            const order = view.lines.findIndex(line => Math.abs(line.box.x - at.x) < 3 && Math.abs(line.box.y - at.y) < 3);
            if (order >= 0) openBox(view, order);
        });
    }

    /** Makes a change of the PDF, with a font of this site when the engine asks for one. */
    async function applyEdit(edit: Edit): Promise<EditOutcome> {
        let outcome = await client.apply(edit);
        const loaded = outcome.status === 'font' ? await loadFont(outcome.need) : 0;
        if (loaded) outcome = await client.apply(edit);
        fontNote = outcome.status === 'done' && loaded > LARGE_FONT ? ` The font makes the PDF about ${Math.round(loaded / 1_000_000)} MB larger.` : '';
        return outcome;
    }

    /**
     * The changed text was part of a group that other pages draw too, such as a letterhead,
     * so it is gone from them. Asks whether that is wanted, and writes the new text on them.
     * When it is not, or cannot be done, the change is taken back. Resolves with whether it stays.
     */
    async function changeShared(shared: SharedChange) {
        const count = shared.pages.length;
        let made = 1;
        const isWanted = await host.confirm(
            `This text is in a part of the page that ${count === 1 ? 'one other page shows' : `${count} other pages show`} too, such as a letterhead. It can only be changed on all of them at once.`,
            'Change It on All Pages?', 'Change on All',
        );
        let isDone = isWanted;
        if (isWanted) {
            setStatus('Changing the other pages...');
            for (const copy of shared.edits) {
                isDone = (await client.apply(copy)).status === 'done';
                if (!isDone) break;
                made++;
            }
        }
        if (isDone) return true;
        for (let index = 0; index < made; index++) await client.undo();
        setStatus(isWanted ? 'The text could not be written on all of the pages, so nothing was changed.' : 'Nothing was changed.');
        return false;
    }

    function record(step: Step) {
        steps.push(step);
        undone = [];
    }

    /** The change that is being made, when one is. What comes after it waits for it. */
    let pending: Promise<unknown> = Promise.resolve();

    /** Saves what was typed, and then opens the line that is this many places further. */
    function commit(move: number, isFocusKept = true) {
        const made = save(move, isFocusKept);
        pending = made.catch(() => {});
        return made;
    }

    /** Saves the line that is typed in, and waits until the change is made. */
    async function settle() {
        if (box) await commit(0, false);
        await pending;
    }

    /** Leaves the line that is typed in as it was. Tells whether something that was typed is lost by that. */
    function dropBox() {
        if (!box) return false;
        const { input, view, order } = box;
        const isTyped = input.value.replace(/\s+/g, ' ').trim() !== (view.lines[order]?.text ?? '').replace(/\s+/g, ' ').trim();
        closeBox(false);
        return isTyped;
    }

    async function save(move: number, isFocusKept: boolean) {
        if (!box) return;
        const draft = box;
        let overflow = false;
        const { input, view, order } = box;
        const shown = view.lines[order];
        const text = input.value.replace(/\s+/g, ' ').trim();
        const chosen = chosenLook();
        const edit = shown && (shown.kind === 'pdf' || scanMode === 'page') ? visibleEdit(shown, view, text) : null;
        closeBox(isFocusKept && !move);
        if (shown && (text !== shown.text.replace(/\s+/g, ' ').trim() || Object.keys(chosen).length)) {
            await busy(async () => {
                if (shown.kind === 'ocr') {
                    const recognized = modelPage(view.index);
                    let note = '';
                    if (edit?.kind === 'cover') {
                        // A picture does not tell its font. The one that was chosen last is the best guess for the next line.
                        scanFont = edit.cover.font;
                        const outcome = await applyEdit(edit);
                        if (outcome.status === 'done') {
                            // The line is text of the PDF now. Its recognized words go, or a search would find it twice.
                            recognized.lines[shown.index] = { ...shown.line, words: [] };
                            record({ kind: 'scan', page: view.index, index: shown.index, before: shown.line, edit });
                            await redraw(view.index);
                            setStatus(`${describeCover(outcome, Boolean(text))}${fontNote}`);
                            return;
                        }
                        if (outcome.status === 'refused' && (outcome.reason === 'page' || outcome.reason === 'overflow')) {
                            overflow = outcome.reason === 'overflow';
                            setStatus(OBSTACLES[outcome.reason]);
                            return;
                        }
                        note = NOT_DRAWN[outcome.status === 'font' ? 'font' : outcome.reason] ?? NOT_DRAWN.script;
                    }
                    const after = rewriteLine(shown.line, text);
                    recognized.lines[shown.index] = after;
                    record({ kind: 'ocr', page: view.index, index: shown.index, before: shown.line, after });
                    view.lines = await readLines(view.index);
                    drawLines(view);
                    setStatus(note
                        ? `${note} Only the text that a search finds was changed.`
                        : text ? 'Changed. This text is not drawn: it is what a search finds.' : 'Removed.');
                    return;
                }
                const outcome = await applyEdit(edit);
                if (outcome.status === 'done') {
                    const { shared } = outcome;
                    if (shared && !await changeShared(shared)) {
                        await redrawWith(view.index, shared);
                        return;
                    }
                    record({ kind: 'pdf', page: view.index, edit, ...(shared && { shared }) });
                    await redrawWith(view.index, shared);
                    const where = shared ? ` On ${shared.pages.length + 1} pages.` : '';
                    setStatus(`${text ? describeOutcome(outcome, Boolean(chosen.font && chosen.font !== 'own')) : 'Removed.'}${where}${fontNote}`);
                } else if (outcome.status === 'font') {
                    setStatus('The font of this line does not have all of these letters, and this app has no font that does.');
                } else {
                    overflow = outcome.reason === 'overflow';
                    setStatus(`${OBSTACLES[outcome.reason]}${outcome.reason === 'letters' && outcome.letters ? ` ${[...new Set(outcome.letters)].join(' ')}` : ''}`);
                }
            });
        }
        if (overflow && client) {
            box = draft;
            byId('editor-text-status').before(input);
            view.layer.querySelector(`[data-order="${order}"]`)?.setAttribute('data-editing', '');
            showLook(box.look, shown.kind === 'pdf');
            input.focus();
            return;
        }
        if (!move) return;
        // The lines of the page may have changed, so the next one is looked for by its place.
        const next = view.lines[order + move] ? order + move : -1;
        if (next >= 0) openBox(view, next);
    }

    async function undo() {
        // What is typed and not saved is the last thing that was done: it goes first, and alone.
        if (dropBox()) return setStatus('What was typed was not kept.');
        await pending;
        return busy(async () => {
            const step = steps.pop();
            if (!step) return;
            const shared = step.kind === 'pdf' ? step.shared : undefined;
            // Writing the text on each of the other pages was a change of its own.
            if (step.kind !== 'ocr') for (let count = 1 + (shared?.edits.length ?? 0); count > 0; count--) await client.undo();
            if (step.kind !== 'pdf') modelPage(step.page).lines[step.index] = step.before;
            undone.push(step);
            await redrawWith(step.page, shared);
            pages[step.page]?.element.scrollIntoView({ block: 'nearest' });
            setStatus('The change was taken back.');
        });
    }

    async function redo() {
        await settle();
        if (box) return;
        await busy(async () => {
            const step = undone.pop();
            if (!step) return;
            if (step.kind !== 'ocr' && (await applyEdit(step.edit)).status !== 'done') return setStatus('The change could not be made again.');
            const shared = step.kind === 'pdf' ? step.shared : undefined;
            for (const copy of shared?.edits ?? []) await client.apply(copy);
            if (step.kind === 'ocr') modelPage(step.page).lines[step.index] = step.after;
            else if (step.kind === 'scan') modelPage(step.page).lines[step.index] = { ...step.before, words: [] };
            steps.push(step);
            await redrawWith(step.page, shared);
            pages[step.page]?.element.scrollIntoView({ block: 'nearest' });
            return setStatus('The change was made again.');
        });
    }

    /** The page that is at the top of what is shown, counted from 0. */
    const currentPage = () => Math.max(0, pages.findIndex(view => view.element.offsetTop + view.element.offsetHeight > list.scrollTop + 8));

    function close() {
        closeBox(false);
        renderingPreview = false;
        closing.abort();
        observer?.disconnect();
        observer = null;
        client?.close();
        client = null;
        pages = [];
        infos = new Map();
        model = null;
        opened = null;
        steps = [];
        undone = [];
        box = null;
        list.textContent = '';
        show(root, false);
        host.onEditing(false);
    }

    /** Leaves without keeping the changes, after asking when there are any. Resolves with whether it left. */
    async function leave() {
        if (!client) return true;
        if (steps.length && !await host.confirm(
            `You changed ${steps.length === 1 ? 'one line' : `${steps.length} lines`}. Leaving now loses ${steps.length === 1 ? 'that change' : 'those changes'}.`,
            'Discard the Changes?', 'Discard',
        )) return false;
        const page = currentPage();
        close();
        await session.showPage(page).catch(() => {});
        return true;
    }

    /** Hands the changed PDF to the editor. */
    /**
     * Does what a button of the bar is for, after the change that is being made. Until
     * it is done, the other buttons do nothing.
     */
    async function act(action: () => unknown) {
        if (isActing || !client) return;
        isActing = true;
        try {
            await pending;
            if (client) await action();
        } finally {
            isActing = false;
        }
    }

    async function finish() {
        // With the line that is typed in.
        await settle();
        if (!client || isBusy || box) return;
        if (!steps.length) {
            await leave();
            return;
        }
        const page = currentPage();
        const keep = { client, model, opened, hasPdfSteps: steps.some(step => step.kind !== 'ocr') };
        await host.work(async () => {
            if (!await host.mayChange(keep.opened)) return;
            isBusy = true;
            isSaving = true;
            refresh();
            setStatus('Saving the changes in the PDF...');
            try {
                let bytes = keep.hasPdfSteps ? await keep.client.save() : keep.opened;
                if (keep.model) {
                    const result = withoutEmptyLines(keep.model);
                    const applied = await applyTextLayer(bytes, result, { fixOrientation: false });
                    ({ bytes } = applied);
                    host.setResult({ ...result, pages: applied.pages });
                }
                if (signal.aborted) return;
                close();
                await session.replaceDocument(bytes, page);
            } finally {
                isBusy = false;
                isSaving = false;
                if (client) refresh();
            }
        });
    }

    async function enter() {
        if (client) return;
        await host.work(async () => {
            const bytes = await session.getBytes();
            if (inspectPdf(bytes).isEncrypted) throw new EditError('password', 'This PDF is protected. To change its text, remove the protection with the Decrypt tool first.');
            // The recognized text of scans is taken out for the time being: it is changed as words, and written anew at the end.
            const known = host.getResult() ?? await readStoredResult(bytes);
            model = known ? structuredClone(known) : null;
            opened = (model && await removeTextLayers(bytes, model.pages.map(page => page.pageIndex))) || bytes;
            const start = await session.currentPage().catch(() => 0);
            client = await openEditClient(session.engine, opened);
            if (signal.aborted) return close();

            closing = new AbortController();
            host.onEditing(true);
            show(root, true);
            const first = client.sizes[start] ?? client.sizes[0];
            // As wide as there is room, for a page of common size.
            const fit = (list.clientWidth - 48) / (first?.width || 600);
            zoom = ZOOM_STEPS.reduce((best, step) => (step <= Math.max(fit, ZOOM_STEPS[0]) ? step : best), ZOOM_STEPS[0]);
            steps = [];
            undone = [];
            // The choice is for scans whose text was recognized. Without one, there is nothing to choose.
            show(byId('editor-text-scan'), Boolean(model?.pages.some(page => page.lines.length)));
            buildPages();
            pages[start]?.element.scrollIntoView({ block: 'start' });
            setStatus('Click a line of text to change it.');
            refresh();

            // The mouse opens a line when its button goes down: the line that was typed in before is
            // saved then, which draws the lines anew, and a click needs the same line under both ends of it.
            list.addEventListener('mousedown', (event) => {
                const clicked = event.button === 0 ? lineAt(event) : null;
                if (!clicked) return;
                event.preventDefault();
                openLine(clicked);
            }, { signal: closing.signal });
            // The keyboard, and what reads the screen aloud, click without a mouse.
            list.addEventListener('click', (event) => { if (!event.detail) openLine(lineAt(event)); }, { signal: closing.signal });
            root.addEventListener('keydown', (event) => {
                if (box || !(event.ctrlKey || event.metaKey) || event.altKey) return;
                const key = event.key.toLowerCase();
                if (key === 'z' && !event.shiftKey) act(undo);
                else if (key === 'y' || (key === 'z' && event.shiftKey)) act(redo);
                else return;
                event.preventDefault();
            }, { signal: closing.signal });
        });
    }

    const step = (by: number) => {
        const at = ZOOM_STEPS.indexOf(zoom);
        const next = ZOOM_STEPS[Math.max(0, Math.min(ZOOM_STEPS.length - 1, (at < 0 ? 3 : at) + by))];
        if (next !== zoom && client) setZoom(next);
    };
    fontSelect.addEventListener('change', () => {
        if (!box?.look) return;
        box.look.font = fontSelect.value as FontChoice;
        paintBox();
        schedulePreview();
        box.input.focus();
    }, { signal });
    sizeInput.addEventListener('input', () => {
        const size = Number(sizeInput.value);
        if (!box?.look || !(size >= SMALLEST_SIZE && size <= LARGEST_SIZE)) return;
        box.look.size = size;
        paintBox();
        schedulePreview();
    }, { signal });
    colorInput.addEventListener('input', () => {
        if (!box?.look) return;
        box.look.color = fromHex(colorInput.value);
        paintBox();
        schedulePreview();
    }, { signal });
    colorInput.addEventListener('change', () => box?.input.focus(), { signal });
    format.addEventListener('keydown', (event) => {
        if (!box) return;
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            box.input.focus();
        } else if (event.key === 'Enter' && event.target !== fontSelect) {
            event.preventDefault();
            commit(0);
        }
    }, { signal });
    // Leaving the font, the size and the color for another part of the page keeps what was typed, as leaving the line does.
    format.addEventListener('focusout', leaveBox, { signal });

    const modeSelect = byId<HTMLSelectElement>('editor-text-scan-mode');
    scanMode = modeSelect.value === 'hidden' ? 'hidden' : 'page';
    modeSelect.addEventListener('change', () => {
        scanMode = modeSelect.value === 'hidden' ? 'hidden' : 'page';
        closeBox(false);
        setStatus(scanMode === 'page'
            ? 'A changed line of a scan is painted over, and written anew on the page.'
            : 'A changed line of a scan looks as before. Only the text that a search finds changes.');
    }, { signal });
    byId('editor-text-start').addEventListener('click', enter, { signal });
    // A click on a button of the bar does not take the focus from the line that is typed in:
    // the button itself tells what becomes of what was typed.
    byId('editor-text-bar').addEventListener('mousedown', (event) => {
        if ((event.target as HTMLElement).closest('button')) event.preventDefault();
    }, { signal });
    byId('editor-text-undo').addEventListener('click', () => act(undo), { signal });
    byId('editor-text-redo').addEventListener('click', () => act(redo), { signal });
    byId('editor-text-zoom-out').addEventListener('click', () => step(-1), { signal });
    byId('editor-text-zoom-in').addEventListener('click', () => step(1), { signal });
    byId('editor-text-cancel').addEventListener('click', () => {
        closeBox(false);
        act(leave);
    }, { signal });
    byId('editor-text-done').addEventListener('click', () => act(finish), { signal });
    signal.addEventListener('abort', () => { if (client) close(); });
    show(byId('editor-text-start'), true);
}
