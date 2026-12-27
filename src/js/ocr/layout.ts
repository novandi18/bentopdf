import { isRightToLeft, lineHeight, lineText } from './text.js';
import type { Box, OcrLine, OcrTable, OcrWord } from './types.js';

/**
 * Puts the lines of a page in the order in which they are read, and finds its tables.
 *
 * An engine gives the lines from the top of the page to the bottom. On a page with
 * columns that is not how it is read, and a line may even run from one column into
 * the next. Here the page is taken apart: first into bands of lines that are side by
 * side, then into runs of bands that have white in the same places, which are the
 * gaps between columns. A run is cut at these gaps, and each column is taken apart
 * in the same way. Columns with only a few words in each line are a table.
 */

/** White between words that is this wide, in heights of a line, can be the gap between two columns. */
const MIN_GAP = 0.8;
/** A gap that fewer lines than this have beside them has to be wide to count. Words stand apart by chance, too. */
const FEW_LINES = 3;
const WIDE_GAP = 2;
/** A line just above columns is their first line when its middle is this close to theirs, in heights of a line. */
const CLOSE = 1.5;
/** Columns inside columns inside columns: deeper than this, a page is not built. */
const MAX_DEPTH = 6;
/** A table has at least this many rows. */
const TABLE_ROWS = 3;
/** With more words than this in most of the cells, lines side by side are columns of text. */
const TABLE_WORDS = 3;
/** Lines that are further apart than this, in heights of a line, are different paragraphs. */
const PARAGRAPH_GAP = 0.7;
/** The first line of a paragraph can start this far in, in heights of a line. */
const INDENT = 0.8;

/** A table that is drawn with lines. From xs[c] to xs[c + 1] is column c, and so for the rows. */
export interface RuledGrid {
    xs: number[];
    ys: number[];
}

export interface Layout {
    lines: OcrLine[];
    tables: OcrTable[];
}

/**
 * full: the lines in the order in which they are read, and the tables.
 * tables: only the tables. The other lines stay as the engine gave them, and in its order.
 */
export type LayoutMode = 'full' | 'tables' | 'off';

interface Span { from: number; to: number }

/** A line or a part of one, or a table that takes its place on the page as a whole. */
interface Piece {
    box: Box;
    line?: OcrLine;
    /** The lines of a table with their cells, in the order in which they are read. */
    table?: { size: OcrTable; lines: OcrLine[]; from: number[] };
    /** The place in the list of the engine, to tell whether the order was changed. */
    order: number;
    /** How many words the line had when the engine gave it, to tell whether it was cut. */
    whole?: number;
}

interface Band {
    pieces: Piece[];
    top: number;
    bottom: number;
    /** Where the band has something, from left to right. White that is narrower than a gap between columns is not left out. */
    taken: Span[];
}

const union = (boxes: Box[]): Box => ({
    x0: Math.min(...boxes.map(box => box.x0)),
    y0: Math.min(...boxes.map(box => box.y0)),
    x1: Math.max(...boxes.map(box => box.x1)),
    y1: Math.max(...boxes.map(box => box.y1)),
});

