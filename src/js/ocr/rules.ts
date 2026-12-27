import { findThreshold } from './preprocess.js';
import type { GrayImage } from './preprocess.js';
import type { RuledGrid } from './layout.js';

/**
 * Finds the tables that are drawn with lines on the picture of a page: the straight
 * lines that go across and down, and the grids that they make where they cross.
 */

/** A straight line that is drawn on the page. "at" is where it is, across its direction. */
export interface Rule { at: number; from: number; to: number }

export interface Rules { across: Rule[]; down: Rule[] }

/** A line of a table is at least this long, as a part of the longest side of the picture. */
const MIN_LENGTH = 0.04;
/** And at most this thick, as a part of the longest side. Thicker is a bar or a picture. */
const MAX_THICKNESS = 0.006;
/** Lines that are this close, as a part of the longest side, are one line, and touch when their ends are. */
const CLOSE = 0.008;

/** The runs of ink along the rows of a picture that are long and thin. */
function findAcross(isInk: Uint8Array, width: number, height: number, minLength: number, thickness: number): Rule[] {
    const found: Rule[] = [];
    for (let y = 0; y < height; y++) {
        let start = -1;
        for (let x = 0; x <= width; x++) {
            // A line that is not quite level is in the row above or below for a part of its way.
            const isOn = x < width && (isInk[y * width + x] || (y > 0 && isInk[(y - 1) * width + x]) || (y < height - 1 && isInk[(y + 1) * width + x]));
            if (isOn && start < 0) start = x;
            if (isOn || start < 0) continue;
            if (x - start >= minLength) {
                // Thin: above and below it, most of its length is paper.
                let paper = 0;
                for (let at = start; at < x; at++) {
                    const above = y - thickness >= 0 ? isInk[(y - thickness) * width + at] : 0;
                    const below = y + thickness < height ? isInk[(y + thickness) * width + at] : 0;
                    if (!above && !below) paper++;
                }
                if (paper >= (x - start) * 0.8) found.push({ at: y, from: start, to: x });
            }
            start = -1;
        }
    }
    return found;
}

/** Runs that are the same line, seen in rows next to each other, become one. */
function mergeRules(found: Rule[], close: number): Rule[] {
    const merged: Rule[] = [];
    for (const rule of found.slice().sort((a, b) => a.at - b.at || a.from - b.from)) {
        const same = merged.find(other => rule.at - other.at <= close && rule.from <= other.to + close && rule.to >= other.from - close);
        if (same) {
            same.from = Math.min(same.from, rule.from);
            same.to = Math.max(same.to, rule.to);
        } else {
            merged.push({ ...rule });
        }
    }
    return merged;
}

/** The straight lines on a picture. Places are in pixels of the picture. */
export function findRules({ data, width, height }: GrayImage): Rules {
    const threshold = findThreshold(data);
    const isInk = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i++) isInk[i] = data[i] <= threshold ? 1 : 0;
    // Ink is the smaller part. A picture of one shade has no lines.
    let ink = 0;
    for (const value of isInk) ink += value;
    if (!ink || ink > data.length / 2) return { across: [], down: [] };

    const longest = Math.max(width, height);
    const minLength = Math.max(8, Math.round(longest * MIN_LENGTH));
    const thickness = Math.max(2, Math.round(longest * MAX_THICKNESS));
    const close = Math.max(2, Math.round(longest * CLOSE));
    // The same picture with rows and columns exchanged, to find the lines that go down in the same way.
    const turned = new Uint8Array(data.length);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) turned[x * height + y] = isInk[y * width + x];
    return {
        across: mergeRules(findAcross(isInk, width, height, minLength, thickness), close),
        down: mergeRules(findAcross(turned, height, width, minLength, thickness), close),
    };
}

/** The places of lines that are nearly at the same place, as one place each. */
function places(values: number[], close: number) {
    const result: number[] = [];
    for (const value of values.slice().sort((a, b) => a - b)) {
        if (!result.length || value - result.at(-1) > close) result.push(value);
    }
    return result;
}

/**
 * The grids of lines that cross each other: a table each. The scale brings the
 * places from the picture in which the lines were found to another, larger one.
 */
export function findGrids({ across, down }: Rules, size: { width: number; height: number }, scale = 1): RuledGrid[] {
    const close = Math.max(2, Math.round(Math.max(size.width, size.height) * CLOSE));
    const crosses = (level: Rule, upright: Rule) => upright.at >= level.from - close && upright.at <= level.to + close
        && level.at >= upright.from - close && level.at <= upright.to + close;
    // Each line belongs to the group of the lines that it crosses, and of those that these cross.
    const group = new Map<Rule, number>();
    let count = 0;
    for (const start of across) {
        if (group.has(start)) continue;
        const id = count++;
        const queue: Rule[] = [start];
        group.set(start, id);
        while (queue.length) {
            const rule = queue.pop();
            const others = across.includes(rule) ? down.filter(other => crosses(rule, other)) : across.filter(other => crosses(other, rule));
            for (const other of others) {
                if (group.has(other)) continue;
                group.set(other, id);
                queue.push(other);
            }
        }
    }
    const grids: RuledGrid[] = [];
    for (let id = 0; id < count; id++) {
        const ys = places(across.filter(rule => group.get(rule) === id).map(rule => rule.at), close);
        const xs = places(down.filter(rule => group.get(rule) === id).map(rule => rule.at), close);
        // Two rows and two columns at least: a frame around text is not a table.
        if (xs.length >= 3 && ys.length >= 3) grids.push({ xs: xs.map(x => x * scale), ys: ys.map(y => y * scale) });
    }
    return grids;
}
