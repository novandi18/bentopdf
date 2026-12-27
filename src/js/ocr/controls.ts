import { tesseractLanguages } from '../config/tesseract-languages.js';
import { languageName } from '../utils/ocr-languages.js';
import { getStoredModelPacks } from '../utils/ocr-models.js';
import { choosePacks, downloadSize, hasAiEngine, ModelLanguageError } from './engines/paddle-models.js';
import type { ModelPack } from './engines/paddle-models.js';
import { describeModelLanguages, listed } from './messages.js';
import { selectPages } from './pages.js';
import type { PageChoice } from './pages.js';
import type { RecognizeOptions } from './pipeline.js';
import type { Quality } from './render.js';
import type { Suggestion } from './suggest.js';
import type { EngineId, PageInfo } from './types.js';

/** The settings of last time, so that they do not have to be made for every file. */
const STORAGE_KEY = 'bentopdf-ocr-settings';

export interface OcrSettings extends Omit<RecognizeOptions, 'pages'>, PageChoice {}

const DEFAULTS: Omit<OcrSettings, 'range'> = {
    languages: [],
    engine: 'tesseract',
    quality: 'balanced',
    autoRotate: true,
    deskew: true,
    includeMixed: false,
    redo: false,
};

function loadSettings(): typeof DEFAULTS {
    try {
        const stored = JSON.parse(localStorage.getItem(STORAGE_KEY)) ?? {};
        return {
            ...DEFAULTS,
            ...stored,
            languages: (stored.languages ?? []).filter((code: string) => code in tesseractLanguages),
            // These two are about one file, not about how someone likes to work.
            includeMixed: false,
            redo: false,
        };
    } catch {
        return { ...DEFAULTS }; // Blocked site data, for example in a private window.
    }
}

/** The languages that were used last time. */
export const rememberedLanguages = () => loadSettings().languages;

function saveSettings(settings: OcrSettings) {
    try {
        const { range, includeMixed, redo, ...kept } = settings;
        localStorage.setItem(STORAGE_KEY, JSON.stringify(kept));
    } catch {
        // Not being remembered is all that is lost.
    }
}

const checkbox = (name: string, label: string, hint = '') => `
    <label class="flex items-start gap-2 text-sm text-gray-300 cursor-pointer">
        <input type="checkbox" data-ocr="${name}" class="mt-0.5 w-4 h-4 rounded text-indigo-600 bg-gray-700 border-gray-600">
        <span>${label}${hint ? `<span class="block text-xs text-gray-500">${hint}</span>` : ''}</span>
    </label>`;

