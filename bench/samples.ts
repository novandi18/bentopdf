/** Draws pages with known text, and damages them as scanners and phone cameras do. */
import type { PlacedWord } from './metrics.js';
import type { SampleText } from './texts.js';

type Canvas = HTMLCanvasElement;
type Random = () => number;

/** The same numbers for the same seed, so that a sample is the same on every run. */
export function random(seed: number): Random {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6D2B79F5) >>> 0;
        let value = state;
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
}

function blank(width: number, height: number, color = '#ffffff') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.fillStyle = color;
    context.fillRect(0, 0, width, height);
    return { canvas, context };
}

/** Changes every pixel. The function gets the gray value 0 to 255 and the place, and gives the new value. */
function mapPixels(source: Canvas, change: (value: number, x: number, y: number) => number) {
    const { width, height } = source;
    const context = source.getContext('2d', { willReadFrequently: true });
    const image = context.getImageData(0, 0, width, height);
    const { data } = image;
    for (let y = 0, index = 0; y < height; y++) {
        for (let x = 0; x < width; x++, index += 4) {
            const value = change(0.299 * data[index] + 0.587 * data[index + 1] + 0.114 * data[index + 2], x, y);
            data[index] = data[index + 1] = data[index + 2] = value;
        }
    }
    context.putImageData(image, 0, 0);
    return source;
}

/** Grain as of a sensor in bad light, and single black and white dots as of dust. */
export function addNoise(source: Canvas, next: Random, strength: number, dots: number) {
    return mapPixels(source, (value) => {
        const chance = next();
        if (chance < dots) return chance < dots / 2 ? 0 : 255;
        // About a bell curve, from three even numbers.
        return value + (next() + next() + next() - 1.5) * 2 * strength;
    });
}

/** Out of focus. */
export function blur(source: Canvas, radius: number) {
    const { canvas, context } = blank(source.width, source.height);
    context.filter = `blur(${radius}px)`;
    context.drawImage(source, 0, 0);
    return canvas;
}

/** Faded ink on gray paper. */
export function fade(source: Canvas) {
    return mapPixels(source, value => 112 + (value / 255) * 78);
}

/** A page in uneven light: bright at the top right, in shadow at the bottom left. */
export function shade(source: Canvas, darkest = 0.4) {
    const { width, height } = source;
    return mapPixels(source, (value, x, y) => {
        const along = Math.min(1, Math.max(0, (x / width) * 0.65 + (1 - y / height) * 0.55));
        const light = darkest + (1 - darkest) * along * along * (3 - 2 * along);
        return value * light;
    });
}

/** Put on the glass at an angle. */
export function tilt(source: Canvas, degrees: number) {
    const { canvas, context } = blank(source.width, source.height);
    context.translate(source.width / 2, source.height / 2);
    context.rotate(degrees * Math.PI / 180);
    context.drawImage(source, -source.width / 2, -source.height / 2);
    return canvas;
}

/** Solves the eight equations of a perspective transform that takes four points to four others. */
function perspective(from: number[][], to: number[][]) {
    const rows: number[][] = [];
    from.forEach(([x, y], index) => {
        const [u, v] = to[index];
        rows.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
        rows.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
    });
    for (let column = 0; column < 8; column++) {
        let pivot = column;
        for (let row = column + 1; row < 8; row++) if (Math.abs(rows[row][column]) > Math.abs(rows[pivot][column])) pivot = row;
        [rows[column], rows[pivot]] = [rows[pivot], rows[column]];
        for (let row = 0; row < 8; row++) {
            if (row === column) continue;
            const factor = rows[row][column] / rows[column][column];
            for (let k = column; k < 9; k++) rows[row][k] -= factor * rows[column][k];
        }
    }
    return rows.map((row, index) => row[8] / row[index]);
}

/** Photographed from above at an angle: the far edge is shorter. Around the page is the table. */
export function photograph(source: Canvas, table: number) {
    const { width, height } = source;
    const corners = [[0.07 * width, 0.035 * height], [0.965 * width, 0.01 * height], [width - 1, height - 1], [0.005 * width, 0.985 * height]];
    // From a place in the photo to the place on the flat page.
    const [a, b, c, d, e, f, g, h] = perspective(corners, [[0, 0], [width - 1, 0], [width - 1, height - 1], [0, height - 1]]);
    const input = source.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, width, height).data;
    const { canvas, context } = blank(width, height);
    const image = context.getImageData(0, 0, width, height);
    const output = image.data;
    for (let y = 0, index = 0; y < height; y++) {
        for (let x = 0; x < width; x++, index += 4) {
            const scale = g * x + h * y + 1;
            const fromX = (a * x + b * y + c) / scale;
            const fromY = (d * x + e * y + f) / scale;
            let value = table;
            if (fromX >= 0 && fromY >= 0 && fromX < width - 1 && fromY < height - 1) {
                const left = Math.floor(fromX);
                const top = Math.floor(fromY);
                const dx = fromX - left;
                const dy = fromY - top;
                const at = (top * width + left) * 4;
                value = input[at] * (1 - dx) * (1 - dy) + input[at + 4] * dx * (1 - dy)
                    + input[at + width * 4] * (1 - dx) * dy + input[at + width * 4 + 4] * dx * dy;
            }
            output[index] = output[index + 1] = output[index + 2] = value;
            output[index + 3] = 255;
        }
    }
    context.putImageData(image, 0, 0);
    return canvas;
}

export interface Condition {
    /** What it stands for, for the report. */
    about: string;
    /** The damage moves the words: they are not where they were drawn. */
    moves?: boolean;
    /** Pixels per inch of the picture. */
    dpi: number;
    /** Quality of the JPEG, 0 to 1. */
    jpeg: number;
    /** Size of the letters in points. 11 when it is left out. */
    size?: number;
    damage?: (canvas: Canvas, next: Random) => Canvas;
}

