import { showLoader, hideLoader, showAlert } from '../ui.js';
import { downloadFile } from '../utils/helpers.js';
import { QpdfFailure } from '../utils/qpdf.js';
import { isOutdated } from '../pwa.js';
import { state } from '../state.js';

type FailureAlerts = Record<'password' | 'document', [title: string, message: string]>;

type Task = {
    loaderText: string;
    /** Put in front of the name of the downloaded file. */
    prefix: string;
    successMessage: string;
    failureAlerts?: Partial<FailureAlerts>;
    /** Returns the new PDF, or nothing if it already told the user why there is none. */
    create: (file: File) => Promise<{ pdf: Uint8Array<ArrayBuffer>; wasDamaged: boolean } | undefined>;
};

const FAILURE_ALERTS: FailureAlerts = {
    password: ['Incorrect Password', 'The password you entered is incorrect.'],
    document: ['Could Not Process PDF', 'The PDF may be corrupted, or too large for the available memory.'],
};

/** For tools that do not ask for a password. */
export const PASSWORD_NEEDED: FailureAlerts['password'] =
    ['Protected PDF', 'This PDF needs a password. Please use the Decrypt tool first.'];

export function showQpdfFailure(error: unknown, alerts: Partial<FailureAlerts> = {}) {
    console.error(error);
    const reason = error instanceof QpdfFailure ? error.reason : 'document';
    if (reason !== 'load') {
        showAlert(...(alerts[reason] ?? FAILURE_ALERTS[reason]));
    } else if (isOutdated()) {
        showAlert('Reload Needed', 'BentoPDF was updated. Please reload the page, then try again.');
    } else {
        showAlert('Download Failed', 'A part of this tool could not be downloaded. Please check your connection and try again.');
    }
}

/** Shared by the tools that download a new version of a PDF made by qpdf. */
export async function saveNewVersion({ loaderText, prefix, successMessage, failureAlerts, create }: Task) {
    const file: File = state.files[0];
    showLoader(loaderText);
    try {
        const result = await create(file);
        if (!result) return;
        downloadFile(new Blob([result.pdf], { type: 'application/pdf' }), `${prefix}-${file.name}`);
        const note = result.wasDamaged ? ' The PDF had errors, so please check the new file, or use Repair PDF first.' : '';
        showAlert('Success', successMessage + note);
    } catch (e) {
        showQpdfFailure(e, failureAlerts);
    } finally {
        hideLoader();
    }
}
