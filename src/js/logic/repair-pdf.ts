import { showLoader, hideLoader } from '../ui.js';
import { clearPreview, showPreview } from '../utils/pdf-preview.js';
import { repairPdf } from '../utils/qpdf.js';
import { state } from '../state.js';
import { PASSWORD_NEEDED, showQpdfFailure } from './save-new-version.js';

const NOT_REPAIRABLE: [title: string, message: string] = [
    'Could Not Repair PDF',
    'Too much of this file is damaged or missing, or it is too large for the available memory. Try to download it again, or ask for a new copy.',
];

function describeResult(summary: string, wasDamaged: boolean, lostPages: number) {
    if (!wasDamaged) return `No damage was found. ${summary}.`;
    // A lost part of the list of pages counts as one, but can stand for several pages.
    const loss = lostPages > 0
        ? ` At least ${lostPages} ${lostPages === 1 ? 'page' : 'pages'} could not be recovered.`
        : '';
    return `Repaired. ${summary}.${loss} Please check the pages below, because some contents may be missing.`;
}

/** Repairs the uploaded file. Runs again for every upload. */
export async function setupRepairTool() {
    const file: File = state.files[0];
    const optionsPanel = document.getElementById('repair-pdf-options');
    const toolInterface = document.getElementById('tool-interface');

    clearPreview();
    optionsPanel.classList.add('hidden');
    document.getElementById('back-to-grid')?.addEventListener('click', clearPreview, { once: true });

    toolInterface.inert = true; // The loader only blocks the mouse, not the keyboard.
    showLoader('Repairing PDF...');
    try {
        const { pdf, wasDamaged, lostPages } = await repairPdf(file);
        optionsPanel.classList.remove('hidden');
        await showPreview(pdf, `repaired-${file.name}`, summary => describeResult(summary, wasDamaged, lostPages));
    } catch (e) {
        clearPreview();
        optionsPanel.classList.add('hidden');
        showQpdfFailure(e, { password: PASSWORD_NEEDED, document: NOT_REPAIRABLE });
    } finally {
        hideLoader();
        toolInterface.inert = false;
        document.getElementById('file-input')?.focus({ preventScroll: true });
    }
}
