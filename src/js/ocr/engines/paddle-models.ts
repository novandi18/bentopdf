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
    /** What it is known to read badly, for the person who chooses it. */
    caution?: string;
}

/** The entry of the model that finds the lines, in scripts/ocr-assets.json. */
export const DETECTION_ID = 'detection';
export const DETECTION_MODEL = 'PP-OCRv5_mobile_det';
/** The folder of the models in public/ocr-ai/. Changes when the models do. */
export const MODEL_VERSION = 'PP-OCRv5';
/** What is being downloaded, when it is not a language. */
export const MODEL_DOWNLOAD = 'ai-model';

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
    },
    { id: 'eslav', name: 'Russian, Ukrainian and Belarusian', model: 'eslav_PP-OCRv5_mobile_rec', languages: ['eng', 'rus', 'ukr', 'bel'] },
    {
        id: 'cyrillic',
        name: 'Cyrillic alphabet',
        model: 'cyrillic_PP-OCRv5_mobile_rec',
        languages: ['eng', 'rus', 'ukr', 'bel', 'bul', 'kaz', 'kir', 'mkd', 'srp', 'tgk'],
    },
    { id: 'greek', name: 'Greek', model: 'el_PP-OCRv5_mobile_rec', languages: ['eng', 'ell'] },
    {
        id: 'arabic',
        name: 'Arabic alphabet',
        model: 'arabic_PP-OCRv5_mobile_rec',
        languages: ['eng', 'ara', 'fas', 'urd', 'uig', 'pus'],
        // Seen with Arial, Tahoma and Times New Roman: "رقم 48213 في" is read as "رقم في".
        caution: 'This model often leaves out the digits 0 to 9 inside a line of Arabic text. Use the Standard engine when the numbers matter.',
    },
    { id: 'devanagari', name: 'Devanagari', model: 'devanagari_PP-OCRv5_mobile_rec', languages: ['eng', 'hin', 'mar', 'nep', 'san'] },
    { id: 'thai', name: 'Thai', model: 'th_PP-OCRv5_mobile_rec', languages: ['eng', 'tha'] },
    { id: 'tamil', name: 'Tamil', model: 'ta_PP-OCRv5_mobile_rec', languages: ['eng', 'tam'] },
    { id: 'telugu', name: 'Telugu', model: 'te_PP-OCRv5_mobile_rec', languages: ['eng', 'tel'] },
    { id: 'korean', name: 'Korean', model: 'korean_PP-OCRv5_mobile_rec', languages: ['eng', 'kor'] },
    { id: 'chinese', name: 'Chinese and Japanese', model: 'PP-OCRv5_mobile_rec', languages: ['eng', 'chi_sim', 'chi_tra', 'jpn'] },
];

// A build can be limited to some models, for example with OCR_AI_MODELS=latin,chinese,
// or have none with OCR_AI_MODELS=none. See scripts/prepare-engines.mjs.
const included = String(import.meta.env.OCR_AI_MODELS ?? '').split(',').map(id => id.trim()).filter(Boolean);

export const modelPacks: ModelPack[] = included.length ? ALL_PACKS.filter(({ id }) => included.includes(id)) : ALL_PACKS;

/** Whether this build has the AI engine at all. */
export const hasAiEngine = () => modelPacks.length > 0;

export class ModelLanguageError extends Error {
    /**
     * @param reason "unsupported" when no model reads these languages, "mixed" when
     * each has a model, but not the same one.
     */
    constructor(public reason: 'unsupported' | 'mixed', public languages: string[]) {
        super(`The AI engine cannot read ${languages.join(', ')}${reason === 'mixed' ? ' together' : ''}.`);
        this.name = 'ModelLanguageError';
    }
}

/** The model that reads all of these languages. */
export function choosePack(languages: string[]): ModelPack {
    const pack = modelPacks.find(({ languages: read }) => languages.every(code => read.includes(code)));
    if (pack) return pack;
    const unsupported = languages.filter(code => !modelPacks.some(({ languages: read }) => read.includes(code)));
    throw unsupported.length ? new ModelLanguageError('unsupported', unsupported) : new ModelLanguageError('mixed', languages);
}
