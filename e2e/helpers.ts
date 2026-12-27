import { expect, type Page } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const A4 = { width: 595.28, height: 841.89 };

/**
 * Hosts that the home page asks, and did before there was text recognition: the
 * visitor counter and the logos in the footer. Nothing else may be asked.
 */
const KNOWN_HOSTS = /(^|\.)(simpleanalyticscdn\.com|simpleanalytics\.com|pdffiller\.com)$/;

/** Collects the requests of a page that go to another host. Call the result to get them. */
export function watchRequests(page: Page) {
    const found = new Set<string>();
    page.on('request', (request) => {
        const url = new URL(request.url());
        if (!url.protocol.startsWith('http')) return;
        if (url.hostname === 'localhost' || KNOWN_HOSTS.test(url.hostname)) return;
        found.add(`${url.host}${url.pathname}`.slice(0, 120));
    });
    return () => [...found];
}

/** Collects the errors that a page does not catch. Call the result to get them. */
export function watchErrors(page: Page) {
    const found: string[] = [];
    page.on('pageerror', (error) => {
        // A notice of the browser about the layout of the viewer, which costs nothing.
        if (/ResizeObserver loop/.test(String(error))) return;
        found.push(String(error).slice(0, 300));
    });
    return () => found;
}

export interface ScanOptions {
    /** Pixels per inch of the pictures. */
    dpi?: number;
    /** A font of the browser, as in CSS. */
    font?: string;
    /** Size of the letters in points. */
    size?: number;
}

/**
 * A PDF as a scanner makes it: each page is one picture, with no text. The browser
 * draws the lines, so the page has to be open on a site.
 */
export async function makeScanPdf(page: Page, pages: string[][], { dpi = 200, font = 'serif', size = 15 }: ScanOptions = {}) {
    const pictures = await page.evaluate(({ pages, dpi, font, size }) => pages.map((lines) => {
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(8.27 * dpi);
        canvas.height = Math.round(11.69 * dpi);
        const context = canvas.getContext('2d');
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.fillStyle = '#111111';
        const height = size * dpi / 72;
        context.font = `${height}px ${font}`;
        lines.forEach((line, index) => context.fillText(line, dpi, dpi * 1.2 + index * height * 1.7));
        return canvas.toDataURL('image/jpeg', 0.92);
    }), { pages, dpi, font, size });

    const doc = await PDFDocument.create();
    for (const picture of pictures) {
        const image = await doc.embedJpg(Buffer.from(picture.split(',')[1], 'base64'));
        doc.addPage([A4.width, A4.height]).drawImage(image, { x: 0, y: 0, ...A4 });
    }
    return Buffer.from(await doc.save());
}

/** A PDF with real text, as a word processor makes it. One standard font, not embedded. */
export async function makeTextPdf(pages: string[][], { size = 14, font = StandardFonts.Helvetica }: { size?: number; font?: StandardFonts } = {}) {
    const doc = await PDFDocument.create();
    const embedded = await doc.embedFont(font);
    for (const lines of pages) {
        const page = doc.addPage([A4.width, A4.height]);
        lines.forEach((line, index) => page.drawText(line, { x: 72, y: A4.height - 90 - index * size * 1.7, size, font: embedded }));
    }
    return Buffer.from(await doc.save());
}

/**
 * A PDF whose pages all show the same block of text, as a letterhead: the block is part
 * of the PDF once, and each page draws it.
 */
export async function makeLetterheadPdf(head: string, pages: string[]) {
    const source = await PDFDocument.create();
    source.addPage([400, 60]).drawText(head, { x: 0, y: 20, size: 16, font: await source.embedFont(StandardFonts.Helvetica) });
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const [block] = await doc.embedPdf(await source.save());
    for (const line of pages) {
        const page = doc.addPage([A4.width, A4.height]);
        page.drawPage(block, { x: 72, y: A4.height - 110 });
        page.drawText(line, { x: 72, y: A4.height - 160, size: 14, font });
    }
    return Buffer.from(await doc.save());
}

/**
 * A scan of a page with a heading, a table with lines around its cells, and a sentence
 * under it. Drawn by the browser, as makeScanPdf does.
 */
export async function makeTablePdf(page: Page, heading: string, rows: string[][], closing: string, dpi = 200) {
    const picture = await page.evaluate(({ heading, rows, closing, dpi }) => {
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(8.27 * dpi);
        canvas.height = Math.round(11.69 * dpi);
        const context = canvas.getContext('2d');
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.fillStyle = '#111111';
        context.strokeStyle = '#111111';
        context.lineWidth = Math.max(2, dpi / 100);
        context.font = `${dpi * 0.3}px serif`;
        context.fillText(heading, dpi, dpi * 1.3);

        const [left, top, width, height] = [dpi, dpi * 2, dpi * 2, dpi * 0.5];
        context.font = `${dpi * 0.21}px serif`;
        rows.forEach((row, rowIndex) => row.forEach((cell, column) => {
            context.strokeRect(left + column * width, top + rowIndex * height, width, height);
            context.fillText(cell, left + column * width + dpi * 0.15, top + rowIndex * height + height * 0.65);
        }));
        context.fillText(closing, dpi, top + rows.length * height + dpi * 0.8);
        return canvas.toDataURL('image/jpeg', 0.92);
    }, { heading, rows, closing, dpi });

    const doc = await PDFDocument.create();
    const image = await doc.embedJpg(Buffer.from(picture.split(',')[1], 'base64'));
    doc.addPage([A4.width, A4.height]).drawImage(image, { x: 0, y: 0, ...A4 });
    return Buffer.from(await doc.save());
}

