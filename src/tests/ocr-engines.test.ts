import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import Tesseract from 'tesseract.js';
import { version } from 'tesseract.js/package.json';
import { createPaddleEngine, toLine, toLines as toPaddleLines, toReadingOrder } from '@/js/ocr/engines/paddle';
import {
  choosePacks, DETECTION_ID, DETECTION_MODEL, downloadSize, hasAiEngine, MODEL_VERSION, ModelLanguageError, modelPacks,
} from '@/js/ocr/engines/paddle-models';
import type { RecognizedLine, WorkerRequest } from '@/js/ocr/engines/paddle-worker';
import { alphabetOf } from '@/js/ocr/engines/scripts';
import { createTesseractEngine, measureLine, toLines, toOrientationGuess, toWords, workerCount } from '@/js/ocr/engines/tesseract';
import { joinWords } from '@/js/ocr/text';
import { ensureLanguages } from '@/js/utils/ocr-languages';
import { getStoredModelPacks, loadModelPacks } from '@/js/utils/ocr-models';

// -------------------- MOCKS --------------------
vi.mock('tesseract.js', () => ({ default: { createWorker: vi.fn(), createScheduler: vi.fn() } }));
vi.mock('@/js/utils/ocr-languages', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/js/utils/ocr-languages')>()),
  ensureLanguages: vi.fn(),
}));
vi.mock('@/js/utils/ocr-models', () => ({
  getStoredModelPacks: vi.fn(),
  loadModelPacks: vi.fn(),
  ENGINE_URL: '/assets/paddle-worker-abc.js',
  RUNTIME_URL: '/ort/1.2.3/',
}));

// -------------------- HELPERS --------------------
const box = (x0: number, y0: number, x1: number, y1: number) => ({ x0, y0, x1, y1 });

/** Words as Tesseract gives them: next to each other, each 10 pixels wide for every character. */
function tesseractLine(text: string, pieces: string[], top = 100) {
  let left = 50;
  const words = pieces.map((piece, index) => {
    const word = { text: piece, confidence: 90 - index, bbox: box(left, top, left + 10 * piece.length, top + 30) };
    left += 10 * piece.length + 4;
    return word;
  });
  return {
    text, words, bbox: box(50, top, left, top + 30), baseline: box(50, top + 24, left, top + 24),
  } as unknown as Tesseract.Line;
}

const blocks = (...paragraphs: Tesseract.Line[][]) => [{ paragraphs: paragraphs.map((lines) => ({ lines })) }] as unknown as Tesseract.Block[];

const useDevice = (cores: number, memory?: number) => {
  vi.spyOn(navigator, 'hardwareConcurrency', 'get').mockReturnValue(cores);
  Object.defineProperty(navigator, 'deviceMemory', { value: memory, configurable: true });
};

/** A line as PP-OCR gives it: the corners of its box from the top left, clockwise. */
const found = (text: string, [x0, y0, x1, y1] = [100, 100, 500, 140], score = 0.87): RecognizedLine =>
  ({ text, score, poly: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]] });

