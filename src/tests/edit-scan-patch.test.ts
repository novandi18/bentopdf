import { describe, it, expect } from 'vitest';
import { makePatch } from '@/js/edit/scan-patch';
import type { Picture } from '@/js/edit/edit-engine';

/** A picture whose pixels are given by a function of their place. */
function picture(width: number, height: number, color: (x: number, y: number) => [number, number, number]): Picture {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set([...color(x, y), 255], (y * width + x) * 4);
  }
  return { width, height, data };
}
const at = ({ width, data }: Picture, x: number, y: number) => [...data.slice((y * width + x) * 4, (y * width + x) * 4 + 3)];

describe('paint over the text of a scan', () => {
  it('should cover dark letters with the paper around them, and tell the color of the ink', () => {
    // Cream paper with a line of dark blue "letters" in rows 20 to 29.
    const scan = picture(100, 50, (x, y) => (y >= 20 && y < 30 && x % 4 < 2 ? [20, 30, 90] : [240, 235, 220]));
    const patch = makePatch(scan, { x: 10, y: 18, width: 80, height: 14 });
    expect(patch.area).toEqual({ x: 10, y: 18, width: 80, height: 14 });
    expect(patch.picture).toMatchObject({ width: 80, height: 14 });
    for (const [x, y] of [[0, 0], [40, 7], [79, 13]]) expect(at(patch.picture, x, y)).toEqual([240, 235, 220]);
    expect(patch.picture.data[3]).toBe(255);
    expect(patch.ink).toEqual([20, 30, 90]);
  });

  it('should go on with a shadow that runs down the page', () => {
    // Gets darker from top to bottom.
    const scan = picture(60, 60, (_, y) => [250 - y * 2, 250 - y * 2, 250 - y * 2]);
    const patch = makePatch(scan, { x: 5, y: 20, width: 50, height: 20 });
    const top = at(patch.picture, 25, 0)[0];
    const middle = at(patch.picture, 25, 10)[0];
    const bottom = at(patch.picture, 25, 19)[0];
    expect(top).toBeGreaterThan(middle);
    expect(middle).toBeGreaterThan(bottom);
    // Near the paper just above and just below the area.
    expect(Math.abs(top - (250 - 19 * 2))).toBeLessThan(12);
    expect(Math.abs(bottom - (250 - 40 * 2))).toBeLessThan(4);
  });

  it('should go on with a color that runs across the page', () => {
    const scan = picture(100, 40, x => [100 + x, 200, 200]);
    const patch = makePatch(scan, { x: 0, y: 10, width: 100, height: 10 });
    expect(at(patch.picture, 10, 5)[0]).toBeLessThan(at(patch.picture, 90, 5)[0] - 60);
    // Averaged over a few columns, so not the color of one column.
    expect(Math.abs(at(patch.picture, 50, 5)[0] - 150)).toBeLessThan(3);
  });

  it('should not take the letters of the line above as paper', () => {
    // A descender of the line above reaches down to the row just over the area.
    const scan = picture(40, 40, (x, y) => (x === 20 && y >= 12 && y < 16 ? [0, 0, 0] : [255, 255, 255]));
    const patch = makePatch(scan, { x: 0, y: 16, width: 40, height: 10 });
    expect(at(patch.picture, 20, 0)).toEqual([255, 255, 255]);
  });

  it('should use the paper of one side at the edge of the picture, and cut the area to the picture', () => {
    const scan = picture(30, 30, (_, y) => (y < 8 ? [10, 10, 10] : [200, 220, 240]));
    const patch = makePatch(scan, { x: -5, y: 0, width: 50, height: 8 });
    expect(patch.area).toEqual({ x: 0, y: 0, width: 30, height: 8 });
    expect(at(patch.picture, 15, 0)).toEqual([200, 220, 240]);
    expect(at(patch.picture, 15, 7)).toEqual([200, 220, 240]);

    const low = makePatch(scan, { x: 0, y: 22, width: 30, height: 20 });
    expect(low.area).toEqual({ x: 0, y: 22, width: 30, height: 8 });
    expect(at(low.picture, 15, 4)).toEqual([200, 220, 240]);
  });

  it('should take the ink as black when the area has nothing darker than the paper', () => {
    const scan = picture(30, 30, () => [230, 230, 230]);
    expect(makePatch(scan, { x: 5, y: 5, width: 20, height: 10 }).ink).toEqual([0, 0, 0]);
    // One row high: there is no top and bottom to go between.
    expect(makePatch(scan, { x: 5, y: 5, width: 20, height: 0.5 }).picture.height).toBe(1);
  });
});
