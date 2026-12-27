import { expect, test } from '@playwright/test';
import { makeScanPdf, openEditor, status, watchErrors, watchRequests } from './helpers';

// Enough common German words for the language to be told from them.
const GERMAN = [
    'Die Sitzung wurde von dem Vorsitzenden eröffnet.',
    'Das Protokoll der letzten Sitzung wurde verlesen',
    'und von den Mitgliedern nicht geändert.',
    'Der Bericht über das Jahr ist noch nicht fertig,',
    'weil die Zahlen für den Herbst erst später kommen.',
    'Wir haben uns deshalb auf einen neuen Termin',
    'in der nächsten Woche geeinigt, an dem auch',
    'die Kollegen aus dem anderen Haus dabei sind.',
    'Bis dahin soll jeder seine Fragen an das Büro',
    'schicken, damit sie dort gesammelt werden können.',
    'Die Kosten für die neue Anlage sind höher als',
    'wir es im letzten Jahr erwartet hatten, aber sie',
    'werden durch die Einnahmen aus dem Verkauf der',
    'alten Geräte zu einem großen Teil gedeckt.',
    'Für die Arbeiten an dem Dach gibt es noch kein',
    'Angebot, mit dem alle einverstanden sind.',
    'Der Vorstand wird deshalb mit zwei weiteren',
    'Firmen sprechen und das Ergebnis bei der',
    'nächsten Sitzung vorstellen. Danach kann über',
    'den Auftrag entschieden werden, wenn mehr als',
    'die Hälfte der Mitglieder dafür ist.',
    'Die Sitzung wurde um acht Uhr geschlossen.',
];

test.describe('the languages that the PDF editor suggests', () => {
    test('tells the language of a scan, and selects it only when that is asked for', async ({ page }) => {
        const requests = watchRequests(page);
        const errors = watchErrors(page);
        await page.goto('/');
        await openEditor(page, 'sitzung.pdf', await makeScanPdf(page, [GERMAN]));

        await page.click('#editor-ocr-start');
        const suggestion = page.locator('#editor-ocr-dialog [data-ocr="suggestion"]');
        // Looks at the page with the data for orientation, and reads it once: both are loaded from this site.
        await expect(suggestion).toBeVisible({ timeout: 120_000 });
        await expect(suggestion).toContainText('The text looks like German.');
        const german = page.locator('#editor-ocr-dialog .lang-checkbox[value="deu"]');
        await expect(german).not.toBeChecked();

        await page.click('#editor-ocr-dialog [data-ocr="useSuggestion"]');
        await expect(german).toBeChecked();
        // Nothing is left to suggest.
        await expect(suggestion).toBeHidden();

        await page.click('#editor-ocr-run');
        await expect(status(page)).toContainText('part of the PDF', { timeout: 280_000 });
        expect(requests()).toEqual([]);
        expect(errors()).toEqual([]);
    });
});
