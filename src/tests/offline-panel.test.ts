import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import * as pwa from '@/js/pwa';
import * as office from '@/js/utils/libreoffice';
import * as ocr from '@/js/utils/ocr-languages';
import * as models from '@/js/utils/ocr-models';
import { setupOfflinePanel } from '@/js/offline-panel';

// -------------------- MOCKS --------------------
vi.mock('@/js/pwa', () => ({
  applyUpdate: vi.fn(),
  canInstall: vi.fn(),
  getOfflineStatus: vi.fn(),
  hasUpdate: vi.fn(),
  install: vi.fn(),
  isInstalled: vi.fn(),
  onPwaChange: vi.fn(),
  registerServiceWorker: vi.fn(),
  trackTask: vi.fn((work: Promise<unknown>) => work),
}));

vi.mock('@/js/utils/libreoffice', () => ({
  downloadLibreOffice: vi.fn(),
  isLibreOfficeBusy: vi.fn(),
  isLibreOfficeStored: vi.fn(),
  isLibreOfficeSupported: vi.fn(),
  removeLibreOffice: vi.fn(),
}));

vi.mock('@/js/utils/ocr-languages', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/js/utils/ocr-languages')>()),
  downloadLanguage: vi.fn(),
  getStoredLanguages: vi.fn(),
  removeLanguage: vi.fn(),
}));

vi.mock('@/js/utils/ocr-models', () => ({
  downloadModelPack: vi.fn(),
  getStoredModelPacks: vi.fn(),
  refreshEngine: vi.fn(),
  removeModelPack: vi.fn(),
}));

// -------------------- HELPERS --------------------
const page = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const button = (id: string) => byId<HTMLButtonElement>(id);
const text = (id: string) => byId(id).textContent;
const isShown = (id: string) => !byId(id).closest('[hidden]');
const tick = () => new Promise((resolve) => setTimeout(resolve));
const storage = { estimate: vi.fn(), persist: vi.fn() };
const change = () => vi.mocked(pwa.onPwaChange).mock.calls[0][0]();

let storedLanguages: string[];
let storedModels: string[];
let isWordStored: boolean;

async function open() {
  setupOfflinePanel();
  document.querySelector<HTMLElement>('.open-offline').click();
  await tick();
}

function deferred() {
  let resolve: () => void;
  let reject: (error: Error) => void;
  const promise = new Promise<void>((...callbacks) => ([resolve, reject] = callbacks));
  return { promise, resolve, reject };
}

function useBrowser(userAgent: string, maxTouchPoints = 0) {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);
  Object.defineProperty(navigator, 'maxTouchPoints', { value: maxTouchPoints, configurable: true });
}

