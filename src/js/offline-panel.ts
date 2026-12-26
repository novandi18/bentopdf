import { tesseractLanguages } from './config/tesseract-languages.js';
import { hasAiEngine, modelPacks } from './ocr/engines/paddle-models.js';
import {
    applyUpdate, canInstall, getOfflineStatus, hasUpdate, install, isInstalled, onPwaChange, registerServiceWorker,
    trackTask,
} from './pwa.js';
import { formatBytes } from './utils/helpers.js';
import {
    downloadLibreOffice, isLibreOfficeBusy, isLibreOfficeStored, isLibreOfficeSupported, removeLibreOffice,
} from './utils/libreoffice.js';
import {
    downloadLanguage, getStoredLanguages, languageName, LanguageError, removeLanguage,
} from './utils/ocr-languages.js';
import { downloadModelPack, getStoredModelPacks, refreshEngine, removeModelPack } from './utils/ocr-models.js';

const CONNECTION_FAILED = 'Could not download this. Check your connection and try again.';
const STORAGE_FAILED = 'Could not save this. Free up some space on this device and try again.';

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const toggle = (id: string, isVisible: boolean) => { element(id).hidden = !isVisible; };

// Shown below the name of each download: its progress, or why it failed.
let wordNote = '';
let ocrNote = '';
let aiNote = '';
let isDownloadingLanguage = false;
let isDownloadingModel = false;
let latestRender = 0;

function describeStatus(): [title: string, text: string] {
    if (hasUpdate()) return ['A new version is ready', 'Reload to use it. This closes the tool you have open.'];
    switch (getOfflineStatus()) {
        case 'ready':
            return ['Ready to work offline', 'You can open BentoPDF without a connection. Only the downloads below are separate.'];
        case 'saving':
            return ['Saving tools for offline use...', 'You can keep using BentoPDF in the meantime.'];
        case 'failed':
            return ['Could not save the tools', 'Check your connection and the free space on this device, then try again.'];
        default:
            if (import.meta.env.DEV) return ['Not available in development', 'Run "npm run build" and "npm run preview" to try offline mode.'];
            return window.isSecureContext
                ? ['Offline mode is not available', 'Your browser does not allow it here, for example in a private window, or because it blocks site data.']
                : ['Offline mode needs a secure connection', 'Open this site over HTTPS, or on localhost. All tools keep working while you are online.'];
    }
}

function describeInstall() {
    if (isInstalled()) return '';
    const { userAgent, maxTouchPoints } = navigator;
    const isAppleMobile = /iPhone|iPad|iPod/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1);
    const isMacSafari = /Macintosh.*Version\/\S+ Safari/.test(userAgent);
    if (!isAppleMobile && !isMacSafari) return 'To install BentoPDF as an app, look for "Install" in your browser menu.';

    const step = isAppleMobile ? 'tap Share, then "Add to Home Screen"' : 'choose "Add to Dock" in the File menu';
    return `To install BentoPDF as an app, ${step}. Then open the app once while you are online. It does not share downloads with Safari, so add them in the app.`;
}

/** What is saved on the device, each with a button to remove it. */
function renderSaved(listId: string, saved: { name: string; remove: () => void }[]) {
    element(listId).replaceChildren(...saved.map(({ name, remove }) => {
        const item = document.createElement('li');
        item.className = 'flex items-center gap-1 bg-gray-700 text-gray-200 text-sm rounded-lg pl-3';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'px-3 py-1 text-lg leading-6 text-gray-400 hover:text-white cursor-pointer';
        button.textContent = '×';
        button.setAttribute('aria-label', `Remove ${name}`);
        button.onclick = remove;
        item.append(name, button);
        return item;
    }));
}

function renderLanguages(stored: string[]) {
    const select = element<HTMLSelectElement>('ocr-pack-select');
    const selected = select.value || 'eng';
    const missing = Object.entries(tesseractLanguages).filter(([code]) => !stored.includes(code));
    select.replaceChildren(...missing.map(([code, name]) => new Option(name, code, false, code === selected)));
    renderSaved('ocr-pack-saved', stored.map(code => ({ name: languageName(code), remove: () => removeSavedLanguage(code) })));
}

function renderModels(stored: string[]) {
    const select = element<HTMLSelectElement>('ai-pack-select');
    const selected = select.value;
    const missing = modelPacks.filter(({ id }) => !stored.includes(id));
    select.replaceChildren(...missing.map(({ id, name }) => new Option(name, id, false, id === selected)));
    toggle('ai-pack-choice', missing.length > 0);
    renderSaved('ai-pack-saved', modelPacks.filter(({ id }) => stored.includes(id))
        .map(pack => ({ name: pack.name, remove: () => removeSavedModel(pack.id) })));
}

