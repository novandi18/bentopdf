import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { encrypt } from '@/js/logic/encrypt';
import { decrypt } from '@/js/logic/decrypt';
import { changePermissions } from '@/js/logic/change-permissions';
import { linearize } from '@/js/logic/linearize';
import { isProtected, QpdfFailure, runQpdf } from '@/js/utils/qpdf';
import { downloadFile } from '@/js/utils/helpers';
import { hideLoader, showAlert, showLoader } from '@/js/ui';
import { isOutdated } from '@/js/pwa';
import { state } from '@/js/state';

// -------------------- MOCKS --------------------
vi.mock('@/js/ui', () => ({ showLoader: vi.fn(), hideLoader: vi.fn(), showAlert: vi.fn() }));
vi.mock('@/js/utils/helpers', () => ({ downloadFile: vi.fn() }));
vi.mock('@/js/pwa', () => ({ isOutdated: vi.fn() }));
vi.mock('@/js/utils/qpdf', async (importActual) => ({
  ...(await importActual<typeof import('@/js/utils/qpdf')>()),
  isProtected: vi.fn(),
  runQpdf: vi.fn(),
}));
vi.mock('@mssio/qpdf-wasm', () => ({}));

const CHECKBOXES = ['printing', 'copying', 'modifying', 'annotating', 'filling-forms', 'document-assembly'];
const file = new File(['%PDF'], 'report.pdf');
const type = (id: string, value: string) => { (document.getElementById(id) as HTMLInputElement).value = value; };
const options = () => vi.mocked(runQpdf).mock.calls[0]?.[1];
const alertTitle = () => vi.mocked(showAlert).mock.calls[0]?.[0];

