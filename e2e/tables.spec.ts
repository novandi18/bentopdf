import { expect, test } from '@playwright/test';
import JSZip from 'jszip';
import { exportFile, exportText, makeTablePdf, openEditor, recognize, watchErrors, watchRequests } from './helpers';

const ROWS = [
    ['Article', 'Quantity', 'Price'],
    ['Paper', '12', '4.50'],
    ['Pencils', '30', '9.00'],
    ['Folders', '8', '16.75'],
];

test.describe('tables on scans in the PDF editor', () => {
    test('finds a table, and exports it as Markdown, CSV and Excel', async ({ page }) => {
        const requests = watchRequests(page);
        const errors = watchErrors(page);
        await page.goto('/');
        await openEditor(page, 'order.pdf', await makeTablePdf(page, 'Order of March', ROWS, 'Thank you for your order.'));
        await recognize(page);

        // In the text, the table stands between what is over it and what is under it.
        const markdown = await exportText(page, 'md');
        const table = ['| Article | Quantity | Price |', '| --- | --- | --- |', '| Paper | 12 | 4.50 |', '| Pencils | 30 | 9.00 |', '| Folders | 8 | 16.75 |'].join('\n');
        expect(markdown).toContain(table);
        expect(markdown.indexOf('Order of March')).toBeLessThan(markdown.indexOf(table));
        expect(markdown.indexOf('Thank you for your order.')).toBeGreaterThan(markdown.indexOf(table));

        // The formats for tables are only offered when there is one.
        await expect(page.locator('#editor-ocr-format option')).toContainText(['Tables (CSV)', 'Tables (Excel)']);
        const csv = await exportFile(page, 'tables-csv');
        expect(csv.name).toBe('order.csv');
        expect(csv.bytes.toString('utf8')).toBe(`\uFEFF${ROWS.map(row => row.join(',')).join('\r\n')}`);

        // The workbook is one that a spreadsheet opens: a zip with a sheet, numbers as numbers.
        const excel = await exportFile(page, 'tables-xlsx');
        expect(excel.name).toBe('order.xlsx');
        const workbook = await JSZip.loadAsync(excel.bytes);
        expect(await workbook.file('xl/workbook.xml').async('string')).toContain('Page 1 - Table 1');
        const sheet = await workbook.file('xl/worksheets/sheet1.xml').async('string');
        expect(sheet).toContain('<c r="A2" t="inlineStr"><is><t xml:space="preserve">Paper</t></is></c>');
        expect(sheet).toContain('<c r="B2"><v>12</v></c>');
        expect(sheet).toContain('<c r="C4"><v>16.75</v></c>');

        expect(requests()).toEqual([]);
        expect(errors()).toEqual([]);
    });
});
