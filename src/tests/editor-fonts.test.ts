import { describe, it, expect, vi, afterEach } from 'vitest';

/** The list of fonts as a build with this setting has it. */
async function load(setting?: string) {
  vi.resetModules();
  vi.stubEnv('EDITOR_FONTS_VERSION', '1.0.0');
  if (setting !== undefined) vi.stubEnv('EDITOR_FONTS', setting);
  return import('@/js/config/editor-fonts');
}

describe('the fonts of the PDF editor', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('should list the fonts of all groups, on this site', async () => {
    const { EDITOR_FONTS } = await load();
    expect(new Set(EDITOR_FONTS.map(font => font.group))).toEqual(new Set(['latin', 'serif', 'mono', 'arabic', 'hebrew', 'jp', 'kr', 'sc', 'tc']));
    expect(EDITOR_FONTS.find(font => font.group === 'latin' && font.weight === 700 && font.isItalic)).toEqual({
      group: 'latin', url: '/pdf-fonts/1.0.0/NotoSans-BoldItalic.ttf', weight: 700, isItalic: true,
    });
    // No font is asked of another site.
    expect(EDITOR_FONTS.every(font => font.url.startsWith('/pdf-fonts/1.0.0/'))).toBe(true);
  });

  it('should tell the editor which fonts show which character set', async () => {
    const { fontFallback } = await load();
    const { fonts } = fontFallback();
    // 128 is the character set of Japanese, and 204 that of Russian.
    expect(fonts[128].map(font => font.url)).toEqual(['/pdf-fonts/1.0.0/NotoSansJP-Regular.otf', '/pdf-fonts/1.0.0/NotoSansJP-Bold.otf']);
    expect(fonts[204]).toContainEqual({ url: '/pdf-fonts/1.0.0/NotoSans-Italic.ttf', weight: 400, italic: true });
    // The serif and the monospaced font are for writing only: no character set asks for them.
    expect(Object.values(fonts).flat().some(font => /Serif|Mono/.test(font.url))).toBe(false);
  });

  it('should pick the font of a group that is nearest in weight and slant', async () => {
    const { pickFont } = await load();
    expect(pickFont('latin', false, false).url).toMatch(/NotoSans-Regular\.ttf$/);
    expect(pickFont('latin', true, false).url).toMatch(/NotoSans-Bold\.ttf$/);
    expect(pickFont('serif', true, true).url).toMatch(/NotoSerif_700Bold_Italic\.ttf$/);
    // Japanese has no slanted font: the upright one of the same weight is the nearest.
    expect(pickFont('jp', true, true).url).toMatch(/NotoSansJP-Bold\.otf$/);
    expect(pickFont('mono', false, true).url).toMatch(/NotoSansMono_400Regular\.ttf$/);
  });

  it('should leave out the groups that a build does not want', async () => {
    const { EDITOR_FONTS, fontFallback, pickFont } = await load(' latin , jp ');
    expect(new Set(EDITOR_FONTS.map(font => font.group))).toEqual(new Set(['latin', 'jp']));
    expect(Object.keys(fontFallback().fonts).sort()).toEqual(['128', '161', '163', '204']);
    expect(pickFont('serif', false, false)).toBeNull();
    expect(pickFont('latin', false, false)).not.toBeNull();
  });

  it('should have no fonts in a build without any', async () => {
    const { EDITOR_FONTS, fontFallback, pickFont } = await load('none');
    expect(EDITOR_FONTS).toEqual([]);
    expect(fontFallback()).toBeNull();
    expect(pickFont('latin', false, false)).toBeNull();
  });
});
