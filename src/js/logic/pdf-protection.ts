import { showAlert } from '../ui.js';

const MAX_PASSWORD_BYTES = 127;

/** PDF passwords have a maximum length. With a longer one, nobody could open the file anymore. */
export function rejectLongPasswords(...passwords: string[]) {
    const isTooLong = passwords.some(password => new TextEncoder().encode(password).length > MAX_PASSWORD_BYTES);
    if (isTooLong) {
        showAlert('Password Too Long', 'Please use a shorter password. The limit is 127 characters, and less with accented letters or symbols.');
    }
    return isTooLong;
}
