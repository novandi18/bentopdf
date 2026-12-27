import { models } from '../../../../scripts/ocr-assets.json';

/**
 * The "AI" engine is PP-OCRv5 of the PaddleOCR project (Apache License 2.0). It finds the
 * lines of text with one model, and reads them with another. There is one model to read
 * each writing system, and each also reads English.
 *
 * The models are the ones that PaddleOCR publishes. scripts/prepare-engines.mjs puts
 * them into the build, so that they are downloaded from this site only.
 */

/** A model that reads text, and the languages of this app that it is good for. */
export interface ModelPack {
    /** Also the name of its entry in scripts/ocr-assets.json. */
    id: string;
    name: string;
    /** The name that PaddleOCR gave the model. Its file says the same. */
    model: string;
    /** Codes as in src/js/config/tesseract-languages.ts. */
    languages: string[];
    /** The writing systems that it is for, by their names in Unicode. Each model also reads the Latin letters of English. */
    scripts: string[];
    /** Its letters that look like Latin ones: see scripts.ts. */
    alike?: string;
    /** What it is known to read badly, for the person who chooses it. */
    caution?: string;
    /**
     * The model leaves out the numbers in a line of text, and reads them when they
     * stand alone. The engine then reads them again by themselves: see ctc.ts.
     */
    skipsNumbers?: boolean;
}

/** The entry of the model that finds the lines, in scripts/ocr-assets.json. */
export const DETECTION_ID = 'detection';
export const DETECTION_MODEL = 'PP-OCRv5_mobile_det';
/** The folder of the models in public/ocr-ai/. Changes when the models do. */
export const MODEL_VERSION = 'PP-OCRv5';
/** What is being downloaded, when it is not a language. */
export const MODEL_DOWNLOAD = 'ai-model';

const CYRILLIC_ALIKE = 'аеорсухіјѕАВЕКМНОРСТХІЈЅ';
const GREEK_ALIKE = 'οινκρυχΑΒΕΖΗΙΚΜΝΟΡΤΥΧ';

// The first that reads all the chosen languages is used, so the smaller models come first.
const ALL_PACKS: ModelPack[] = [
    {
        id: 'latin',
        name: 'Latin alphabet',
        model: 'latin_PP-OCRv5_mobile_rec',
        languages: [
            'eng', 'afr', 'aze', 'bos', 'cat', 'ces', 'cym', 'dan', 'deu', 'est', 'eus', 'fil', 'fin', 'fra', 'gle', 'glg',
            'hrv', 'hun', 'ind', 'isl', 'ita', 'kmr', 'lat', 'lav', 'lit', 'mlt', 'msa', 'nld', 'nor', 'pol', 'por', 'ron',
            'slk', 'slv', 'spa', 'sqi', 'srp_latn', 'swa', 'swe', 'tur', 'uzb', 'vie',
        ],
        scripts: ['Latin'],
    },
    {
        id: 'eslav',
        name: 'Russian, Ukrainian and Belarusian',
        model: 'eslav_PP-OCRv5_mobile_rec',
        languages: ['eng', 'rus', 'ukr', 'bel'],
        scripts: ['Cyrillic'],
        alike: CYRILLIC_ALIKE,
    },
    {
        id: 'cyrillic',
        name: 'Cyrillic alphabet',
        model: 'cyrillic_PP-OCRv5_mobile_rec',
        languages: ['eng', 'rus', 'ukr', 'bel', 'bul', 'kaz', 'kir', 'mkd', 'srp', 'tgk'],
        scripts: ['Cyrillic'],
        alike: CYRILLIC_ALIKE,
    },
    { id: 'greek', name: 'Greek', model: 'el_PP-OCRv5_mobile_rec', languages: ['eng', 'ell'], scripts: ['Greek'], alike: GREEK_ALIKE },
    {
        id: 'arabic',
        name: 'Arabic alphabet',
        model: 'arabic_PP-OCRv5_mobile_rec',
        languages: ['eng', 'ara', 'fas', 'urd', 'uig', 'pus'],
        scripts: ['Arabic'],
        // Seen with Arial, Tahoma and Times New Roman: "رقم 48213 في" is read as "رقم في". With the
        // second reading, the numbers of a clean page were all read, and 67 to 90 of 100 on a
        // page that is faint, grainy, out of focus or photographed (bench/, script "arabic").
        caution: 'This model reads the numbers inside a line of Arabic text in a second step, which can miss some on a faint, grainy or photographed page. Use the Standard engine when every number matters.',
        skipsNumbers: true,
    },
    {
        id: 'devanagari',
        name: 'Devanagari',
        model: 'devanagari_PP-OCRv5_mobile_rec',
        languages: ['eng', 'hin', 'mar', 'nep', 'san'],
        scripts: ['Devanagari'],
    },
    { id: 'thai', name: 'Thai', model: 'th_PP-OCRv5_mobile_rec', languages: ['eng', 'tha'], scripts: ['Thai'] },
    { id: 'tamil', name: 'Tamil', model: 'ta_PP-OCRv5_mobile_rec', languages: ['eng', 'tam'], scripts: ['Tamil'] },
    { id: 'telugu', name: 'Telugu', model: 'te_PP-OCRv5_mobile_rec', languages: ['eng', 'tel'], scripts: ['Telugu'] },
    { id: 'korean', name: 'Korean', model: 'korean_PP-OCRv5_mobile_rec', languages: ['eng', 'kor'], scripts: ['Hangul', 'Han'] },
    {
        id: 'chinese',
        name: 'Chinese and Japanese',
        model: 'PP-OCRv5_mobile_rec',
        languages: ['eng', 'chi_sim', 'chi_tra', 'jpn'],
        scripts: ['Han', 'Hiragana', 'Katakana'],
    },
];
/** The model for the alphabet of which every other model reads the letters of English too. */
const LATIN_ID = 'latin';