function median(values: number[]) {
    const sorted = values.slice().sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

/** Text that is written downwards has its baseline from top to bottom. Such a line is not cut. */
const isUpright = ({ baseline }: OcrLine) => Math.abs(baseline.x1 - baseline.x0) >= Math.abs(baseline.y1 - baseline.y0);

/** The part of a line that has the given words. */
function partOf(line: OcrLine, words: OcrWord[]): OcrLine {
    if (words.length === line.words.length) return line;
    const box = union(words.map(word => word.box));
    const { baseline } = line;
    const slope = (baseline.y1 - baseline.y0) / (baseline.x1 - baseline.x0 || 1);
    const at = (x: number) => baseline.y0 + (x - baseline.x0) * slope;
    return { ...line, words, box, baseline: { x0: box.x0, y0: at(box.x0), x1: box.x1, y1: at(box.x1) } };
}

/** The parts of a line between the given places, from left to right. Its words keep their order. */
function cutLine(line: OcrLine, cuts: number[]): OcrLine[] {
    if (!cuts.length || !isUpright(line)) return [line];
    const parts = new Map<number, OcrWord[]>();
    for (const word of line.words) {
        const middle = (word.box.x0 + word.box.x1) / 2;
        const place = cuts.filter(cut => cut <= middle).length;
        parts.set(place, [...(parts.get(place) ?? []), word]);
    }
    return [...parts.keys()].sort((a, b) => a - b).map(place => partOf(line, parts.get(place)));
}

/** Where a piece has something, from left to right: its words, joined where the white between them is narrow. */
function takenBy({ line, box }: Piece, minGap: number): Span[] {
    if (!line || !isUpright(line)) return [{ from: box.x0, to: box.x1 }];
    const spans: Span[] = [];
    for (const word of line.words.slice().sort((a, b) => a.box.x0 - b.box.x0)) {
        const last = spans.at(-1);
        if (last && word.box.x0 - last.to < minGap) last.to = Math.max(last.to, word.box.x1);
        else spans.push({ from: word.box.x0, to: word.box.x1 });
    }
    return spans;
}

function join(spans: Span[], minGap: number): Span[] {
    const joined: Span[] = [];
    for (const span of spans.slice().sort((a, b) => a.from - b.from)) {
        const last = joined.at(-1);
        if (last && span.from - last.to < minGap) last.to = Math.max(last.to, span.to);
        else joined.push({ ...span });
    }
    return joined;
}

/** The white between what is taken. */
const gapsOf = (taken: Span[]): Span[] => taken.slice(1).map((span, index) => ({ from: taken[index].to, to: span.from }));

/** What is left of the gaps where the band has nothing. */
function keepFree(gaps: Span[], taken: Span[]): Span[] {
    let left = gaps;
    for (const span of taken) {
        left = left.flatMap((gap) => {
            if (span.to <= gap.from || span.from >= gap.to) return [gap];
            return [{ from: gap.from, to: Math.min(gap.to, span.from) }, { from: Math.max(gap.from, span.to), to: gap.to }]
                .filter(part => part.to > part.from);
        });
    }
    return left;
}

/**
 * The pieces in bands: those in one band are side by side. Only the middle of a line
 * counts for that, as the tall letters of a line often reach into the line above.
 */
function toBands(pieces: Piece[], minGap: number): Band[] {
    const middle = ({ box, table }: Piece) => {
        // A table is as tall as it is. Of a line, the half around its middle.
        const part = table ? 0 : (box.y1 - box.y0) / 4;
        return { top: box.y0 + part, bottom: box.y1 - part };
    };
    const bands: Band[] = [];
    for (const piece of pieces.slice().sort((a, b) => middle(a).top - middle(b).top)) {
        const { top, bottom } = middle(piece);
        const last = bands.at(-1);
        if (last && top < last.bottom) {
            last.pieces.push(piece);
            last.bottom = Math.max(last.bottom, bottom);
        } else {
            bands.push({ pieces: [piece], top, bottom, taken: [] });
        }
    }
    for (const band of bands) band.taken = join(band.pieces.flatMap(piece => takenBy(piece, minGap)), minGap);
    return bands;
}

interface Run {
    bands: Band[];
    /** The white that all its bands have. None for bands of text that fill the width. */
    gaps: Span[];
}

/** Bands that follow each other and have white in the same places are a run: columns, or a table. */
function toRuns(bands: Band[], minGap: number, height: number): Run[] {
    const runs: Run[] = [];
    const addPlain = (band: Band) => {
        const last = runs.at(-1);
        if (last && !last.gaps.length) last.bands.push(band);
        else runs.push({ bands: [band], gaps: [] });
    };
    for (let start = 0; start < bands.length;) {
        let gaps = gapsOf(bands[start].taken).filter(gap => gap.to - gap.from >= minGap);
        let end = start + 1;
        while (gaps.length && end < bands.length) {
            const left = keepFree(gaps, bands[end].taken).filter(gap => gap.to - gap.from >= minGap);
            // A band that has something in one of the gaps ends the run: it is built differently.
            if (left.length < gaps.length) break;
            gaps = left;
            end++;
        }
        // Columns of which the lines are not at the same height are one tall band of many lines.
        const lineCount = bands.slice(start, end).reduce((sum, band) => sum + band.pieces.length, 0);
        if (Math.max(end - start, Math.ceil(lineCount / (gaps.length + 1))) < FEW_LINES) {
            gaps = gaps.filter(gap => gap.to - gap.from >= WIDE_GAP * height);
        }
        if (gaps.length) {
            const run = { bands: bands.slice(start, end), gaps };
            // A column can begin a line higher than the one beside it. That line fills no gap, and is close.
            for (let last = runs.at(-1); last && !last.gaps.length; last = runs.at(-1)) {
                const above = last.bands.at(-1);
                const isOfColumn = keepFree(gaps, above.taken).length === gaps.length
                    && keepFree(gaps, above.taken).every((gap, index) => gap.to - gap.from === gaps[index].to - gaps[index].from)
                    && run.bands[0].top - above.bottom < CLOSE * height;
                if (!isOfColumn) break;
                run.bands.unshift(last.bands.pop());
                if (!last.bands.length) runs.pop();
            }
            runs.push(run);
            start = end;
        } else {
            addPlain(bands[start]);
            start++;
        }
    }
    return runs;
}

const wordCount = (line: OcrLine) => line.words.filter(word => word.text.trim()).length;

/** The lines of a piece, in the order in which they are read. */
const linesOf = (piece: Piece) => (piece.table ? piece.table.lines : [piece.line]);

/** From top to bottom, and side by side in the direction in which the page is read. */
function inOrder(pieces: Piece[], isReversed: boolean, minGap: number) {
    return toBands(pieces, minGap).flatMap(band => band.pieces.slice()
        .sort((a, b) => (isReversed ? b.box.x1 - a.box.x1 : a.box.x0 - b.box.x0)));
}

interface Context {
    isReversed: boolean;
    height: number;
    tables: OcrTable[];
    /** The pieces of each part of the page, in the order in which the parts are read. */
    blocks: Piece[][];
}

/** The pieces of a run in its columns, cut where a line runs from one column into the next. */
function toColumns(run: Run): Piece[][][] {
    const cuts = run.gaps.map(gap => (gap.from + gap.to) / 2).sort((a, b) => a - b);
    return run.bands.map((band) => {
        const columns: Piece[][] = Array.from({ length: cuts.length + 1 }, () => []);
        for (const piece of band.pieces) {
            const parts = piece.line ? cutLine(piece.line, cuts).map(line => ({ ...piece, line, box: line.box })) : [piece];
            for (const part of parts) {
                const middle = (part.box.x0 + part.box.x1) / 2;
                columns[cuts.filter(cut => cut <= middle).length].push(part);
            }
        }
        return columns;
    });
}

/**
 * Whether a run is a table: rows of short cells. Columns of text have rows too, when
 * their lines are at the same height, but with a whole line of words in each.
 */
function isTable(rows: Piece[][][]) {
    if (rows.length < TABLE_ROWS) return false;
    const cells = rows.flat().filter(cell => cell.length);
    // A table of tables is not looked for.
    if (cells.some(cell => cell.some(piece => piece.table))) return false;
    return median(cells.map(cell => cell.reduce((sum, piece) => sum + wordCount(piece.line), 0))) <= TABLE_WORDS;
}

function addTable(rows: Piece[][][], context: Context) {
    const pieces = rows.flat(2);
    const table = context.tables.length;
    const columns = rows[0].length;
    const lines = rows.flatMap((cells, row) => cells
        // The columns are counted in the direction of reading: the first is the rightmost in Arabic.
        .map((cell, fromLeft) => ({ cell, column: context.isReversed ? columns - 1 - fromLeft : fromLeft }))
        .sort((a, b) => a.column - b.column)
        .flatMap(({ cell, column }) => cell.slice().sort((a, b) => a.box.y0 - b.box.y0)
            .map(piece => ({ ...piece.line, cell: { table, row, column } }))));
    const size = { box: union(pieces.map(piece => piece.box)), rows: rows.length, columns };
    context.tables.push(size);
    const from = pieces.map(piece => piece.order);
    context.blocks.push([{ box: size.box, table: { size, lines, from }, order: Math.min(...from) }]);
}

function arrange(pieces: Piece[], context: Context, depth: number) {
    const minGap = MIN_GAP * context.height;
    const runs = depth < MAX_DEPTH ? toRuns(toBands(pieces, minGap), minGap, context.height) : [{ bands: toBands(pieces, minGap), gaps: [] }];
    for (const run of runs) {
        if (!run.gaps.length) {
            // A table is a part of the page of its own, and so is the text before and after it.
            let block: Piece[] = [];
            for (const piece of inOrder(run.bands.flatMap(band => band.pieces), context.isReversed, minGap)) {
                if (!piece.table) {
                    block.push(piece);
                    continue;
                }
                if (block.length) context.blocks.push(block);
                context.blocks.push([piece]);
                block = [];
            }
            if (block.length) context.blocks.push(block);
            continue;
        }
        const rows = toColumns(run);
        if (isTable(rows)) {
            addTable(rows, context);
            continue;
        }
        const count = rows[0].length;
        for (let index = 0; index < count; index++) {
            const column = context.isReversed ? count - 1 - index : index;
            const inside = rows.flatMap(cells => cells[column]);
            if (inside.length) arrange(inside, context, depth + 1);
        }
    }
}

/** The lines that are in the cells of a table that is drawn with lines, as one piece. Takes them out of the list. */
function takeRuled(grid: RuledGrid, pieces: Piece[], context: Context): Piece | null {
    const { xs, ys } = grid;
    const inside = (x: number, y: number) => x >= xs[0] && x <= xs.at(-1) && y >= ys[0] && y <= ys.at(-1);
    const found = pieces.filter(({ box }) => inside((box.x0 + box.x1) / 2, (box.y0 + box.y1) / 2));
    if (!found.length) return null;
    const table = context.tables.length;
    const rows = ys.length - 1;
    const columns = xs.length - 1;
    const placed: { line: OcrLine; row: number; column: number }[] = [];
    for (const piece of found) {
        pieces.splice(pieces.indexOf(piece), 1);
        for (const line of cutLine(piece.line, xs.slice(1, -1))) {
            const x = (line.box.x0 + line.box.x1) / 2;
            const y = (line.box.y0 + line.box.y1) / 2;
            const fromLeft = Math.min(columns - 1, Math.max(0, xs.filter(edge => edge <= x).length - 1));
            placed.push({
                line,
                row: Math.min(rows - 1, Math.max(0, ys.filter(edge => edge <= y).length - 1)),
                column: context.isReversed ? columns - 1 - fromLeft : fromLeft,
            });
        }
    }
    placed.sort((a, b) => a.row - b.row || a.column - b.column || a.line.box.y0 - b.line.box.y0 || a.line.box.x0 - b.line.box.x0);
    const size = { box: { x0: xs[0], y0: ys[0], x1: xs.at(-1), y1: ys.at(-1) }, rows, columns };
    context.tables.push(size);
    return {
        box: size.box,
        table: { size, lines: placed.map(({ line, row, column }) => ({ ...line, cell: { table, row, column } })), from: found.map(piece => piece.order) },
        order: Math.min(...found.map(piece => piece.order)),
    };
}

/**
 * The numbers of the paragraphs. Where the engine gave the lines of the page in this
 * order already, and whole, its paragraphs stay: it knows more about them than their
 * places tell. Otherwise it took lines of different columns for one paragraph, and a
 * paragraph begins after a gap, and with a line that starts further in than the others.
 */
function numberParagraphs(blocks: Piece[][], context: Context) {
    const lines: OcrLine[] = [];
    let paragraph = -1;
    const pieces = blocks.flat();
    const isAsGiven = pieces.every((piece, index) => (piece.table || piece.line.words.length === piece.whole)
        && (!index || piece.order > pieces[index - 1].order));
    blocks.forEach((block, blockIndex) => {
        const edge = context.isReversed
            ? Math.max(...block.map(piece => piece.box.x1))
            : Math.min(...block.map(piece => piece.box.x0));
        let previous: OcrLine | undefined;
        let wasIndented = false;
        for (const piece of block) {
            for (const line of linesOf(piece)) {
                const indent = context.isReversed ? edge - line.box.x1 : line.box.x0 - edge;
                const isIndented = indent >= INDENT * context.height;
                let isNew = !previous;
                if (previous && line.cell) {
                    isNew = line.cell.row !== previous.cell?.row || line.cell.column !== previous.cell?.column;
                } else if (previous && isAsGiven) {
                    isNew = line.paragraph !== previous.paragraph;
                } else if (previous) {
                    const gap = line.box.y0 - previous.box.y1;
                    const isBeside = line.box.y0 < previous.box.y1 && line.box.y1 > previous.box.y0;
                    isNew = !isBeside && (gap > PARAGRAPH_GAP * context.height || gap < -context.height || (isIndented && !wasIndented));
                }
                if (isNew) paragraph++;
                lines.push({ ...line, paragraph, block: blockIndex });
                previous = line;
                wasIndented = isIndented;
            }
        }
    });
    return lines;
}

/**
 * The page as the engine gave it, with only its tables as they were found here. The
 * lines outside the tables are whole again and in the order of the engine, and each
 * table stands where the first of its lines was.
 */
function asGiven(readable: OcrLine[], blocks: Piece[][]): Piece[][] {
    const found = blocks.flat();
    const tables = found.filter(piece => piece.table);
    const taken = new Set(tables.flatMap(piece => piece.table.from));
    const pieces: Piece[] = [
        ...tables,
        // What is left of a line of which a table took a part.
        ...found.filter(piece => !piece.table && taken.has(piece.order)),
        ...readable.map((line, order) => ({ box: line.box, line, order, whole: line.words.length })).filter(piece => !taken.has(piece.order)),
    ].sort((a, b) => a.order - b.order);
    const result: Piece[][] = [];
    let block: Piece[] = [];
    for (const piece of pieces) {
        if (!piece.table) {
            block.push(piece);
            continue;
        }
        if (block.length) result.push(block);
        result.push([piece]);
        block = [];
    }
    if (block.length) result.push(block);
    return result;
}

/**
 * The lines of a page in the order in which they are read, with the part of the page
 * and the paragraph that each is in, and the tables of the page.
 *
 * With `keepOrder`, only the tables are taken from here: for an engine that finds
 * the columns of a page itself, and knows more about them than the places of the lines tell.
 */
export function layOut(given: OcrLine[], grids: RuledGrid[] = [], keepOrder = false): Layout {
    const readable = given.filter(wordCount);
    // A page that is written downwards is read in another way, which is left to the engine.
    if (readable.filter(isUpright).length <= readable.length / 2) return { lines: readable, tables: [] };
    const context: Context = {
        isReversed: readable.filter(line => isRightToLeft(lineText(line))).length > readable.length / 2,
        height: median(readable.map(line => (isUpright(line) ? lineHeight(line) : line.box.x1 - line.box.x0))) || 1,
        tables: [],
        blocks: [],
    };
    const pieces: Piece[] = readable.map((line, order) => ({ box: line.box, line, order, whole: line.words.length }));
    // What is in a table that is drawn with lines is not looked at again: the table stands for it.
    for (const grid of grids) {
        if (grid.xs.length < 3 || grid.ys.length < 3) continue;
        const table = takeRuled(grid, pieces, context);
        if (table) pieces.push(table);
    }
    arrange(pieces, context, 0);
    if (keepOrder && !context.tables.length) return { lines: readable, tables: [] };
    return { lines: numberParagraphs(keepOrder ? asGiven(readable, context.blocks) : context.blocks, context), tables: context.tables };
}
