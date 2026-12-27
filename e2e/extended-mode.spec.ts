import { expect, test, type Page } from '@playwright/test';
import type Cropper from 'cropperjs';
import { PDFDocument } from 'pdf-lib';
import { makeTextPdf, openEditor, watchErrors } from './helpers';

const toggle = (page: Page) => page.locator('#extended-mode');
const canvasWidth = (page: Page, id: string) =>
    page.locator(id).evaluate((canvas: HTMLCanvasElement) => canvas.width);

async function upload(page: Page, id: string, buffer: Buffer) {
    await page.locator(id).setInputFiles({ name: 'sample.pdf', mimeType: 'application/pdf', buffer });
}

test('removes the requested content from the remaining pages', async ({ page }) => {
    for (const path of ['/', '/about.html', '/privacy.html', '/terms.html']) {
        const response = await page.goto(path);
        expect([200, 304], path).toContain(response.status());
        await expect(page.locator('a[href*="contact.html"], a[href*="faq.html"], a[href^="mailto:contact@bentopdf.com"]')).toHaveCount(0);
        await expect(page.locator('body')).not.toContainText('contact@bentopdf.com');
        await expect(page.locator('footer')).not.toContainText('Follow Us');
        await expect(page.locator('footer a[href*="privacy.html"]')).toBeVisible();
        await expect(page.locator('#testimonials-section, #support-section, #faq-accordion')).toHaveCount(0);
    }
});

test('keeps an edit in progress when the PDF Studio workspace expands', async ({ page }) => {
    await page.goto('/');
    await openEditor(page, 'sample.pdf', await makeTextPdf([['This is the original sentence.']]), /No page is a scan/);
    await page.locator('#editor-text-start').click();
    await page.locator('.editor-text-line').first().click();
    await page.locator('.editor-text-box').fill('This is the new sentence.');
    await page.locator('.editor-text-box').press('Enter');
    await expect(page.locator('.editor-text-line[title*="new sentence"]')).toBeVisible();
    const width = (await page.locator('#embed-pdf-wrapper').boundingBox()).width;

    await toggle(page).focus();
    await page.keyboard.press('Enter');
    await expect(toggle(page)).toHaveText('Exit Extended Mode');
    await expect(toggle(page)).toBeFocused();
    await expect(page.locator('body > nav')).toBeHidden();
    await expect(page.locator('footer')).toBeHidden();
    expect((await page.locator('#embed-pdf-wrapper').boundingBox()).width).toBeGreaterThan(width);
    await expect(page.locator('.editor-text-line[title*="new sentence"]')).toBeVisible();
    await toggle(page).click();
    await expect(page.locator('.editor-text-line[title*="new sentence"]')).toBeVisible();
    await expect(page.locator('body > nav')).toBeVisible();
});

test('refits both comparison canvases and preserves comparison settings', async ({ page }) => {
    const errors = watchErrors(page);
    await page.goto('/');
    await page.locator('[data-tool-id="compare-pdfs"]').click();
    const pdf = await makeTextPdf([['Page one.'], ['Page two.']]);
    await upload(page, '#file-input-1', pdf);
    await upload(page, '#file-input-2', pdf);
    await page.locator('#next-page-compare').click();
    await page.locator('#opacity-slider').fill('0.75');
    const width = await canvasWidth(page, '#canvas-compare-1');

    await toggle(page).click();
    await expect.poll(() => canvasWidth(page, '#canvas-compare-1')).toBeGreaterThan(width);
    await expect(page.locator('#current-page-display-compare')).toHaveText('2');
    await expect(page.locator('#opacity-slider')).toHaveValue('0.75');
    await page.locator('#view-mode-side').click();
    await expect(page.locator('#compare-viewer-wrapper')).toHaveClass(/side-by-side-mode/);
    const sideWidth = await canvasWidth(page, '#canvas-compare-2');
    await toggle(page).click();
    await expect.poll(() => canvasWidth(page, '#canvas-compare-2')).toBeLessThan(sideWidth);
    await expect(page.locator('#compare-viewer-wrapper')).toHaveClass(/side-by-side-mode/);
    expect(errors()).toEqual([]);
});