/** The settings for recognizing text, for the OCR tool and for the editor. */
export const ocrControlsHTML = () => `
    <div class="ocr-controls space-y-4">
        <p data-ocr="summary" class="text-sm text-gray-300 empty:hidden" role="status"></p>
        <p data-ocr="warning" class="text-sm text-amber-200 bg-amber-900/30 border border-amber-700 rounded-lg p-2 empty:hidden" role="alert"></p>
        <div>
            <label class="block mb-2 text-sm font-medium text-gray-300">Languages in Document</label>
            <input type="text" data-ocr="search" class="w-full bg-gray-900 border border-gray-600 text-white rounded-lg p-2.5 mb-2" placeholder="Search for languages..." aria-label="Search for languages">
            <div data-ocr="languages" class="max-h-48 overflow-y-auto border border-gray-600 rounded-lg p-2 bg-gray-900">
                ${Object.entries(tesseractLanguages).map(([code, name]) => `
                    <label class="flex items-center gap-2 p-2 rounded-md hover:bg-gray-700 cursor-pointer">
                        <input type="checkbox" value="${code}" class="lang-checkbox w-4 h-4 rounded text-indigo-600 bg-gray-700 border-gray-600 focus:ring-indigo-500">
                        ${name}
                    </label>
                `).join('')}
            </div>
            <p class="text-xs text-gray-500 mt-1">Selected: <span data-ocr="selected" class="font-semibold">None</span></p>
            <p data-ocr="suggestion" hidden class="mt-2 text-sm text-indigo-100 bg-indigo-900/30 border border-indigo-700 rounded-lg p-2" role="status">
                <span data-ocr="suggestionText"></span>
                <button type="button" data-ocr="useSuggestion" class="ml-1 underline font-semibold text-indigo-200 hover:text-white"></button>
            </p>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
                <label class="block mb-1 text-xs font-medium text-gray-400">Engine
                    <select data-ocr="engine" class="mt-1 w-full bg-gray-700 border border-gray-600 text-white rounded-lg p-2 text-sm">
                        <option value="tesseract">Standard (Tesseract)</option>
                        ${hasAiEngine() ? '<option value="paddle">AI (PP-OCRv5), for photos and poor scans</option>' : ''}
                    </select>
                </label>
                <p data-ocr="engineNote" class="text-xs text-gray-500 mt-1"></p>
            </div>
            <div>
                <label class="block mb-1 text-xs font-medium text-gray-400">Quality
                    <select data-ocr="quality" class="mt-1 w-full bg-gray-700 border border-gray-600 text-white rounded-lg p-2 text-sm">
                        <option value="fast">Fast (200 DPI)</option>
                        <option value="balanced">Balanced (300 DPI)</option>
                        <option value="best">Best, for small print (400 DPI)</option>
                    </select>
                </label>
            </div>
        </div>
        <div>
            <label class="block text-xs font-medium text-gray-400">Pages
                <input type="text" data-ocr="range" class="mt-1 w-full bg-gray-700 border border-gray-600 text-white rounded-lg p-2 text-sm" placeholder="All scanned pages. Or, for example: 1-3, 8">
            </label>
            <button type="button" data-ocr="thisPage" hidden class="mt-1 text-xs text-indigo-300 hover:text-indigo-200 underline"></button>
        </div>
        <div class="space-y-2">
            ${checkbox('autoRotate', 'Turn pages that are sideways or upside down')}
            ${checkbox('deskew', 'Straighten pages that were scanned at an angle')}
            ${checkbox('enhance', 'Clean up scans before reading', 'Evens out shadows, clears dark edges and takes away grain, on the pages that have them.')}
            ${checkbox('includeMixed', 'Also read the pictures on pages that already have text')}
            ${checkbox('redo', 'Recognize pages again that were recognized here before', 'Their recognized text is replaced.')}
        </div>
    </div>`;

export interface OcrControls {
    /** Nothing when no language is selected. */
    getSettings(): OcrSettings | null;
    /**
     * Shows what was found in the document, and what the settings would do. Nothing while
     * it is still looked at. The warning is what someone should know before the PDF is changed.
     */
    showAnalysis(infos: PageInfo[] | null, warning?: string): void;
    /** The page that someone looks at, counted from 0. It is offered as the only page to recognize. Nothing when there is no such page. */
    showPage(page: number | null): void;
    /** Writes the pages to recognize, as someone would: "1-3, 8". Empty for all that need it. */
    setRange(range: string): void;
    /**
     * Has the languages of the pages looked for, and offers those that are not selected:
     * see suggest.ts. A look that is still going on is stopped, and what it would have
     * offered is not shown. With nothing, that is all.
     * @param look Gets the languages that are selected now, and a signal that tells it to stop.
     */
    suggest(look: ((signal: AbortSignal, selected: string[]) => Promise<Suggestion | null>) | null): void;
    onChange(listener: () => void): void;
}

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** What is in a document, in a sentence. */
export function describePages(infos: PageInfo[]) {
    const count = (kind: PageInfo['kind']) => infos.filter(info => info.kind === kind).length;
    const scanned = count('scanned');
    const parts = [
        scanned
            ? `${scanned === infos.length ? (scanned === 1 ? 'The page is a scan' : `All ${scanned} pages are scans`) : `${plural(scanned, 'page')} of ${infos.length} ${scanned === 1 ? 'is a scan' : 'are scans'}`} without text.`
            : 'No page is a scan without text.',
    ];
    if (count('mixed')) parts.push(`${plural(count('mixed'), 'page')} with text ${count('mixed') === 1 ? 'has' : 'have'} large pictures.`);
    if (count('recognized')) parts.push(`${plural(count('recognized'), 'page')} ${count('recognized') === 1 ? 'was' : 'were'} recognized before.`);
    return parts.join(' ');
}

/**
 * Why nothing would be recognized, when one page was asked for and it is of a kind that
 * a setting leaves out. Nothing when that is not the reason.
 */
export function describeLeftOut(infos: PageInfo[], settings: OcrSettings) {
    const number = /^\s*(\d+)\s*$/.exec(settings.range ?? '')?.[1];
    const info = number && infos[Number(number) - 1];
    if (!info) return '';
    if (info.kind === 'recognized') {
        return info.isOwn
            ? (settings.redo ? '' : `Page ${number} was recognized here before. To read it again, tick "Recognize pages again".`)
            : `Page ${number} has text that another program recognized. It cannot be replaced here.`;
    }
    if ((info.kind === 'mixed' || info.kind === 'text') && !settings.includeMixed) {
        return `Page ${number} has text already. To read what is in its pictures, tick "Also read the pictures".`;
    }
    return '';
}

