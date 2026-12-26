import { AnnotationMode, OPS } from 'pdfjs-dist';
import type { PDFPageProxy } from 'pdfjs-dist';
import { compose, IDENTITY, transformBox } from './geometry.js';
import { MARK } from './text-layer.js';
import type { Matrix, PageInfo, PageKind } from './types.js';

/** Fewer visible characters than this are not the text of a page: a page number, a stamp. */
const HARDLY_ANY_TEXT = 10;
/** A page that is nearly all picture is a scan also with a line of text, such as a header that was added. */
const LITTLE_TEXT = 50;
const NEARLY_ALL = 0.5;
/** Pictures that cover less of the page are logos and the like. */
const LARGE_PICTURES = 0.2;
/** Invisible text of fewer characters is not from OCR. */
const HARDLY_ANY_INVISIBLE_TEXT = 10;

/** The page is divided into this many rows and columns, to see how much of it pictures cover. */
const GRID = 40;

const INVISIBLE = 3;
const INVISIBLE_AND_CLIP = 7;

export interface PageContent {
    textLength: number;
    /** Number of characters of invisible text. */
    hiddenLength: number;
    /** Those of them that this app added. */
    ownLength: number;
    imageCoverage: number;
}

export function classify({ textLength, hiddenLength, ownLength, imageCoverage }: PageContent): PageKind {
    if (ownLength > 0) return 'recognized';
    if (hiddenLength >= HARDLY_ANY_INVISIBLE_TEXT && hiddenLength > textLength) return 'recognized';
    if (imageCoverage >= NEARLY_ALL && textLength < LITTLE_TEXT) return 'scanned';
    if (imageCoverage >= LARGE_PICTURES) return textLength < HARDLY_ANY_TEXT ? 'scanned' : 'mixed';
    return textLength < HARDLY_ANY_TEXT ? 'blank' : 'text';
}

interface State {
    matrix: Matrix;
    isInvisible: boolean;
}

const tagName = (tag: unknown) => (typeof tag === 'string' ? tag : (tag as { name?: string })?.name);

/** What is on a page, from the list of the steps that draw it. */
export function readContent(fnArray: ArrayLike<number>, argsArray: ArrayLike<any>, view: number[]): PageContent {
    const [left, bottom, right, top] = view;
    const covered = new Uint8Array(GRID * GRID);
    const content: PageContent = { textLength: 0, hiddenLength: 0, ownLength: 0, imageCoverage: 0 };

    let state: State = { matrix: IDENTITY, isInvisible: false };
    const saved: State[] = [];
    const tags: string[] = [];

    // A picture fills the square from 0 to 1 of the coordinate system it is drawn in.
    const cover = () => {
        const box = transformBox(state.matrix, { x0: 0, y0: 0, x1: 1, y1: 1 });
        const column = (x: number) => ((x - left) / (right - left)) * GRID;
        const row = (y: number) => ((y - bottom) / (top - bottom)) * GRID;
        // A cell counts when its middle is covered.
        const from = (value: number) => Math.max(0, Math.ceil(value - 0.5));
        const to = (value: number) => Math.min(GRID - 1, Math.floor(value - 0.5));
        for (let y = from(row(box.y0)); y <= to(row(box.y1)); y++) {
            for (let x = from(column(box.x0)); x <= to(column(box.x1)); x++) covered[y * GRID + x] = 1;
        }
    };

    for (let i = 0; i < fnArray.length; i++) {
        const args = argsArray[i];
        switch (fnArray[i]) {
            case OPS.save:
            case OPS.beginGroup:
                saved.push({ ...state });
                break;
            case OPS.restore:
            case OPS.endGroup:
            case OPS.paintFormXObjectEnd:
                state = saved.pop() ?? state;
                break;
            case OPS.transform:
                state.matrix = compose(Array.from(args as ArrayLike<number>) as Matrix, state.matrix);
                break;
            case OPS.paintFormXObjectBegin:
                saved.push({ ...state });
                if (args[0]) state.matrix = compose(Array.from(args[0] as ArrayLike<number>) as Matrix, state.matrix);
                break;
            case OPS.setTextRenderingMode:
                state.isInvisible = args[0] === INVISIBLE || args[0] === INVISIBLE_AND_CLIP;
                break;
            case OPS.beginMarkedContent:
            case OPS.beginMarkedContentProps:
                tags.push(tagName(args?.[0]));
                break;
            case OPS.endMarkedContent:
                tags.pop();
                break;
            case OPS.showText: {
                // Numbers between the characters are distances.
                const characters = (args[0] as any[]).filter(glyph => typeof glyph === 'object' && glyph?.unicode?.trim()).length;
                if (!state.isInvisible) content.textLength += characters;
                else {
                    content.hiddenLength += characters;
                    if (tags.includes(MARK)) content.ownLength += characters;
                }
                break;
            }
            case OPS.paintImageXObject:
            case OPS.paintInlineImageXObject:
            case OPS.paintImageMaskXObject:
                cover();
                break;
        }
    }
    content.imageCoverage = covered.reduce((sum, cell) => sum + cell, 0) / covered.length;
    return content;
}

export async function analyzePage(page: PDFPageProxy): Promise<PageInfo> {
    // Without the notes and form fields: those are not part of the page.
    const { fnArray, argsArray } = await page.getOperatorList({ annotationMode: AnnotationMode.DISABLE });
    const content = readContent(fnArray, argsArray, page.view);
    return {
        pageIndex: page.pageNumber - 1,
        kind: classify(content),
        textLength: content.textLength,
        imageCoverage: content.imageCoverage,
        isOwn: content.ownLength > 0,
    };
}
