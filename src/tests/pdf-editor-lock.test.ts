import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { EditorSession } from '@/js/logic/pdf-editor';
import { PASSWORD_MESSAGES, unlockSession } from '@/js/logic/pdf-editor-lock';
import { protectLike, QpdfFailure, unlockPdf } from '@/js/utils/qpdf';

// -------------------- MOCKS --------------------
vi.mock('@/js/utils/qpdf', async (importOriginal) => ({
  QpdfFailure: (await importOriginal<typeof import('@/js/utils/qpdf')>()).QpdfFailure,
  unlockPdf: vi.fn(),
  protectLike: vi.fn(),
}));

const bytesOf = (text: string) => new TextEncoder().encode(text);
const PLAIN = bytesOf('%PDF-1.7 a page');
const LOCKED = bytesOf('%PDF-1.7 trailer << /Encrypt 5 0 R >>');
const UNLOCKED = bytesOf('%PDF-1.7 the page without its lock');
const CHANGED = bytesOf('%PDF-1.7 the page with new text');
const LOCKED_AGAIN = bytesOf('%PDF-1.7 new text << /Encrypt 9 0 R >>');

/** The passwords of the PDF in these tests. Without a user password, it opens for everyone. */
function protect({ user = 'reader', owner = 'owner', mayModify = false } = {}) {
  vi.mocked(unlockPdf).mockImplementation(async (_, password) => {
    if (password === owner) return { pdf: UNLOCKED, isOwner: true, mayModify: true };
    if (password === user) return { pdf: UNLOCKED, isOwner: false, mayModify };
    throw new QpdfFailure('password', 'This is not a password of the PDF.');
  });
}

let controller: AbortController;
let editor: EditorSession & { getBytes: ReturnType<typeof vi.fn>; replaceDocument: ReturnType<typeof vi.fn> };
let ask: ReturnType<typeof vi.fn<(message: string) => Promise<string | null>>>;

/** Someone types these, one after the other. Nothing stands for closing the question. */
const typing = (...passwords: (string | null)[]) => passwords.forEach(password => ask.mockResolvedValueOnce(password));