test('preserves crop coordinates when the crop canvas changes size', async ({ page }) => {
    await page.goto('/');
    await page.locator('[data-tool-id="cropper"]').first().click();
    await upload(page, '#file-input', await makeTextPdf([['Crop this page.']]));
    await expect(page.locator('#alert-title')).toHaveText('Ready');
    await page.locator('#alert-ok').click();
    const image = page.locator('#cropper-container > img').first();
    const crop = () => image.evaluate((element: HTMLImageElement & { cropper: Cropper }) => {
        const data = element.cropper.getData();
        return [data.x, data.y, data.width, data.height].map(Math.round);
    });
    const area = page.locator('#cropper-container .cropper-face');
    await area.scrollIntoViewIfNeeded();
    const box = await area.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 20, box.y + box.height / 2 + 20);
    await page.mouse.up();
    const cropped = await crop();
    const width = (await page.locator('#cropper-container .cropper-container').boundingBox()).width;
    await toggle(page).click();
    await expect.poll(async () => (await page.locator('#cropper-container .cropper-container').boundingBox())?.width).toBeGreaterThan(width);
    await expect.poll(crop).toEqual(cropped);
    await toggle(page).click();
    await expect.poll(crop).toEqual(cropped);
});

test('keeps a placed signature when expanding and contracting the workspace', async ({ page }) => {
    const errors = watchErrors(page);
    await page.goto('/');
    await page.locator('[data-tool-id="sign-pdf"]').first().click();
    await upload(page, '#file-input', await makeTextPdf([['Sign this page.']]));
    const drawing = page.locator('#signature-draw-canvas');
    await expect.poll(() => canvasWidth(page, '#canvas-sign')).toBeGreaterThan(300);
    await drawing.scrollIntoViewIfNeeded();
    const box = await drawing.boundingBox();
    await page.mouse.move(box.x + 40, box.y + 50);
    await page.mouse.down();
    await page.mouse.move(box.x + 180, box.y + 85, { steps: 5 });
    await page.mouse.up();
    const drawingContent = await drawing.evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
    await toggle(page).click();
    expect(await drawing.evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL())).toBe(drawingContent);
    await page.locator('#save-draw-btn').click();
    await page.locator('.saved-signature').click();
    const canvas = page.locator('#canvas-sign');
    const content = () => canvas.evaluate((element: HTMLCanvasElement) => element.toDataURL());
    const unsigned = await content();
    await canvas.click({ position: { x: 180, y: 180 } });
    const signed = await content();
    expect(signed).not.toBe(unsigned);
    await toggle(page).click();
    expect(await content()).toBe(signed);
    expect(errors()).toEqual([]);
});

test('preserves form entries on mobile and resets the layout on Back', async ({ page }) => {
    const pdf = await PDFDocument.create();
    const first = pdf.addPage();
    pdf.getForm().createTextField('Name').addToPage(first, { x: 25, y: 300, width: 150, height: 30 });
    await page.goto('/');
    await page.locator('[data-tool-id="form-filler"]').click();
    await upload(page, '#file-input', Buffer.from(await pdf.save()));
    const name = page.locator('#field-Name');
    await expect(name).toBeVisible();
    const previewImage = () => page.locator('#pdf-canvas').evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
    const emptyPreview = await previewImage();
    await name.fill('Bento PDF');
    await toggle(page).click();
    await page.setViewportSize({ width: 390, height: 650 });
    await expect(name).toHaveValue('Bento PDF');
    const form = await page.locator('#form-fields-container').boundingBox();
    const preview = await page.locator('#pdf-viewer-container').boundingBox();
    expect(preview.y).toBeGreaterThan(form.y);
    const { scrollWidth, clientWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
    }));
    expect(scrollWidth).toBe(clientWidth);
    await expect(toggle(page)).toBeInViewport();
    await expect.poll(previewImage).not.toBe(emptyPreview);
    await expect(page.locator('#loader-modal')).toBeHidden();
    await page.goBack();
    await expect(page.locator('body > nav')).toBeVisible();
    await page.locator('[data-tool-id="merge"]').first().click();
    await expect(toggle(page)).toBeHidden();
});
