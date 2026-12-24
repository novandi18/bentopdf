import JSZip from 'jszip';

const SHEET_PATH = /^xl\/worksheets\/[^/]+\.xml$/;

// Paper sizes, as numbered in XLSX files.
const LETTER = '1';
const A4 = '9';
const LETTER_REGIONS = ['US', 'CA', 'MX', 'PH'];

// The same sizes in landscape, as written in ODS files.
const LANDSCAPE_SIZES = { [LETTER]: ['11in', '8.5in'], [A4]: ['29.7cm', '21cm'] };

// The limits of XLSX files.
const MAX_ROWS = 1_048_576;
const MAX_COLUMNS = 16_384;

// In characters.
const MIN_COLUMN_WIDTH = 8;
const MAX_COLUMN_WIDTH = 60;

function defaultPaperSize() {
    const { region } = new Intl.Locale(navigator.language).maximize();
    return LETTER_REGIONS.includes(region) ? LETTER : A4;
}

const getAttribute = (tag: string, name: string) => tag.match(new RegExp(`\\s${name}\\s*=\\s*["']([^"']*)`))?.[1];

function setAttributes(tag: string, attributes: Record<string, string>) {
    const names = Object.keys(attributes).join('|');
    const others = tag.replace(new RegExp(`\\s(${names})\\s*=\\s*("[^"]*"|'[^']*')`, 'g'), '');
    const added = Object.entries(attributes).map(([name, value]) => ` ${name}="${value}"`).join('');
    return others.replace(/\s*(\/?>)$/, `${added}$1`);
}

/**
 * Edits the text instead of parsing it, because a sheet can be tens of megabytes.
 * The print settings are in the small parts before and after its cells.
 */
function fitSheet(xml: string, isLandscape: boolean) {
    const [root, prefix] = xml.match(/<((?:[\w.-]+:)?)worksheet\b[^>]*>/) ?? [];
    const cellsStart = xml.indexOf(`<${prefix}sheetData`);
    if (!root || cellsStart < 0) return xml;
    // Saved views of the sheet come after its cells, and have print settings of their own.
    const cellsEnd = Math.max(
        cellsStart,
        ...['sheetData', 'customSheetViews'].map(name => xml.lastIndexOf(`</${prefix}${name}>`)),
    );
    let head = xml.slice(0, cellsStart);
    let tail = xml.slice(cellsEnd);
    const findTag = (part: string, name: string) => part.match(new RegExp(`<${prefix}${name}\\b[^>]*>`))?.[0];

    const fitTag = findTag(head, 'pageSetUpPr');
    const setupTag = findTag(tail, 'pageSetup');
    const isFitted = ['1', 'true'].includes(getAttribute(fitTag ?? '', 'fitToPage'))
        && (getAttribute(setupTag ?? '', 'fitToWidth') ?? '1') === '1';
    if (isFitted && !isLandscape) return xml; // The author already took care of it.

    const newFitTag = `<${prefix}pageSetUpPr fitToPage="1"/>`;
    const propertiesTag = findTag(head, 'sheetPr');
    if (fitTag) {
        head = head.replace(fitTag, () => setAttributes(fitTag, { fitToPage: '1' }));
    } else if (propertiesTag?.endsWith('/>')) {
        head = head.replace(propertiesTag, () => `${propertiesTag.slice(0, -2)}>${newFitTag}</${prefix}sheetPr>`);
    } else if (propertiesTag) {
        head = head.replace(`</${prefix}sheetPr>`, tag => `${newFitTag}${tag}`);
    } else {
        head = head.replace(root, () => `${root}<${prefix}sheetPr>${newFitTag}</${prefix}sheetPr>`);
    }

    const setup = { fitToWidth: '1', fitToHeight: '0', ...(isLandscape && { orientation: 'landscape' }) };
    if (setupTag) {
        tail = tail.replace(setupTag, () => setAttributes(setupTag, setup));
    } else {
        // Without a paper size, this element would mean Letter instead of the usual size.
        const newSetupTag = setAttributes(`<${prefix}pageSetup/>`, { paperSize: defaultPaperSize(), ...setup });
        const marginsTag = findTag(tail, 'pageMargins');
        if (marginsTag) tail = tail.replace(marginsTag, tag => `${tag}${newSetupTag}`);
        else tail = tail.replace(`</${prefix}worksheet>`, tag => `${newSetupTag}${tag}`);
    }
    return head + xml.slice(cellsStart, cellsEnd) + tail;
}

