import { tesseractLanguages } from '../config/tesseract-languages.js';
import { choosePack, hasAiEngine, ModelLanguageError } from './engines/paddle-models.js';
import { describeModelLanguages } from './messages.js';
import { selectPages } from './pages.js';
import type { PageChoice } from './pages.js';
import type { RecognizeOptions } from './pipeline.js';
import type { Quality } from './render.js';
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
        <label class="block text-xs font-medium text-gray-400">Pages
            <input type="text" data-ocr="range" class="mt-1 w-full bg-gray-700 border border-gray-600 text-white rounded-lg p-2 text-sm" placeholder="All scanned pages. Or, for example: 1-3, 8">
        </label>
        <div class="space-y-2">
            ${checkbox('autoRotate', 'Turn pages that are sideways or upside down')}
            ${checkbox('deskew', 'Straighten pages that were scanned at an angle')}
            ${checkbox('includeMixed', 'Also read the pictures on pages that already have text')}
            ${checkbox('redo', 'Recognize pages again that were recognized here before', 'Their recognized text is replaced.')}
        </div>
    </div>`;

export interface OcrControls {
    /** Nothing when no language is selected. */
    getSettings(): OcrSettings | null;
    /** Shows what was found in the document, and what the settings would do. Nothing while it is still looked at. */
    showAnalysis(infos: PageInfo[] | null): void;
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

/** What someone should know about the engine before it is started with these settings. */
function describeEngine({ engine, languages }: OcrSettings) {
    if (engine !== 'paddle' || !languages.length) return '';
    try {
        const { name, caution } = choosePack(languages);
        return `Uses the model "${name}". It is downloaded once, 25 to 35 MB.${caution ? ` ${caution}` : ''}`;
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

    const stored = loadSettings();
    languages.forEach((box) => { box.checked = stored.languages.includes(box.value); });
    find<HTMLSelectElement>('engine').value = stored.engine === 'paddle' && !hasAiEngine() ? DEFAULTS.engine : stored.engine;
    find<HTMLSelectElement>('quality').value = stored.quality;
    find('autoRotate').checked = stored.autoRotate;
    find('deskew').checked = stored.deskew;

    const read = (): OcrSettings => ({
        languages: languages.filter(box => box.checked).map(box => box.value),
        engine: find<HTMLSelectElement>('engine').value as EngineId,
        quality: find<HTMLSelectElement>('quality').value as Quality,
        range: find('range').value,
        autoRotate: find('autoRotate').checked,
        deskew: find('deskew').checked,
        includeMixed: find('includeMixed').checked,
        redo: find('redo').checked,
    });

    const refresh = () => {
        const settings = read();
        find<HTMLElement>('selected').textContent = settings.languages.map(code => tesseractLanguages[code]).join(', ') || 'None';
        find<HTMLElement>('engineNote').textContent = describeEngine(settings);
        const summary = find<HTMLElement>('summary');
        if (!analysis) summary.textContent = analysis === null ? 'Looking at the pages...' : '';
        else {
            const count = selectPages(analysis, settings).length;
            summary.textContent = `${describePages(analysis)} ${count ? `${plural(count, 'page')} will be recognized.` : 'With these settings, there is nothing to recognize.'}`;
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
    refresh();

    return {
        getSettings() {
            const settings = read();
            if (!settings.languages.length) return null;
            saveSettings(settings);
            return settings;
        },
        showAnalysis(infos) {
            analysis = infos;
            // Offered only when there is something they would do.
            const has = (kind: PageInfo['kind']) => Boolean(infos?.some(info => info.kind === kind));
            find('includeMixed').closest('label').hidden = Boolean(infos) && !has('mixed') && !has('text');
            find('redo').closest('label').hidden = !infos?.some(info => info.kind === 'recognized' && info.isOwn);
            refresh();
        },
        onChange(listener) {
            listeners.push(listener);
        },
    };
}
