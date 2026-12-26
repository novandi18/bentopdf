import { AnnotationMode } from 'pdfjs-dist';
import type { PDFPageProxy } from 'pdfjs-dist';
import { applyToPoint, applyToVector, invert } from './geometry.js';
import { MARK } from './text-layer.js';
import type { Matrix, Point } from './types.js';

export type Quality = 'fast' | 'balanced' | 'best';

/** Pixels per inch of the pictures that are recognized. Scanners use 300 for text. */
export const RESOLUTION: Record<Quality, number> = { fast: 200, balanced: 300, best: 400 };

const POINTS_PER_INCH = 72;
/** Larger pictures are slow and can be more than a phone or tablet has memory for. */
const MAX_PIXELS = 12_000_000;

export interface RenderedPage {
    canvas: HTMLCanvasElement;
    /** From pixels of the canvas to the coordinates used in the content of the PDF page. */
    imageToPdf: Matrix;
}

/** The corners of the place of a piece of text, in the coordinates of the page. */
export function textCorners(transform: number[], width: number, height: number): Point[] {
    const matrix = transform as Matrix;
    const length = ({ x, y }: Point) => Math.hypot(x, y) || 1;
    const along = applyToVector(matrix, { x: 1, y: 0 });
    const up = applyToVector(matrix, { x: 0, y: 1 });
    const right = { x: (along.x / length(along)) * width, y: (along.y / length(along)) * width };
    // From a little under the line, for letters like "p", to the top of the tall letters.
    const below = { x: (-up.x / length(up)) * height * 0.3, y: (-up.y / length(up)) * height * 0.3 };
    const above = { x: (up.x / length(up)) * height, y: (up.y / length(up)) * height };
    const origin = { x: matrix[4], y: matrix[5] };
    const add = (...points: Point[]) => points.reduce((sum, { x, y }) => ({ x: sum.x + x, y: sum.y + y }));
    return [add(origin, below), add(origin, below, right), add(origin, above, right), add(origin, above)];
}

/**
 * Paints over the text that the page has already, so that it is not recognized a
 * second time. Invisible text is not drawn in the first place, but pdf.js lists it with
 * the rest: that of this app is left out here, or its place on the scan would be
 * painted over.
 */
async function hideText(page: PDFPageProxy, context: CanvasRenderingContext2D, pdfToImage: Matrix) {
    const { items } = await page.getTextContent({ includeMarkedContent: true });
    const tags: string[] = [];
    context.fillStyle = '#ffffff';
    for (const item of items as any[]) {
        if (item.type === 'endMarkedContent') tags.pop();
        else if (item.type) tags.push(item.tag);
        else if (item.str.trim() && !tags.includes(MARK)) {
            const corners = textCorners(item.transform, item.width, item.height).map(corner => applyToPoint(pdfToImage, corner));
            context.beginPath();
            corners.forEach(({ x, y }, index) => (index ? context.lineTo(x, y) : context.moveTo(x, y)));
            context.closePath();
            context.fill();
        }
    }
}

/** Draws a page as it is shown, without notes and form fields, to recognize the text on it. */
export async function renderPage(page: PDFPageProxy, quality: Quality): Promise<RenderedPage> {
    const size = page.getViewport({ scale: 1 });
    const scale = Math.min(RESOLUTION[quality] / POINTS_PER_INCH, Math.sqrt(MAX_PIXELS / (size.width * size.height)));
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    await page.render({ canvas, viewport, annotationMode: AnnotationMode.DISABLE }).promise;

    const pdfToImage = viewport.transform as Matrix;
    await hideText(page, canvas.getContext('2d'), pdfToImage);
    return { canvas, imageToPdf: invert(pdfToImage) };
}
