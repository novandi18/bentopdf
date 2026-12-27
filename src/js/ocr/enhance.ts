import type { GrayImage } from './preprocess.js';

/**
 * Prepares the picture of a page before it is recognized: evens out the light, takes
 * away what lies around the page, takes away grain. Each step is only used where
 * bench/ shows that the engines read better with it: see chooseSteps.
 *
 * level: makes the paper white everywhere, so that a shadow is not taken for ink.
 * border: makes the table or scanner lid around the page white.
 * median: takes away grain and dust, at the cost of the finest lines.
 */
export type EnhanceStep = 'level' | 'border' | 'median';

/** auto: the steps that the picture needs. A list: these steps, whatever the picture is like. */
export type Enhance = 'auto' | 'off' | EnhanceStep[];

/** What a picture of a page is like, as far as that decides how it is prepared. */
export interface PictureStats {
    /** How much the shade of the pixels of the paper wavers, in shades of gray. About 0 for a clean scan. */
    noise: number;
    /** How much darker the darkest paper is than the lightest, 0 to 1. */
    shade: number;
    /** The part of the picture that is a dark border around the page, 0 to 1. */
    border: number;
    /** From the shade of the ink to that of the paper, in shades of gray. */
    contrast: number;
}

/** The picture is looked at in this many squares along its longest side. */
const CELLS = 96;
const MIN_CELL = 8;
/** The paper of a square is what the lightest tenth of it is like, the ink what the darkest twentieth is like. */
const PAPER_PART = 0.9;
const INK_PART = 0.05;
/** A square this much darker than the page is not paper, when it also touches the edge. */
const BORDER_SHADE = 0.5;
/** Squares with ink this much darker than their paper, measured in the light of the page, have text. */
const TEXT_CONTRAST = 0.25;
/** Where the page begins, its paper is at least this much lighter than the border beside it. */
const PAGE_EDGE = 1.4;
/** Darker places are not made lighter by more than this, or their grain would turn into dots. */
const MAX_GAIN = 4;
/** Less grain than this does the engines no harm. */
const MIN_NOISE = 3;
/** Paper that is this much darker in one place than in another is in a shadow. */
const MIN_SHADE = 0.15;
/** A border that is a smaller part of the picture than this is not worth the work. */
const MIN_BORDER = 0.01;
/** Every third pixel in both directions tells enough about the grain. */
const NOISE_STEP = 3;

/** The light and the dark of each square of a picture. */
export interface Grid {
    columns: number;
    rows: number;
    /** Sides of a square in pixels. */
    cell: number;
    /** The shade of the paper in each square, as it was measured. */
    light: Float32Array;
    /** The shade of the darkest part of each square. */
    dark: Float32Array;
}

/** The shade under which the given part of the pixels lies. */
function shadeAt(counts: Uint32Array, total: number, part: number) {
    let seen = 0;
    for (let shade = 0; shade < 256; shade++) {
        seen += counts[shade];
        if (seen >= total * part) return shade;
    }
    return 255;
}

function partOf(values: ArrayLike<number>, part: number) {
    const sorted = Array.from(values).sort((a, b) => a - b);
    return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * part))] : 0;
}

export function readGrid({ data, width, height }: GrayImage): Grid {
    const cell = Math.max(MIN_CELL, Math.round(Math.max(width, height) / CELLS));
    const columns = Math.ceil(width / cell);
    const rows = Math.ceil(height / cell);
    const light = new Float32Array(columns * rows);
    const dark = new Float32Array(columns * rows);
    const counts = new Uint32Array(256);
    for (let row = 0; row < rows; row++) {
        const bottom = Math.min(height, (row + 1) * cell);
        for (let column = 0; column < columns; column++) {
            const right = Math.min(width, (column + 1) * cell);
            counts.fill(0);
            for (let y = row * cell; y < bottom; y++) {
                for (let i = y * width + column * cell, end = y * width + right; i < end; i++) counts[data[i]]++;
            }
            const total = (bottom - row * cell) * (right - column * cell);
            light[row * columns + column] = shadeAt(counts, total, PAPER_PART);
            dark[row * columns + column] = shadeAt(counts, total, INK_PART);
        }
    }
    return { columns, rows, cell, light, dark };
}

