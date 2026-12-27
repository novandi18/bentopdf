import { describe, it, expect } from 'vitest';
import { findGrids, findRules } from '@/js/ocr/rules';
import type { GrayImage } from '@/js/ocr/preprocess';

// -------------------- HELPERS --------------------
const WIDTH = 600;
const HEIGHT = 800;
const PAPER = 240;
const INK = 30;

function blank(): GrayImage {
  return { data: new Uint8Array(WIDTH * HEIGHT).fill(PAPER), width: WIDTH, height: HEIGHT };
}

function fill(image: GrayImage, x0: number, y0: number, x1: number, y1: number, shade = INK) {
  for (let y = y0; y < y1; y++) image.data.fill(shade, y * image.width + x0, y * image.width + x1);
}

/** A table: lines across at the given heights and lines down at the given places, two pixels thick. */
function drawGrid(image: GrayImage, xs: number[], ys: number[]) {
  for (const y of ys) fill(image, xs[0], y, xs.at(-1) + 2, y + 2);
  for (const x of xs) fill(image, x, ys[0], x + 2, ys.at(-1) + 2);
}

/** Short dark runs, as the letters of a line of text are. */
function drawText(image: GrayImage, x: number, y: number, width: number) {
  for (let left = x; left < x + width; left += 9) fill(image, left, y, left + 6, y + 12);
}

// -------------------- TESTS --------------------
describe('Finding the lines that are drawn on a page', () => {
  it('should find the lines of a table, and not the text in it', () => {
    const image = blank();
    drawGrid(image, [50, 250, 550], [100, 160, 220, 280]);
    drawText(image, 60, 120, 150);
    drawText(image, 260, 180, 200);
    const { across, down } = findRules(image);
    expect(across.map(({ at }) => at)).toHaveLength(4);
    expect(down).toHaveLength(3);
    // Where a line is, to a pixel or two: it is two pixels thick.
    expect(Math.abs(across[0].at - 100)).toBeLessThanOrEqual(2);
    expect(across[0].from).toBeLessThanOrEqual(52);
    expect(across[0].to).toBeGreaterThanOrEqual(550);
    expect(Math.abs(down[1].at - 250)).toBeLessThanOrEqual(2);
    expect(down[1].from).toBeLessThanOrEqual(102);
    expect(down[1].to).toBeGreaterThanOrEqual(280);
  });

  it('should not take a bar or a picture for a line', () => {
    const image = blank();
    fill(image, 50, 100, 550, 140);
    fill(image, 100, 300, 300, 600);
    expect(findRules(image)).toEqual({ across: [], down: [] });
  });

  it('should not take a short stroke for a line', () => {
    const image = blank();
    fill(image, 50, 100, 70, 102);
    drawText(image, 50, 200, 500);
    expect(findRules(image)).toEqual({ across: [], down: [] });
  });

  it('should find a line that is not quite level as one line', () => {
    const image = blank();
    // It goes down by three pixels on its way.
    for (let x = 50; x < 550; x++) fill(image, x, 100 + Math.floor((x - 50) / 170), x + 1, 102 + Math.floor((x - 50) / 170));
    const { across } = findRules(image);
    expect(across).toHaveLength(1);
    expect(across[0].from).toBeLessThanOrEqual(52);
    expect(across[0].to).toBeGreaterThanOrEqual(548);
  });

  it('should find nothing on a picture of one shade, or one that is mostly dark', () => {
    expect(findRules(blank())).toEqual({ across: [], down: [] });
    const dark = blank();
    fill(dark, 0, 0, WIDTH, 500);
    expect(findRules(dark)).toEqual({ across: [], down: [] });
  });
});

describe('Finding the tables that are drawn with lines', () => {
  it('should give the rows and columns of a table', () => {
    const image = blank();
    drawGrid(image, [50, 250, 550], [100, 160, 220, 280]);
    const [grid, ...more] = findGrids(findRules(image), image);
    expect(more).toEqual([]);
    expect(grid.xs).toHaveLength(3);
    expect(grid.ys).toHaveLength(4);
    grid.xs.forEach((x, index) => expect(Math.abs(x - [50, 250, 550][index])).toBeLessThanOrEqual(2));
    grid.ys.forEach((y, index) => expect(Math.abs(y - [100, 160, 220, 280][index])).toBeLessThanOrEqual(2));
  });

  it('should give the places in a larger picture of the same page', () => {
    const image = blank();
    drawGrid(image, [50, 250, 550], [100, 160, 220]);
    const [grid] = findGrids(findRules(image), image, 3);
    expect(Math.abs(grid.xs[1] - 750)).toBeLessThanOrEqual(6);
    expect(Math.abs(grid.ys[2] - 660)).toBeLessThanOrEqual(6);
  });

  it('should keep two tables apart', () => {
    const image = blank();
    drawGrid(image, [50, 250, 550], [100, 160, 220]);
    drawGrid(image, [50, 150, 300, 550], [400, 460, 520, 580]);
    const grids = findGrids(findRules(image), image);
    expect(grids.map(({ xs, ys }) => [xs.length, ys.length])).toEqual([[3, 3], [4, 4]]);
  });

  it('should not take a frame, or lines that do not cross, for a table', () => {
    const frame = blank();
    drawGrid(frame, [50, 550], [100, 300]);
    expect(findGrids(findRules(frame), frame)).toEqual([]);
    const apart = blank();
    fill(apart, 50, 100, 550, 102);
    fill(apart, 50, 200, 550, 202);
    fill(apart, 50, 300, 550, 302);
    expect(findGrids(findRules(apart), apart)).toEqual([]);
    expect(findGrids({ across: [], down: [] }, apart)).toEqual([]);
  });
});
