import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { compose, invert } from './geometry.js';
import { findSuspects, UNCERTAIN } from './messages.js';
import type { Suspect } from './messages.js';
import { release } from './preprocess.js';
import { renderPage } from './render.js';
import type { RenderedPage } from './render.js';
import type { Matrix, OcrResult } from './types.js';

/** Pixels of the picture around the line, so that it is clear where on the page it is. */
const MARGIN = 24;
/** The picture of a line is not shown larger than this, in pixels of the screen. */
const MAX_WIDTH = 900;

const button = (name: string, label: string, style = 'bg-gray-700 hover:bg-gray-600') =>
    `<button type="button" data-review="${name}" class="btn ${style} text-white text-sm font-semibold px-3 py-2 rounded-lg disabled:opacity-50">${label}</button>`;

const reviewHTML = `
    <div class="ocr-review bg-gray-900 border border-gray-700 rounded-lg p-4 space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-3">
            <h4 class="font-semibold text-white">Check Uncertain Words</h4>
            <label class="flex items-center gap-2 text-xs text-gray-400">Show words below
                <input type="range" data-review="threshold" min="30" max="95" step="5" value="${UNCERTAIN}">
                <span data-review="threshold-value" class="w-8 text-gray-200">${UNCERTAIN}%</span>
            </label>
        </div>
        <p data-review="status" class="text-sm text-gray-300" role="status"></p>
        <div data-review="editor" class="space-y-3">
            <div class="overflow-x-auto bg-white rounded-md"><canvas data-review="picture" class="block"></canvas></div>
            <div class="flex flex-wrap items-center gap-2">
                <input type="text" data-review="text" dir="auto" autocomplete="off" spellcheck="false" aria-label="The word as it should be"
                    class="flex-1 min-w-40 bg-gray-700 border border-gray-600 text-white rounded-lg p-2">
                ${button('save', 'Save', 'bg-indigo-600 hover:bg-indigo-700')}
                ${button('previous', 'Previous')}
                ${button('next', 'Next')}
                ${button('accept-all', 'Accept All')}
            </div>
            <p class="text-xs text-gray-500">Enter saves the word and goes to the next one. Saving an empty box removes the word.</p>
        </div>
    </div>`;

export interface Review {
    /** Frees what the review holds. The corrections stay in the result. */
    destroy(): void;
}

/**
 * Shows the words that the engine was not sure of, one at a time, on the picture of
 * their line, to be corrected. The corrections are made in the result itself.
 */
export function mountReview(container: HTMLElement, bytes: Uint8Array | ArrayBuffer, result: OcrResult, onChange: () => void): Review {
    container.innerHTML = reviewHTML;
    const find = <T extends HTMLElement = HTMLButtonElement>(name: string) => container.querySelector<T>(`[data-review="${name}"]`);
    const input = find<HTMLInputElement>('text');
    const threshold = find<HTMLInputElement>('threshold');
    const picture = find<HTMLCanvasElement>('picture');

    let suspects: Suspect[] = [];
    let index = 0;
    let isDestroyed = false;
    let pdf: Promise<PDFDocumentProxy> | null = null;
    let shown: { pageIndex: number; rendered: RenderedPage } | null = null;
    let drawing = Promise.resolve();

    const getPicture = async (pageIndex: number) => {
        if (shown?.pageIndex === pageIndex) return shown.rendered;
        // A copy: pdf.js takes the bytes it is given away.
        pdf ??= pdfjsLib.getDocument({ data: new Uint8Array(bytes).slice() }).promise;
        const rendered = await renderPage(await (await pdf).getPage(pageIndex + 1), 'fast');
        if (shown) release(shown.rendered.canvas);
        shown = { pageIndex, rendered };
        return rendered;
    };

    const draw = async ({ page, line, word }: Suspect) => {
        const rendered = await getPicture(page.pageIndex);
        if (isDestroyed || suspects[index]?.word !== word) return;
        // From the picture that was recognized, which may have been turned, to this one.
        const toRendered = compose(page.imageToPdf, invert(rendered.imageToPdf));
        const width = line.box.x1 - line.box.x0 + 2 * MARGIN;
        const height = line.box.y1 - line.box.y0 + 2 * MARGIN;
        const scale = Math.min(1, MAX_WIDTH / width);
        const toPicture: Matrix = [scale, 0, 0, scale, -scale * (line.box.x0 - MARGIN), -scale * (line.box.y0 - MARGIN)];

        picture.width = Math.round(width * scale);
        picture.height = Math.round(height * scale);
        const context = picture.getContext('2d');
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, picture.width, picture.height);
        context.setTransform(...compose(invert(toRendered), toPicture));
        context.drawImage(rendered.canvas, 0, 0);
        context.setTransform(...toPicture);
        context.strokeStyle = '#dc2626';
        context.lineWidth = 3 / scale;
        context.strokeRect(word.box.x0 - 3, word.box.y0 - 3, word.box.x1 - word.box.x0 + 6, word.box.y1 - word.box.y0 + 6);
    };

    const show = () => {
        suspects = findSuspects(result, Number(threshold.value));
        index = Math.max(0, Math.min(index, suspects.length - 1));
        const current = suspects[index];
        find<HTMLElement>('editor').classList.toggle('hidden', !current);
        find<HTMLElement>('threshold-value').textContent = `${threshold.value}%`;
        if (!current) {
            find<HTMLElement>('status').textContent = 'No uncertain words are left.';
            return;
        }
        find<HTMLElement>('status').textContent = `Word ${index + 1} of ${suspects.length}, on page ${current.page.pageIndex + 1}. `
            + `The engine is ${Math.round(current.word.confidence)}% sure of it.`;
        find('previous').disabled = index === 0;
        find('next').disabled = index === suspects.length - 1;
        input.value = current.word.text;
        input.select();
        // One after the other: the pictures of two pages are not drawn at the same time.
        drawing = drawing.then(() => draw(current)).catch(e => console.error('The picture of the line could not be drawn.', e));
    };

    const save = () => {
        const current = suspects[index];
        if (!current) return;
        current.word.text = input.value.trim();
        current.word.corrected = true;
        current.word.confidence = 100;
        onChange();
        // The word is no longer in the list, so the next one takes its place.
        show();
    };

    find('save').addEventListener('click', save);
    input.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        save();
    });
    find('previous').addEventListener('click', () => { index--; show(); });
    find('next').addEventListener('click', () => { index++; show(); });
    find('accept-all').addEventListener('click', () => {
        suspects.forEach(({ word }) => { word.corrected = true; });
        onChange();
        show();
    });
    threshold.addEventListener('input', () => { index = 0; show(); });
    show();

    return {
        destroy() {
            isDestroyed = true;
            if (shown) release(shown.rendered.canvas);
            pdf?.then(opened => opened.destroy()).catch(() => {});
            container.textContent = '';
        },
    };
}