export const CONDITIONS: Record<string, Condition> = {
    clean: { about: 'A clean scan at 300 dpi', dpi: 300, jpeg: 0.92 },
    dpi150: { about: 'A clean scan at 150 dpi', dpi: 150, jpeg: 0.92 },
    dpi100: { about: 'A clean scan at 100 dpi, as of a fax', dpi: 100, jpeg: 0.92 },
    small: { about: 'Small print: letters of 6 points, at 300 dpi', dpi: 300, jpeg: 0.92, size: 6 },
    noise: { about: 'Grain and dust', dpi: 300, jpeg: 0.92, damage: (canvas, next) => addNoise(canvas, next, 30, 0.012) },
    blur: { about: 'Out of focus', dpi: 300, jpeg: 0.92, damage: canvas => blur(canvas, 2.4) },
    jpeg: { about: 'Compressed hard', dpi: 200, jpeg: 0.08 },
    faint: { about: 'Faded ink on gray paper', dpi: 300, jpeg: 0.92, damage: fade },
    shadow: { about: 'Uneven light', dpi: 300, jpeg: 0.92, damage: canvas => shade(canvas) },
    skew: { about: 'Tilted by 3.5 degrees', dpi: 300, jpeg: 0.92, moves: true, damage: canvas => tilt(canvas, 3.5) },
    perspective: { about: 'Photographed at an angle', dpi: 300, jpeg: 0.92, moves: true, damage: canvas => photograph(canvas, 235) },
    photo: {
        about: 'A phone photo: at an angle, in uneven light, slightly out of focus, with grain',
        dpi: 200,
        jpeg: 0.5,
        moves: true,
        damage: (canvas, next) => addNoise(blur(shade(photograph(canvas, 70), 0.55), 0.9), next, 9, 0),
    },
};

export interface DrawnPage {
    canvas: Canvas;
    /** The lines as they are on the page, in the order in which they are read. */
    lines: string[];
    /** Where each word is, in pixels of the canvas. Only for text with spaces that is written from the left. */
    words: PlacedWord[];
}

/** Breaks a paragraph into lines that fit the width. */
function wrap(context: CanvasRenderingContext2D, paragraph: string, width: number, isUnspaced: boolean) {
    const parts = isUnspaced ? Array.from(paragraph) : paragraph.split(' ');
    const joint = isUnspaced ? '' : ' ';
    const lines: string[] = [];
    let line = '';
    for (const part of parts) {
        const longer = line ? line + joint + part : part;
        if (line && context.measureText(longer).width > width) {
            lines.push(line);
            line = part;
        } else {
            line = longer;
        }
    }
    if (line) lines.push(line);
    return lines;
}

/** An A4 page with the title over the whole width, and the paragraphs in columns under it. */
export function drawPage(text: SampleText, dpi: number, columns = 1, letters = 11): DrawnPage {
    const point = dpi / 72;
    const { canvas, context } = blank(Math.round(8.27 * dpi), Math.round(11.69 * dpi));
    const margin = dpi;
    const gutter = 0.35 * dpi;
    const isRightToLeft = Boolean(text.isRightToLeft);
    context.fillStyle = '#141414';
    context.textBaseline = 'alphabetic';
    context.direction = isRightToLeft ? 'rtl' : 'ltr';
    context.textAlign = isRightToLeft ? 'right' : 'left';
    const edge = (left: number, width: number) => (isRightToLeft ? left + width : left);
    const lines: string[] = [];
    const words: PlacedWord[] = [];
    /** Draws a line, and keeps where its words are. */
    const write = (line: string, left: number, width: number, baseline: number, size: number) => {
        context.fillText(line, edge(left, width), baseline);
        lines.push(line);
        if (isRightToLeft || text.isUnspaced) return;
        let before = '';
        for (const word of line.split(' ')) {
            words.push({
                text: word,
                x0: left + context.measureText(before).width,
                x1: left + context.measureText(before + word).width,
                y0: baseline - 0.8 * size,
                y1: baseline + 0.25 * size,
            });
            before += `${word} `;
        }
    };

    const titleSize = 16 * point;
    context.font = `600 ${titleSize}px "${text.font.family}"`;
    const fullWidth = canvas.width - 2 * margin;
    let top = margin + titleSize;
    for (const line of wrap(context, text.title, fullWidth, Boolean(text.isUnspaced))) {
        write(line, margin, fullWidth, top, titleSize);
        top += titleSize * 1.4;
    }
    top += titleSize * 0.6;

    const size = (columns > 1 ? letters - 1 : letters) * point;
    const step = size * 1.5;
    context.font = `${size}px "${text.font.family}"`;
    const width = (fullWidth - gutter * (columns - 1)) / columns;
    // Nothing for the gap between two paragraphs.
    const body: (string | null)[] = [];
    text.paragraphs.forEach((paragraph, index) => {
        if (index) body.push(null);
        body.push(...wrap(context, paragraph, width, Boolean(text.isUnspaced)));
    });
    const perColumn = Math.ceil(body.length / columns);
    for (let column = 0; column < columns; column++) {
        // The first column is where reading starts: at the right in Arabic.
        const place = isRightToLeft ? columns - 1 - column : column;
        const left = margin + place * (width + gutter);
        body.slice(column * perColumn, (column + 1) * perColumn).forEach((line, row) => {
            if (line !== null) write(line, left, width, top + row * step, size);
        });
    }
    return { canvas, lines, words };
}