async function render() {
    if (!element<HTMLDialogElement>('offline-dialog').open) return;
    const status = getOfflineStatus();
    const [title, text] = describeStatus();
    element('offline-status-title').textContent = title;
    element('offline-status-text').textContent = text;
    toggle('offline-retry', status === 'failed' && !hasUpdate());
    toggle('offline-reload', hasUpdate());

    const installHelp = describeInstall();
    toggle('offline-install', canInstall());
    toggle('offline-install-help', status !== 'unsupported' && !canInstall() && installHelp !== '');
    element('offline-install-help').textContent = installHelp;

    const turn = ++latestRender;
    const [isWordStored, languages, models, usage] = await Promise.all([
        isLibreOfficeStored(),
        getStoredLanguages(),
        getStoredModelPacks(),
        navigator.storage?.estimate?.().then(({ usage }) => usage, () => 0), // Not in Safari 16.
    ]);
    if (turn !== latestRender) return; // Something changed in the meantime.

    toggle('offline-packs', status !== 'unsupported');
    toggle('word-pack', isLibreOfficeSupported());
    element('word-pack-note').textContent = wordNote || (isWordStored ? 'Saved on this device' : 'About 80 MB');
    toggle('word-pack-download', !isWordStored);
    toggle('word-pack-remove', isWordStored);
    element<HTMLButtonElement>('word-pack-download').disabled = isLibreOfficeBusy();
    element<HTMLButtonElement>('word-pack-remove').disabled = isLibreOfficeBusy();

    element('ocr-pack-note').textContent = ocrNote || 'Up to 6 MB each';
    element<HTMLButtonElement>('ocr-pack-download').disabled = isDownloadingLanguage;
    renderLanguages(languages);

    toggle('ai-pack', hasAiEngine());
    element('ai-pack-note').textContent = aiNote || 'For photos and poor scans. About 25 MB for the first model, 8 to 17 MB for each more.';
    element<HTMLButtonElement>('ai-pack-download').disabled = isDownloadingModel;
    renderModels(models);

    toggle('offline-usage', Boolean(usage));
    element('offline-usage').textContent = `Using ${formatBytes(usage ?? 0)} on this device`;
}

/**
 * Asks the browser not to clear the downloads by itself. Nothing waits for the answer,
 * because Firefox asks the user first.
 */
function keepDownloads() {
    navigator.storage?.persist?.().catch(() => {});
}

/** Shows how an action ended, and tells screen readers. Progress itself is not announced. */
async function finish(message: string, focusIds: string[]) {
    element('offline-announcer').textContent = message;
    await render();
    // The button that was used may be gone, hidden or disabled now, which drops the focus.
    const canKeepFocus = document.activeElement?.matches('#offline-dialog :is(button, select):enabled:not([hidden])');
    if (!canKeepFocus) element(focusIds.find(id => !element(id).hidden))?.focus();
}

async function saveWordPack() {
    wordNote = 'Downloading...';
    render();
    const work = async () => {
        await downloadLibreOffice(message => {
            wordNote = message;
            element('word-pack-note').textContent = message;
        });
        if (!(await isLibreOfficeStored())) return STORAGE_FAILED;
        keepDownloads();
        return '';
    };
    wordNote = await trackTask(work()).catch(e => {
        console.error(e);
        return CONNECTION_FAILED;
    });
    await finish(wordNote || 'The document converter is saved on this device', ['word-pack-remove', 'word-pack-download']);
}

async function removeWordPack() {
    wordNote = '';
    await removeLibreOffice();
    await finish('The document converter was removed', ['word-pack-download']);
}

async function saveLanguage() {
    const code = element<HTMLSelectElement>('ocr-pack-select').value;
    isDownloadingLanguage = true;
    ocrNote = `Downloading ${languageName(code)}...`;
    render();
    try {
        await trackTask(downloadLanguage(code));
        keepDownloads();
        ocrNote = '';
    } catch (e) {
        console.error(e);
        ocrNote = e instanceof LanguageError && e.reason === 'storage' ? STORAGE_FAILED : CONNECTION_FAILED;
    }
    isDownloadingLanguage = false;
    await finish(ocrNote || `${languageName(code)} is saved on this device`, ['ocr-pack-download']);
}

async function removeSavedLanguage(code: string) {
    ocrNote = '';
    await removeLanguage(code);
    await finish(`${languageName(code)} was removed`, ['ocr-pack-download']);
}

async function saveModel() {
    const pack = modelPacks.find(({ id }) => id === element<HTMLSelectElement>('ai-pack-select').value);
    if (!pack) return;
    isDownloadingModel = true;
    aiNote = `Downloading ${pack.name}...`;
    render();
    const work = async () => {
        await downloadModelPack(pack, (fraction) => {
            aiNote = `Downloading ${pack.name}... ${Math.round(fraction * 100)}%`;
            element('ai-pack-note').textContent = aiNote;
        });
        if (!(await getStoredModelPacks()).includes(pack.id)) return STORAGE_FAILED;
        keepDownloads();
        return '';
    };
    aiNote = await trackTask(work()).catch((e) => {
        console.error(e);
        return CONNECTION_FAILED;
    });
    isDownloadingModel = false;
    await finish(aiNote || `${pack.name} is saved on this device`, ['ai-pack-download']);
}

async function removeSavedModel(id: string) {
    const pack = modelPacks.find(candidate => candidate.id === id);
    aiNote = '';
    await removeModelPack(pack);
    await finish(`${pack.name} was removed`, ['ai-pack-download']);
}

export function setupOfflinePanel() {
    const dialog = element<HTMLDialogElement>('offline-dialog');
    document.querySelectorAll<HTMLElement>('.open-offline').forEach(button => {
        button.onclick = () => {
            // An old failure may no longer be true, because the tools save these too.
            if (!isLibreOfficeBusy()) wordNote = '';
            if (!isDownloadingLanguage) ocrNote = '';
            if (!isDownloadingModel) aiNote = '';
            dialog.showModal();
            render();
        };
    });
    element('offline-retry').onclick = registerServiceWorker;
    element('offline-reload').onclick = applyUpdate;
    element('offline-install').onclick = install;
    element('word-pack-download').onclick = saveWordPack;
    element('word-pack-remove').onclick = removeWordPack;
    element('ocr-pack-download').onclick = saveLanguage;
    element('ai-pack-download').onclick = saveModel;
    onPwaChange(render);
    refreshEngine();
}
