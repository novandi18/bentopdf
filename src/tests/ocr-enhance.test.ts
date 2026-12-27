import { describe, it, expect } from 'vitest';
import { createCanvas } from '@napi-rs/canvas';
import {
  chooseSteps, clearBorder, enhance, enhanceGray, findBorder, findPaper, levelLight, measure, measureNoise, median3, readGrid,
} from '@/js/ocr/enhance';
import type { GrayImage } from '@/js/ocr/preprocess';

// -------------------- HELPERS --------------------
const WIDTH = 480;
const HEIGHT = 640;
const PAPER = 240;
const INK = 30;
/** The picture is looked at in squares of this many pixels: its longest side has 96 of them, and no fewer than 8 pixels each. */
const CELL = 8;

const at = (image: GrayImage, x: number, y: number) => image.data[y * image.width + x];

/** A page with lines of "text": dark bands with gaps for the spaces, and a margin around them. */
function page({ paper = PAPER, ink = INK, margin = 64 } = {}): GrayImage {
  const data = new Uint8Array(WIDTH * HEIGHT).fill(paper);
  for (let y = margin; y < HEIGHT - margin; y++) {
    if ((y - margin) % 24 >= 10) continue;
    for (let x = margin; x < WIDTH - margin; x++) {
      if ((x + Math.floor(y / 24) * 17) % 56 < 44) data[y * WIDTH + x] = ink;
    }
  }
  return { data, width: WIDTH, height: HEIGHT };
}

/** Light that falls off from the left to the right, to the given part of it. */
function shade(image: GrayImage, darkest: number) {
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      image.data[y * image.width + x] *= 1 - (1 - darkest) * (x / (image.width - 1));
    }
  }
  return image;
}

/** The page as a photo of it on a table: what is around it has the shade of the table. */
function onTable(image: GrayImage, table: number, margin = 40) {
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      if (x < margin || y < margin || x >= image.width - margin || y >= image.height - margin) image.data[y * image.width + x] = table;
    }
  }
  return image;
}

