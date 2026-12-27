import groups from './editor-fonts.json';

/**
 * The fonts with which the PDF editor shows text whose own font is not in the PDF, and
 * with which changed text is written. They are part of this site: the editor would
 * otherwise download them from a CDN. "latin" is a sans-serif font with Latin, Greek
 * and Cyrillic letters. "serif" and "mono" have the same letters in those styles. scripts/prepare-engines.mjs copies the files of
 * this list into public/pdf-fonts/.
 */

export type FontGroup = keyof typeof groups;

export interface EditorFont {
    group: FontGroup;
    url: string;
    weight: number;
    isItalic: boolean;
}

const FONT_URL = `${import.meta.env.BASE_URL}pdf-fonts/${import.meta.env.EDITOR_FONTS_VERSION}/`;

/** A build can leave groups out, for example with EDITOR_FONTS=latin. "none" leaves all out. */
const wanted = (import.meta.env.EDITOR_FONTS ?? '').split(',').map((id: string) => id.trim()).filter(Boolean);

const hasGroup = (group: string) => (wanted.length ? wanted.includes(group) : true);

export const EDITOR_FONTS: EditorFont[] = (Object.keys(groups) as FontGroup[])
    .filter(hasGroup)
    .flatMap(group => groups[group].files.map(([path, weight, isItalic]) => ({
        group,
        url: `${FONT_URL}${(path as string).split('/').pop()}`,
        weight: weight as number,
        isItalic: isItalic as boolean,
    })));

/**
 * The setting of the editor's engine: for each character set that a PDF can ask for,
 * the fonts that can show it. Nothing when the build has no fonts.
 */
export function fontFallback() {
    const fonts: Record<number, { url: string; weight: number; italic: boolean }[]> = {};
    for (const group of (Object.keys(groups) as FontGroup[]).filter(hasGroup)) {
        const variants = EDITOR_FONTS.filter(font => font.group === group).map(({ url, weight, isItalic }) => ({ url, weight, italic: isItalic }));
        for (const charset of groups[group].charsets) fonts[charset] = variants;
    }
    return Object.keys(fonts).length ? { fonts } : null;
}

/** The font of a group that is nearest to this weight and slant. */
export function pickFont(group: FontGroup, isBold: boolean, isItalic: boolean): EditorFont | null {
    const ofGroup = EDITOR_FONTS.filter(font => font.group === group);
    if (!ofGroup.length) return null;
    const score = (font: EditorFont) => Number(font.weight >= 600 === isBold) * 2 + Number(font.isItalic === isItalic);
    return ofGroup.sort((a, b) => score(b) - score(a))[0] ?? null;
}