/**
 * What is said about the languages that were found on the pages, and the languages that
 * are offered in place of the selected ones. Nothing when the selected languages fit.
 */
export function describeSuggestion(suggestion: Suggestion | null, selected: string[]): { text: string; use: string[] } | null {
    if (!suggestion) return null;
    const use = [...new Set(suggestion.scripts.map(({ language }) => language).filter(Boolean))];
    if (use.some(code => !selected.includes(code))) return { text: `The text looks like ${listed(use.map(languageName))}.`, use };
    // A writing system of which the language could not be told, and that none of the selected languages is written in.
    const other = suggestion.scripts.find(({ language, languages }) => !language && !languages.some(code => selected.includes(code)));
    if (!other) return null;
    const which = selected.length ? ', which none of the selected languages is written in' : '';
    const few = other.languages.length <= 3 ? ` Its languages here: ${listed(other.languages.map(languageName))}.` : '';
    return { text: `The text looks like it is in the ${other.name}${which}.${few}`, use: [] };
}

const quoted = ({ name }: ModelPack) => `"${name}"`;

/**
 * What is downloaded before the models can be used, and how much it is.
 * @param stored The ids of the models that are on the device. Nothing while that is not known.
 */
export function describeDownload(packs: ModelPack[], stored: string[] | null) {
    if (!stored) return '';
    const missing = packs.filter(({ id }) => !stored.includes(id));
    const [it, is] = packs.length > 1 ? ['They', 'are'] : ['It', 'is'];
    if (!missing.length) return `${it} ${is} on this device.`;
    const megabytes = Math.round(downloadSize(packs, stored) / 1e6);
    const what = missing.length < packs.length ? `${missing.map(quoted).join(' and ')} is` : `${it} ${is}`;
    return `${what} downloaded once, about ${megabytes} MB.`;
}

/**
 * What someone should know about the engine before it is started with these settings.
 * @param stored The ids of the models of the AI engine that are on the device, when that is known.
 */
export function describeEngine({ engine, languages }: Pick<OcrSettings, 'engine' | 'languages'>, stored: string[] | null = null) {
    if (engine !== 'paddle' || !languages.length) return '';
    try {
        const packs = choosePacks(languages);
        const uses = packs.length > 1
            ? `Uses the models ${packs.map(quoted).join(' and ')}: each line is read with the one for its writing system.`
            : `Uses the model ${quoted(packs[0])}.`;
        return [uses, describeDownload(packs, stored), ...packs.map(({ caution }) => caution)].filter(Boolean).join(' ');
    } catch (e) {
        return e instanceof ModelLanguageError ? describeModelLanguages(e) : '';
    }
}

