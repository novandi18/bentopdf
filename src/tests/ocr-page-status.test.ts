import { describe, it, expect } from 'vitest';
import { describePage, groupPages, isUnread, markRecognized, rangeText, stateOf } from '@/js/ocr/page-status';
import type { PageInfo, PageKind } from '@/js/ocr/types';

const info = (pageIndex: number, kind: PageKind, isOwn = false): PageInfo => ({ pageIndex, kind, textLength: 0, imageCoverage: 1, isOwn });
const pages = (...kinds: (PageKind | 'own')[]) =>
  kinds.map((kind, index) => kind === 'own' ? info(index, 'recognized', true) : info(index, kind));

describe('What a page is, for someone who wants its text', () => {
  it('should tell a scan from a page with text, and who recognized a page', () => {
    expect(pages('scanned', 'own', 'recognized', 'mixed', 'text', 'blank').map(stateOf))
      .toEqual(['scan', 'recognized', 'foreign', 'mixed', 'text', 'blank']);
  });

  it('should describe a page in a sentence', () => {
    const infos = pages('scanned', 'own', 'recognized', 'mixed', 'text', 'blank');
    expect(infos.map((_, page) => describePage(infos, page))).toEqual([
      'Page 1 of 6 is a scan without text.',
      'Page 2 of 6 is a scan whose text was recognized here.',
      'Page 3 of 6 is a scan with text that another program recognized.',
      'Page 4 of 6 has text and large pictures.',
      'Page 5 of 6 has text.',
      'Page 6 of 6 has no text and no picture.',
    ]);
  });

  it('should not count the pages of a file that has one', () => {
    expect(describePage(pages('text'), 0)).toBe('Page 1 has text.');
  });

  it('should say nothing of a page that is not there', () => {
    expect(describePage(pages('text'), 1)).toBe('');
    expect(describePage([], 0)).toBe('');
  });

  it('should offer to recognize only a page that has no text', () => {
    expect(pages('scanned', 'own', 'recognized', 'mixed', 'text', 'blank').map(isUnread))
      .toEqual([true, false, false, false, false, false]);
    expect(isUnread(undefined)).toBe(false);
  });
});

describe('The pages of a document by what they are', () => {
  it('should put pages that follow one another into one range', () => {
    const groups = groupPages(pages('scanned', 'scanned', 'scanned', 'text', 'scanned', 'text', 'text'));
    expect(groups).toEqual([
      { state: 'scan', name: 'Scans without text', count: 4, ranges: [{ from: 0, to: 2 }, { from: 4, to: 4 }] },
      { state: 'text', name: 'Text', count: 3, ranges: [{ from: 3, to: 3 }, { from: 5, to: 6 }] },
    ]);
    expect(groups[0].ranges.map(rangeText)).toEqual(['1-3', '5']);
  });

  it('should list what can be recognized first, and leave out the kinds of which there is no page', () => {
    const groups = groupPages(pages('blank', 'text', 'mixed', 'recognized', 'own', 'scanned'));
    expect(groups.map(group => group.name)).toEqual([
      'Scans without text', 'Recognized here', 'Recognized by another program', 'Text with large pictures', 'Text', 'Empty',
    ]);
    expect(groupPages(pages('text')).map(group => group.state)).toEqual(['text']);
    expect(groupPages([])).toEqual([]);
  });
});

describe('The pages after text was written on some of them', () => {
  it('should know these as recognized by this app, and leave the others', () => {
    const before = pages('scanned', 'text', 'scanned', 'mixed');
    const after = markRecognized(before, [0, 3]);
    expect(after.map(stateOf)).toEqual(['recognized', 'text', 'scan', 'recognized']);
    expect(after[1]).toBe(before[1]);
    // The list that was given is not changed.
    expect(before.map(stateOf)).toEqual(['scan', 'text', 'scan', 'mixed']);
  });

  it('should change nothing when nothing was written', () => {
    const before = pages('scanned');
    expect(markRecognized(before, [])).toEqual(before);
  });
});
