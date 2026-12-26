import { parsePageRanges } from '../utils/helpers.js';
import type { PageInfo } from './types.js';

export interface PageChoice {
    /** Page numbers such as "1-3, 8". Empty for all the pages that need it. */
    range?: string;
    /** Also pages that have text already, for the text in their pictures. */
    includeMixed: boolean;
    /** Also pages that this app recognized before. Their text is replaced. */
    redo: boolean;
}

/** The pages to recognize, counted from 0. */
export function selectPages(infos: PageInfo[], { range, includeMixed, redo }: PageChoice): number[] {
    const isChosen = Boolean(range?.trim());
    const chosen = new Set<number>(isChosen ? parsePageRanges(range, infos.length) as number[] : infos.map((_, index) => index));
    return infos.filter(({ pageIndex, kind, isOwn }) => {
        if (!chosen.has(pageIndex)) return false;
        switch (kind) {
            case 'scanned': return true;
            // Text in a drawing can be recognized too, but only when someone asks for the page.
            case 'blank': return isChosen;
            case 'mixed': return includeMixed;
            case 'text': return includeMixed && isChosen;
            // Text of another program cannot be replaced, and a second copy would be found twice.
            case 'recognized': return redo && isOwn;
        }
    }).map(({ pageIndex }) => pageIndex);
}