// -------------------- TESTS --------------------
describe('Tools that download a new version of a PDF', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(isProtected).mockResolvedValue(false);
    vi.mocked(runQpdf).mockResolvedValue({ pdf: new Uint8Array([1]), wasDamaged: false, stderr: '' });
    state.files = [file];
    document.body.innerHTML = `
      ${['password-input', 'current-password', 'new-user-password', 'new-owner-password'].map((id) => `<input id="${id}">`).join('')}
      ${CHECKBOXES.map((name) => `<input type="checkbox" id="allow-${name}" checked>`).join('')}
    `;
  });

  afterEach(() => {
    state.files = [];
    vi.restoreAllMocks();
  });

  describe('Encrypt PDF', () => {
    it('should encrypt without restrictions', async () => {
      type('password-input', ' secret');
      await encrypt();
      expect(options()).toEqual(['--encrypt', '--user-password= secret', '--owner-password= secret', '--bits=256', '--']);
      const [blob, name] = vi.mocked(downloadFile).mock.calls[0];
      expect([blob.type, name]).toEqual(['application/pdf', 'encrypted-report.pdf']);
      expect(alertTitle()).toBe('Success');
      expect(hideLoader).toHaveBeenCalledTimes(1);
    });

    it('should not replace the protection of a file', async () => {
      vi.mocked(isProtected).mockResolvedValue(true);
      type('password-input', 'secret');
      await encrypt();
      expect(runQpdf).not.toHaveBeenCalled();
      expect(downloadFile).not.toHaveBeenCalled();
      expect(showAlert).toHaveBeenCalledTimes(1);
      expect(alertTitle()).toBe('Protected PDF');
      expect(hideLoader).toHaveBeenCalledTimes(1);
    });
  });

  it('should decrypt with the password', async () => {
    type('password-input', 'secret');
    await decrypt();
    expect(options()).toEqual(['--password=secret', '--decrypt']);
    expect(vi.mocked(downloadFile).mock.calls[0][1]).toBe('unlocked-report.pdf');
  });

  it('should linearize', async () => {
    await linearize();
    expect(options()).toEqual(['--linearize']);
    expect(vi.mocked(downloadFile).mock.calls[0][1]).toBe('linearized-report.pdf');
    expect(alertTitle()).toBe('Success');
  });

  it('should send a PDF that needs a password from Linearize to Decrypt', async () => {
    vi.mocked(runQpdf).mockRejectedValue(new QpdfFailure('password', ''));
    await linearize();
    expect(showAlert).toHaveBeenCalledWith('Protected PDF', expect.stringContaining('Decrypt'));
    expect(downloadFile).not.toHaveBeenCalled();
  });

  it.each([
    ['Encrypt', encrypt],
    ['Decrypt', decrypt],
    ['Change Permissions', changePermissions],
    ['Linearize', linearize],
  ])('%s should mention that the PDF had errors', async (_, tool) => {
    const NOTE = 'The PDF had errors, so please check the new file, or use Repair PDF first.';
    type('password-input', 'secret');
    await tool();
    expect(showAlert).toHaveBeenLastCalledWith('Success', expect.not.stringContaining(NOTE));
    vi.mocked(runQpdf).mockResolvedValue({ pdf: new Uint8Array([1]), wasDamaged: true, stderr: '' });
    await tool();
    expect(showAlert).toHaveBeenLastCalledWith('Success', expect.stringContaining(NOTE));
  });

  it.each([['Encrypt', encrypt], ['Decrypt', decrypt]])('%s should ask for a password', async (_, tool) => {
    type('password-input', '  ');
    await tool();
    expect(alertTitle()).toBe('Input Required');
    expect(showLoader).not.toHaveBeenCalled();
  });

  it.each([['x', 127, 128], ['é', 63, 64]])('should only accept passwords that fit: %s', async (letter, longest, tooLong) => {
    type('password-input', letter.repeat(longest));
    await encrypt();
    expect(alertTitle()).toBe('Success');

    vi.mocked(showAlert).mockClear();
    vi.mocked(runQpdf).mockClear();
    type('password-input', letter.repeat(tooLong));
    await encrypt();
    type('new-owner-password', letter.repeat(tooLong));
    await changePermissions();
    expect(vi.mocked(showAlert).mock.calls.map(([title]) => title)).toEqual(['Password Too Long', 'Password Too Long']);
    expect(runQpdf).not.toHaveBeenCalled();
  });

  describe('Change Permissions', () => {
    it('should remove the protection when both passwords are blank', async () => {
      type('current-password', 'old');
      await changePermissions();
      expect(options()).toEqual(['--password=old', '--decrypt']);
      expect(vi.mocked(downloadFile).mock.calls[0][1]).toBe('permissions-changed-report.pdf');
    });

    it.each([
      ['printing', '--print=none'],
      ['copying', '--extract=n'],
      ['modifying', '--modify-other=n'],
      ['annotating', '--annotate=n'],
      ['filling-forms', '--form=n'],
      ['document-assembly', '--assemble=n'],
    ])('should only deny %s when that is unchecked', async (name, denied) => {
      type('new-user-password', 'user');
      type('new-owner-password', 'owner');
      (document.getElementById(`allow-${name}`) as HTMLInputElement).checked = false;
      await changePermissions();
      expect(options()).toEqual(expect.arrayContaining(['--password=', '--user-password=user', '--owner-password=owner', denied]));
      expect(options().filter((option) => /=(n|none)$/.test(option))).toEqual([denied]);
    });

    it('should need an owner password for a user password or a restriction', async () => {
      type('new-user-password', 'user');
      await changePermissions();
      type('new-user-password', '');
      (document.getElementById('allow-copying') as HTMLInputElement).checked = false;
      await changePermissions();
      expect(vi.mocked(showAlert).mock.calls.map(([title]) => title)).toEqual(['Input Required', 'Input Required']);
      expect(runQpdf).not.toHaveBeenCalled();
    });
  });

  it.each([
    [new QpdfFailure('password', ''), false, 'Incorrect Password'],
    [new QpdfFailure('document', ''), false, 'Could Not Process PDF'],
    [new QpdfFailure('load', ''), false, 'Download Failed'],
    [new QpdfFailure('load', ''), true, 'Reload Needed'],
    [new Error('unexpected'), false, 'Could Not Process PDF'],
  ])('should explain failure %#', async (error, outdated, title) => {
    vi.mocked(runQpdf).mockRejectedValue(error);
    vi.mocked(isOutdated).mockReturnValue(outdated);
    type('password-input', 'secret');
    await decrypt();
    expect(vi.mocked(showAlert).mock.calls.map(([shown]) => shown)).toEqual([title]);
    expect(downloadFile).not.toHaveBeenCalled();
    expect(hideLoader).toHaveBeenCalledTimes(1);
  });
});