export function setupOcrControls(root: HTMLElement): OcrControls {
    const find = <T extends HTMLElement = HTMLInputElement>(name: string) => root.querySelector<T>(`[data-ocr="${name}"]`);
    const languages = Array.from(root.querySelectorAll<HTMLInputElement>('.lang-checkbox'));
    const listeners: (() => void)[] = [];
    /** Not set before there is a document. */
    let analysis: PageInfo[] | null | undefined;
    /** The models of the AI engine that are on the device. Nothing before that is known. */
    let storedPacks: string[] | null = null;
    /** What was found about the languages of the pages, and the look for it that is going on. */
    let suggestion: Suggestion | null = null;
    let looking: AbortController | null = null;

    const stored = loadSettings();
    languages.forEach((box) => { box.checked = stored.languages.includes(box.value); });
    find<HTMLSelectElement>('engine').value = stored.engine === 'paddle' && !hasAiEngine() ? DEFAULTS.engine : stored.engine;
    find<HTMLSelectElement>('quality').value = stored.quality;
    find('autoRotate').checked = stored.autoRotate;
    find('deskew').checked = stored.deskew;
    find('enhance').checked = stored.enhance !== 'off';

    const read = (): OcrSettings => ({
        languages: languages.filter(box => box.checked).map(box => box.value),
        engine: find<HTMLSelectElement>('engine').value as EngineId,
        quality: find<HTMLSelectElement>('quality').value as Quality,
        range: find('range').value,
        autoRotate: find('autoRotate').checked,
        deskew: find('deskew').checked,
        // Left out, each engine gets the pictures as it reads them best: see recognizePage.
        ...(find('enhance').checked ? {} : { enhance: 'off' as const }),
        includeMixed: find('includeMixed').checked,
        redo: find('redo').checked,
    });

    const refresh = () => {
        const settings = read();
        find<HTMLElement>('selected').textContent = settings.languages.map(code => tesseractLanguages[code]).join(', ') || 'None';
        find<HTMLElement>('engineNote').textContent = describeEngine(settings, storedPacks);
        const offered = describeSuggestion(suggestion, settings.languages);
        find<HTMLElement>('suggestion').hidden = !offered;
        find<HTMLElement>('suggestionText').textContent = offered?.text ?? '';
        find<HTMLElement>('useSuggestion').hidden = !offered?.use.length;
        find<HTMLElement>('useSuggestion').textContent = offered?.use.length ? `Use ${listed(offered.use.map(languageName))}` : '';
        // The AI engine reads the pictures as they are: cleaning them up did not make it read better.
        find('enhance').closest('label').hidden = settings.engine === 'paddle';
        const summary = find<HTMLElement>('summary');
        if (!analysis) summary.textContent = analysis === null ? 'Looking at the pages...' : '';
        else {
            const count = selectPages(analysis, settings).length;
            const nothing = describeLeftOut(analysis, settings) || 'With these settings, there is nothing to recognize.';
            summary.textContent = `${describePages(analysis)} ${count ? `${plural(count, 'page')} will be recognized.` : nothing}`;
        }
        listeners.forEach(listener => listener());
    };

    find('search').addEventListener('input', () => {
        const term = find('search').value.trim().toLowerCase();
        languages.forEach((box) => {
            const label = box.closest('label');
            label.style.display = label.textContent.toLowerCase().includes(term) ? '' : 'none';
        });
    });
    root.addEventListener('change', refresh);
    find('range').addEventListener('input', refresh);
    const setRange = (range: string) => {
        find('range').value = range;
        refresh();
    };
    find<HTMLButtonElement>('thisPage').addEventListener('click', () => setRange(find('thisPage').value));
    // Only someone's click changes the languages: what was found is never selected by itself.
    find<HTMLButtonElement>('useSuggestion').addEventListener('click', () => {
        const use = describeSuggestion(suggestion, read().languages)?.use ?? [];
        if (!use.length) return;
        languages.forEach((box) => { box.checked = use.includes(box.value); });
        refresh();
    });
    refresh();
    // Models are stored when they are first used, so this is looked up again for each document.
    const lookForModels = () => {
        if (!hasAiEngine()) return;
        getStoredModelPacks().then((ids) => {
            storedPacks = ids;
            find<HTMLElement>('engineNote').textContent = describeEngine(read(), storedPacks);
        }).catch(() => {});
    };
    lookForModels();

    return {
        getSettings() {
            const settings = read();
            if (!settings.languages.length) return null;
            saveSettings(settings);
            return settings;
        },
        showAnalysis(infos, warning = '') {
            analysis = infos;
            if (infos) lookForModels();
            find<HTMLElement>('warning').textContent = warning;
            // Offered only when there is something they would do.
            const has = (kind: PageInfo['kind']) => Boolean(infos?.some(info => info.kind === kind));
            find('includeMixed').closest('label').hidden = Boolean(infos) && !has('mixed') && !has('text');
            find('redo').closest('label').hidden = !infos?.some(info => info.kind === 'recognized' && info.isOwn);
            refresh();
        },
        showPage(page) {
            const button = find<HTMLButtonElement>('thisPage');
            button.hidden = page === null;
            button.value = page === null ? '' : `${page + 1}`;
            button.textContent = page === null ? '' : `Only the page that is shown (${page + 1})`;
        },
        setRange,
        suggest(look) {
            looking?.abort();
            looking = null;
            suggestion = null;
            refresh();
            if (!look) return;
            const controller = new AbortController();
            looking = controller;
            look(controller.signal, read().languages).then((found) => {
                if (looking !== controller) return;
                looking = null;
                suggestion = found;
                refresh();
            }).catch((e) => {
                // Nothing is suggested then, which nobody misses.
                if (looking === controller) looking = null;
                if (e?.name !== 'AbortError') console.warn('The languages of the pages could not be looked for.', e);
            });
        },
        onChange(listener) {
            listeners.push(listener);
        },
    };
}
