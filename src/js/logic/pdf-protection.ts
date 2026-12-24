import { showLoader, hideLoader, showAlert } from '../ui.js';
import { downloadFile } from '../utils/helpers.js';
import { QpdfFailure } from '../utils/qpdf.js';
import { isOutdated } from '../pwa.js';
import { state } from '../state.js';

type Task = {
    loaderText: string;
    /** Put in front of the name of the downloaded file. */
    prefix: string;
    successMessage: string;
    /** Returns the new PDF, or nothing if it already told the user why there is none. */
    create: (file: File) => Promise<Uint8Array<ArrayBuffer> | undefined>;
};

const MAX_PASSWORD_BYTES = 127;

/** PDF passwords have a maximum length. With a longer one, nobody could open the file anymore. */
export function rejectLongPasswords(...passwords: string[]) {
    const isTooLong = passwords.some(password => new TextEncoder().encode(password).length > MAX_PASSWORD_BYTES);
    if (isTooLong) {
        showAlert('Password Too Long', 'Please use a shorter password. The limit is 127 characters, and less with accented letters or symbols.');
    }
    return isTooLong;
}

function showFailure(error: unknown) {
    console.error(error);
    const reason = error instanceof QpdfFailure ? error.reason : 'document';
    if (reason === 'password') {
        showAlert('Incorrect Password', 'The password you entered is incorrect.');
    } else if (reason === 'document') {
        showAlert('Could Not Process PDF', 'The PDF may be corrupted, or too large for the available memory.');
    } else if (isOutdated()) {
        showAlert('Reload Needed', 'BentoPDF was updated. Please reload the page, then try again.');
    } else {
        showAlert('Download Failed', 'A part of this tool could not be downloaded. Please check your connection and try again.');
    }
}

/** Shared by the tools that add, change or remove the protection of a PDF. */
export async function saveNewVersion({ loaderText, prefix, successMessage, create }: Task) {
    const file: File = state.files[0];
    showLoader(loaderText);
    try {
        const pdfBytes = await create(file);
        if (!pdfBytes) return;
        downloadFile(new Blob([pdfBytes], { type: 'application/pdf' }), `${prefix}-${file.name}`);
        showAlert('Success', successMessage);
    } catch (e) {
        showFailure(e);
    } finally {
        hideLoader();
    }
}
