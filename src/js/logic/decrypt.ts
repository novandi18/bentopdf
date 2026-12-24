import { showAlert } from '../ui.js';
import { runQpdf } from '../utils/qpdf.js';
import { saveNewVersion } from './save-new-version.js';

export async function decrypt() {
    const password = (document.getElementById('password-input') as HTMLInputElement).value;
    if (!password.trim()) {
        showAlert('Input Required', 'Please enter the PDF password.');
        return;
    }

    await saveNewVersion({
        loaderText: 'Decrypting PDF...',
        prefix: 'unlocked',
        successMessage: 'Decryption complete! Your download has started.',
        create: file => runQpdf(file, [`--password=${password}`, '--decrypt']),
    });
}
