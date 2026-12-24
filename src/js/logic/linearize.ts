import { runQpdf } from '../utils/qpdf.js';
import { PASSWORD_NEEDED, saveNewVersion } from './save-new-version.js';

export async function linearize() {
    await saveNewVersion({
        loaderText: 'Linearizing PDF...',
        prefix: 'linearized',
        successMessage: 'Linearization complete! Your download has started.',
        failureAlerts: { password: PASSWORD_NEEDED },
        create: file => runQpdf(file, ['--linearize']),
    });
}
