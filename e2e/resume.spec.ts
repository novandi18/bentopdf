import { expect, test, type Page } from '@playwright/test';
import { countInViewer, makeScanPdf, openEditor, status, watchErrors, watchRequests } from './helpers';

// Enough pages that the work is not over before it can be stopped.
const PAGES = Array.from({ length: 16 }, (_, index) => [
    `This is sheet number ${index + 1} of the report.`,
    'The quarterly report was sent on Friday.',
    'Five wizards quickly signed the contract.',
]);

/** Starts to recognize all scans in English, and stops as soon as the first pages are read. */
async function startAndStop(page: Page) {
    await page.click('#editor-ocr-start');
    await page.check('#editor-ocr-dialog .lang-checkbox[value="eng"]');
    await expect(page.locator('#editor-ocr-run')).toBeEnabled();
    await page.click('#editor-ocr-run');
    await expect(status(page)).toContainText(/Recognized [1-9] of 16 pages/, { timeout: 280_000 });
    await page.click('#editor-ocr-cancel');
    await expect(status(page)).toContainText(/Stopped after \d+ of 16 pages/);
    return Number(/Stopped after (\d+)/.exec(await status(page).textContent())[1]);
}

/** The number of things that the browser keeps of pages that were read. */
function keptPages(page: Page) {
    return page.evaluate(() => new Promise<number>((resolve, reject) => {
        const opening = indexedDB.open('bentopdf-ocr-work');
        opening.onerror = () => reject(opening.error);
        opening.onsuccess = () => {
            const database = opening.result;
            if (!database.objectStoreNames.contains('pages')) return resolve(0);
            const counting = database.transaction('pages').objectStore('pages').count();
            counting.onsuccess = () => resolve(counting.result);
            counting.onerror = () => reject(counting.error);
        };
    }));
}

test.describe('text recognition that is stopped in the PDF editor', () => {
    test('goes on where it was when it is started again', async ({ page }) => {
        const requests = watchRequests(page);
        const errors = watchErrors(page);
        await page.goto('/');
        await openEditor(page, 'long.pdf', await makeScanPdf(page, PAGES));

        const read = await startAndStop(page);
        expect(read).toBeGreaterThan(0);
        expect(read).toBeLessThan(16);
        // The text of the pages that were read is not in the PDF, but kept: a page and the time it was read.
        expect(await countInViewer(page, 'sheet number')).toBe(0);
        expect(await keptPages(page)).toBeGreaterThanOrEqual(read * 2);

        await page.click('#editor-ocr-start');
        await page.click('#editor-ocr-run');
        // These pages are not read a second time.
        await expect(status(page)).toContainText(/\(\d+ read before\)/, { timeout: 120_000 });
        const before = Number(/\((\d+) read before\)/.exec(await status(page).textContent())[1]);
        expect(before).toBeGreaterThanOrEqual(read);
        await expect(status(page)).toContainText('part of the PDF', { timeout: 280_000 });
        expect(await countInViewer(page, 'sheet number')).toBe(16);
        // Nothing is kept once the text is in the PDF.
        await expect.poll(() => keptPages(page)).toBe(0);

        expect(requests()).toEqual([]);
        expect(errors()).toEqual([]);
    });

    test('adds the text of the pages that were read when that is chosen', async ({ page }) => {
        await page.goto('/');
        await openEditor(page, 'long.pdf', await makeScanPdf(page, PAGES));
        const read = await startAndStop(page);

        await expect(page.locator('#editor-ocr-partial')).toHaveText(read === 1 ? 'Add the Text of 1 Page' : `Add the Text of ${read} Pages`);
        await page.click('#editor-ocr-partial');
        await expect(status(page)).toContainText('part of the PDF');
        await expect(status(page)).toContainText(16 - read === 1 ? '1 page was not read.' : `${16 - read} pages were not read.`);
        expect(await countInViewer(page, 'sheet number')).toBe(read);
        await expect(page.locator('#editor-ocr-partial')).toBeHidden();
        // The pages that are left are still known as scans.
        await expect(page.locator('#editor-ocr-page-list')).toContainText(`(${16 - read})`);
        await expect.poll(() => keptPages(page)).toBe(0);
    });
});
