import type { Picture } from './edit-engine.js';

/**
 * To change text that is part of a picture, such as a scan, the old text is painted
 * over with the paper around it, and the new text is written on top. This makes that
 * paint, and tells the color of the ink.
 */

/** A part of a picture, in pixels. */
export interface Area { x: number; y: number; width: number; height: number }

export interface Patch {
    picture: Picture;
    /** The part of the picture that the patch covers: the area, cut to the picture. */
    area: Area;
    /** The color of the letters that were there. */
    ink: [number, number, number];
}

/** Rows above and below the text in which the paper is looked for. */
const BAND = 6;
/** Columns over which the paper is averaged, to each side. Hides the grain of single pixels. */
const SMOOTH = 4;
/** The share of the darkest pixels of a line that are taken as its ink. */
const INK_SHARE = 0.08;

const brightness = (data: Uint8ClampedArray, offset: number) => data[offset] * 0.299 + data[offset + 1] * 0.587 + data[offset + 2] * 0.114;

/**
 * The paper next to a row of pixels: for each column, the brightest pixel of a few rows.
 * The brightest, because the letters of the next line may reach into those rows.
 */
function paperRow(picture: Picture, left: number, width: number, firstRow: number, lastRow: number) {
    const colors = new Float32Array(width * 3);
    const from = Math.max(0, Math.min(firstRow, lastRow));
    const to = Math.min(picture.height - 1, Math.max(firstRow, lastRow));
    for (let column = 0; column < width; column++) {
        let best = -1;
        let bestOffset = -1;
        for (let row = from; row <= to; row++) {
            const offset = (row * picture.width + left + column) * 4;
            const value = brightness(picture.data, offset);
            if (value > best) {
                best = value;
                bestOffset = offset;
            }
        }
        const source = bestOffset < 0 ? [255, 255, 255] : picture.data.subarray(bestOffset, bestOffset + 3);
        colors.set(source, column * 3);
    }
    // Averaged over neighboring columns: a patch of single columns would show as stripes.
    const smooth = new Float32Array(width * 3);
    for (let column = 0; column < width; column++) {
        const start = Math.max(0, column - SMOOTH);
        const end = Math.min(width - 1, column + SMOOTH);
        for (let channel = 0; channel < 3; channel++) {
            let sum = 0;
            for (let other = start; other <= end; other++) sum += colors[other * 3 + channel];
            smooth[column * 3 + channel] = sum / (end - start + 1);
        }
    }
    return smooth;
}

/**
 * Paint for an area of a picture: the paper above the area at its top, the paper below
 * it at its bottom, and a smooth change between. A shadow or a color that runs across
 * the page goes on through the patch.
 */
export function makePatch(picture: Picture, wanted: Area): Patch {
    const x = Math.max(0, Math.floor(wanted.x));
    const y = Math.max(0, Math.floor(wanted.y));
    const width = Math.max(1, Math.min(picture.width - x, Math.ceil(wanted.x + wanted.width) - x));
    const height = Math.max(1, Math.min(picture.height - y, Math.ceil(wanted.y + wanted.height) - y));

    const hasAbove = y > 0;
    const hasBelow = y + height < picture.height;
    const above = paperRow(picture, x, width, y - BAND, y - 1);
    const below = paperRow(picture, x, width, y + height, y + height + BAND - 1);
    // At the edge of the picture there is paper on one side only.
    const top = hasAbove ? above : below;
    const bottom = hasBelow ? below : above;

    const data = new Uint8ClampedArray(width * height * 4);
    for (let row = 0; row < height; row++) {
        const share = height > 1 ? row / (height - 1) : 0.5;
        for (let column = 0; column < width; column++) {
            const offset = (row * width + column) * 4;
            for (let channel = 0; channel < 3; channel++) {
                data[offset + channel] = top[column * 3 + channel] * (1 - share) + bottom[column * 3 + channel] * share;
            }
            data[offset + 3] = 255;
        }
    }

    // The ink: the darkest pixels of the area, when they are clearly darker than the paper.
    const values: { value: number; offset: number }[] = [];
    for (let row = y; row < y + height; row++) {
        for (let column = x; column < x + width; column++) {
            const offset = (row * picture.width + column) * 4;
            values.push({ value: brightness(picture.data, offset), offset });
        }
    }
    values.sort((a, b) => a.value - b.value);
    const darkest = values.slice(0, Math.max(1, Math.round(values.length * INK_SHARE)));
    const sum = [0, 0, 0];
    for (const { offset } of darkest) for (let channel = 0; channel < 3; channel++) sum[channel] += picture.data[offset + channel];
    const ink = sum.map(value => Math.round(value / darkest.length)) as [number, number, number];
    const paper = (brightness(top as unknown as Uint8ClampedArray, 0) + brightness(bottom as unknown as Uint8ClampedArray, 0)) / 2;
    const isInk = paper - (ink[0] * 0.299 + ink[1] * 0.587 + ink[2] * 0.114) > 40;

    return { picture: { width, height, data }, area: { x, y, width, height }, ink: isInk ? ink : [0, 0, 0] };
}