/** For each square, the largest or smallest of it and the squares around it, or their mean. */
function around({ columns, rows }: Grid, values: Float32Array, pick: (found: number, value: number) => number, start: number, isMean = false) {
    const result = new Float32Array(values.length);
    for (let row = 0; row < rows; row++) {
        for (let column = 0; column < columns; column++) {
            let found = start;
            let count = 0;
            for (let y = Math.max(0, row - 1); y <= Math.min(rows - 1, row + 1); y++) {
                for (let x = Math.max(0, column - 1); x <= Math.min(columns - 1, column + 1); x++) {
                    found = pick(found, values[y * columns + x]);
                    count++;
                }
            }
            result[row * columns + column] = isMean ? found / count : found;
        }
    }
    return result;
}

/**
 * The shade of the paper in each square, also under what is drawn on it: a square
 * that is full of ink, as in a large letter, gets the paper of the squares around it.
 */
export function findPaper(grid: Grid) {
    const widest = around(grid, grid.light, Math.max, 0);
    const filled = around(grid, widest, Math.min, 255);
    return around(grid, filled, (sum, value) => sum + value, 0, true);
}

/** The shade of the paper where the page is well lit. */
const lightOf = (paper: Float32Array) => partOf(paper, 0.8);

/** The squares beside a square, and the square itself when it is at the edge of the picture. */
function beside({ columns, rows }: Grid, index: number) {
    const column = index % columns;
    return [
        column > 0 ? index - 1 : index,
        column < columns - 1 ? index + 1 : index,
        index >= columns ? index - columns : index,
        index < columns * (rows - 1) ? index + columns : index,
    ];
}

/**
 * The squares that are not the page but what lies around it: 1 for each. They are
 * dark, have no text, and reach the edge of the picture through squares like them. A
 * dark picture on the page does not reach the edge. And where the border ends, the
 * page begins with a step in the light: the margin of a page in a deep shadow, which
 * is as dark, goes over into the page evenly, and is left as it is.
 */
export function findBorder(grid: Grid, paper: Float32Array) {
    const { columns, rows, light } = grid;
    const pageLight = lightOf(paper);
    // By the shade of each square as it was measured: that of the paper is smooth, and has no edge where the page begins.
    const isDark = (index: number) => light[index] < pageLight * BORDER_SHADE
        && light[index] - grid.dark[index] < pageLight * TEXT_CONTRAST;
    const border = new Uint8Array(columns * rows);
    const queue: number[] = [];
    const visit = (index: number) => {
        if (border[index] || !isDark(index)) return;
        border[index] = 1;
        queue.push(index);
    };
    for (let column = 0; column < columns; column++) {
        visit(column);
        visit((rows - 1) * columns + column);
    }
    for (let row = 0; row < rows; row++) {
        visit(row * columns);
        visit(row * columns + columns - 1);
    }
    while (queue.length) beside(grid, queue.pop()).forEach(visit);

    const steps: number[] = [];
    border.forEach((isBorder, index) => {
        if (!isBorder) return;
        for (const other of beside(grid, index)) if (!border[other]) steps.push(light[other] / Math.max(1, light[index]));
    });
    return partOf(steps, 0.5) >= PAGE_EDGE ? border : new Uint8Array(columns * rows);
}

/** How much the shade of the pixels wavers where nothing is drawn (after Immerkaer, with the median). */
export function measureNoise({ data, width, height }: GrayImage) {
    const counts = new Uint32Array(256);
    let total = 0;
    for (let y = 1; y < height - 1; y += NOISE_STEP) {
        for (let x = 1; x < width - 1; x += NOISE_STEP) {
            const i = y * width + x;
            // Zero on flat paper and on straight edges, whatever their shade.
            const wave = 4 * data[i] - 2 * (data[i - 1] + data[i + 1] + data[i - width] + data[i + width])
                + data[i - width - 1] + data[i - width + 1] + data[i + width - 1] + data[i + width + 1];
            counts[Math.min(255, Math.abs(wave))]++;
            total++;
        }
    }
    // Half of the pixels of even grain waver less than 0.6745 of its spread, and the sum above is 6 times the grain.
    return total ? shadeAt(counts, total, 0.5) / (0.6745 * 6) : 0;
}