// A build can be limited to some models, for example with OCR_AI_MODELS=latin,chinese,
// or have none with OCR_AI_MODELS=none. See scripts/prepare-engines.mjs.
const included = String(import.meta.env.OCR_AI_MODELS ?? '').split(',').map(id => id.trim()).filter(Boolean);

export const modelPacks: ModelPack[] = included.length ? ALL_PACKS.filter(({ id }) => included.includes(id)) : ALL_PACKS;

/** Whether this build has the AI engine at all. */
export const hasAiEngine = () => modelPacks.length > 0;

/** Bytes of what every model needs: the model that finds the lines, and about what the program that runs the models takes. */
const SHARED_SIZE = models.files[DETECTION_ID].size + 7_000_000;

/**
 * Bytes that are downloaded before these models can be used.
 * @param stored The ids of the models that are on the device.
 */
export function downloadSize(packs: ModelPack[], stored: string[]) {
    const sizes: Record<string, { size: number }> = models.files;
    const missing = packs.filter(({ id }) => !stored.includes(id));
    // What all models share is on the device when one of them is.
    return missing.reduce((sum, { id }) => sum + (sizes[id]?.size ?? 0), missing.length && !stored.length ? SHARED_SIZE : 0);
}

export class ModelLanguageError extends Error {
    /**
     * @param reason "unsupported" when no model reads these languages, "mixed" when
     * each has a model, but they are in more writing systems than a document is read in.
     */
    constructor(public reason: 'unsupported' | 'mixed', public languages: string[]) {
        super(`The AI engine cannot read ${languages.join(', ')}${reason === 'mixed' ? ' together' : ''}.`);
        this.name = 'ModelLanguageError';
    }
}

/**
 * The models that read these languages: one where one reads them all, otherwise two,
 * each for the lines in its writing system (see scripts.ts). Not more: each model
 * takes memory, and time for the lines that it reads again.
 *
 * The first one reads every line, so the model for the Latin alphabet comes last: the
 * others read its letters too, and so can tell that a line is not theirs.
 */
export function choosePacks(languages: string[]): ModelPack[] {
    const reads = (pack: ModelPack, code: string) => pack.languages.includes(code);
    const unsupported = languages.filter(code => !modelPacks.some(pack => reads(pack, code)));
    if (unsupported.length) throw new ModelLanguageError('unsupported', unsupported);
    const one = modelPacks.find(pack => languages.every(code => reads(pack, code)));
    if (one) return [one];
    for (const [index, first] of modelPacks.entries()) {
        const second = modelPacks.slice(index + 1).find(pack => languages.every(code => reads(first, code) || reads(pack, code)));
        if (second) return first.id === LATIN_ID ? [second, first] : [first, second];
    }
    throw new ModelLanguageError('mixed', languages);
}
