import { rotation } from './geometry.js';
import type { Matrix } from './types.js';

/** A picture in shades of gray: 0 is black, 255 is white. */
export interface GrayImage {
    data: Uint8Array;
    width: number;
    height: number;
}

/** Scans are rarely tilted more. Larger angles are found by the detection of the orientation. */
const MAX_SKEW = 10;
const COARSE_STEP = 0.5;
const FINE_STEP = 0.05;
/** How much sharper the lines must be at the found angle than at most angles, to trust it. */
const MIN_SHARPNESS = 1.15;
/** Enough dots to see the lines, few enough to be fast. */
const MAX_DOTS = 40_000;
/** A page with less ink than this part of it has no lines of text to go by. */
const MIN_INK = 0.002;

/** The shade that best separates the dark from the light part of a picture (Otsu's method). */
export function findThreshold(data: Uint8Array) {
    const counts = new Float64Array(256);
    for (const value of data) counts[value]++;
    let total = 0;
    for (let shade = 0; shade < 256; shade++) total += shade * counts[shade];

    let best = 127;
    let bestSeparation = -1;
    let darkCount = 0;
    let darkTotal = 0;
    for (let shade = 0; shade < 256; shade++) {
        darkCount += counts[shade];
        darkTotal += shade * counts[shade];
        const lightCount = data.length - darkCount;
        if (!darkCount || !lightCount) continue;
        const difference = darkTotal / darkCount - (total - darkTotal) / lightCount;
        const separation = darkCount * lightCount * difference * difference;
        if (separation > bestSeparation) {
            bestSeparation = separation;
            best = shade;
        }
    }
    return best;
}

/**
 * How many degrees clockwise the lines of text on a picture are tilted. 0 when it has
 * no clear lines.
 *
 * Seen along the lines, the ink of a page of text is in sharp bands, with empty space
 * between them. Seen at any other angle, the bands blur. So the picture is looked at
 * from many angles, and the one with the sharpest bands is the tilt.
 */
export function estimateSkew({ data, width, height }: GrayImage) {
    const threshold = findThreshold(data);
    let darkCount = 0;
    for (const value of data) if (value <= threshold) darkCount++;
    // The ink is the smaller part, also on a page that is light on dark.
    const isInkDark = darkCount <= data.length / 2;
    const inkCount = isInkDark ? darkCount : data.length - darkCount;
    if (inkCount < data.length * MIN_INK) return 0;

    const step = Math.max(1, Math.floor(inkCount / MAX_DOTS));
    const xs: number[] = [];
    const ys: number[] = [];
    let seen = 0;
    for (let i = 0; i < data.length; i++) {
        if ((data[i] <= threshold) !== isInkDark) continue;
        if (seen++ % step) continue;
        xs.push(i % width);
        ys.push(Math.floor(i / width));
    }

    const margin = Math.ceil(width * Math.sin((MAX_SKEW * Math.PI) / 180)) + 1;
    const rows = new Float64Array(height + 2 * margin);
    const sharpness = (degrees: number) => {
        const sin = Math.sin((degrees * Math.PI) / 180);
        const cos = Math.cos((degrees * Math.PI) / 180);
        rows.fill(0);
        for (let i = 0; i < xs.length; i++) rows[Math.round(ys[i] * cos - xs[i] * sin) + margin]++;
        let sum = 0;
        for (const count of rows) sum += count * count;
        return sum;
    };
    const sharpest = (from: number, to: number, by: number) => {
        const scores: number[] = [];
        let best = from;
        let bestScore = -1;
        for (let degrees = from; degrees <= to + by / 2; degrees += by) {
            const score = sharpness(degrees);
            scores.push(score);
            if (score > bestScore) {
                bestScore = score;
                best = degrees;
            }
        }
        return { best, bestScore, scores };
    };

    const coarse = sharpest(-MAX_SKEW, MAX_SKEW, COARSE_STEP);
    const usual = coarse.scores.slice().sort((a, b) => a - b)[Math.floor(coarse.scores.length / 2)];
    if (coarse.bestScore < usual * MIN_SHARPNESS) return 0;
    const fine = sharpest(
        Math.max(-MAX_SKEW, coarse.best - COARSE_STEP), Math.min(MAX_SKEW, coarse.best + COARSE_STEP), FINE_STEP,
    );
    return Math.round(fine.best * 100) / 100 || 0;
}

/** A smaller copy of a canvas, of which no side is longer than the given number of pixels. */
export function shrink(canvas: HTMLCanvasElement, maxSide: number) {
    const scale = maxSide / Math.max(canvas.width, canvas.height);
    if (scale >= 1) return canvas;
    const small = document.createElement('canvas');
    small.width = Math.max(1, Math.round(canvas.width * scale));
    small.height = Math.max(1, Math.round(canvas.height * scale));
    const context = small.getContext('2d');
    context.imageSmoothingQuality = 'high';
    context.drawImage(canvas, 0, 0, small.width, small.height);
    return small;
}

export function toGray(canvas: HTMLCanvasElement, maxSide: number): GrayImage {
    const small = shrink(canvas, maxSide);
    const { data, width, height } = small.getContext('2d').getImageData(0, 0, small.width, small.height);
    const gray = new Uint8Array(width * height);
    for (let i = 0; i < gray.length; i++) {
        gray[i] = Math.round(0.299 * data[4 * i] + 0.587 * data[4 * i + 1] + 0.114 * data[4 * i + 2]);
    }
    return { data: gray, width, height };
}

/**
 * A copy of a canvas, turned clockwise, on white. Also returns how a place on the
 * canvas gets to its place on the copy.
 */
export function turn(canvas: HTMLCanvasElement, degrees: number): { canvas: HTMLCanvasElement; matrix: Matrix } {
    const { width, height, matrix } = rotation(canvas.width, canvas.height, degrees);
    const turned = document.createElement('canvas');
    turned.width = width;
    turned.height = height;
    const context = turned.getContext('2d');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, width, height);
    context.imageSmoothingQuality = 'high';
    context.setTransform(...matrix);
    context.drawImage(canvas, 0, 0);
    return { canvas: turned, matrix };
}

/** Gives the memory of a canvas back at once. Browsers on phones allow only little of it. */
export function release(canvas: HTMLCanvasElement) {
    canvas.width = 0;
    canvas.height = 0;
}