export function measure(image: GrayImage, grid = readGrid(image), paper = findPaper(grid), border = findBorder(grid, paper)): PictureStats {
    // Not the squares in which the page begins: they are partly border.
    const isPage = (_: number, index: number) => !border[index] && !beside(grid, index).some(other => border[other]);
    const page = Array.from(paper).filter(isPage);
    const lightest = partOf(page, 0.9);
    // The ink is what is darkest in the squares that have any. Few squares do, on a page with little text.
    const ink = partOf(Array.from(grid.dark).filter(isPage), 0.03);
    return {
        noise: measureNoise(image),
        shade: lightest ? 1 - partOf(page, 0.1) / lightest : 0,
        border: border.length ? border.reduce((sum, isBorder) => sum + isBorder, 0) / border.length : 0,
        contrast: Math.max(0, lightest - ink),
    };
}

/** Calls back for each pixel with the shade of the paper there, which changes evenly from square to square. */
function eachPixel({ width, height }: GrayImage, { columns, rows, cell }: Grid, paper: Float32Array, change: (index: number, paper: number) => void) {
    const left = new Int32Array(width);
    const along = new Float32Array(width);
    for (let x = 0; x < width; x++) {
        const place = Math.min(columns - 1, Math.max(0, (x + 0.5) / cell - 0.5));
        left[x] = Math.min(columns - 2, Math.floor(place));
        along[x] = place - left[x];
    }
    const line = new Float32Array(columns);
    for (let y = 0; y < height; y++) {
        const place = Math.min(rows - 1, Math.max(0, (y + 0.5) / cell - 0.5));
        const top = Math.min(rows - 2, Math.floor(place));
        const down = place - top;
        for (let column = 0; column < columns; column++) {
            line[column] = paper[top * columns + column] * (1 - down) + paper[(top + 1) * columns + column] * down;
        }
        for (let x = 0; x < width; x++) {
            change(y * width + x, line[left[x]] * (1 - along[x]) + line[left[x] + 1] * along[x]);
        }
    }
}

/** Makes the paper white everywhere. Changes the picture itself. */
export function levelLight(image: GrayImage, grid: Grid, paper: Float32Array) {
    const { data } = image;
    if (grid.columns < 2 || grid.rows < 2) return;
    eachPixel(image, grid, paper, (index, light) => {
        data[index] = Math.min(255, data[index] * Math.min(MAX_GAIN, 255 / Math.max(1, light)));
    });
}

/**
 * Makes white what lies around the page. In the squares where the page begins, only
 * what is dark is made white: the rest of the border. The grid is that of the
 * picture when the border was found. "isLevel" says that the paper is white by now.
 */
export function clearBorder({ data, width, height }: GrayImage, grid: Grid, border: Uint8Array, isLevel = false) {
    const { columns, rows, cell, light } = grid;
    for (let row = 0; row < rows; row++) {
        for (let column = 0; column < columns; column++) {
            const index = row * columns + column;
            const darkest = Math.min(...beside(grid, index).filter(other => border[other]).map(other => light[other]));
            // Not where the border goes over into the page evenly: what is dark there may be text.
            if (!border[index] && !(light[index] >= darkest * PAGE_EDGE)) continue;
            // Everything in a square of the border, and what is not paper in a square beside it.
            const limit = border[index] ? 256 : (isLevel ? 255 : light[index]) * 0.6;
            const bottom = Math.min(height, (row + 1) * cell);
            const right = Math.min(width, (column + 1) * cell);
            for (let y = row * cell; y < bottom; y++) {
                for (let i = y * width + column * cell, end = y * width + right; i < end; i++) {
                    if (data[i] < limit) data[i] = 255;
                }
            }
        }
    }
}