// -------------------- TESTS --------------------
describe('Offline dialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('DEV', false);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    document.body.innerHTML = '<button class="open-offline"></button>';
    document.body.append(document.importNode(page.getElementById('offline-dialog'), true));
    HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    Object.defineProperty(navigator, 'storage', { value: storage, configurable: true });
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });

    storedLanguages = [];
    storedModels = [];
    isWordStored = false;
    storage.estimate.mockResolvedValue({ usage: 17 * 1024 * 1024 });
    storage.persist.mockResolvedValue(true);
    vi.mocked(pwa.isInstalled).mockReturnValue(false);
    vi.mocked(pwa.getOfflineStatus).mockReturnValue('ready');
    vi.mocked(pwa.hasUpdate).mockReturnValue(false);
    vi.mocked(pwa.canInstall).mockReturnValue(false);
    vi.mocked(office.isLibreOfficeSupported).mockReturnValue(true);
    vi.mocked(office.isLibreOfficeBusy).mockReturnValue(false);
    vi.mocked(office.isLibreOfficeStored).mockImplementation(async () => isWordStored);
    vi.mocked(office.downloadLibreOffice).mockImplementation(async () => void (isWordStored = true));
    vi.mocked(office.removeLibreOffice).mockImplementation(async () => void (isWordStored = false));
    vi.mocked(ocr.getStoredLanguages).mockImplementation(async () => [...storedLanguages]);
    vi.mocked(ocr.downloadLanguage).mockImplementation(async (code) => void storedLanguages.push(code));
    vi.mocked(ocr.removeLanguage).mockImplementation(async (code) => {
      storedLanguages = storedLanguages.filter((stored) => stored !== code);
    });
    vi.mocked(models.getStoredModelPacks).mockImplementation(async () => [...storedModels]);
    vi.mocked(models.downloadModelPack).mockImplementation(async ({ id }) => void storedModels.push(id));
    vi.mocked(models.removeModelPack).mockImplementation(async ({ id }) => {
      storedModels = storedModels.filter((stored) => stored !== id);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  describe('status', () => {
    it('should not wait for the storage of the browser', async () => {
      storage.estimate.mockReturnValue(new Promise(() => {}));
      await open();
      expect(text('offline-status-title')).toBe('Ready to work offline');
      expect(isShown('offline-packs')).toBe(false); // What is saved is not known yet.
    });

    it.each([
      ['ready', 'Ready to work offline', false],
      ['saving', 'Saving tools for offline use...', false],
      ['failed', 'Could not save the tools', true],
    ] as const)('should show when it is %s', async (status, title, canRetry) => {
      vi.mocked(pwa.getOfflineStatus).mockReturnValue(status);
      await open();

      expect(text('offline-status-title')).toBe(title);
      expect(isShown('offline-retry')).toBe(canRetry);
      expect(isShown('offline-packs')).toBe(true);
    });

    it('should save the tools again on request', async () => {
      vi.mocked(pwa.getOfflineStatus).mockReturnValue('failed');
      await open();
      button('offline-retry').click();
      expect(pwa.registerServiceWorker).toHaveBeenCalledTimes(1);
    });

    it('should follow changes while it is open, but not redraw while it is closed', async () => {
      vi.mocked(pwa.getOfflineStatus).mockReturnValue('saving');
      setupOfflinePanel();
      change();
      await tick();
      expect(text('offline-status-title')).toBe('');

      document.querySelector<HTMLElement>('.open-offline').click();
      await tick();
      vi.mocked(pwa.getOfflineStatus).mockReturnValue('ready');
      change();
      await tick();
      expect(text('offline-status-title')).toBe('Ready to work offline');
    });

    it.each([
      ['an address without HTTPS', false, 'Offline mode needs a secure connection'],
      ['a browser that blocks it', true, 'Offline mode is not available'],
    ])('should explain %s, without offering downloads', async (_, isSecure, title) => {
      Object.defineProperty(window, 'isSecureContext', { value: isSecure, configurable: true });
      vi.mocked(pwa.getOfflineStatus).mockReturnValue('unsupported');
      await open();

      expect(text('offline-status-title')).toBe(title);
      expect(isShown('offline-packs')).toBe(false);
      expect(isShown('offline-install')).toBe(false);
      expect(isShown('offline-install-help')).toBe(false);
    });

    it('should offer a new version', async () => {
      vi.mocked(pwa.hasUpdate).mockReturnValue(true);
      await open();

      expect(text('offline-status-title')).toBe('A new version is ready');
      expect(isShown('offline-reload')).toBe(true);
      button('offline-reload').click();
      expect(pwa.applyUpdate).toHaveBeenCalledTimes(1);
    });

    it('should show how much space is used, if the browser tells', async () => {
      await open();
      expect(text('offline-usage')).toBe('Using 17 MB on this device');

      storage.estimate.mockRejectedValue(new Error('blocked'));
      change();
      await tick();
      expect(isShown('offline-usage')).toBe(false);
    });
  });

  it('should work in browsers that cannot tell how much space is used, such as Safari 16', async () => {
    Object.defineProperty(navigator, 'storage', { value: { persist: storage.persist }, configurable: true });
    await open();
    expect(text('offline-status-title')).toBe('Ready to work offline');
    expect(isShown('offline-packs')).toBe(true);
    expect(isShown('offline-usage')).toBe(false);
  });

  it('should not wait for the answer when the browser asks whether to keep the downloads', async () => {
    storage.persist.mockReturnValue(new Promise(() => {})); // What Firefox does.
    await open();
    button('word-pack-download').click();
    button('ocr-pack-download').click();
    await tick();
    expect(text('word-pack-note')).toBe('Saved on this device');
    expect(text('ocr-pack-note')).toBe('Up to 6 MB each');
    expect(button('ocr-pack-download').disabled).toBe(false);
  });

  it('should drop an old failure when it is opened again', async () => {
    vi.mocked(office.downloadLibreOffice).mockRejectedValueOnce(new Error('offline'));
    vi.mocked(ocr.downloadLanguage).mockRejectedValueOnce(new ocr.LanguageError('download', 'eng', 'offline'));
    await open();
    button('word-pack-download').click();
    button('ocr-pack-download').click();
    await tick();
    expect(text('word-pack-note')).toContain('Could not download');
    expect(text('ocr-pack-note')).toContain('Could not download');

    isWordStored = true; // The tools saved both themselves.
    storedLanguages = ['eng'];
    byId<HTMLDialogElement>('offline-dialog').open = false;
    document.querySelector<HTMLElement>('.open-offline').click();
    await tick();
    expect(text('word-pack-note')).toBe('Saved on this device');
    expect(text('ocr-pack-note')).toBe('Up to 6 MB each');
  });

  describe('installing', () => {
    it('should offer to install when the browser allows it', async () => {
      vi.mocked(pwa.canInstall).mockReturnValue(true);
      await open();

      expect(isShown('offline-install')).toBe(true);
      expect(isShown('offline-install-help')).toBe(false);
      button('offline-install').click();
      expect(pwa.install).toHaveBeenCalledTimes(1);
    });

    const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)';
    it.each([
      ['iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1', 5, 'Add to Home Screen'],
      ['iPad', `${MAC} Version/18.0 Safari/605.1.15`, 5, 'Add to Home Screen'],
      ['Safari on a Mac', `${MAC} Version/18.0 Safari/605.1.15`, 0, 'Add to Dock'],
      ['Chrome on a Mac', `${MAC} Chrome/140.0.0.0 Safari/537.36`, 0, 'browser menu'],
      ['Firefox', 'Mozilla/5.0 (Windows NT 10.0; rv:140.0) Gecko/20100101 Firefox/140.0', 0, 'browser menu'],
    ])('should explain the steps on %s', async (_, userAgent, touchPoints, step) => {
      useBrowser(userAgent, touchPoints);
      await open();
      expect(text('offline-install-help')).toContain(step);
      expect(isShown('offline-install-help')).toBe(true);
      expect(text('offline-install-help').includes('does not share downloads')).toBe(step !== 'browser menu');
    });

    it('should not explain anything once it is installed', async () => {
      vi.mocked(pwa.isInstalled).mockReturnValue(true);
      await open();
      expect(isShown('offline-install-help')).toBe(false);
    });
  });

  describe('Word to PDF', () => {
    it('should download the converter, show progress and keep it from being cleared', async () => {
      const download = deferred();
      let report: (message: string) => void;
      vi.mocked(office.downloadLibreOffice).mockImplementation((onProgress) => {
        report = onProgress;
        vi.mocked(office.isLibreOfficeBusy).mockReturnValue(true);
        return download.promise;
      });
      await open();
      expect(text('word-pack-note')).toBe('About 80 MB');
      button('word-pack-download').focus();
      button('word-pack-download').click();
      await tick();
      report('Downloading converter... 40%');

      expect(text('word-pack-note')).toBe('Downloading converter... 40%');
      expect(button('word-pack-download').disabled).toBe(true);
      expect(text('offline-announcer')).toBe('');
      expect(pwa.trackTask).toHaveBeenCalledTimes(1);

      isWordStored = true;
      vi.mocked(office.isLibreOfficeBusy).mockReturnValue(false);
      download.resolve();
      await tick();
      expect(text('word-pack-note')).toBe('Saved on this device');
      expect(isShown('word-pack-download')).toBe(false);
      expect(storage.persist).toHaveBeenCalledTimes(1);
      expect(text('offline-announcer')).toBe('The document converter is saved on this device');
      expect(document.activeElement.id).toBe('word-pack-remove');
    });

    it('should say when the download failed, and allow another try', async () => {
      vi.mocked(office.downloadLibreOffice).mockRejectedValueOnce(new Error('offline'));
      await open();
      button('word-pack-download').click();
      await tick();

      expect(text('word-pack-note')).toBe('Could not download this. Check your connection and try again.');
      expect(button('word-pack-download').disabled).toBe(false);
      expect(storage.persist).not.toHaveBeenCalled();

      button('word-pack-download').click();
      await tick();
      expect(text('word-pack-note')).toBe('Saved on this device');
    });

    it('should say when there is not enough space', async () => {
      vi.mocked(office.downloadLibreOffice).mockResolvedValueOnce(undefined); // Works, but nothing is stored.
      await open();
      button('word-pack-download').click();
      await tick();

      expect(text('word-pack-note')).toContain('Free up some space');
      expect(isShown('word-pack-download')).toBe(true);
    });

    it('should remove the converter', async () => {
      isWordStored = true;
      await open();
      button('word-pack-remove').focus();
      button('word-pack-remove').click();
      await tick();

      expect(office.removeLibreOffice).toHaveBeenCalledTimes(1);
      expect(text('word-pack-note')).toBe('About 80 MB');
      expect(document.activeElement.id).toBe('word-pack-download');
    });

    it('should not remove the converter while it is in use', async () => {
      isWordStored = true;
      vi.mocked(office.isLibreOfficeBusy).mockReturnValue(true);
      await open();
      expect(button('word-pack-remove').disabled).toBe(true);
    });

    it('should not be offered where it cannot run', async () => {
      vi.mocked(office.isLibreOfficeSupported).mockReturnValue(false);
      await open();
      expect(isShown('word-pack')).toBe(false);
      expect(isShown('ocr-pack-select')).toBe(true);
    });
  });

  describe('OCR languages', () => {
    const select = () => byId<HTMLSelectElement>('ocr-pack-select');
    const saved = () => [...byId('ocr-pack-saved').children].map((item) => item.firstChild.textContent);

    it('should suggest English first', async () => {
      await open();
      expect(select().value).toBe('eng');
    });

    it('should download the selected language and list it', async () => {
      const download = deferred();
      vi.mocked(ocr.downloadLanguage).mockReturnValueOnce(download.promise);
      await open();
      select().value = 'ind';
      button('ocr-pack-download').click();
      await tick();
      expect(text('ocr-pack-note')).toBe('Downloading Indonesian...');
      expect(button('ocr-pack-download').disabled).toBe(true);

      storedLanguages.push('ind');
      download.resolve();
      await tick();
      expect(ocr.downloadLanguage).toHaveBeenCalledWith('ind');
      expect(pwa.trackTask).toHaveBeenCalledTimes(1); // An update must not interrupt it.
      expect(saved()).toEqual(['Indonesian']);
      expect([...select().options].map((option) => option.value)).not.toContain('ind');
      expect(button('ocr-pack-download').disabled).toBe(false);
      expect(storage.persist).toHaveBeenCalledTimes(1);
      expect(text('offline-announcer')).toBe('Indonesian is saved on this device');
    });

    it.each([
      ['download', 'Check your connection'],
      ['storage', 'Free up some space'],
    ] as const)('should explain a failed %s and keep the saved languages', async (reason, message) => {
      storedLanguages = ['eng'];
      vi.mocked(ocr.downloadLanguage).mockRejectedValueOnce(new ocr.LanguageError(reason, 'ind', 'test'));
      await open();
      select().value = 'ind';
      button('ocr-pack-download').click();
      await tick();

      expect(text('ocr-pack-note')).toContain(message);
      expect(button('ocr-pack-download').disabled).toBe(false);
      expect(select().value).toBe('ind');
      expect(saved()).toEqual(['English']);
    });

    it('should remove a language and keep the keyboard in the dialog', async () => {
      storedLanguages = ['eng', 'ind'];
      await open();
      const remove = document.querySelector<HTMLElement>('[aria-label="Remove Indonesian"]');
      remove.focus();
      remove.click();
      await tick();

      expect(ocr.removeLanguage).toHaveBeenCalledWith('ind');
      expect(saved()).toEqual(['English']);
      expect(document.activeElement.id).toBe('ocr-pack-download');
    });
  });

  describe('Models of the AI engine', () => {
    const select = () => byId<HTMLSelectElement>('ai-pack-select');
    const saved = () => [...byId('ai-pack-saved').children].map((item) => item.firstChild.textContent);

    it('should see to it that the engine still works offline after an update, when the app starts', async () => {
      await open();
      expect(models.refreshEngine).toHaveBeenCalledTimes(1);
    });

    it('should offer the models that are not on the device', async () => {
      storedModels = ['latin'];
      await open();
      expect(isShown('ai-pack')).toBe(true);
      expect(text('ai-pack-note')).toContain('About 25 MB for the first model');
      expect(saved()).toEqual(['Latin alphabet']);
      const offered = [...select().options].map((option) => option.value);
      expect(offered).not.toContain('latin');
      expect(offered).toContain('chinese');
    });

    it('should download the selected model, tell how far it is, and list it', async () => {
      const download = deferred();
      let tell: (fraction: number) => void;
      vi.mocked(models.downloadModelPack).mockImplementationOnce((_, onProgress) => {
        tell = onProgress;
        return download.promise;
      });
      await open();
      select().value = 'korean';
      button('ai-pack-download').click();
      await tick();
      expect(text('ai-pack-note')).toBe('Downloading Korean...');
      expect(button('ai-pack-download').disabled).toBe(true);
      tell(0.416);
      expect(text('ai-pack-note')).toBe('Downloading Korean... 42%');

      storedModels.push('korean');
      download.resolve();
      await tick();
      expect(vi.mocked(models.downloadModelPack).mock.calls[0][0]).toMatchObject({ id: 'korean' });
      expect(pwa.trackTask).toHaveBeenCalledTimes(1); // An update must not interrupt it.
      expect(saved()).toEqual(['Korean']);
      expect([...select().options].map((option) => option.value)).not.toContain('korean');
      expect(button('ai-pack-download').disabled).toBe(false);
      expect(storage.persist).toHaveBeenCalledTimes(1);
      expect(text('offline-announcer')).toBe('Korean is saved on this device');
    });

    it('should explain a download that failed', async () => {
      vi.mocked(models.downloadModelPack).mockRejectedValueOnce(new Error('offline'));
      await open();
      select().value = 'greek';
      button('ai-pack-download').click();
      await tick();

      expect(text('ai-pack-note')).toContain('Check your connection');
      expect(button('ai-pack-download').disabled).toBe(false);
      expect(saved()).toEqual([]);
      expect(storage.persist).not.toHaveBeenCalled();
    });

    it('should say so when the model could not be saved', async () => {
      // The download went well, but the disk is full.
      vi.mocked(models.downloadModelPack).mockResolvedValueOnce(undefined);
      await open();
      select().value = 'greek';
      button('ai-pack-download').click();
      await tick();
      expect(text('ai-pack-note')).toContain('Free up some space');
    });

    it('should remove a model and keep the keyboard in the dialog', async () => {
      storedModels = ['latin', 'thai'];
      await open();
      const remove = document.querySelector<HTMLElement>('[aria-label="Remove Thai"]');
      remove.focus();
      remove.click();
      await tick();

      expect(vi.mocked(models.removeModelPack).mock.calls[0][0]).toMatchObject({ id: 'thai' });
      expect(saved()).toEqual(['Latin alphabet']);
      expect(document.activeElement.id).toBe('ai-pack-download');
      expect(text('offline-announcer')).toBe('Thai was removed');
    });

    it('should offer no download when every model is on the device', async () => {
      const { modelPacks } = await import('@/js/ocr/engines/paddle-models');
      storedModels = modelPacks.map(({ id }) => id);
      await open();
      expect(isShown('ai-pack-download')).toBe(false);
      expect(saved()).toHaveLength(modelPacks.length);
    });
  });
});
