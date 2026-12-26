import type { Box, Matrix, Orientation, Point } from './types.js';

export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/** The transform that applies `first`, then `second`. */
export function compose(first: Matrix, second: Matrix): Matrix {
    const [a1, b1, c1, d1, e1, f1] = first;
    const [a2, b2, c2, d2, e2, f2] = second;
    return [
        a2 * a1 + c2 * b1,
        b2 * a1 + d2 * b1,
        a2 * c1 + c2 * d1,
        b2 * c1 + d2 * d1,
        a2 * e1 + c2 * f1 + e2,
        b2 * e1 + d2 * f1 + f2,
    ];
}

export function invert([a, b, c, d, e, f]: Matrix): Matrix {
    const det = a * d - b * c;
    return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
}

export function applyToPoint([a, b, c, d, e, f]: Matrix, { x, y }: Point): Point {
    return { x: a * x + c * y + e, y: b * x + d * y + f };
}

/** Like applyToPoint, but for a direction: it is turned and scaled, not moved. */
export function applyToVector([a, b, c, d]: Matrix, { x, y }: Point): Point {
    return { x: a * x + c * y, y: b * x + d * y };
}

/**
 * How a canvas of this size is drawn turned clockwise around its center, for the
 * canvas with the result. Quarter turns swap the width and the height, so that nothing
 * is cut off. Other angles keep the size: they are small, to straighten a scan.
 */
export function rotation(width: number, height: number, degrees: number) {
    const isSideways = Math.abs(degrees) % 180 === 90;
    const size = isSideways ? { width: height, height: width } : { width, height };
    const angle = (degrees * Math.PI) / 180;
    // Whole turns are exact. Math.cos(Math.PI / 2) is not 0.
    const cos = degrees % 90 === 0 ? [1, 0, -1, 0][((degrees % 360) + 360) % 360 / 90] : Math.cos(angle);
    const sin = degrees % 90 === 0 ? [0, 1, 0, -1][((degrees % 360) + 360) % 360 / 90] : Math.sin(angle);
    const matrix: Matrix = [
        cos, sin, -sin, cos,
        size.width / 2 - (cos * width - sin * height) / 2,
        size.height / 2 - (sin * width + cos * height) / 2,
    ];
    return { ...size, matrix };
}

/** The smallest upright box around a box after a transform. */
export function transformBox(matrix: Matrix, { x0, y0, x1, y1 }: Box): Box {
    const corners = [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }]
        .map(corner => applyToPoint(matrix, corner));
    const xs = corners.map(({ x }) => x);
    const ys = corners.map(({ y }) => y);
    return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}

export const toOrientation = (degrees: number) => ((((Math.round(degrees / 90) * 90) % 360) + 360) % 360) as Orientation;
