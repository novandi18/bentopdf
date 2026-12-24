import { showAlert } from '../ui.js';
import { encryptionOptions, runQpdf } from '../utils/qpdf.js';
import { rejectLongPasswords } from './pdf-protection.js';
import { saveNewVersion } from './save-new-version.js';

export async function changePermissions() {
    const getValue = (id: string) => (document.getElementById(id) as HTMLInputElement).value;
    const isChecked = (id: string) => (document.getElementById(id) as HTMLInputElement).checked;

    const currentPassword = getValue('current-password');
    const newUserPassword = getValue('new-user-password');
    const newOwnerPassword = getValue('new-owner-password');
    const permissions = {
        print: isChecked('allow-printing'),
        copy: isChecked('allow-copying'),
        modify: isChecked('allow-modifying'),
        annotate: isChecked('allow-annotating'),
        fillForms: isChecked('allow-filling-forms'),
        assemble: isChecked('allow-document-assembly'),
    };

    // An owner password is required to enforce any permissions.
    if (!newOwnerPassword && (newUserPassword || Object.values(permissions).includes(false))) {
        showAlert('Input Required', 'You must set a "New Owner Password" to enforce specific permissions or to set a user password.');
        return;
    }
    if (rejectLongPasswords(newUserPassword, newOwnerPassword)) return;

    await saveNewVersion({
        loaderText: 'Applying new permissions...',
        prefix: 'permissions-changed',
        successMessage: 'Permissions changed successfully!',
        create: file => runQpdf(file, [
            `--password=${currentPassword}`,
            ...(newOwnerPassword
                ? encryptionOptions(newUserPassword, newOwnerPassword, permissions)
                : ['--decrypt']),
        ]),
    });
}