/** Scales every sheet of an XLSX or XLSM file down, until all its columns fit on one page. */
export async function fitColumns(workbook: Blob, isLandscape: boolean): Promise<Blob> {
    const zip = await JSZip.loadAsync(await workbook.arrayBuffer());
    for (const sheet of zip.file(SHEET_PATH)) {
        zip.file(sheet.name, fitSheet(await sheet.async('string'), isLandscape));
    }
    return zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 1 } });
}

function fitOdsPage(tag: string, isLandscape: boolean) {
    const isFitted = ['style:scale-to-X', 'style:scale-to-pages'].some(name => getAttribute(tag, name) === '1');
    if (isFitted && !isLandscape) return tag; // The author already took care of it.

    // Only one way of scaling may be left, so the others are removed.
    const unscaled = tag.replace(/\sstyle:scale-to(-pages)?\s*=\s*("[^"]*"|'[^']*')/g, '');
    const scale = { 'style:scale-to-X': '1', 'style:scale-to-Y': '0' };
    if (!isLandscape) return setAttributes(unscaled, scale);

    const size = [getAttribute(tag, 'fo:page-width'), getAttribute(tag, 'fo:page-height')];
    const [width, height] = size.every(Boolean)
        ? size.sort((a, b) => parseFloat(b) - parseFloat(a))
        : LANDSCAPE_SIZES[defaultPaperSize()];
    return setAttributes(unscaled, {
        ...scale,
        'style:print-orientation': 'landscape',
        'fo:page-width': width,
        'fo:page-height': height,
    });
}

/**
 * Does the same for an ODS file. Changing it into an XLSX file first would lose some of
 * its text colors. Returns null if the file has no page settings that can be edited.
 */
export async function fitOdsColumns(workbook: Blob, isLandscape: boolean): Promise<Blob | null> {
    const zip = await JSZip.loadAsync(await workbook.arrayBuffer());
    const styles = await zip.file('styles.xml')?.async('string');
    const pageTag = /<style:page-layout-properties\b[^>]*>/g;
    if (!styles?.match(pageTag)) return null;
    zip.file('styles.xml', styles.replace(pageTag, tag => fitOdsPage(tag, isLandscape)));
    return zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 1 } });
}

function decode(bytes: Uint8Array) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        return new TextDecoder('windows-1252').decode(bytes); // Written by Excel on Windows.
    }
}

/** Returns what separates the values. Excel uses semicolons where the comma is the decimal separator. */
function findSeparator(text: string) {
    const sample = text.slice(0, 100_000).replace(/"[^"]*"/g, '').split(/\r\n?|\n/).slice(0, 20);
    const countRows = (separator: string) => sample.filter(row => row.includes(separator)).length;
    // Commas come last, because "1,5;2,5" has as many rows with commas as with semicolons.
    return ['\t', ';', ','].reduce((best, next) => (countRows(next) > countRows(best) ? next : best));
}

