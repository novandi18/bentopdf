import type { PageInfo } from './types.js';

/** What a page is, for someone who wants its text. */
export type PageState = 'scan' | 'recognized' | 'foreign' | 'mixed' | 'text' | 'blank';

/** In the order in which the pages are listed: what can be recognized comes first. */
const STATES: Record<PageState, { is: string; name: string }> = {
    scan: { is: 'is a scan without text', name: 'Scans without text' },
    recognized: { is: 'is a scan whose text was recognized here', name: 'Recognized here' },
    foreign: { is: 'is a scan with text that another program recognized', name: 'Recognized by another program' },
    mixed: { is: 'has text and large pictures', name: 'Text with large pictures' },
    text: { is: 'has text', name: 'Text' },
    blank: { is: 'has no text and no picture', name: 'Empty' },
};

export function stateOf({ kind, isOwn }: PageInfo): PageState {
    if (kind === 'scanned') return 'scan';
    if (kind === 'recognized') return isOwn ? 'recognized' : 'foreign';
    return kind;
}

/** Whether its text can be recognized without a second thought: it has none. */
export const isUnread = (info: PageInfo | undefined) => info?.kind === 'scanned';

/** What a page is, in a sentence. Nothing for a page that is not known. Pages are counted from 0. */
export function describePage(infos: PageInfo[], page: number) {
    const info = infos[page];
    if (!info) return '';
    return `Page ${page + 1}${infos.length > 1 ? ` of ${infos.length}` : ''} ${STATES[stateOf(info)].is}.`;
}

/** Pages that follow one another, counted from 0. */
export interface PageRange {
    from: number;
    to: number;
}

export interface PageGroup {
    state: PageState;
    name: string;
    count: number;
    ranges: PageRange[];
}

/** "4" or "4-7", as the pages are numbered for people. */
export const rangeText = ({ from, to }: PageRange) => from === to ? `${from + 1}` : `${from + 1}-${to + 1}`;

/** The pages by what they are. Kinds of which there is no page are left out. */
export function groupPages(infos: PageInfo[]): PageGroup[] {
    const groups = new Map<PageState, PageGroup>();
    infos.forEach((info, page) => {
        const state = stateOf(info);
        const group = groups.get(state) ?? { state, name: STATES[state].name, count: 0, ranges: [] };
        groups.set(state, group);
        group.count++;
        const last = group.ranges.at(-1);
        if (last?.to === page - 1) last.to = page;
        else group.ranges.push({ from: page, to: page });
    });
    return (Object.keys(STATES) as PageState[]).flatMap(state => groups.get(state) ?? []);
}

/** The pages after text was written on some of them: these are recognized by this app now. */
export function markRecognized(infos: PageInfo[], written: number[]): PageInfo[] {
    const changed = new Set(written);
    return infos.map(info => changed.has(info.pageIndex) ? { ...info, kind: 'recognized', isOwn: true } : info);
}
