import { showAlert } from '../ui.js';
import { encryptionOptions, isProtected, runQpdf } from '../utils/qpdf.js';
import { rejectLongPasswords } from './pdf-protection.js';
import { saveNewVersion } from './save-new-version.js';

export async function encrypt() {
    const password = (document.getElementById('password-input') as HTMLInputElement).value;
    if (!password.trim()) {
        showAlert('Input Required', 'Please enter a password.');
        return;
    }
    if (rejectLongPasswords(password)) return;

    await saveNewVersion({
        loaderText: 'Encrypting PDF...',
        prefix: 'encrypted',
        successMessage: 'Encryption complete! Your download has started.',
        create: async file => {
            // Encrypting it again would silently drop the restrictions it already has.
            if (await isProtected(file)) {
                showAlert('Protected PDF', 'This PDF is already protected. Please use the Decrypt or Change Permissions tool instead.');
                return undefined;
            }
            return runQpdf(file, encryptionOptions(password, password));
        },
    });
}