/**
 * Gives each pixel the middle shade of it and the eight around it. A single dot goes
 * away, and an edge stays where it is. Returns a new picture.
 */
export function median3({ data, width, height }: GrayImage): GrayImage {
    const out = new Uint8Array(data);
    for (let y = 1; y < height - 1; y++) {
        for (let x = 1, i = y * width + 1; x < width - 1; x++, i++) {
            let a = data[i - width - 1], b = data[i - width], c = data[i - width + 1];
            let d = data[i - 1], e = data[i], f = data[i + 1];
            let g = data[i + width - 1], h = data[i + width], k = data[i + width + 1];
            let t: number;
            // The fewest comparisons that put the middle one of nine in "e".
            if (b > c) { t = b; b = c; c = t; }
            if (e > f) { t = e; e = f; f = t; }
            if (h > k) { t = h; h = k; k = t; }
            if (a > b) { t = a; a = b; b = t; }
            if (d > e) { t = d; d = e; e = t; }
            if (g > h) { t = g; g = h; h = t; }
            if (b > c) { t = b; b = c; c = t; }
            if (e > f) { t = e; e = f; f = t; }
            if (h > k) { t = h; h = k; k = t; }
            if (a > d) { d = a; }
            if (f > k) { f = k; }
            if (e > h) { t = e; e = h; h = t; }
            if (d > g) { g = d; }
            if (b > e) { e = b; }
            if (c > f) { c = f; }
            if (e > h) { e = h; }
            if (e > c) { t = e; e = c; c = t; }
            if (g > e) { e = g; }
            if (e > c) { e = c; }
            out[i] = e;
        }
    }
    return { data: out, width, height };
}

/** The steps that a picture needs, from what it is like. */
export function chooseSteps(stats: PictureStats): EnhanceStep[] {
    const steps: EnhanceStep[] = [];
    if (stats.noise >= MIN_NOISE) steps.push('median');
    if (stats.shade >= MIN_SHADE || stats.border >= MIN_BORDER) steps.push('level');
    if (stats.border >= MIN_BORDER) steps.push('border');
    return steps;
}

/** Does the steps to a picture in shades of gray, in the order in which they help each other. */
export function enhanceGray(image: GrayImage, choice: EnhanceStep[] | 'auto'): { image: GrayImage; steps: EnhanceStep[] } {
    const first = readGrid(image);
    let grid = first;
    let paper = findPaper(grid);
    const border = findBorder(grid, paper);
    const steps = choice === 'auto' ? chooseSteps(measure(image, grid, paper, border)) : choice;
    let result = image;
    if (steps.includes('median')) {
        result = median3(result);
        // Without the dust, the paper is measured better.
        grid = readGrid(result);
        paper = findPaper(grid);
    }
    if (steps.includes('level')) levelLight(result, grid, paper);
    if (steps.includes('border')) clearBorder(result, first, border, steps.includes('level'));
    return { image: result, steps };
}

/**
 * Prepares the picture on a canvas. The picture becomes one in shades of gray when a
 * step is done, and is not touched otherwise. Returns the steps that were done.
 */
export function enhance(canvas: HTMLCanvasElement, choice: Enhance): EnhanceStep[] {
    if (choice === 'off' || (Array.isArray(choice) && !choice.length)) return [];
    const { width, height } = canvas;
    const context = canvas.getContext('2d');
    const pixels = context.getImageData(0, 0, width, height);
    const { data } = pixels;
    const gray = new Uint8Array(width * height);
    for (let i = 0; i < gray.length; i++) {
        gray[i] = Math.round(0.299 * data[4 * i] + 0.587 * data[4 * i + 1] + 0.114 * data[4 * i + 2]);
    }
    const { image, steps } = enhanceGray({ data: gray, width, height }, choice);
    if (!steps.length) return steps;
    for (let i = 0; i < gray.length; i++) {
        data[4 * i] = data[4 * i + 1] = data[4 * i + 2] = image.data[i];
    }
    context.putImageData(pixels, 0, 0);
    return steps;
}
