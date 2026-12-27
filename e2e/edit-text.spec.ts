import { expect, test, type Page } from '@playwright/test';
import {
    countInViewer, downloadFromEditor, exportText, makeLetterheadPdf, makeScanPdf, makeTextPdf, openEditor, recognize, textOfPdf, watchErrors,
    watchRequests,
} from './helpers';

const status = (page: Page) => page.locator('#editor-text-status');
const line = (page: Page, text: string) => page.locator(`.editor-text-line[title*="${text}"]`).first();

/** A number that changes when the picture of the first page does. */
const pictureOf = (page: Page) => page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('.editor-text-page canvas');
    const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
    let sum = 0;
    for (let index = 0; index < data.length; index += 4) sum = (sum * 31 + data[index] + data[index + 1] + data[index + 2]) % 1_000_000_007;
    return sum;
});

/** Types other text over a line, and saves it with the Enter key. */
async function retype(page: Page, old: string, text: string) {
    await line(page, old).click();
    const box = page.locator('.editor-text-box');
    await expect(box).toHaveValue(new RegExp(old));
    await box.fill(text);
    await box.press('Enter');
    await expect(box).toHaveCount(0);
}

test.describe('changing text in the PDF editor', () => {
    test('renders the same line in the live preview and the reopened download', async ({ page }) => {
        await page.goto('/');
        await openEditor(page, 'report.pdf', await makeTextPdf([['Initial value', 'Another line stays here.']]), /No page is a scan/);
        await page.click('#editor-text-start');
        await line(page, 'Initial value').click();
        const input = page.locator('.editor-text-box');
        await input.fill('W'.repeat(240));
        await expect(status(page)).toContainText('Shorten the line');
        await page.click('#editor-text-done');
        await expect(input).toHaveValue('W'.repeat(240));
        await input.fill('Corrected value for this report');
        await page.locator('#editor-text-color').fill('#1c5085');
        await expect(status(page)).toContainText('Preview');
        const preview = await page.locator('.editor-text-preview').evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
        await page.click('#editor-text-done');
        await expect(page.locator('#editor-text')).toBeHidden();
        await expect.poll(() => countInViewer(page, 'Corrected value')).toBe(1);
        const saved = await downloadFromEditor(page);
        const [text] = await textOfPdf(saved);
        expect(text).toContain('Corrected value for this report');
        expect(text).not.toContain('Initial value');
        await page.goto('/');
        await openEditor(page, 'export.pdf', saved, /No page is a scan/);
        await page.click('#editor-text-start');
        await expect(line(page, 'Corrected value')).toBeVisible();
        const reopened = await page.locator('.editor-text-page canvas').first().evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
        expect(reopened === preview).toBe(true);
    });

    test('changes a line of a PDF with text, and takes changes back', async ({ page }) => {
        const requests = watchRequests(page);
        const errors = watchErrors(page);
        await page.goto('/');
        await openEditor(page, 'letter.pdf', await makeTextPdf([
            ['The meeting was opened at nine.', 'Twenty members were present.'],
            ['Second page of the letter.'],
        ]), /No page is a scan/);

        await page.click('#editor-text-start');
        await expect(page.locator('#editor-text')).toBeVisible();
        await expect(page.locator('.editor-text-line')).toHaveCount(2);
        // A page is drawn when it comes into sight.
        await page.locator('.editor-text-page').nth(1).scrollIntoViewIfNeeded();
        await expect(page.locator('.editor-text-line')).toHaveCount(3);
        await page.locator('.editor-text-page').first().scrollIntoViewIfNeeded();
        await expect(page.locator('#editor-ocr-start')).toBeDisabled();

        await retype(page, 'opened at nine', 'The meeting was closed at noon.');
        await expect(status(page)).toHaveText('Changed.');
        await expect(line(page, 'closed at noon')).toBeVisible();

        // Escape leaves a line as it was.
        await line(page, 'Twenty members').click();
        await page.locator('.editor-text-box').fill('Nobody was present.');
        await page.locator('.editor-text-box').press('Escape');
        await expect(line(page, 'Twenty members')).toBeVisible();

        await retype(page, 'Twenty members', 'Thirty members were present.');
        await page.click('#editor-text-undo');
        await expect(line(page, 'Twenty members')).toBeVisible();
        await page.click('#editor-text-redo');
        await expect(line(page, 'Thirty members')).toBeVisible();

        await page.click('#editor-text-done');
        await expect(page.locator('#editor-text')).toBeHidden();
        await expect(page.locator('#editor-ocr-start')).toBeEnabled();
        expect(await countInViewer(page, 'closed at noon')).toBe(1);
        expect(await countInViewer(page, 'Thirty members')).toBe(1);
        expect(await countInViewer(page, 'opened at nine')).toBe(0);
        expect(await countInViewer(page, 'Second page of the letter')).toBe(1);

        // The PDF that is downloaded, as another program reads it.
        const [first, second] = await textOfPdf(await downloadFromEditor(page));
        expect(first).toContain('The meeting was closed at noon.');
        expect(first).toContain('Thirty members were present.');
        expect(first).not.toMatch(/opened at nine|Twenty members/);
        expect(second).toBe('Second page of the letter.');

        expect(requests()).toEqual([]);
        expect(errors()).toEqual([]);
    });

    test('changes the font, the size and the color of a line', async ({ page }) => {
        const requests = watchRequests(page);
        const errors = watchErrors(page);
        await page.goto('/');
        await openEditor(page, 'letter.pdf', await makeTextPdf([['The meeting was opened at nine.', 'Twenty members were present.']]), /No page is a scan/);
        await page.click('#editor-text-start');

        // Nothing to choose until a line is typed in.
        await expect(page.locator('#editor-text-font')).toBeDisabled();
        await line(page, 'opened at nine').click();
        const box = page.locator('.editor-text-box');
        await expect(page.locator('#editor-text-font')).toHaveValue('own');
        await expect(page.locator('#editor-text-size')).toHaveValue('14');
        await expect(page.locator('#editor-text-color')).toHaveValue('#000000');

        // Choosing does not close the line.
        await page.selectOption('#editor-text-font', 'serif');
        await page.locator('#editor-text-size').fill('20');
        await page.locator('#editor-text-color').fill('#c81e1e');
        await expect(box).toBeVisible();
        await expect(box).toHaveCSS('color', 'rgb(200, 30, 30)');
        await expect(box).toHaveCSS('font-family', /Times/);
        await box.fill('The meeting was closed at noon.');
        await expect(page.locator('.editor-text-preview')).toBeVisible();
        await expect(status(page)).toContainText('Preview');
        const preview = await page.locator('.editor-text-preview').evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
        await box.press('Enter');
        await expect(box).toHaveCount(0);
        await expect(status(page)).toHaveText('Changed.');
        expect(await page.locator('.editor-text-page canvas').first().evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL())).toBe(preview);
        await expect(page.locator('#editor-text-font')).toBeDisabled();

        // The line tells its new look when it is opened again: it is what is in the PDF.
        await line(page, 'closed at noon').click();
        await expect(page.locator('#editor-text-size')).toHaveValue('20');
        await expect(page.locator('#editor-text-color')).toHaveValue('#c81e1e');
        await expect(box).toHaveCSS('font-family', /Times/);
        // Only the size is changed this time, from the keyboard.
        await box.press('F6');
        await expect(page.locator('#editor-text-font')).toBeFocused();
        await page.locator('#editor-text-size').fill('18');
        await page.locator('#editor-text-size').press('Enter');
        await expect(box).toHaveCount(0);
        await line(page, 'closed at noon').click();
        await expect(page.locator('#editor-text-size')).toHaveValue('18');
        await box.press('Escape');

        // The other line is as it was.
        await line(page, 'Twenty members').click();
        await expect(page.locator('#editor-text-size')).toHaveValue('14');
        await expect(page.locator('#editor-text-color')).toHaveValue('#000000');
        await box.press('Escape');

        await page.click('#editor-text-done');
        await expect(page.locator('#editor-text')).toBeHidden();
        expect(await countInViewer(page, 'closed at noon')).toBe(1);
        expect(await countInViewer(page, 'Twenty members')).toBe(1);
        expect(requests()).toEqual([]);
        expect(errors()).toEqual([]);
    });

    test('asks before text is changed that several pages share, and changes it on all of them', async ({ page }) => {
        const errors = watchErrors(page);
        await page.goto('/');
        await openEditor(page, 'letters.pdf', await makeLetterheadPdf('Harbor Trading Company', ['First letter.', 'Second letter.', 'Third letter.']), /No page is a scan/);
        expect(await countInViewer(page, 'Harbor Trading')).toBe(3);
        await page.click('#editor-text-start');

        await retype(page, 'Harbor Trading', 'Harbor Shipping Company');
        await expect(page.locator('#editor-confirm-title')).toHaveText('Change It on All Pages?');
        await expect(page.locator('#editor-confirm-text')).toContainText('2 other pages');
        await page.click('#editor-confirm-no');
        await expect(status(page)).toHaveText('Nothing was changed.');
        await expect(line(page, 'Harbor Trading')).toBeVisible();
        await expect(page.locator('#editor-text-undo')).toBeDisabled();

        await retype(page, 'Harbor Trading', 'Harbor Shipping Company');
        await page.click('#editor-confirm-yes');
        await expect(status(page)).toHaveText('Changed. On 3 pages.');
        await page.click('#editor-text-undo');
        await expect(line(page, 'Harbor Trading')).toBeVisible();
        await page.click('#editor-text-redo');
        await expect(line(page, 'Harbor Shipping')).toBeVisible();

        await page.click('#editor-text-done');
        await expect(page.locator('#editor-text')).toBeHidden();
        expect(await countInViewer(page, 'Harbor Shipping Company')).toBe(3);
        expect(await countInViewer(page, 'Harbor Trading')).toBe(0);
        expect(await countInViewer(page, 'letter.')).toBe(3);
        expect(errors()).toEqual([]);
    });

    test('keeps what was typed when another line or Done is clicked', async ({ page }) => {
        await page.goto('/');
        await openEditor(page, 'letter.pdf', await makeTextPdf([['The meeting was opened at nine.', 'Twenty members were present.']]), /No page is a scan/);
        await page.click('#editor-text-start');

        await line(page, 'opened at nine').click();
        const box = page.locator('.editor-text-box');
        await box.fill('The meeting was closed at noon.');
        // The first line is saved, and the second one opens.
        await line(page, 'Twenty members').click();
        await expect(box).toHaveValue('Twenty members were present.');
        await expect(line(page, 'closed at noon')).toBeVisible();
        await box.fill('Thirty members were present.');
        await page.click('#editor-text-done');
        await expect(page.locator('#editor-text')).toBeHidden();
        expect(await countInViewer(page, 'closed at noon')).toBe(1);
        expect(await countInViewer(page, 'Thirty members')).toBe(1);
        expect(await countInViewer(page, 'Twenty members')).toBe(0);
    });

    test('asks before changes are lost, and keeps the PDF as it was', async ({ page }) => {
        await page.goto('/');
        await openEditor(page, 'letter.pdf', await makeTextPdf([['The meeting was opened at nine.']]), /No page is a scan/);
        await page.click('#editor-text-start');
        await retype(page, 'opened at nine', 'Something else.');

        await page.click('#editor-text-cancel');
        await expect(page.locator('#editor-confirm-title')).toHaveText('Discard the Changes?');
        await page.click('#editor-confirm-no');
        await expect(page.locator('#editor-text')).toBeVisible();

        await page.click('#editor-text-cancel');
        await page.click('#editor-confirm-yes');
        await expect(page.locator('#editor-text')).toBeHidden();
        expect(await countInViewer(page, 'opened at nine')).toBe(1);
        expect(await countInViewer(page, 'Something else')).toBe(0);
    });

    test('writes other text on a scan in the place of a line', async ({ page }) => {
        const requests = watchRequests(page);
        const errors = watchErrors(page);
        await page.goto('/');
        await openEditor(page, 'scan.pdf', await makeScanPdf(page, [['Five wizards quickly signed the contract.', 'Invoice 2048 is due within thirty days.']]));
        await recognize(page);

        await page.click('#editor-text-start');
        await expect(page.locator('#editor-text-scan-mode')).toHaveValue('page');
        await expect(page.locator('.editor-text-line[data-kind="ocr"]')).toHaveCount(2);
        const scan = await pictureOf(page);

        await retype(page, 'Five wizards', 'Nine lawyers quickly signed the contract.');
        await expect(status(page)).toContainText('Changed on the page');
        // The line is text of the PDF now, and the other one still a line of the scan.
        await expect(line(page, 'Nine lawyers')).toHaveAttribute('data-kind', 'pdf');
        await expect(page.locator('.editor-text-line')).toHaveCount(2);
        await expect(page.locator('.editor-text-line[data-kind="ocr"]')).toHaveCount(1);
        const written = await pictureOf(page);
        expect(written).not.toBe(scan);

        await page.click('#editor-text-undo');
        await expect(page.locator('.editor-text-line[data-kind="ocr"]')).toHaveCount(2);
        expect(await pictureOf(page)).toBe(scan);
        await page.click('#editor-text-redo');
        await expect(line(page, 'Nine lawyers')).toHaveAttribute('data-kind', 'pdf');
        expect(await pictureOf(page)).toBe(written);

        // Text that was written on the page is changed as any text of a PDF.
        await retype(page, 'Nine lawyers', 'Nine lawyers slowly signed the contract.');
        await expect(status(page)).toHaveText('Changed.');

        await page.click('#editor-text-done');
        await expect(page.locator('#editor-text')).toBeHidden();
        expect(await countInViewer(page, 'lawyers slowly')).toBe(1);
        expect(await countInViewer(page, 'wizards')).toBe(0);
        expect(await countInViewer(page, 'Invoice 2048')).toBe(1);
        const [text] = await textOfPdf(await downloadFromEditor(page));
        expect(text).toContain('Nine lawyers slowly signed the contract.');
        expect(text).toContain('Invoice 2048');
        expect(text).not.toContain('wizards');

        expect(requests()).toEqual([]);
        expect(errors()).toEqual([]);
    });

    test('corrects only the hidden text of a scan when that is chosen', async ({ page }) => {
        await page.goto('/');
        await openEditor(page, 'scan.pdf', await makeScanPdf(page, [['Five wizards quickly signed the contract.', 'Invoice 2048 is due within thirty days.']]));
        await recognize(page);

        await page.click('#editor-text-start');
        await page.selectOption('#editor-text-scan-mode', 'hidden');
        await expect(page.locator('.editor-text-line[data-kind="ocr"]')).toHaveCount(2);
        const scan = await pictureOf(page);
        await retype(page, 'Five wizards', 'Five lawyers quickly signed the contract.');
        await expect(status(page)).toContainText('not drawn');
        await expect(page.locator('.editor-text-line[data-kind="ocr"]')).toHaveCount(2);
        expect(await pictureOf(page)).toBe(scan);
        await page.click('#editor-text-done');
        await expect(page.locator('#editor-text')).toBeHidden();

        expect(await countInViewer(page, 'lawyers')).toBe(1);
        expect(await countInViewer(page, 'wizards')).toBe(0);
        expect(await countInViewer(page, 'Invoice 2048')).toBe(1);
        expect(await exportText(page)).toContain('Five lawyers quickly signed the contract.');
    });

    test('offers to recognize a scan whose text is not known', async ({ page }) => {
        await page.goto('/');
        await openEditor(page, 'scan.pdf', await makeScanPdf(page, [['Five wizards quickly signed the contract.']]));
        await page.click('#editor-text-start');
        await expect(page.locator('.editor-text-hint')).toContainText('This page is a scan');
        await page.locator('.editor-text-hint button').click();
        await expect(page.locator('#editor-text')).toBeHidden();
        await expect(page.locator('#editor-ocr-dialog')).toBeVisible();
    });
});