// -------------------- TESTS --------------------
describe('The PDF editor with a protected PDF', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    controller = new AbortController();
    editor = {
      file: new File(['%PDF'], 'secret.pdf'),
      signal: controller.signal,
      getBytes: vi.fn(async () => LOCKED),
      replaceDocument: vi.fn(async () => {}),
      currentPage: vi.fn(async () => 0),
      showPage: vi.fn(async () => {}),
      captureArea: vi.fn(),
      addButtons: vi.fn(async () => {}),
      onPage: vi.fn(() => () => {}),
      engine: new ArrayBuffer(8),
    };
    ask = vi.fn();
    vi.mocked(protectLike).mockResolvedValue(LOCKED_AGAIN as Uint8Array<ArrayBuffer>);
    protect();
  });

  it('should hand on a PDF that is not protected, and ask nothing', async () => {
    editor.getBytes.mockResolvedValue(PLAIN);
    const session = unlockSession(editor, ask);
    expect(await session.getBytes()).toBe(PLAIN);
    await session.replaceDocument(CHANGED);

    expect(unlockPdf).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
    expect(protectLike).not.toHaveBeenCalled();
    expect(editor.replaceDocument).toHaveBeenCalledWith(CHANGED);
  });

  it('should ask for the password, and give the PDF without its protection', async () => {
    typing('owner');
    const session = unlockSession(editor, ask);
    expect(await session.getBytes()).toBe(UNLOCKED);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledWith(PASSWORD_MESSAGES.first);
    expect(vi.mocked(unlockPdf).mock.calls.map(([bytes, password]) => [bytes, password])).toEqual([[LOCKED, ''], [LOCKED, 'owner']]);
  });

  it('should ask again when the password is wrong, and say so', async () => {
    typing('guess', 'owner');
    const session = unlockSession(editor, ask);
    expect(await session.getBytes()).toBe(UNLOCKED);
    expect(ask.mock.calls.map(([message]) => message)).toEqual([PASSWORD_MESSAGES.first, PASSWORD_MESSAGES.wrong]);
  });

  it('should not take a password that only opens the PDF, when the PDF does not allow changes', async () => {
    typing('reader', 'owner');
    const session = unlockSession(editor, ask);
    expect(await session.getBytes()).toBe(UNLOCKED);
    expect(ask.mock.calls.map(([message]) => message)).toEqual([PASSWORD_MESSAGES.first, PASSWORD_MESSAGES.reader]);
  });

  it('should take the password of a reader when the PDF allows changes', async () => {
    protect({ mayModify: true });
    typing('reader');
    const session = unlockSession(editor, ask);
    expect(await session.getBytes()).toBe(UNLOCKED);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('should ask for nothing when the PDF opens for everyone and allows changes', async () => {
    protect({ user: '', mayModify: true });
    const session = unlockSession(editor, ask);
    expect(await session.getBytes()).toBe(UNLOCKED);
    expect(ask).not.toHaveBeenCalled();
  });

  it('should ask for the password of the owner when the PDF opens for everyone, but forbids changes', async () => {
    protect({ user: '' });
    typing('owner');
    const session = unlockSession(editor, ask);
    expect(await session.getBytes()).toBe(UNLOCKED);
    expect(ask).toHaveBeenCalledWith(PASSWORD_MESSAGES.restricted);
  });

  it('should stop, and not call it a failure, when no password is given', async () => {
    typing('guess', null);
    const session = unlockSession(editor, ask);
    await expect(session.getBytes()).rejects.toMatchObject({ name: 'AbortError' });
    expect(ask).toHaveBeenCalledTimes(2);

    // The next time, the question is asked anew.
    typing('owner');
    expect(await session.getBytes()).toBe(UNLOCKED);
    expect(ask).toHaveBeenLastCalledWith(PASSWORD_MESSAGES.first);
  });

  it('should stop when the editor was closed while the question was open', async () => {
    ask.mockImplementationOnce(async () => {
      controller.abort();
      return 'owner';
    });
    await expect(unlockSession(editor, ask).getBytes()).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('should ask only once as long as the editor is open', async () => {
    typing('owner');
    const session = unlockSession(editor, ask);
    await session.getBytes();
    await session.getBytes();
    expect(ask).toHaveBeenCalledTimes(1);
    // The second time, the password that worked is tried at once.
    expect(vi.mocked(unlockPdf).mock.calls.at(-1)[1]).toBe('owner');
    expect(unlockPdf).toHaveBeenCalledTimes(3);
  });

  it('should protect what is written as the PDF was, and open it in the editor without a question', async () => {
    typing('owner');
    const session = unlockSession(editor, ask);
    await session.getBytes();
    await session.replaceDocument(CHANGED, 4);

    expect(protectLike).toHaveBeenCalledWith(CHANGED, LOCKED, 'owner');
    expect(editor.replaceDocument).toHaveBeenCalledWith(LOCKED_AGAIN, 4, 'owner');
  });

  it('should keep the page that the editor shows when none is named', async () => {
    typing('owner');
    const session = unlockSession(editor, ask);
    await session.getBytes();
    await session.replaceDocument(CHANGED);
    expect(editor.replaceDocument).toHaveBeenCalledWith(LOCKED_AGAIN, undefined, 'owner');
  });

  it('should not show a PDF without protection when it cannot be protected again', async () => {
    typing('owner');
    vi.mocked(protectLike).mockRejectedValue(new QpdfFailure('document', 'broken'));
    const session = unlockSession(editor, ask);
    await session.getBytes();
    await expect(session.replaceDocument(CHANGED)).rejects.toThrow('broken');
    expect(editor.replaceDocument).not.toHaveBeenCalled();
  });

  it('should write a PDF as it is once the editor has one without protection', async () => {
    typing('owner');
    const session = unlockSession(editor, ask);
    await session.getBytes();
    // Someone took the protection off in the editor.
    editor.getBytes.mockResolvedValue(PLAIN);
    await session.getBytes();
    await session.replaceDocument(CHANGED);
    expect(protectLike).not.toHaveBeenCalled();
    expect(editor.replaceDocument).toHaveBeenCalledWith(CHANGED);
  });

  it('should hand on a failure that is not about the password', async () => {
    vi.mocked(unlockPdf).mockRejectedValue(new QpdfFailure('document', 'damaged'));
    await expect(unlockSession(editor, ask).getBytes()).rejects.toThrow('damaged');
    expect(ask).not.toHaveBeenCalled();
  });

  it('should leave the rest of the editor as it is', async () => {
    const session = unlockSession(editor, ask);
    expect(session.file).toBe(editor.file);
    expect(session.signal).toBe(editor.signal);
    await session.showPage(3);
    expect(editor.showPage).toHaveBeenCalledWith(3);
  });
});
