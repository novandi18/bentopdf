import { expect, test, type Page } from '@playwright/test';
import { createQpdf } from '@mssio/qpdf-wasm';
import { countInViewer, downloadFromEditor, makeScanPdf, status, textOfPdf, watchErrors, watchRequests } from './helpers';

const LINES = [
    'The quarterly report was sent on Friday.',
    'Five wizards quickly signed the contract.',
];

/** Runs qpdf here, in Node, on one file. Gives the file that it wrote, and what it printed. */
async function qpdf(input: Buffer, options: string[], writes = true) {
    const engine = await createQpdf();
    const { files, stdout, exitCode, stderr } = await engine.run([...options, 'input.pdf', ...(writes ? ['output.pdf'] : [])], { files: { 'input.pdf': new Uint8Array(input) } });
    engine.terminate();
    if (exitCode !== 0 && exitCode !== 3) throw new Error(stderr);
    return { pdf: writes ? Buffer.from(files['output.pdf']) : null, stdout };
}

/** Opens only with a password. Changes need the password of the owner. */
const protect = async (pdf: Buffer) =>
    (await qpdf(pdf, ['--encrypt', '--user-password=reader', '--owner-password=owner', '--bits=256', '--modify-other=n', '--'])).pdf;

/** Opens a protected PDF in the editor, and gives the viewer the password that it asks for. */
async function openProtected(page: Page, buffer: Buffer, password: string) {
    await page.goto('/');
    await page.click('.tool-card[data-tool-id="edit"]');
    await page.setInputFiles('#file-input', { name: 'secret.pdf', mimeType: 'application/pdf', buffer });
    const asked = page.locator('#embed-pdf-container input[type="password"]');
    await asked.fill(password);
    await asked.press('Enter');
    await expect(status(page)).toContainText('This PDF is protected.', { timeout: 120_000 });
}

test.describe('a protected PDF in the PDF editor', () => {
    test('gets its text recognized, and keeps its passwords and permissions', async ({ page }) => {
        const requests = watchRequests(page);
        const errors = watchErrors(page);
        await page.goto('/');
        const locked = await protect(await makeScanPdf(page, [LINES]));
        await openProtected(page, locked, 'reader');

        await page.click('#editor-ocr-start');
        const password = page.locator('#editor-password');
        await expect(page.locator('#editor-password-text')).toContainText('enter its password');
        // The password of a reader opens it, but this PDF does not allow a reader to change it.
        await password.fill('reader');
        await password.press('Enter');
        await expect(page.locator('#editor-password-text')).toContainText('does not allow changes');
        await password.fill('wrong');
        await password.press('Enter');
        await expect(page.locator('#editor-password-text')).toContainText('not a password of this PDF');
        await password.fill('owner');
        await password.press('Enter');

        await expect(page.locator('#editor-ocr-dialog [data-ocr="summary"]')).toContainText('The page is a scan');
        await page.check('#editor-ocr-dialog .lang-checkbox[value="eng"]');
        await page.click('#editor-ocr-run');
        await expect(status(page)).toContainText('part of the PDF', { timeout: 280_000 });
        // The viewer shows the new PDF without asking for the password again.
        await expect(page.locator('#embed-pdf-container input[type="password"]')).toHaveCount(0);
        expect(await countInViewer(page, 'wizards')).toBe(1);

        const saved = await downloadFromEditor(page);
        // Still protected, in the same way: both passwords, and what they allow.
        await expect(textOfPdf(saved)).rejects.toThrow();
        const shown = (password: string, pdf: Buffer) => qpdf(pdf, [`--password=${password}`, '--show-encryption'], false).then(({ stdout }) => stdout);
        expect(await shown('reader', saved)).toBe(await shown('reader', locked));
        expect(await shown('owner', saved)).toBe(await shown('owner', locked));
        expect(await shown('reader', saved)).toContain('modify other: not allowed');
        const { pdf: readable } = await qpdf(saved, ['--password=reader', '--decrypt']);
        expect((await textOfPdf(readable))[0]).toContain('Five wizards quickly signed the contract.');

        expect(requests()).toEqual([]);
        expect(errors()).toEqual([]);
    });

    test('is left as it is when no password is given', async ({ page }) => {
        await page.goto('/');
        const locked = await protect(await makeScanPdf(page, [LINES]));
        await openProtected(page, locked, 'reader');

        await page.click('#editor-ocr-start');
        await expect(page.locator('#editor-password-dialog')).toBeVisible();
        await page.click('#editor-password-no');
        await expect(page.locator('#editor-password-dialog')).toBeHidden();
        await expect(page.locator('#editor-ocr-dialog')).toBeHidden();
        expect(await countInViewer(page, 'wizards')).toBe(0);
        await expect(status(page)).toContainText('This PDF is protected.');
    });
});
