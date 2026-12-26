import { joinWords, lineHeight, lineText, pageText, paragraphs, readableWords } from './text.js';
import type { Box, OcrLine, OcrPage, OcrResult } from './types.js';

export type ExportFormat = 'txt' | 'md' | 'hocr' | 'json';

export const EXPORT_TYPES: Record<ExportFormat, { name: string; extension: string; type: string }> = {
    txt: { name: 'Plain text', extension: 'txt', type: 'text/plain' },
    md: { name: 'Markdown', extension: 'md', type: 'text/markdown' },
    hocr: { name: 'hOCR', extension: 'hocr', type: 'text/html' },
    json: { name: 'JSON', extension: 'json', type: 'application/json' },
};

/** The text as it is on the pages, line by line. */
export function toText(result: OcrResult) {
    return result.pages.map(pageText).filter(Boolean).join('\n\n');
}

/** A line that is this much taller than most is a heading, when its paragraph is short. */
const HEADING = 1.3;
const LARGE_HEADING = 1.8;
const HEADING_MAX_LINES = 2;

const BULLET = /^[•·‣▪◦●○■□–—-]\s+/;
// Only what would change how the text is shown. Escaping more makes the file hard to read.
const escapeMarkdown = (text: string) => text.replace(/[\\`*_<[]/g, '\\$&').replace(/^(#{1,6}|>|\+)(?=\s)/, '\\$1');

/**
 * The lines of a paragraph as one line of running text. A word that was divided at
 * the end of a line is put together again.
 */
export function joinLines(lines: string[]) {
    return lines.reduce((text, line) => {
        if (!text) return line;
        if (/\p{L}-$/u.test(text) && /^\p{Ll}/u.test(line)) return text.slice(0, -1) + line;
        return joinWords([text, line]);
    }, '');
}

function median(values: number[]) {
    const sorted = values.slice().sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

/** Running text with headings and lists, for notes and for other programs to work on. */
export function toMarkdown(result: OcrResult) {
    const usualHeight = median(result.pages.flatMap(page => page.lines.filter(line => readableWords(line).length).map(lineHeight)));
    const pages = result.pages.map(page => paragraphs(page).map(lines => {
        const text = joinLines(lines.map(lineText));
        if (BULLET.test(text)) return `- ${escapeMarkdown(text.replace(BULLET, ''))}`;
        const height = median(lines.map(lineHeight));
        if (lines.length <= HEADING_MAX_LINES && usualHeight > 0) {
            if (height >= usualHeight * LARGE_HEADING) return `# ${escapeMarkdown(text)}`;
            if (height >= usualHeight * HEADING) return `## ${escapeMarkdown(text)}`;
        }
        return escapeMarkdown(text);
    }).join('\n\n'));
    return pages.filter(Boolean).join('\n\n---\n\n');
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`);
const boxText = ({ x0, y0, x1, y1 }: Box) => `bbox ${Math.round(x0)} ${Math.round(y0)} ${Math.round(x1)} ${Math.round(y1)}`;

/** The baseline as hOCR wants it: how steep it is, and how far it is above the bottom left corner of the line. */
function baselineText({ baseline, box }: OcrLine) {
    const run = baseline.x1 - baseline.x0;
    const slope = run ? (baseline.y1 - baseline.y0) / run : 0;
    const offset = baseline.y0 + slope * (box.x0 - baseline.x0) - box.y1;
    return `baseline ${Math.round(slope * 1000) / 1000} ${Math.round(offset)}`;
}

/** The words with their places, in the format that OCR programs exchange. */
export function toHocr(result: OcrResult) {
    const pages = result.pages.map((page) => {
        const number = page.pageIndex + 1;
        let lineNumber = 0;
        let wordNumber = 0;
        const parts = paragraphs(page).map((lines, index) => {
            const spans = lines.map((line) => {
                const words = readableWords(line).map(word =>
                    `      <span class="ocrx_word" id="word_${number}_${++wordNumber}" title="${boxText(word.box)}; x_wconf ${Math.round(word.confidence)}">${escapeHtml(word.text.trim())}</span>`);
                return `     <span class="ocr_line" id="line_${number}_${++lineNumber}" title="${boxText(line.box)}; ${baselineText(line)}">\n${words.join('\n')}\n     </span>`;
            });
            return `    <p class="ocr_par" id="par_${number}_${index + 1}">\n${spans.join('\n')}\n    </p>`;
        });
        return `  <div class="ocr_page" id="page_${number}" title="${boxText({ x0: 0, y0: 0, x1: page.width, y1: page.height })}; ppageno ${page.pageIndex}">\n${parts.join('\n')}\n  </div>`;
    });
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml">
 <head>
  <title></title>
  <meta http-equiv="Content-Type" content="text/html;charset=utf-8" />
  <meta name="ocr-system" content="BentoPDF (${escapeHtml(result.engine)})" />
  <meta name="ocr-langs" content="${escapeHtml(result.languages.join(' '))}" />
  <meta name="ocr-capabilities" content="ocr_page ocr_par ocr_line ocrx_word" />
 </head>
 <body>
${pages.join('\n')}
 </body>
</html>
`;
}

const roundBox = ({ x0, y0, x1, y1 }: Box) => [x0, y0, x1, y1].map(Math.round);

/** Everything that was recognized, for other programs. Places are in pixels of the picture of the page. */
export function toJson(result: OcrResult) {
    return JSON.stringify({
        engine: result.engine,
        languages: result.languages,
        pages: result.pages.map((page: OcrPage) => ({
            page: page.pageIndex + 1,
            width: page.width,
            height: page.height,
            orientation: page.orientation,
            skew: page.skew,
            text: pageText(page),
            lines: page.lines.filter(line => readableWords(line).length).map(line => ({
                text: lineText(line),
                box: roundBox(line.box),
                paragraph: line.paragraph,
                words: readableWords(line).map(word => ({
                    text: word.text.trim(), confidence: Math.round(word.confidence), box: roundBox(word.box),
                })),
            })),
        })),
    }, null, 1);
}

export function exportAs(format: ExportFormat, result: OcrResult) {
    const text = { txt: toText, md: toMarkdown, hocr: toHocr, json: toJson }[format](result);
    return new Blob([text], { type: `${EXPORT_TYPES[format].type};charset=utf-8` });
}
