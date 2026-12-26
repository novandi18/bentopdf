import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { createCanvas } from '@napi-rs/canvas';
import { applyToPoint } from '@/js/ocr/geometry';
import { estimateSkew, findThreshold, release, shrink, toGray, turn } from '@/js/ocr/preprocess';
import type { GrayImage } from '@/js/ocr/preprocess';

// -------------------- HELPERS --------------------
const WIDTH = 500;
const HEIGHT = 700;
const WHITE = 245;
const BLACK = 25;

/**
 * A page with lines of "text": dark bands with gaps for the spaces, tilted clockwise by
 * the given angle. On a picture y points down, so the lines go down to the right.
 */
function lines(degrees: number, { paper = WHITE, ink = BLACK } = {}): GrayImage {
  const data = new Uint8Array(WIDTH * HEIGHT).fill(paper);
  const slope = Math.tan((degrees * Math.PI) / 180);
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 40; x < WIDTH - 40; x++) {
      const level = y - (x - WIDTH / 2) * slope;
      const isOnLine = level > 60 && level < HEIGHT - 60 && ((level % 28) + 28) % 28 < 9;
      const isInWord = (x + Math.floor(level / 28) * 37) % 90 < 70;
      if (isOnLine && isInWord) data[y * WIDTH + x] = ink;
    }
  }
  return { data, width: WIDTH, height: HEIGHT };
}

/** The shade of gray of a pixel of a canvas, from 0 to 255. */
function shade(canvas: any, x: number, y: number) {
  const [red, green, blue] = canvas.getContext('2d').getImageData(x, y, 1, 1).data;
  return Math.round((red + green + blue) / 3);
}

function drawing(width: number, height: number) {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);
  return { canvas: canvas as unknown as HTMLCanvasElement, context };
}

// -------------------- TESTS --------------------
describe('Preparing a scan for recognition', () => {
  beforeAll(() => {
    // The code makes its canvases as a page does. Here, they have to be ones that can draw.
    const createElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => (tag === 'canvas' ? createCanvas(1, 1) as any : createElement(tag)));
  });
  afterAll(() => vi.restoreAllMocks());

  it('should find the shade between ink and paper', () => {
    const data = new Uint8Array(1000).fill(200);
    data.fill(40, 0, 150);
    const threshold = findThreshold(data);
    expect(threshold).toBeGreaterThanOrEqual(40);
    expect(threshold).toBeLessThan(200);
    // A page of one shade has nothing to separate.
    expect(findThreshold(new Uint8Array(100).fill(128))).toBe(127);
  });

  it.each([3, -4.5, 0.8, -1.3, 7])('should measure a tilt of %f degrees', (degrees) => {
    expect(Math.abs(estimateSkew(lines(degrees)) - degrees)).toBeLessThan(0.5);
  });

  it('should find no tilt on a page that is straight', () => {
    expect(Math.abs(estimateSkew(lines(0)))).toBeLessThan(0.1);
  });

  it('should measure the tilt of light text on a dark page', () => {
    expect(Math.abs(estimateSkew(lines(2.5, { paper: 20, ink: 230 })) - 2.5)).toBeLessThan(0.5);
  });

  it('should not guess a tilt where there are no lines of text', () => {
    const empty = { data: new Uint8Array(WIDTH * HEIGHT).fill(WHITE), width: WIDTH, height: HEIGHT };
    expect(estimateSkew(empty)).toBe(0);

    // Dots all over the page look the same from every angle.
    const dots = { ...empty, data: empty.data.slice() };
    let seed = 7;
    for (let i = 0; i < 20000; i++) {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      dots.data[seed % dots.data.length] = BLACK;
    }
    expect(estimateSkew(dots)).toBe(0);
  });

  it('should make a smaller copy of a large picture only', () => {
    const { canvas } = drawing(800, 400);
    const small = shrink(canvas, 200);
    expect([small.width, small.height]).toEqual([200, 100]);
    expect(shrink(canvas, 800)).toBe(canvas);
    expect(shrink(canvas, 2000)).toBe(canvas);
  });

  it('should read a picture in shades of gray', () => {
    const { canvas, context } = drawing(40, 20);
    context.fillStyle = '#000000';
    context.fillRect(0, 0, 20, 20);
    const gray = toGray(canvas, 100);
    expect(gray).toMatchObject({ width: 40, height: 20 });
    expect(gray.data[5]).toBe(0);
    expect(gray.data[35]).toBe(255);
    expect(toGray(canvas, 20)).toMatchObject({ width: 20, height: 10 });
  });

  it('should turn a picture clockwise, and tell where each place went', () => {
    const { canvas, context } = drawing(200, 100);
    context.fillStyle = '#000000';
    context.fillRect(10, 10, 40, 20); // In the top left corner.

    const quarter = turn(canvas, 90);
    expect([quarter.canvas.width, quarter.canvas.height]).toEqual([100, 200]);
    // The top left corner is the top right one now.
    const to = applyToPoint(quarter.matrix, { x: 30, y: 20 });
    expect(to).toEqual({ x: 80, y: 30 });
    expect(shade(quarter.canvas, to.x, to.y)).toBeLessThan(30);
    expect(shade(quarter.canvas, 20, 170)).toBeGreaterThan(225);

    const half = turn(canvas, 180);
    expect([half.canvas.width, half.canvas.height]).toEqual([200, 100]);
    expect(shade(half.canvas, 170, 80)).toBeLessThan(30);
    expect(shade(half.canvas, 30, 20)).toBeGreaterThan(225);
  });

  it('should fill what a small turn uncovers with white', () => {
    const canvas = createCanvas(200, 100);
    const context = canvas.getContext('2d');
    context.fillStyle = '#000000';
    context.fillRect(0, 0, 200, 100);
    const turned = turn(canvas as unknown as HTMLCanvasElement, 5);
    expect([turned.canvas.width, turned.canvas.height]).toEqual([200, 100]);
    expect(shade(turned.canvas, 100, 50)).toBeLessThan(30);
    expect(shade(turned.canvas, 1, 98)).toBeGreaterThan(225);
  });

  it('should give the memory of a canvas back', () => {
    const canvas = { width: 300, height: 300 } as HTMLCanvasElement;
    release(canvas);
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
  });
});