export const status = (page: Page) => page.locator('#editor-ocr-status');

/** Opens a PDF in the PDF editor, and waits until its pages were looked at. */
export async function openEditor(page: Page, name: string, buffer: Buffer, expected: RegExp = /scan/i) {
    if (new URL(page.url()).pathname !== '/') await page.goto('/');
    await page.click('.tool-card[data-tool-id="edit"]');
    await page.setInputFiles('#file-input', { name, mimeType: 'application/pdf', buffer });
    await expect(status(page)).toContainText(expected, { timeout: 120_000 });
}

/** Recognizes the text with the settings dialog of the editor, and waits until it is in the PDF. */
export async function recognize(page: Page, { languages = ['eng'], engine = 'tesseract' }: { languages?: string[]; engine?: 'tesseract' | 'paddle' } = {}) {
    await page.click('#editor-ocr-start');
    for (const code of languages) await page.check(`#editor-ocr-dialog .lang-checkbox[value="${code}"]`);
    await page.selectOption('#editor-ocr-dialog [data-ocr="engine"]', engine);
    await expect(page.locator('#editor-ocr-run')).toBeEnabled();
    await page.click('#editor-ocr-run');
    await expect(status(page)).toContainText('part of the PDF', { timeout: 280_000 });
}

/**
 * Searches in the viewer of the editor, and gives the text of its search panel. The
 * panel names the number of places that were found.
 */
export async function searchViewer(page: Page, words: string) {
    const button = page.locator('#embed-pdf-container button[aria-label="Search"]').first();
    await button.click();
    const input = page.locator('#embed-pdf-container input[placeholder*="Search"]').first();
    await input.fill(words);
    await input.press('Enter');
    // The viewer searches all pages, and shows what it found a moment later.
    await page.waitForTimeout(2500);
    const panel = await input.evaluate((element) => {
        let node: HTMLElement = element as HTMLElement;
        for (let level = 0; level < 6 && node.parentElement; level++) node = node.parentElement;
        return node.innerText.replace(/\s+/g, ' ');
    });
    await button.click();
    return panel;
}

/**
 * The number of places in which the viewer finds these words, in all pages. Asked of
 * the viewer itself: its search panel shows the number a moment later, and not at the
 * same moment in every browser.
 */
export async function countInViewer(page: Page, words: string) {
    return page.evaluate(async (keyword) => {
        const viewer = document.querySelector('#embed-pdf-container')?.firstElementChild as unknown as { registry: Promise<any> };
        const search = (await viewer.registry).getPlugin('search').provides();
        const found = await search.searchAllPages(keyword).toPromise();
        search.stopSearch();
        return found.total as number;
    }, words);
}

/** The PDF as it is in the editor now: what its Download button saves. */
export async function downloadFromEditor(page: Page) {
    const bytes = await page.evaluate(async () => {
        const viewer = document.querySelector('#embed-pdf-container')?.firstElementChild as unknown as { registry: Promise<any> };
        const saved: ArrayBuffer = await (await viewer.registry).getPlugin('export').provides().saveAsCopy().toPromise();
        return Array.from(new Uint8Array(saved));
    });
    return Buffer.from(bytes);
}

/**
 * The text of each page of a PDF as another program reads it: pdf.js, which Firefox
 * shows PDFs with. Not the engine of the editor, which wrote the PDF.
 */
export async function textOfPdf(buffer: Buffer) {
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const pdf = await getDocument({ data: new Uint8Array(buffer), useSystemFonts: false, isEvalSupported: false, verbosity: 0 }).promise;
    const pages: string[] = [];
    for (let number = 1; number <= pdf.numPages; number++) {
        const content = await (await pdf.getPage(number)).getTextContent();
        pages.push(content.items.map(item => ('str' in item ? item.str : '')).join(' ').replace(/\s+/g, ' ').trim());
    }
    await pdf.destroy();
    return pages;
}

/** What was recognized, as the file that the editor exports in a format. */
export async function exportFile(page: Page, format: string) {
    await page.selectOption('#editor-ocr-format', format);
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#editor-ocr-download')]);
    const stream = await download.createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    return { name: download.suggestedFilename(), bytes: Buffer.concat(chunks) };
}

/** The recognized text, as the editor exports it. */
export const exportText = async (page: Page, format = 'txt') => (await exportFile(page, format)).bytes.toString('utf8');
