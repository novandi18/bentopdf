import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// -------------------- HELPERS --------------------
class FakeWorker extends EventTarget {
  postMessage = vi.fn();
}

class FakeRegistration extends EventTarget {
  installing: FakeWorker | null = null;
  waiting: FakeWorker | null = null;
  active: FakeWorker | null = null;
  update = vi.fn(async () => {});

  /** Moves a worker to the next stage, and tells its listeners like the browser does. */
  move(worker: FakeWorker, stage: 'installing' | 'waiting' | 'active' | 'gone') {
    for (const key of ['installing', 'waiting', 'active'] as const) {
      if (this[key] === worker) this[key] = null;
    }
    if (stage !== 'gone') this[stage] = worker;
    if (stage === 'installing') this.dispatchEvent(new Event('updatefound'));
    else worker.dispatchEvent(new Event('statechange'));
  }
}

const byId = (id: string) => document.getElementById(id);
const reload = vi.fn();
const LOGO = 'https://example.com/logo.svg';

let container: EventTarget & { controller: unknown; register: ReturnType<typeof vi.fn> };
let registration: FakeRegistration;
let cleanups: (() => void)[];

/** Opens the page. With `active`, a version was saved on an earlier visit. */
async function openPage({ active = false, isControlled = active, installing = !active } = {}) {
  registration = new FakeRegistration();
  if (active) registration.active = new FakeWorker();
  if (installing) registration.installing = new FakeWorker();
  container = Object.assign(new EventTarget(), {
    controller: isControlled ? registration.active : null,
    register: vi.fn(async () => registration),
  });
  Object.defineProperty(navigator, 'serviceWorker', { value: container, configurable: true });
  return start();
}

async function start() {
  vi.resetModules();
  const pwa = await import('@/js/pwa');
  const { state } = await import('@/js/state');
  pwa.setupPwa();
  await vi.waitFor(() => {
    if ('serviceWorker' in navigator && pwa.getOfflineStatus() === 'unsupported') throw new Error('Not started yet');
  });
  await new Promise((resolve) => setTimeout(resolve));
  return { ...pwa, state };
}

const takeOver = () => container.dispatchEvent(new Event('controllerchange'));

/** Another tab, or this one, accepted the version that was waiting. */
function activateUpdate() {
  registration.move(registration.waiting ?? new FakeWorker(), 'active');
  takeOver();
}

function offerUpdate() {
  const worker = new FakeWorker();
  registration.move(worker, 'installing');
  registration.move(worker, 'waiting');
  return worker;
}

