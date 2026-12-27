import { expect, test } from '@playwright/test';
import { countInViewer, downloadFromEditor, exportText, makeScanPdf, openEditor, recognize, status, watchErrors, watchRequests } from './helpers';

const LINES = [
    'The quarterly report was sent on Friday.',
    'Five wizards quickly signed the contract.',
    'Invoice 2048 is due within thirty days.',
    'Please keep this letter for your records.',
];

test.describe('text recognition in the PDF editor', () => {
    test('makes a scan searchable with the standard engine', async ({ page }) => {
        const requests = watchRequests(page);
        const errors = watchErrors(page);
        await page.goto('/');
        await openEditor(page, 'scan.pdf', await makeScanPdf(page, [LINES, LINES.slice(0, 2)]));
        await expect(status(page)).toContainText('All 2 pages are scans');

        await recognize(page);
        await expect(status(page)).toContainText(/Found \d+ words on 2 pages/);
        expect(await countInViewer(page, 'wizards')).toBe(2);
        expect(await countInViewer(page, 'Invoice 2048')).toBe(1);

        expect(requests()).toEqual([]);
        expect(errors()).toEqual([]);
    });

    test('makes a scan searchable with the AI engine', async ({ page }) => {
        const requests = watchRequests(page);
        await page.goto('/');
        await openEditor(page, 'scan.pdf', await makeScanPdf(page, [LINES]));

        await recognize(page, { engine: 'paddle' });
        expect(await countInViewer(page, 'contract')).toBe(1);
        expect(requests()).toEqual([]);
    });

    test('still knows the recognized words when the saved PDF is opened again', async ({ page }) => {
        await page.goto('/');
        await openEditor(page, 'scan.pdf', await makeScanPdf(page, [LINES]));
        await recognize(page);
        const saved = await downloadFromEditor(page);

        await page.reload();
        await openEditor(page, 'saved.pdf', saved, /recognized before/);
        // "Check Words" is only offered when the engine was unsure of a word, which it is not on this clean scan.
        for (const id of ['editor-ocr-download', 'editor-ocr-undo']) await expect(page.locator(`#${id}`)).toBeVisible();
        expect(await exportText(page)).toContain('Five wizards quickly signed the contract.');

        await page.click('#editor-ocr-undo');
        await expect(status(page)).toContainText('removed from the PDF');
        expect(await countInViewer(page, 'wizards')).toBe(0);
    });
});