function parseCsv(text: string) {
    const [hint, declared] = text.match(/^sep=(.)(?:\r\n?|\n|$)/i) ?? [''];
    const separator = declared ?? findSeparator(text);
    const rows: string[][] = [];
    let row: string[] = [];
    let cell = '';
    let isQuoted = false;
    const endRow = () => {
        rows.push([...row, cell]);
        row = [];
        cell = '';
    };

    for (let i = hint.length; i < text.length; i++) {
        const char = text[i];
        if (isQuoted) {
            if (char !== '"') cell += char;
            else if (text[i + 1] === '"') cell += text[++i];
            else isQuoted = false;
        } else if (char === '"' && cell === '') {
            isQuoted = true;
        } else if (char === separator) {
            row.push(cell);
            cell = '';
        } else if (char === '\n' || char === '\r') {
            if (char === '\r' && text[i + 1] === '\n') i++;
            endRow();
        } else {
            cell += char;
        }
    }
    if (cell || row.length > 0) endRow();
    return rows;
}

const escapeXml = (text: string) => text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    // Not allowed in XML, not even when escaped.
    .replace(/[\0-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '');

function toSheet(rows: string[][]) {
    const widths: number[] = [];
    const data = rows.map(row => {
        const cells = row.map((cell, i) => {
            const length = Math.max(...cell.split('\n').map(line => line.length));
            widths[i] = Math.max(widths[i] ?? MIN_COLUMN_WIDTH, Math.min(length + 2, MAX_COLUMN_WIDTH));
            return cell ? `<c t="inlineStr" s="1"><is><t xml:space="preserve">${escapeXml(cell)}</t></is></c>` : '<c/>';
        });
        return `<row>${cells.join('')}</row>`;
    });
    if (rows.length === 0 || rows.length > MAX_ROWS || widths.length > MAX_COLUMNS) {
        throw new Error(`Cannot make a sheet of ${rows.length} rows and ${widths.length} columns.`);
    }
    const columns = widths.map((width, i) => `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`);
    return `<cols>${columns.join('')}</cols><sheetData>${data.join('')}</sheetData>`;
}

/**
 * LibreOffice only reads CSV files with commas, and changes values such as 00123 into
 * numbers. This makes a sheet that shows every value exactly as it is in the file.
 */
export async function csvToXlsx(file: Blob): Promise<Blob> {
    const sheet = toSheet(parseCsv(decode(new Uint8Array(await file.arrayBuffer()))));

    const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
    const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const packageUrl = 'http://schemas.openxmlformats.org/package/2006';
    const contentType = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
    const files = {
        '[Content_Types].xml': `<Types xmlns="${packageUrl}/content-types">
            <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
            <Override PartName="/xl/workbook.xml" ContentType="${contentType}.sheet.main+xml"/>
            <Override PartName="/xl/styles.xml" ContentType="${contentType}.styles+xml"/>
            <Override PartName="/xl/worksheets/sheet1.xml" ContentType="${contentType}.worksheet+xml"/>
        </Types>`,
        '_rels/.rels': `<Relationships xmlns="${packageUrl}/relationships">
            <Relationship Id="rId1" Type="${office}/officeDocument" Target="xl/workbook.xml"/>
        </Relationships>`,
        'xl/workbook.xml': `<workbook xmlns="${main}" xmlns:r="${office}">
            <sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets>
        </workbook>`,
        'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${packageUrl}/relationships">
            <Relationship Id="rId1" Type="${office}/worksheet" Target="worksheets/sheet1.xml"/>
            <Relationship Id="rId2" Type="${office}/styles" Target="styles.xml"/>
        </Relationships>`,
        // Style 1 wraps long text.
        'xl/styles.xml': `<styleSheet xmlns="${main}">
            <fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
            <fills count="1"><fill><patternFill patternType="none"/></fill></fills>
            <borders count="1"><border/></borders>
            <cellStyleXfs count="1"><xf/></cellStyleXfs>
            <cellXfs count="2"><xf/><xf applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf></cellXfs>
        </styleSheet>`,
        'xl/worksheets/sheet1.xml': `<worksheet xmlns="${main}">${sheet}</worksheet>`,
    };
    const zip = new JSZip();
    Object.entries(files).forEach(([name, xml]) => zip.file(name, `<?xml version="1.0" encoding="UTF-8"?>${xml}`));
    return zip.generateAsync({ type: 'blob' });
}
