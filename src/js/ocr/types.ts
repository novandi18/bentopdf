/**
 * An affine transform [a, b, c, d, e, f], as in PDF and on a canvas:
 * x' = a·x + c·y + e and y' = b·x + d·y + f.
 */
export type Matrix = [number, number, number, number, number, number];

export interface Point { x: number; y: number }

/** In pixels of the recognized image. The y axis points down. */
export interface Box { x0: number; y0: number; x1: number; y1: number }

export interface OcrWord {
    text: string;
    /** 0 to 100. */
    confidence: number;
    box: Box;
    /** Set when someone corrected the text by hand. */
    corrected?: boolean;
}

export interface OcrLine {
    /** In the order in which they are read. In Arabic or Hebrew, the first is the rightmost. */
    words: OcrWord[];
    box: Box;
    /** Where the letters stand, from the left end of the line to the right end. */
    baseline: { x0: number; y0: number; x1: number; y1: number };
    /** From the baseline to the top of the tall letters, in pixels. */
    ascent: number;
    /** From the baseline to the bottom of letters like "p", in pixels. */
    descent?: number;
    /** Lines of one paragraph have the same number. */
    paragraph: number;
    /**
     * Lines of one part of the page have the same number: a column, a heading over
     * the columns, a table. Without it, the whole page is one part.
     */
    block?: number;
    /** For a line in a table: which table of the page, and the cell it is in, counted from 0. */
    cell?: TableCell;
}

export interface TableCell { table: number; row: number; column: number }

/** A table on a page. Its text is in the lines that have a cell of it. */
export interface OcrTable {
    box: Box;
    rows: number;
    columns: number;
}

export type Orientation = 0 | 90 | 180 | 270;

export interface OcrPage {
    /** Counted from 0. */
    pageIndex: number;
    /** Size of the recognized image, which is upright and straightened. */
    width: number;
    height: number;
    /** From pixels of that image to the coordinates used in the content of the PDF page. */
    imageToPdf: Matrix;
    /** In the order in which they are read: column by column, and a table row by row. */
    lines: OcrLine[];
    tables?: OcrTable[];
    /** How many degrees clockwise the page has to be turned to be upright. */
    orientation: Orientation;
    /** How many degrees clockwise the scan was tilted. */
    skew: number;
    /**
     * The visible part of the page and how it was turned when it was recognized. The
     * text is not added to a page that was changed since.
     */
    view?: number[];
    rotation?: number;
}

export interface OcrResult {
    engine: EngineId;
    languages: string[];
    pages: OcrPage[];
    /** Pages that could not be read, counted from 0. */
    failed: number[];
}

export type EngineId = 'tesseract' | 'paddle';

/** What an engine returns for one image. */
export interface EngineOutput {
    lines: OcrLine[];
}

export interface OrientationGuess {
    /** How many degrees clockwise the image has to be turned to be upright. */
    degrees: Orientation;
    /** Name of the writing system, such as "Latin" or "Cyrillic". */
    script: string | null;
    /** How much better the writing system fits than the next one. Below 1, it is a guess. */
    scriptConfidence: number;
}

export interface OcrEngine {
    readonly id: EngineId;
    /** How many images it can work on at the same time. */
    readonly concurrency: number;
    recognize(image: HTMLCanvasElement): Promise<EngineOutput>;
    /** Resolves with nothing when it cannot tell, for example on a page with little text. */
    detectOrientation(image: HTMLCanvasElement): Promise<OrientationGuess | null>;
    /** Stops at once. Work that is still running never ends. */
    dispose(): Promise<void>;
}

/**
 * Settings of the engines other than those the site uses. They are for measuring
 * what a setting does (bench/variants.json): what proved better became the default.
 */
export interface EngineTuning {
    /**
     * Standard engine: how the lines are looked for. 3 finds columns and pictures on
     * the page itself, 6 takes the page as one block of text, 11 takes words where they are.
     */
    pageMode?: 3 | 4 | 6 | 11;
    /**
     * AI engine: false spreads the words of a line over the line by their lengths, as
     * it was before the model was asked where they are (engines/ctc.ts).
     */
    wordPlaces?: boolean;
    /**
     * AI engine: false does not read again the numbers that the model for the Arabic
     * alphabet leaves out of a line (unreadParts in engines/ctc.ts).
     */
    numbers?: boolean;
}

export interface EngineOptions {
    languages: string[];
    /** Number of pages that will be recognized. */
    pageCount: number;
    /** Pixels per inch of the pictures. */
    resolution: number;
    tuning?: EngineTuning;
    /** Called when a language or model has to be downloaded first, with its name. */
    onDownload?: (name: string) => void;
}

/**
 * text: has text that can be selected, and no large pictures.
 * scanned: a picture of a page, with no text or very little.
 * mixed: has text, and also large pictures that may contain more.
 * recognized: has invisible text already, from this or another OCR program.
 * blank: has neither text nor pictures. It may be empty, or a drawing.
 */
export type PageKind = 'text' | 'scanned' | 'mixed' | 'recognized' | 'blank';

export interface PageInfo {
    pageIndex: number;
    kind: PageKind;
    /** Number of visible characters. */
    textLength: number;
    /** Part of the page that is covered by pictures, 0 to 1. */
    imageCoverage: number;
    /** The invisible text was added by this app, which can replace and remove it. */
    isOwn: boolean;
}
