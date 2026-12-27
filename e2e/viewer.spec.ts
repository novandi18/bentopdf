import { expect, test } from '@playwright/test';
import { countInViewer, makeScanPdf, makeTextPdf, openEditor, status, watchErrors, watchRequests } from './helpers';
import { PDFDocument } from 'pdf-lib';

const LINES = [
    'The quarterly report was sent on Friday.',
    'Five wizards quickly signed the contract.',
];

/** A button in the toolbar of the viewer, by what it says when the pointer rests on it. */
const inToolbar = (name: string) => `#embed-pdf-container button[aria-label="${name}"]`;

/** A scan, a page with text, and a second scan. */
async function makeMixedPdf(scans: Buffer, text: Buffer) {
    const doc = await PDFDocument.create();
    const [first, second] = await doc.copyPages(await PDFDocument.load(scans), [0, 1]);
    const [written] = await doc.copyPages(await PDFDocument.load(text), [0]);
    [first, written, second].forEach(page => doc.addPage(page));
    return Buffer.from(await doc.save());
}

test.describe('the text tools in the viewer of the PDF editor', () => {
    test('has buttons in its toolbar that open the settings and the text editing', async ({ page }) => {
        const requests = watchRequests(page);
        const errors = watchErrors(page);
        await page.goto('/');
        await openEditor(page, 'letter.pdf', await makeTextPdf([LINES]), /No page is a scan/);

        const recognize = page.locator(inToolbar('Recognize Text (OCR)'));
        const edit = page.locator(inToolbar('Edit Text'));
        await expect(recognize).toBeVisible();
        await expect(edit).toBeVisible();
        // They stand with the search button, and before it.
        const [left, right] = await Promise.all([recognize, page.locator(inToolbar('Search')).first()].map(async button => (await button.boundingBox()).x));
        expect(left).toBeLessThan(right);

        await recognize.click();
        await expect(page.locator('#editor-ocr-dialog')).toBeVisible();
        await page.click('#editor-ocr-close');

        await edit.click();
        await expect(page.locator('#editor-text')).toBeVisible();
        await page.click('#editor-text-cancel');
        await expect(page.locator('#editor-text')).toBeHidden();

        expect(requests()).toEqual([]);
        expect(errors()).toEqual([]);
    });

    test('tells what the shown page is, and recognizes only that page', async ({ page }) => {
        await page.goto('/');
        const scans = await makeScanPdf(page, [LINES, ['Invoice 2048 is due within thirty days.']]);
        await openEditor(page, 'mixed.pdf', await makeMixedPdf(scans, await makeTextPdf([['A page that was typed.']])));

        const shown = page.locator('#editor-ocr-page');
        await expect(shown).toHaveText('Page 1 of 3 is a scan without text.');
        await page.click('#editor-ocr-all summary');
        await expect(page.locator('#editor-ocr-page-list li')).toHaveText(['Scans without text (2): 1, 3', 'Text (1): 2']);

        // A click on a page in the list shows it in the viewer.
        await page.click('#editor-ocr-page-list button[data-page="2"]');
        await expect(shown).toHaveText('Page 3 of 3 is a scan without text.');

        await page.click('#editor-ocr-this');
        await expect(page.locator('#editor-ocr-dialog [data-ocr="range"]')).toHaveValue('3');
        await page.check('#editor-ocr-dialog .lang-checkbox[value="eng"]');
        await expect(page.locator('#editor-ocr-dialog [data-ocr="summary"]')).toContainText('1 page will be recognized.');
        await page.click('#editor-ocr-run');
        await expect(status(page)).toContainText('part of the PDF', { timeout: 280_000 });

        expect(await countInViewer(page, 'Invoice 2048')).toBe(1);
        expect(await countInViewer(page, 'wizards')).toBe(0);
        await expect(shown).toHaveText('Page 3 of 3 is a scan whose text was recognized here.');
        await expect(page.locator('#editor-ocr-this')).toBeHidden();
        await expect(page.locator('#editor-ocr-page-list li')).toHaveText(['Scans without text (1): 1', 'Recognized here (1): 3', 'Text (1): 2']);
    });
});