// -------------------- TESTS --------------------
describe('Offline support', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('PROD', true);
    vi.stubGlobal('location', { reload });
    vi.stubGlobal('fetch', vi.fn(async () => new Response()));
    vi.stubGlobal('caches', { keys: vi.fn(async () => []) });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(window.matchMedia).mockReturnValue({ matches: false } as MediaQueryList);
    document.body.innerHTML = `
      <span id="offline-badge"></span>
      <img crossorigin src="${LOGO}" />
      <img src="./images/local.png" />
      <div id="update-notice" hidden>
        <p id="update-message"></p>
        <button id="update-later"></button>
        <button id="update-reload"></button>
      </div>
    `;
    // Every import adds listeners to the same window, so they are removed after each test.
    cleanups = [];
    for (const target of [window, document]) {
      const add = target.addEventListener.bind(target);
      vi.spyOn(target, 'addEventListener').mockImplementation((type: string, listener: any, options: any) => {
        add(type, listener, options);
        cleanups.push(() => target.removeEventListener(type, listener, options));
      });
    }
  });

  afterEach(() => {
    cleanups.forEach((cleanup) => cleanup());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    delete (navigator as any).serviceWorker;
  });

  describe('status', () => {
    it('should not promise offline use where browsers do not allow it', async () => {
      const { getOfflineStatus } = await start();

      expect(getOfflineStatus()).toBe('unsupported');
      expect(byId('offline-badge').hidden).toBe(true);
    });

    it('should only be ready once everything has been saved', async () => {
      const { getOfflineStatus, onPwaChange } = await openPage();
      const seen: string[] = [];
      onPwaChange(() => seen.push(getOfflineStatus()));
      const worker = registration.installing;

      expect(getOfflineStatus()).toBe('saving');
      registration.move(worker, 'waiting');
      expect(getOfflineStatus()).toBe('saving');
      registration.move(worker, 'active');
      expect(getOfflineStatus()).toBe('ready');
      expect(seen).toEqual(['saving', 'ready']);
      expect(byId('offline-badge').hidden).toBe(false);
    });

    it('should be ready right away on the next visit', async () => {
      const { getOfflineStatus } = await openPage({ active: true });
      expect(getOfflineStatus()).toBe('ready');
    });

    it('should report a first version that could not be saved, and try again', async () => {
      const { getOfflineStatus, registerServiceWorker } = await openPage();
      registration.move(registration.installing, 'gone');
      expect(getOfflineStatus()).toBe('failed');

      const second = new FakeWorker();
      registration.installing = second;
      await registerServiceWorker();
      expect(container.register).toHaveBeenCalledTimes(2);
      expect(getOfflineStatus()).toBe('saving');
      registration.move(second, 'active');
      expect(getOfflineStatus()).toBe('ready');
    });

    it('should allow another try when the service worker cannot be loaded', async () => {
      const { getOfflineStatus, registerServiceWorker } = await openPage();
      container.register.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      await registerServiceWorker();
      expect(getOfflineStatus()).toBe('failed');
      expect(byId('offline-badge').hidden).toBe(false);
    });

    it('should not promise offline use when the browser blocks site data', async () => {
      const { getOfflineStatus, registerServiceWorker } = await openPage();
      container.register.mockRejectedValueOnce(new DOMException('Denied by the user', 'NotSupportedError'));
      vi.mocked(caches.keys).mockRejectedValue(new DOMException('Denied', 'SecurityError'));
      await registerServiceWorker();
      expect(getOfflineStatus()).toBe('unsupported');
      expect(byId('offline-badge').hidden).toBe(true);
    });

    it('should stay ready when a later version cannot be saved', async () => {
      const { getOfflineStatus, hasUpdate } = await openPage({ active: true });
      const worker = new FakeWorker();
      registration.move(worker, 'installing');
      registration.move(worker, 'gone');

      expect(getOfflineStatus()).toBe('ready');
      expect(hasUpdate()).toBe(false);
      expect(byId('update-notice').hidden).toBe(true);
    });
  });

  describe('first visit', () => {
    it('should not reload or show a notice when the first version takes over', async () => {
      const { isOutdated, hasUpdate } = await openPage();
      registration.move(registration.installing, 'waiting');
      expect(hasUpdate()).toBe(false);
      activateUpdate();

      expect(reload).not.toHaveBeenCalled();
      expect(isOutdated()).toBe(false);
      expect(byId('update-notice').hidden).toBe(true);
    });

    it('should save the images of other sites that were loaded before', async () => {
      await openPage();
      expect(fetch).not.toHaveBeenCalled();
      activateUpdate();

      expect(vi.mocked(fetch).mock.calls).toEqual([[LOGO]]);
    });

    it('should still notice the second version in a tab that has been open since then', async () => {
      await openPage();
      activateUpdate();
      registration.move(registration.active, 'gone');
      activateUpdate();

      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('should notice an update in a page the active version does not control', async () => {
      // A hard reload bypasses the service worker, although a version is active.
      await openPage({ active: true, isControlled: false });
      activateUpdate();

      expect(reload).toHaveBeenCalledTimes(1);
    });
  });

  describe('updates', () => {
    it('should wait for permission before switching to a new version', async () => {
      const { hasUpdate } = await openPage({ active: true });
      const worker = offerUpdate();

      expect(hasUpdate()).toBe(true);
      expect(byId('update-notice').hidden).toBe(false);
      expect(byId('update-message').textContent).toContain('new version is ready');
      expect(worker.postMessage).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
    });

    it('should offer a version that was already waiting when the page opened', async () => {
      const { registerServiceWorker } = await openPage({ active: true });
      registration.waiting = new FakeWorker();
      await registerServiceWorker();

      expect(byId('update-notice').hidden).toBe(false);
    });

    it('should hide the notice until later', async () => {
      const { hasUpdate } = await openPage({ active: true });
      offerUpdate();
      byId('update-later').click();

      expect(byId('update-notice').hidden).toBe(true);
      expect(hasUpdate()).toBe(true); // The Offline dialog still offers it.
      expect(reload).not.toHaveBeenCalled();
    });

    it('should reload the tab that asked for it, even with a tool open', async () => {
      const { state } = await openPage({ active: true });
      state.activeTool = 'merge';
      const worker = offerUpdate();
      byId('update-reload').click();

      expect(worker.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
      expect(reload).not.toHaveBeenCalled(); // Not before the new version is active.
      activateUpdate();
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('should reload other tabs that are idle', async () => {
      await openPage({ active: true });
      offerUpdate();
      activateUpdate();
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('should tell a tab with an open tool, and reload it once the tool is closed', async () => {
      const { state, isOutdated, reloadIfOutdated } = await openPage({ active: true });
      state.activeTool = 'merge';
      activateUpdate();

      expect(reload).not.toHaveBeenCalled();
      expect(isOutdated()).toBe(true);
      expect(byId('update-notice').hidden).toBe(false);
      expect(byId('update-message').textContent).toContain('updated in another tab');

      state.activeTool = null;
      expect(reloadIfOutdated()).toBe(true);
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('should reload at once when that tab asks for it', async () => {
      const { state } = await openPage({ active: true });
      state.activeTool = 'merge';
      activateUpdate();
      byId('update-reload').click();

      expect(reload).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['finishes', (resolve: () => void) => resolve()],
      ['fails', (_: unknown, reject: (e: Error) => void) => reject(new Error('offline'))],
    ])('should not interrupt a download, and reload when it %s', async (_, end) => {
      const { trackTask } = await openPage({ active: true });
      let finish: () => void;
      const task = trackTask(new Promise<void>((resolve, reject) => {
        finish = () => end(resolve, reject);
      })).catch(() => {});
      activateUpdate();
      expect(reload).not.toHaveBeenCalled();

      finish();
      await task;
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('should not reload after a download when nothing changed', async () => {
      const { trackTask } = await openPage({ active: true });
      expect(await trackTask(Promise.resolve('done'))).toBe('done');
      expect(reload).not.toHaveBeenCalled();
    });

    it('should look for a new version when the window is used again, at most once an hour', async () => {
      await openPage({ active: true });
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now');
      const focus = () => document.dispatchEvent(new Event('visibilitychange'));

      clock.mockReturnValue(now + 30 * 60 * 1000);
      focus();
      expect(registration.update).not.toHaveBeenCalled();

      registration.update.mockRejectedValueOnce(new Error('offline'));
      clock.mockReturnValue(now + 61 * 60 * 1000);
      focus();
      focus();
      expect(registration.update).toHaveBeenCalledTimes(1);
    });
  });

  describe('installing', () => {
    it('should keep the prompt of the browser for the button, and use it once', async () => {
      const { canInstall, install, onPwaChange } = await openPage({ active: true });
      const listener = vi.fn();
      onPwaChange(listener);
      expect(canInstall()).toBe(false);

      const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), { prompt: vi.fn() });
      window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(canInstall()).toBe(true);
      expect(listener).toHaveBeenCalledTimes(1);

      await install();
      expect(event.prompt).toHaveBeenCalledTimes(1);
      expect(canInstall()).toBe(false);
    });

    it.each([['accepted', true], ['dismissed', false]])('should know whether the prompt was %s', async (outcome, expected) => {
      const { install, isInstalled } = await openPage({ active: true });
      const prompt = vi.fn(async () => ({ outcome }));
      window.dispatchEvent(Object.assign(new Event('beforeinstallprompt'), { prompt }));
      expect(isInstalled()).toBe(false);
      await install();
      expect(isInstalled()).toBe(expected);
    });

    it('should hide the option after installing in another way', async () => {
      const { canInstall, isInstalled } = await openPage({ active: true });
      window.dispatchEvent(Object.assign(new Event('beforeinstallprompt'), { prompt: vi.fn() }));
      window.dispatchEvent(new Event('appinstalled'));
      expect(canInstall()).toBe(false);
      expect(isInstalled()).toBe(true);
    });

    it('should recognize the installed app itself', async () => {
      vi.mocked(window.matchMedia).mockReturnValue({ matches: true } as MediaQueryList);
      const { isInstalled } = await openPage({ active: true });
      expect(isInstalled()).toBe(true);
    });
  });
});