/** The same numbers on every run. */
function random(seed: number) {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/** Grain: each pixel a little lighter or darker, by about the given number of shades. */
function grain(image: GrayImage, spread: number) {
  const next = random(7);
  for (let i = 0; i < image.data.length; i++) {
    image.data[i] = Math.max(0, Math.min(255, image.data[i] + (next() + next() + next() - 1.5) * 2 * spread));
  }
  return image;
}

const copy = (image: GrayImage): GrayImage => ({ ...image, data: new Uint8Array(image.data) });

/** A place in the first line of text that has ink, and one in a later line. */
const IN_TEXT = { x: 80, y: 68 };
const IN_LATER_TEXT = { x: 250, y: 308 };

// -------------------- TESTS --------------------
describe('Looking at the picture of a page in squares', () => {
  it('should measure the paper and the ink of each square', () => {
    const image = page();
    const grid = readGrid(image);
    expect(grid).toMatchObject({ cell: CELL, columns: WIDTH / CELL, rows: HEIGHT / CELL });
    // A square in the margin, and one in a line of text.
    expect(grid.light[0]).toBe(PAPER);
    expect(grid.dark[0]).toBe(PAPER);
    const inText = (64 / CELL) * grid.columns + 10;
    expect(grid.light[inText]).toBe(INK);
    expect(grid.dark[inText]).toBe(INK);
    // One with the lower edge of a line: both ink and paper.
    const onEdge = (72 / CELL) * grid.columns + 10;
    expect(grid.light[onEdge]).toBe(PAPER);
    expect(grid.dark[onEdge]).toBe(INK);
  });

  it('should count the squares at the edge that are not whole', () => {
    const image: GrayImage = { data: new Uint8Array(100 * 30).fill(200), width: 100, height: 30 };
    const grid = readGrid(image);
    expect(grid).toMatchObject({ cell: 8, columns: 13, rows: 4 });
    expect(Array.from(grid.light).every(value => value === 200)).toBe(true);
  });

  it('should find the paper under what is drawn on it', () => {
    const image = page();
    const grid = readGrid(image);
    const paper = findPaper(grid);
    // Also where a square is full of ink, the paper is as light as around it.
    expect(Math.min(...paper)).toBeGreaterThan(PAPER - 10);
    // A large dark picture is not paper with something on it: it stays dark in its middle.
    const dark = page();
    for (let y = 200; y < 400; y++) dark.data.fill(40, y * WIDTH + 100, y * WIDTH + 300);
    const darkGrid = readGrid(dark);
    expect(findPaper(darkGrid)[Math.floor(300 / CELL) * darkGrid.columns + 200 / CELL]).toBeLessThan(60);
  });
});

describe('Evening out the light of a picture', () => {
  it('should make the paper white where a shadow is, and keep the ink dark', () => {
    const image = shade(page(), 0.4);
    expect(at(image, WIDTH - 20, 20)).toBeLessThan(110);
    const grid = readGrid(image);
    levelLight(image, grid, findPaper(grid));
    for (const x of [20, 150, 300, WIDTH - 20]) expect(at(image, x, 20)).toBeGreaterThan(235);
    // Ink in the light and in the shadow.
    expect(at(image, IN_TEXT.x, IN_TEXT.y)).toBeLessThan(60);
    expect(at(image, WIDTH - 80, 68)).toBeLessThan(60);
  });

  it('should not make a dark place lighter than four times', () => {
    const image: GrayImage = { data: new Uint8Array(64 * 64).fill(20), width: 64, height: 64 };
    const grid = readGrid(image);
    levelLight(image, grid, findPaper(grid));
    expect(at(image, 30, 30)).toBe(80);
  });

  it('should leave a picture alone that is too small to have squares', () => {
    const image: GrayImage = { data: new Uint8Array(6 * 6).fill(100), width: 6, height: 6 };
    const grid = readGrid(image);
    levelLight(image, grid, findPaper(grid));
    expect(at(image, 3, 3)).toBe(100);
  });
});

describe('Finding what lies around the page', () => {
  it('should find the table around a page', () => {
    const image = onTable(page(), 60);
    const grid = readGrid(image);
    const border = findBorder(grid, findPaper(grid));
    const isBorder = (x: number, y: number) => border[Math.floor(y / CELL) * grid.columns + Math.floor(x / CELL)];
    expect(isBorder(4, 4)).toBe(1);
    expect(isBorder(WIDTH - 4, HEIGHT / 2)).toBe(1);
    expect(isBorder(WIDTH / 2, HEIGHT - 4)).toBe(1);
    // The page itself is not, also not its margin and its text.
    expect(isBorder(52, 52)).toBe(0);
    expect(isBorder(100, 68)).toBe(0);
    expect(isBorder(WIDTH / 2, HEIGHT / 2)).toBe(0);
  });

  it('should not take a dark picture on the page for a border', () => {
    const image = page();
    for (let y = 200; y < 400; y++) image.data.fill(40, y * WIDTH + 100, y * WIDTH + 300);
    const grid = readGrid(image);
    expect(findBorder(grid, findPaper(grid)).some(Boolean)).toBe(false);
  });

  it('should not take the margin of a page in a deep shadow for a border', () => {
    // The right side of the page is darker than half of the left. Nothing is around the page.
    const image = shade(page(), 0.25);
    const grid = readGrid(image);
    expect(findBorder(grid, findPaper(grid)).some(Boolean)).toBe(false);
  });

  it('should make the table white and keep the page', () => {
    const image = onTable(page(), 60, 44);
    const grid = readGrid(image);
    clearBorder(image, grid, findBorder(grid, findPaper(grid)));
    expect(at(image, 4, 4)).toBe(255);
    expect(at(image, WIDTH - 4, HEIGHT / 2)).toBe(255);
    // The table ends in the middle of a square. The rest of it in that square is white, too.
    expect(at(image, 42, 300)).toBe(255);
    expect(at(image, 46, 300)).toBe(PAPER);
    expect(at(image, IN_TEXT.x, IN_TEXT.y)).toBe(INK);
    expect(at(image, IN_LATER_TEXT.x, IN_LATER_TEXT.y)).toBe(INK);
  });

  it('should leave the text of a page in a deep shadow, with a table around it', () => {
    // Text up to the edge of the paper, which lies on a table that is a little darker than its shadow.
    const image = onTable(shade(page({ margin: 44 }), 0.3), 30, 40);
    const before = copy(image);
    const grid = readGrid(image);
    const border = findBorder(grid, findPaper(grid));
    expect(border.some(Boolean)).toBe(true);
    clearBorder(image, grid, border);
    // The ink of the darkest lines is still there.
    const x = WIDTH - 60;
    expect(at(before, x, 48)).toBeLessThan(20);
    expect(at(image, x, 48)).toBe(at(before, x, 48));
  });
});

describe('Measuring what a picture is like', () => {
  it('should find no grain on a clean page, and grain where there is some', () => {
    expect(measureNoise(page())).toBe(0);
    const noisy = measureNoise(grain(page(), 12));
    expect(noisy).toBeGreaterThan(4);
    expect(noisy).toBeLessThan(20);
    expect(measureNoise({ data: new Uint8Array(4), width: 2, height: 2 })).toBe(0);
  });

  it('should tell a clean page from one with a shadow, a border or grain', () => {
    expect(measure(page())).toEqual({ noise: 0, shade: 0, border: 0, contrast: PAPER - INK });
    const shaded = measure(shade(page(), 0.5));
    expect(shaded.shade).toBeGreaterThan(0.3);
    expect(shaded.border).toBe(0);
    const bordered = measure(onTable(page(), 60));
    expect(bordered.border).toBeGreaterThan(0.2);
    expect(bordered.border).toBeLessThan(0.35);
    // The paper of the page itself is evenly lit.
    expect(bordered.shade).toBeLessThan(0.05);
    expect(measure(grain(page(), 12)).noise).toBeGreaterThan(4);
    expect(measure(page({ paper: 200, ink: 130 })).contrast).toBe(70);
  });

  it('should choose the steps that a picture needs', () => {
    const clean = { noise: 0.5, shade: 0.02, border: 0, contrast: 200 };
    expect(chooseSteps(clean)).toEqual([]);
    expect(chooseSteps({ ...clean, noise: 6 })).toEqual(['median']);
    expect(chooseSteps({ ...clean, shade: 0.3 })).toEqual(['level']);
    // The light is evened out before the border is made white, so that no edge is left.
    expect(chooseSteps({ ...clean, border: 0.1 })).toEqual(['level', 'border']);
    expect(chooseSteps({ noise: 6, shade: 0.3, border: 0.1, contrast: 200 })).toEqual(['median', 'level', 'border']);
  });
});

describe('Taking grain away', () => {
  it('should take single dots away and keep the edges of the letters', () => {
    const image = page();
    image.data[20 * WIDTH + 20] = 0;
    image.data[300 * WIDTH + 30] = 0;
    // A white dot in a line of text.
    image.data[IN_TEXT.y * WIDTH + IN_TEXT.x] = 255;
    const result = median3(image);
    expect(result.data).not.toBe(image.data);
    expect(at(result, 20, 20)).toBe(PAPER);
    expect(at(result, 30, 300)).toBe(PAPER);
    expect(at(result, IN_TEXT.x, IN_TEXT.y)).toBe(INK);
    // The upper edge of a line is where it was.
    expect(at(result, 100, 63)).toBe(PAPER);
    expect(at(result, 100, 64)).toBe(INK);
    // The picture that was given is not changed.
    expect(at(image, 20, 20)).toBe(0);
  });

  it('should give the middle one of the nine shades', () => {
    const shades = [9, 1, 8, 2, 7, 3, 6, 4, 5];
    const image: GrayImage = { data: Uint8Array.from(shades), width: 3, height: 3 };
    expect(median3(image).data[4]).toBe(5);
    // In every order of the same shades.
    const next = random(3);
    for (let round = 0; round < 200; round++) {
      const mixed = Array.from({ length: 9 }, () => Math.floor(next() * 256));
      const middle = mixed.slice().sort((a, b) => a - b)[4];
      expect(median3({ data: Uint8Array.from(mixed), width: 3, height: 3 }).data[4]).toBe(middle);
    }
    // The pixels at the edge have no nine: they stay.
    expect(Array.from(median3(image).data).filter((_, index) => index !== 4)).toEqual(shades.filter((_, index) => index !== 4));
  });
});

describe('Preparing the picture of a page', () => {
  it('should do nothing to a clean page', () => {
    const image = page();
    const result = enhanceGray(image, 'auto');
    expect(result.steps).toEqual([]);
    expect(result.image).toBe(image);
    expect(at(image, 20, 20)).toBe(PAPER);
  });

  it('should choose the steps for a photo of a page on a table, in uneven light and with grain', () => {
    const image = grain(onTable(shade(page(), 0.6), 50), 10);
    const { image: result, steps } = enhanceGray(image, 'auto');
    expect(steps).toEqual(['median', 'level', 'border']);
    expect(at(result, 4, 4)).toBe(255);
    expect(at(result, WIDTH - 60, 52)).toBeGreaterThan(215);
    expect(at(result, 100, 68)).toBeLessThan(90);
  });

  it('should do the steps that are asked for, whatever the picture is like', () => {
    const bordered = onTable(page(), 60);
    enhanceGray(bordered, ['border']);
    expect(at(bordered, 4, 4)).toBe(255);
    expect(at(bordered, 100, 68)).toBe(INK);
  });

  function drawn(color: string, darken: boolean) {
    const canvas = createCanvas(WIDTH, HEIGHT);
    const context = canvas.getContext('2d');
    context.fillStyle = color;
    context.fillRect(0, 0, WIDTH, HEIGHT);
    context.fillStyle = '#202020';
    for (let y = 64; y < HEIGHT - 64; y += 24) context.fillRect(64, y, WIDTH - 128, 10);
    if (darken) {
      const shadow = context.createLinearGradient(0, 0, WIDTH, 0);
      shadow.addColorStop(0, 'rgba(0, 0, 0, 0)');
      shadow.addColorStop(1, 'rgba(0, 0, 0, 0.6)');
      context.fillStyle = shadow;
      context.fillRect(0, 0, WIDTH, HEIGHT);
    }
    const pixel = (x: number, y: number) => Array.from(context.getImageData(x, y, 1, 1).data);
    return { canvas: canvas as unknown as HTMLCanvasElement, pixel };
  }

  it('should even out the light of a picture on a canvas', () => {
    const { canvas, pixel } = drawn('#f0f0e0', true);
    expect(pixel(WIDTH - 20, 20)[0]).toBeLessThan(120);
    expect(enhance(canvas, 'auto')).toEqual(['level']);
    const [red, green, blue, alpha] = pixel(WIDTH - 20, 20);
    expect(red).toBeGreaterThan(235);
    // The picture is one in shades of gray now.
    expect(green).toBe(red);
    expect(blue).toBe(red);
    expect(alpha).toBe(255);
    expect(pixel(WIDTH - 100, 68)[0]).toBeLessThan(80);
  });

  it('should not touch a picture that needs nothing, or when it is switched off', () => {
    const clean = drawn('#f0f0e0', false);
    expect(enhance(clean.canvas, 'auto')).toEqual([]);
    expect(clean.pixel(20, 20)).toEqual([240, 240, 224, 255]);
    const dark = drawn('#f0f0e0', true);
    const before = dark.pixel(WIDTH - 20, 20);
    expect(enhance(dark.canvas, 'off')).toEqual([]);
    expect(enhance(dark.canvas, [])).toEqual([]);
    expect(dark.pixel(WIDTH - 20, 20)).toEqual(before);
  });
});
