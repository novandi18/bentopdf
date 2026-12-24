import { state } from './state.js';

// 'unsupported' also covers plain HTTP addresses, where browsers hide service workers.
export type OfflineStatus = 'unsupported' | 'saving' | 'ready' | 'failed';

interface InstallPromptEvent extends Event {
    prompt(): Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

const UPDATE_CHECK_INTERVAL = 60 * 60 * 1000;
const UPDATE_READY = 'A new version is ready. Reloading closes the tool you have open.';
const UPDATE_APPLIED = 'BentoPDF was updated in another tab. Finish your work here, then reload.';

const listeners = new Set<() => void>();
let status: OfflineStatus = 'unsupported';
let registration: ServiceWorkerRegistration | null = null;
let installPrompt: InstallPromptEvent | null = null;
let wasInstalled = false; // From this tab, which itself stays in the browser.
let hadWorker = false; // Whether this page already had a version to compare a new one with.
let outdated = false;
let reloadRequested = false;
let runningTasks = 0;
let lastUpdateCheck = Date.now();

const notify = () => listeners.forEach(listener => listener());

/** Runs the listener whenever the offline status, or the option to install, changes. */
export function onPwaChange(listener: () => void) {
    listeners.add(listener);
}

export const getOfflineStatus = () => status;

/** True when another tab switched to a new version, which removed the files of this one. */
export const isOutdated = () => outdated;

/**
 * Whether a new version is waiting, or another tab already switched to it.
 * Without an active version, the waiting one is the first and takes over by itself.
 */
export const hasUpdate = () => outdated || Boolean(registration?.active && registration.waiting);

export const canInstall = () => installPrompt !== null;

export const isInstalled = () => wasInstalled
    || window.matchMedia('(display-mode: standalone)').matches
    || (navigator as any).standalone === true;

export async function install() {
    const prompt = installPrompt;
    installPrompt = null; // Can only be used once. The browser sends a new one if needed.
    const choice = await prompt?.prompt();
    if (choice?.outcome === 'accepted') wasInstalled = true;
    notify();
}

function showUpdateNotice(message: string) {
    document.getElementById('update-message').textContent = message;
    document.getElementById('update-notice').hidden = false;
}

const hideUpdateNotice = () => { document.getElementById('update-notice').hidden = true; };

/** Reloads a tab that is behind, unless that would lose work. Returns whether it does. */
export function reloadIfOutdated() {
    const isBusy = state.activeTool !== null || runningTasks > 0;
    if (!outdated || (isBusy && !reloadRequested)) return false;
    location.reload();
    return true;
}

/** Keeps the tab from reloading by itself while the work is running. */
export async function trackTask<T>(work: Promise<T>) {
    runningTasks++;
    try {
        return await work;
    } finally {
        runningTasks--;
        reloadIfOutdated();
    }
}

export function applyUpdate() {
    reloadRequested = true;
    // Activating the waiting version triggers 'controllerchange', which reloads the page.
    if (registration?.waiting) registration.waiting.postMessage({ type: 'SKIP_WAITING' });
    else location.reload();
}

function refresh() {
    // The browser drops a first version that could not be saved completely.
    if (registration?.active) status = 'ready';
    else if (registration?.installing || registration?.waiting) status = 'saving';
    else status = 'failed';

    if (hasUpdate() && !outdated) showUpdateNotice(UPDATE_READY);
    notify();
}

function markUnsupported() {
    status = 'unsupported';
    document.getElementById('offline-badge').hidden = true;
    notify();
}

/** Whether the browser refuses to store anything, for example because of its cookie settings. */
const isStorageBlocked = () => caches.keys().then(() => false, () => true);

const watch = (worker: ServiceWorker | null) => worker?.addEventListener('statechange', refresh);

/** Saves all tools for offline use. Can be called again after it failed. */
export async function registerServiceWorker() {
    status = 'saving';
    notify();
    try {
        registration = await navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`);
    } catch (e) {
        console.warn('Could not save the tools for offline use:', e);
        registration = null;
        if (await isStorageBlocked()) return markUnsupported();
    }
    hadWorker ||= Boolean(registration?.active);
    watch(registration?.installing);
    registration?.addEventListener('updatefound', () => watch(registration.installing));
    refresh();
}

function saveExternalImages() {
    // These were loaded before the service worker could store them.
    document.querySelectorAll<HTMLImageElement>('img[crossorigin]').forEach(img => {
        fetch(img.src).catch(() => {});
    });
}

export function setupPwa() {
    window.addEventListener('beforeinstallprompt', e => {
        e.preventDefault();
        installPrompt = e as InstallPromptEvent;
        notify();
    });
    window.addEventListener('appinstalled', () => {
        installPrompt = null;
        wasInstalled = true;
        notify();
    });

    if (!('serviceWorker' in navigator)) return markUnsupported();
    if (!import.meta.env.PROD) return; // The service worker only exists in builds.

    document.getElementById('update-reload').addEventListener('click', applyUpdate);
    document.getElementById('update-later').addEventListener('click', hideUpdateNotice);

    hadWorker = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!hadWorker) {
            hadWorker = true; // The very first version took over, so nothing changed.
            saveExternalImages();
            return;
        }
        outdated = true;
        if (reloadIfOutdated()) return;
        showUpdateNotice(UPDATE_APPLIED);
        notify();
    });

    // Installed windows can stay open for days, and browsers only check on navigation.
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible' || Date.now() - lastUpdateCheck < UPDATE_CHECK_INTERVAL) return;
        lastUpdateCheck = Date.now();
        registration?.update().catch(() => {}); // Offline. The next check will do.
    });

    registerServiceWorker();
}