// -------------------- TESTS --------------------
describe('Tesseract engine', () => {
  const scheduler = { addWorker: vi.fn(), addJob: vi.fn(), terminate: vi.fn() };
  /** What the page that is looked at seems to be. */
  let orientation: object;
  const newWorker = () => ({ setParameters: vi.fn(), detect: vi.fn(async () => ({ data: orientation })), terminate: vi.fn() });
  let workers: ReturnType<typeof newWorker>[];
  const options = { languages: ['eng', 'ind'], pageCount: 10, resolution: 300 };

  beforeEach(() => {
    vi.clearAllMocks();
    useDevice(8, 8);
    workers = [];
    orientation = { orientation_degrees: 270, orientation_confidence: 12, script: 'Cyrillic', script_confidence: 3.5 };
    vi.mocked(ensureLanguages).mockResolvedValue(undefined);
    vi.mocked(Tesseract.createScheduler).mockReturnValue(scheduler as any);
    vi.mocked(Tesseract.createWorker).mockImplementation(async () => {
      workers.push(newWorker());
      return workers.at(-1) as any;
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it('should use fewer workers on a device with few cores or little memory, and never more than pages', () => {
    useDevice(16, 32);
    expect(workerCount(100)).toBe(4);
    expect(workerCount(2)).toBe(2);
    useDevice(4, 8);
    expect(workerCount(100)).toBe(3);
    useDevice(8, 4);
    expect(workerCount(100)).toBe(2);
    useDevice(1, 1);
    expect(workerCount(100)).toBe(1);
    // Safari does not tell how much memory there is.
    useDevice(8, undefined);
    expect(workerCount(100)).toBe(2);
  });

  it('should start its workers with the files of this site only', async () => {
    const onDownload = vi.fn();
    vi.mocked(ensureLanguages).mockImplementation(async (_, tell) => tell('ind'));
    const engine = await createTesseractEngine({ ...options, onDownload });

    expect(ensureLanguages).toHaveBeenCalledWith(['eng', 'ind'], expect.any(Function));
    expect(onDownload).toHaveBeenCalledWith('ind');
    expect(engine).toMatchObject({ id: 'tesseract', concurrency: 4 });
    expect(Tesseract.createWorker).toHaveBeenCalledTimes(4);
    expect(Tesseract.createWorker).toHaveBeenCalledWith('eng+ind', 1, expect.objectContaining({
      workerPath: `/tesseract/${version}/worker.min.js`,
      corePath: `/tesseract/${version}`,
      langPath: '/tessdata/4.0.0_best_int',
      workerBlobURL: false,
      cacheMethod: 'readOnly',
    }));
    expect(scheduler.addWorker).toHaveBeenCalledTimes(4);
    for (const worker of workers) {
      // Tesseract finds the columns of the page itself.
      expect(worker.setParameters).toHaveBeenCalledWith({ user_defined_dpi: '300', preserve_interword_spaces: '1', tessedit_pageseg_mode: '3' });
    }
  });

  it('should take the page for one block of text when it is told to', async () => {
    const workers: ReturnType<typeof newWorker>[] = [];
    vi.mocked(Tesseract.createWorker).mockImplementation(async () => {
      workers.push(newWorker());
      return workers.at(-1) as any;
    });
    await createTesseractEngine({ ...options, pageCount: 1, tuning: { pageMode: 6 } });
    expect(workers[0].setParameters).toHaveBeenCalledWith(expect.objectContaining({ tessedit_pageseg_mode: '6' }));
  });

  it('should give the lines that Tesseract finds on a picture', async () => {
    const engine = await createTesseractEngine(options);
    const image = {} as HTMLCanvasElement;
    scheduler.addJob.mockResolvedValue({ data: { blocks: blocks([tesseractLine('Hello world', ['Hello', 'world'])]) } });

    const { lines } = await engine.recognize(image);
    expect(scheduler.addJob).toHaveBeenCalledWith('recognize', image, {}, { blocks: true });
    expect(lines).toHaveLength(1);
    expect(lines[0].words.map((word) => word.text)).toEqual(['Hello', 'world']);
  });

  it('should stop everything when a worker cannot start', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // Tesseract reports a language that it cannot load to the error handler only.
    vi.mocked(Tesseract.createWorker).mockImplementationOnce((_, __, { errorHandler }: any) => {
      errorHandler(new Error('no language'));
      return new Promise(() => {});
    });
    await expect(createTesseractEngine(options)).rejects.toThrow('no language');
    expect(scheduler.terminate).toHaveBeenCalledTimes(1);
  });

  it('should tell which way up a page is with the engine that can, started when it is first needed', async () => {
    const engine = await createTesseractEngine({ ...options, pageCount: 1 });
    expect(Tesseract.createWorker).toHaveBeenCalledTimes(1);

    const image = {} as HTMLCanvasElement;
    expect(await engine.detectOrientation(image)).toEqual({ degrees: 270, script: 'Cyrillic', scriptConfidence: 3.5 });
    expect(workers[1].detect).toHaveBeenCalledWith(image);
    expect(ensureLanguages).toHaveBeenCalledWith(['osd'], expect.any(Function));
    expect(vi.mocked(Tesseract.createWorker).mock.calls[1]).toEqual(['osd', 0, expect.objectContaining({ legacyCore: true, legacyLang: true, langPath: '/tessdata/4.0.0_best_int' })]);
    // The same worker serves the next page.
    await engine.detectOrientation(image);
    expect(Tesseract.createWorker).toHaveBeenCalledTimes(2);
  });

  it('should leave pages as they are when the orientation cannot be detected', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const engine = await createTesseractEngine({ ...options, pageCount: 1 });
    vi.mocked(ensureLanguages).mockRejectedValue(new Error('offline'));
    expect(await engine.detectOrientation({} as HTMLCanvasElement)).toBeNull();
  });

  it('should only trust an orientation that Tesseract is sure of', () => {
    const guess = (orientation_degrees: number | null, orientation_confidence: number) =>
      toOrientationGuess({ orientation_degrees, orientation_confidence, script: 'Latin' } as Tesseract.DetectData);
    expect(guess(180, 9.5)).toEqual({ degrees: 180, script: 'Latin', scriptConfidence: 0 });
    expect(guess(180, 1.2)).toBeNull();
    expect(guess(null, 20)).toBeNull();
    expect(guess(0, 20)).toEqual({ degrees: 0, script: 'Latin', scriptConfidence: 0 });
  });

  it('should stop its workers once', async () => {
    const engine = await createTesseractEngine({ ...options, pageCount: 1 });
    await engine.detectOrientation({} as HTMLCanvasElement);

    await engine.dispose();
    await engine.dispose();
    expect(scheduler.terminate).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(workers[1].terminate).toHaveBeenCalledTimes(1));
  });
});

describe('Words that Tesseract finds', () => {
  const texts = (line: Tesseract.Line) => toWords(line).map((word) => word.text);

  it('should keep words that have a space between them apart', () => {
    expect(texts(tesseractLine('The quick  fox', ['The', 'quick', ' ', 'fox']))).toEqual(['The', 'quick', 'fox']);
  });

  it('should join the characters of Thai, which Tesseract gives one by one', () => {
    const line = tesseractLine('หน้าที่ 48213 ชําระ', ['ห', 'น', '้', 'า', 'ท', 'ี', '่', '48213', 'ช', 'ํา', 'ร', 'ะ']);
    const words = toWords(line);
    // The vowel "am" is written as people type it.
    expect(words.map((word) => word.text)).toEqual(['หน้าที่', '48213', 'ชำระ']);
    // A word reaches from its first piece to its last, and is as sure as its least sure piece.
    expect(words[0].box).toEqual({ x0: 50, y0: 100, x1: line.words[6].bbox.x1, y1: 130 });
    expect(words[0].confidence).toBe(84);
    expect(words[1].box).toEqual(line.words[7].bbox);
  });

  it('should keep Chinese characters apart, each at its place', () => {
    expect(texts(tesseractLine('发票 48213 已于', ['发', '票', '48213', '已', '于']))).toEqual(['发', '票', '48213', '已', '于']);
  });

  it('should join digits to the Japanese text that they are written in', () => {
    const words = texts(tesseractLine('番号 48213 は3月14日に', ['番', '号', '48213', 'は', '3', '月', '14', '日', 'に']));
    expect(words).toEqual(['番', '号', '48213', 'は3月14日', 'に']);
    // Which makes the text of the line as it is on the page.
    expect(joinWords(words)).toBe('番号 48213 は3月14日に');
  });

  it('should not go by the text of a line that is read from right to left', () => {
    // Tesseract leaves out the space before the last word of such a line.
    expect(texts(tesseractLine('رقم 48213 فيمارس', ['رقم', '48213', 'في', 'مارس']))).toEqual(['رقم', '48213', 'في', 'مارس']);
  });

  it('should take words as they are when the text of the line does not have them', () => {
    expect(texts(tesseractLine('', ['Two', 'words']))).toEqual(['Two', 'words']);
    expect(texts(tesseractLine(undefined, ['Two', 'words']))).toEqual(['Two', 'words']);
    expect(texts(tesseractLine('Twowords here', ['Other', 'words', 'here']))).toEqual(['Other', 'words', 'here']);
  });

  it('should give lines with their paragraph, and leave out empty ones', () => {
    const lines = toLines(blocks(
      [tesseractLine('First line', ['First', 'line']), tesseractLine('goes on', ['goes', 'on'], 140)],
      [tesseractLine(' ', [' '], 200)],
      [tesseractLine('Second', ['Second'], 260)],
    ));
    expect(lines.map(({ paragraph, words }) => [paragraph, words.length])).toEqual([[0, 2], [0, 2], [2, 1]]);
    expect(lines[0]).toMatchObject({ box: { y0: 100, y1: 130 }, baseline: { y0: 124, y1: 124 }, ascent: 24, descent: 6 });
    expect(toLines(null)).toEqual([]);
  });

  it('should guess where the letters stand when Tesseract does not tell', () => {
    const measured = measureLine({ baseline: { x0: 0, y0: 0, x1: 0, y1: 0 }, bbox: box(10, 100, 410, 150) });
    expect(measured.baseline).toEqual({ x0: 10, y0: 140, x1: 410, y1: 140 });
    expect(measured.ascent).toBe(40);
    expect(measured.descent).toBe(10);
  });

  it('should measure the height of the letters of a tilted line, not of the box around it', () => {
    // Letters 40 pixels tall on a line that drops 20 pixels over its length.
    const measured = measureLine({ baseline: { x0: 0, y0: 140, x1: 400, y1: 160 }, bbox: box(0, 100, 400, 170) });
    expect(measured.ascent).toBeGreaterThan(35);
    expect(measured.ascent).toBeLessThan(45);
    expect(measured.descent).toBeLessThan(12);
  });
});

describe('Models of the AI engine', () => {
  it('should choose the smallest model that reads all the languages', () => {
    const ids = (languages: string[]) => choosePacks(languages).map(({ id }) => id);
    expect(hasAiEngine()).toBe(true);
    expect(ids(['eng'])).toEqual(['latin']);
    expect(ids(['ind', 'eng', 'deu'])).toEqual(['latin']);
    expect(ids(['rus', 'eng'])).toEqual(['eslav']);
    expect(ids(['rus', 'bul'])).toEqual(['cyrillic']);
    expect(choosePacks(['jpn'])[0].model).toBe('PP-OCRv5_mobile_rec');
    expect(ids(['chi_sim', 'eng'])).toEqual(['chinese']);
    expect(choosePacks(['ara'])[0].caution).toContain('numbers');
    expect(choosePacks(['ara'])[0].skipsNumbers).toBe(true);
    expect(choosePacks(['eng'])[0].skipsNumbers).toBeUndefined();
  });

  it('should choose two models for languages in two writing systems, the one for the Latin alphabet last', () => {
    const ids = (languages: string[]) => choosePacks(languages).map(({ id }) => id);
    // Every model reads English, so the other one can tell which lines are not its own.
    expect(ids(['deu', 'rus'])).toEqual(['eslav', 'latin']);
    expect(ids(['fra', 'eng', 'ara'])).toEqual(['arabic', 'latin']);
    expect(ids(['bul', 'ind'])).toEqual(['cyrillic', 'latin']);
    expect(ids(['rus', 'kor'])).toEqual(['eslav', 'korean']);
    expect(ids(['chi_sim', 'ara'])).toEqual(['arabic', 'chinese']);
  });

  it('should know the letters that each model is for', () => {
    for (const { id, scripts, alike = '' } of modelPacks) {
      expect(scripts.length, id).toBeGreaterThan(0);
      // A name that Unicode does not have would stop the engine when it starts.
      const alphabet = alphabetOf(scripts, alike);
      // The letters that look like Latin ones are letters of the model, and not Latin.
      for (const letter of alike) expect(alphabet.own.test(letter), `${id} ${letter}`).toBe(true);
    }
    expect(modelPacks.filter(({ scripts }) => scripts.includes('Latin')).map(({ id }) => id)).toEqual(['latin']);
  });

  it('should say which languages it cannot read, or cannot read together', () => {
    const fail = (languages: string[]) => {
      try {
        choosePacks(languages);
      } catch (e) {
        return e as ModelLanguageError;
      }
      return null;
    };
    expect(fail(['heb', 'eng', 'yid'])).toMatchObject({ name: 'ModelLanguageError', reason: 'unsupported', languages: ['heb', 'yid'] });
    expect(fail(['rus', 'kor', 'ara'])).toMatchObject({ reason: 'mixed', languages: ['rus', 'kor', 'ara'] });
    expect(fail(['rus', 'kor', 'ara'])).toBeInstanceOf(ModelLanguageError);
    // What no model reads is told first: taking languages away would not help.
    expect(fail(['rus', 'kor', 'ara', 'heb'])).toMatchObject({ reason: 'unsupported', languages: ['heb'] });
  });

  it('should tell how much is downloaded before models can be used', () => {
    const { files } = JSON.parse(readFileSync('scripts/ocr-assets.json', 'utf8')).models;
    const [arabic, latin] = choosePacks(['ara', 'fra']);
    // With the first model comes what all models share: the model that finds the lines, and the program that runs them.
    const shared = downloadSize([latin], []) - files.latin.size;
    expect(shared).toBeGreaterThan(files[DETECTION_ID].size);
    expect(downloadSize([arabic, latin], [])).toBe(shared + files.arabic.size + files.latin.size);
    expect(downloadSize([arabic, latin], ['latin'])).toBe(files.arabic.size);
    expect(downloadSize([arabic, latin], ['korean'])).toBe(files.arabic.size + files.latin.size);
    expect(downloadSize([arabic, latin], ['latin', 'arabic'])).toBe(0);
  });

  it('should only name models and languages that the build has', () => {
    const { models, tessdata } = JSON.parse(readFileSync('scripts/ocr-assets.json', 'utf8'));
    expect(models.version).toBe(MODEL_VERSION);
    expect(models.files[DETECTION_ID].name).toBe(DETECTION_MODEL);
    expect(Object.keys(models.files).sort()).toEqual([DETECTION_ID, ...modelPacks.map(({ id }) => id)].sort());
    for (const pack of modelPacks) {
      expect(models.files[pack.id].name, pack.id).toBe(pack.model);
      expect(pack.languages.filter((code) => !(code in tessdata.files)), pack.id).toEqual([]);
      // Every model also reads English, so that it can be chosen with any language.
      expect(pack.languages).toContain('eng');
    }
  });
});

describe('Lines that the AI engine finds', () => {
  it('should leave text that is read from left to right as it is', () => {
    expect(toReadingOrder('Invoice 48213, paid 14 March')).toBe('Invoice 48213, paid 14 March');
    expect(toReadingOrder('发票号码 48213')).toBe('发票号码 48213');
  });

  it('should give Arabic in the order in which it is read', () => {
    // The engine gives the characters from the left end of the line to the right end.
    expect(toReadingOrder('سرام 14 يف 48213 مقر ةروتافلا عفد مت')).toBe('تم دفع الفاتورة رقم 48213 في 14 مارس');
    expect(toReadingOrder('.حفصتملا يف لمعت')).toBe('تعمل في المتصفح.');
  });

  it('should keep the digits of each number in order, but not several numbers', () => {
    expect(toReadingOrder('789 3456 0812 فتاهلا')).toBe('الهاتف 0812 3456 789');
    expect(toReadingOrder('1,250.00 غلبملا')).toBe('المبلغ 1,250.00');
    expect(toReadingOrder('14/03/2026 خيراتلا')).toBe('التاريخ 14/03/2026');
    expect(toReadingOrder('سرام ١٤ يف ٤٨٢١٣ مقر')).toBe('رقم ٤٨٢١٣ في ١٤ مارس');
  });

  it('should keep Latin words inside Arabic text in order', () => {
    expect(toReadingOrder('PDF Studio 2 جمانرب')).toBe('برنامج PDF Studio 2');
  });

  it('should place the words along the line by their length', () => {
    const line = toLine(found('Hello big world'), 4);
    expect(line.words.map((word) => word.text)).toEqual(['Hello', 'big', 'world']);
    expect(line.words.map((word) => word.confidence)).toEqual([87, 87, 87]);
    expect(line).toMatchObject({ box: box(100, 100, 500, 140), paragraph: 4 });
    // The letters stand a little above the bottom of the box.
    expect(line.baseline.y0).toBeCloseTo(131.2);
    expect(line.baseline.y1).toBeCloseTo(131.2);
    expect(line.ascent + line.descent).toBeLessThan(40);

    const [hello, big, world] = line.words.map((word) => word.box);
    expect(hello.x0).toBeCloseTo(104);
    expect(world.x1).toBeCloseTo(496);
    expect(hello.x1).toBeLessThan(big.x0);
    expect(big.x1).toBeLessThan(world.x0);
    // Words of the same length are equally wide, and a shorter one is narrower.
    expect(hello.x1 - hello.x0).toBeCloseTo(world.x1 - world.x0);
    expect(big.x1 - big.x0).toBeCloseTo(((hello.x1 - hello.x0) * 3) / 5);
    expect(hello).toMatchObject({ y0: 100, y1: 140 });
  });

  it('should count Chinese characters as twice as wide as letters', () => {
    const [wide, narrow] = toLine(found('发票 ab'), 0).words.map((word) => word.box);
    expect(wide.x1 - wide.x0).toBeCloseTo(2 * (narrow.x1 - narrow.x0));
  });

  it('should place the first word of a line that is read from right to left at the right', () => {
    const line = toLine(found('48213 مقر ةروتافلا'), 0);
    expect(line.words.map((word) => word.text)).toEqual(['الفاتورة', 'رقم', '48213']);
    const [first, second, third] = line.words.map((word) => word.box);
    expect(first.x1).toBeCloseTo(496);
    expect(second.x1).toBeLessThan(first.x0);
    expect(third.x0).toBeCloseTo(104);
    // The baseline still goes from the left end of the line to the right end.
    expect(line.baseline.x0).toBeLessThan(line.baseline.x1);
  });

  it('should put the words where the engine found them', () => {
    const words = [
      { text: 'Hello', from: 0.05, to: 0.3, confidence: 97 },
      { text: 'big', from: 0.35, to: 0.45, confidence: 62 },
      { text: 'world', from: 0.7, to: 0.95, confidence: 91 },
    ];
    const line = toLine({ ...found('Hello big world'), words }, 0);
    expect(line.words.map((word) => [word.text, word.confidence])).toEqual([['Hello', 97], ['big', 62], ['world', 91]]);
    const [hello, big, world] = line.words.map((word) => word.box);
    expect([hello.x0, hello.x1]).toEqual([120, 220]);
    expect(big.x0).toBeCloseTo(240);
    expect(big.x1).toBeCloseTo(280);
    expect(world.x0).toBeCloseTo(380);
    expect(world.x1).toBeCloseTo(480);
    expect(hello).toMatchObject({ y0: 100, y1: 140 });
  });

  it('should put the words of a line that is read from right to left where the engine found them', () => {
    // From the left end of the line: a number, then two Arabic words, each with its letters in reverse.
    const words = [
      { text: '48213', from: 0.02, to: 0.3, confidence: 55 },
      { text: 'مقر', from: 0.4, to: 0.5, confidence: 80 },
      { text: 'ةروتافلا', from: 0.6, to: 0.98, confidence: 95 },
    ];
    const line = toLine({ ...found('48213 مقر ةروتافلا'), words }, 0);
    expect(line.words.map((word) => [word.text, word.confidence])).toEqual([['الفاتورة', 95], ['رقم', 80], ['48213', 55]]);
    const [first, second, third] = line.words.map((word) => word.box);
    expect([first.x0, first.x1]).toEqual([340, 492]);
    expect([second.x0, second.x1]).toEqual([260, 300]);
    expect([third.x0, third.x1]).toEqual([108, 220]);
  });

  it('should keep Latin words inside Arabic text at their places', () => {
    // 'PDF Studio 2 جمانرب' is read as 'برنامج PDF Studio 2': the Latin words keep their order.
    const words = [
      { text: 'PDF', from: 0, to: 0.2, confidence: 90 },
      { text: 'Studio', from: 0.25, to: 0.55, confidence: 91 },
      { text: '2', from: 0.6, to: 0.65, confidence: 92 },
      { text: 'جمانرب', from: 0.7, to: 1, confidence: 93 },
    ];
    const line = toLine({ ...found('PDF Studio 2 جمانرب'), words }, 0);
    expect(line.words.map((word) => [word.text, word.confidence])).toEqual([['برنامج', 93], ['PDF', 90], ['Studio', 91], ['2', 92]]);
    expect(line.words[1].box.x0).toBe(100);
    expect(line.words[0].box.x1).toBe(500);
  });

  it('should spread the words over the line when their places do not fit the text', () => {
    const spread = toLine(found('Hello big world'), 0).words;
    const other = [{ text: 'Hello', from: 0, to: 0.5, confidence: 10 }, { text: 'bigworld', from: 0.5, to: 1, confidence: 10 }];
    expect(toLine({ ...found('Hello big world'), words: other }, 0).words).toEqual(spread);
    // A word without a width cannot be shown.
    const empty = [
      { text: 'Hello', from: 0, to: 0.3, confidence: 10 },
      { text: 'big', from: 0.4, to: 0.4, confidence: 10 },
      { text: 'world', from: 0.5, to: 1, confidence: 10 },
    ];
    expect(toLine({ ...found('Hello big world'), words: empty }, 0).words).toEqual(spread);
    expect(toLine({ ...found('Hello big world'), words: [] }, 0).words).toEqual(spread);
  });

  it('should put the words of text that is written downwards from the top', () => {
    const words = [{ text: '縦書き', from: 0, to: 0.5, confidence: 90 }, { text: 'の文', from: 0.6, to: 1, confidence: 80 }];
    const line = toLine({ ...found('縦書き の文', [300, 100, 340, 500]), words }, 0);
    expect(line.words[0].box).toEqual({ x0: 300, y0: 100, x1: 340, y1: 300 });
    expect(line.words[1].box).toEqual({ x0: 300, y0: 340, x1: 340, y1: 500 });
    // One tall character was read lying on its side: its place is not one along the line.
    const single = toLine({ ...found('I', [300, 100, 320, 160]), words: [{ text: 'I', from: 0.4, to: 0.6, confidence: 90 }] }, 0);
    expect(single.words).toEqual(toLine(found('I', [300, 100, 320, 160]), 0).words);
  });

  it('should take a tall box with several characters for text that is written downwards', () => {
    const line = toLine(found('縦書きの文', [300, 100, 340, 500]), 0);
    expect(line.baseline.y0).toBeCloseTo(100);
    expect(line.baseline.y1).toBeCloseTo(500);
    // The letters rise to the right of the line they stand on.
    expect(line.baseline.x0).toBeCloseTo(300 + 0.22 * 40);
    expect(line.words[0].box).toMatchObject({ x0: 300, x1: 340 });
    // One tall character is not a line that is written downwards.
    expect(toLine(found('I', [300, 100, 320, 160]), 0).baseline.y0).toBe(toLine(found('I', [300, 100, 320, 160]), 0).baseline.y1);
  });

  it('should follow a line that is tilted', () => {
    const line = toLine({ text: 'Tilted line', score: 1, poly: [[100, 100], [500, 120], [498, 160], [98, 140]] }, 0);
    expect(line.baseline.y1 - line.baseline.y0).toBeCloseTo(20);
    expect(line.box).toEqual(box(98, 100, 500, 160));
    expect(line.words[0].confidence).toBe(100);
  });

  it('should leave out what is no line of text', () => {
    expect(toLine(found('   '), 0)).toBeNull();
    expect(toLine({ text: 'Text', score: 1, poly: [[0, 0], [10, 0], [10, 10]] }, 0)).toBeNull();
    expect(toLine(found('Text', [100, 100, 100, 100]), 0)).toBeNull();
  });

  it('should start a new paragraph where lines are further apart', () => {
    const lines = toPaddleLines([
      found('First line', [100, 100, 500, 140]),
      found('goes on', [100, 150, 400, 190]),
      found(''),
      found('Second paragraph', [100, 260, 500, 300]),
      found('Next column', [600, 100, 900, 140]),
    ]);
    expect(lines.map(({ paragraph, words }) => [paragraph, words[0].text])).toEqual([[0, 'First'], [0, 'goes'], [1, 'Second'], [2, 'Next']]);
  });
});

describe('AI engine', () => {
  /** The worker that runs the models, as the page sees it. */
  class FakeWorker {
    static last: FakeWorker;
    static replies = new Map<string, (request: WorkerRequest) => object>();
    posted: { request: WorkerRequest; transfer: Transferable[] }[] = [];
    onmessage: (event: { data: object }) => void;
    onerror: (event: { message: string }) => void;
    terminate = vi.fn();

    constructor(public url: URL, public options: WorkerOptions) {
      FakeWorker.last = this;
    }

    postMessage(request: WorkerRequest, transfer: Transferable[]) {
      this.posted.push({ request, transfer });
      const reply = FakeWorker.replies.get(request.type)?.(request);
      if (reply) setTimeout(() => this.onmessage({ data: { id: request.id, ...reply } }));
    }
  }

  const files = { detection: new ArrayBuffer(4), recognitions: [new ArrayBuffer(8)], runtime: new ArrayBuffer(16) };
  const options = { languages: ['rus'], pageCount: 3, resolution: 300 };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 10, height: 10 })));
    // The canvas that workers have in current browsers. The test environment has none.
    vi.stubGlobal('OffscreenCanvas', class {});
    FakeWorker.replies = new Map<string, (request: WorkerRequest) => object>([
      ['start', () => ({ backend: 'wasm' })],
      ['recognize', () => ({ lines: [found('Привет мир')] })],
    ]);
    vi.mocked(getStoredModelPacks).mockResolvedValue(['latin']);
    vi.mocked(loadModelPacks).mockResolvedValue(files);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('should load the model for the languages, and tell when it has to be downloaded', async () => {
    const onDownload = vi.fn();
    const engine = await createPaddleEngine({ ...options, onDownload });

    expect(onDownload).toHaveBeenCalledWith('ai-model');
    expect(vi.mocked(loadModelPacks).mock.calls[0][0]).toMatchObject([{ id: 'eslav' }]);
    expect(engine).toMatchObject({ id: 'paddle', concurrency: 1 });

    const { url, options: workerOptions, posted } = FakeWorker.last;
    expect(url).toBe('/assets/paddle-worker-abc.js');
    expect(workerOptions).toEqual({ type: 'module' });
    expect(posted).toHaveLength(1);
    expect(posted[0].request).toMatchObject({
      type: 'start',
      detection: { name: 'PP-OCRv5_mobile_det', data: files.detection },
      // This model reads the numbers in a line of text.
      recognitions: [{ name: 'eslav_PP-OCRv5_mobile_rec', data: files.recognitions[0], scripts: ['Cyrillic'], alike: expect.stringContaining('с'), numbers: false }],
      runtime: files.runtime,
      // The worker cannot resolve an address that starts at the root of the site.
      runtimeUrl: new URL('/ort/1.2.3/', location.href).href,
    });
    // The files are handed over, not copied.
    expect(posted[0].transfer).toEqual([files.detection, files.recognitions[0], files.runtime]);
  });

  it('should have the numbers read again that the model for the Arabic alphabet leaves out', async () => {
    await createPaddleEngine({ ...options, languages: ['ara'] });
    expect(FakeWorker.last.posted[0].request).toMatchObject({ type: 'start', recognitions: [{ numbers: true }] });
    await createPaddleEngine({ ...options, languages: ['ara'], tuning: { numbers: false } });
    expect(FakeWorker.last.posted[0].request).toMatchObject({ type: 'start', recognitions: [{ numbers: false }] });
  });

  it('should start two models for languages in two writing systems', async () => {
    const two = { ...files, recognitions: [new ArrayBuffer(8), new ArrayBuffer(9)] };
    vi.mocked(loadModelPacks).mockResolvedValue(two);
    const onDownload = vi.fn();
    await createPaddleEngine({ ...options, languages: ['fra', 'ara'], onDownload });

    // One of the two is on the device.
    expect(onDownload).toHaveBeenCalledTimes(1);
    expect(vi.mocked(loadModelPacks).mock.calls[0][0]).toMatchObject([{ id: 'arabic' }, { id: 'latin' }]);
    const { request, transfer } = FakeWorker.last.posted[0];
    expect(request).toMatchObject({
      recognitions: [
        { name: 'arabic_PP-OCRv5_mobile_rec', data: two.recognitions[0], scripts: ['Arabic'], alike: '', numbers: true },
        { name: 'latin_PP-OCRv5_mobile_rec', data: two.recognitions[1], scripts: ['Latin'], alike: '', numbers: false },
      ],
    });
    expect(transfer).toEqual([two.detection, ...two.recognitions, two.runtime]);
  });

  it('should not announce a download of a model that is on the device', async () => {
    const onDownload = vi.fn();
    await createPaddleEngine({ languages: ['eng'], pageCount: 1, resolution: 300, onDownload });
    expect(onDownload).not.toHaveBeenCalled();
  });

  it('should refuse languages that no model reads together, before anything is downloaded', async () => {
    await expect(createPaddleEngine({ ...options, languages: ['rus', 'kor', 'ara'] })).rejects.toBeInstanceOf(ModelLanguageError);
    expect(loadModelPacks).not.toHaveBeenCalled();
  });

  it('should give the lines that the worker finds on a picture', async () => {
    const engine = await createPaddleEngine(options);
    const image = {} as HTMLCanvasElement;
    const { lines } = await engine.recognize(image);

    expect(createImageBitmap).toHaveBeenCalledWith(image);
    expect(FakeWorker.last.posted[1].request).toMatchObject({ type: 'recognize', image: { width: 10 } });
    expect(lines.map((line) => line.words.map((word) => word.text))).toEqual([['Привет', 'мир']]);
  });

  it('should put the words where the worker found them, unless told to spread them', async () => {
    const words = [{ text: 'Привет', from: 0.5, to: 0.75, confidence: 99 }, { text: 'мир', from: 0.8, to: 1, confidence: 60 }];
    FakeWorker.replies.set('recognize', () => ({ lines: [{ ...found('Привет мир'), words }] }));
    const placed = (await (await createPaddleEngine(options)).recognize({} as HTMLCanvasElement)).lines[0].words;
    expect(placed.map((word) => [word.box.x0, word.confidence])).toEqual([[300, 99], [420, 60]]);

    const spread = (await (await createPaddleEngine({ ...options, tuning: { wordPlaces: false } })).recognize({} as HTMLCanvasElement)).lines[0].words;
    expect(spread[0].box.x0).toBeCloseTo(104);
    expect(spread.map((word) => word.confidence)).toEqual([87, 87]);
  });

  it('should send the pixels of the picture where workers have no canvas', async () => {
    vi.stubGlobal('OffscreenCanvas', undefined);
    const data = new Uint8ClampedArray(2 * 1 * 4).fill(255);
    const image = { width: 2, height: 1, getContext: () => ({ getImageData: () => ({ data }) }) } as unknown as HTMLCanvasElement;
    const engine = await createPaddleEngine(options);
    const { lines } = await engine.recognize(image);

    expect(createImageBitmap).not.toHaveBeenCalled();
    const { request, transfer } = FakeWorker.last.posted[1];
    expect(request).toMatchObject({ type: 'recognize', image: { width: 2, height: 1, data: data.buffer } });
    expect(transfer).toEqual([data.buffer]);
    expect(lines).toHaveLength(1);
  });

  it('should stop the worker when the models cannot be started', async () => {
    FakeWorker.replies.set('start', () => ({ error: 'no WebAssembly' }));
    await expect(createPaddleEngine(options)).rejects.toThrow('no WebAssembly');
    expect(FakeWorker.last.terminate).toHaveBeenCalledTimes(1);
  });

  it('should fail a page that the worker cannot read, and go on with the next', async () => {
    const engine = await createPaddleEngine(options);
    FakeWorker.replies.set('recognize', () => ({ error: 'too large' }));
    await expect(engine.recognize({} as HTMLCanvasElement)).rejects.toThrow('too large');

    FakeWorker.replies.set('recognize', () => ({ lines: [] }));
    expect(await engine.recognize({} as HTMLCanvasElement)).toEqual({ lines: [] });
  });

  it('should fail everything that waits when the worker breaks down', async () => {
    const engine = await createPaddleEngine(options);
    FakeWorker.replies.delete('recognize');
    const waiting = engine.recognize({} as HTMLCanvasElement);
    await vi.waitFor(() => expect(FakeWorker.last.posted).toHaveLength(2));
    FakeWorker.last.onerror({ message: 'out of memory' });

    await expect(waiting).rejects.toThrow('out of memory');
    await expect(engine.recognize({} as HTMLCanvasElement)).rejects.toThrow('out of memory');
  });

  it('should stop the worker when it is no longer needed', async () => {
    const engine = await createPaddleEngine(options);
    await engine.dispose();
    expect(FakeWorker.last.terminate).toHaveBeenCalledTimes(1);
  });
});
