import { EditDocument, EditError, fontKey, type ChangeOutcome, type CoverChange, type LineChange, type Pdfium, type Picture, type Rect, type TextLine } from './edit-engine.js';
import { makePatch } from './scan-patch.js';

/**
 * The changes that someone makes to the text of a PDF, one after the other. PDFium
 * cannot take a change back. So the PDF is kept as it was opened, and to undo a change
 * it is opened again and all changes before that one are made again.
 */

/** A change of the PDF. */
export type Edit =
    /** Other text in the place of a line of text. */
    | { kind: 'line'; page: number; line: number; change: LineChange }
    /** Other text over a part of the page that is painted over, such as a line of a scan. */
    | { kind: 'cover'; page: number; cover: CoverChange }
    /** A line of another page on this page too, moved by some points. See EditDocument.copyLine. */
    | { kind: 'copy'; page: number; from: { page: number; line: number }; shift: { x: number; y: number } };

/**
 * Other pages that drew the changed text too, as part of a group that they share with
 * the page. The text is gone from them now. The edits write the new text on them: there
 * are none when the text was removed.
 */
export interface SharedChange {
    pages: number[];
    edits: Edit[];
}

export type EditOutcome =
    | (Extract<ChangeOutcome, { status: 'done' }> & { shared?: SharedChange })
    | Exclude<ChangeOutcome, { status: 'done' }>
    /** Nothing was changed: writing the page anew changed how other parts of it look. */
    | { status: 'refused'; reason: 'page' | 'overflow' };

/** Pixels for each point at which a page is compared before and after a change. */
const GUARD_SCALE = 1;
/** Pixels for each point of the paint that covers old text. A scan is seldom sharper than this where it is only paper. */
const PAINT_SCALE = 2;
/** The largest picture of a page that paint is made from, in pixels. */
const MOST_PIXELS = 20_000_000;
/** Two pixels differ when their colors are this far apart, of 765. Less is the soft edge of a letter. */
const PIXEL_DIFFERENCE = 96;
/** The page was damaged when more than this share of the pixels outside the changed line differs. */
const DAMAGED_SHARE = 0.001;

/** The share of the pixels that differ between two pictures of a page, outside the boxes. */
export function changedShare(before: Picture, after: Picture, boxes: Rect[], scale = GUARD_SCALE) {
    if (before.width !== after.width || before.height !== after.height) return 1;
    const areas = boxes.map(box => ({
        left: Math.floor(box.x * scale), right: Math.ceil((box.x + box.width) * scale),
        top: Math.floor(box.y * scale), bottom: Math.ceil((box.y + box.height) * scale),
    }));
    let changed = 0;
    for (let y = 0; y < before.height; y++) {
        const inRow = areas.filter(area => y >= area.top && y <= area.bottom);
        for (let x = 0; x < before.width; x++) {
            if (inRow.some(area => x >= area.left && x <= area.right)) continue;
            const offset = (y * before.width + x) * 4;
            const difference = Math.abs(before.data[offset] - after.data[offset])
                + Math.abs(before.data[offset + 1] - after.data[offset + 1])
                + Math.abs(before.data[offset + 2] - after.data[offset + 2]);
            if (difference > PIXEL_DIFFERENCE) changed++;
        }
    }
    return changed / (before.width * before.height);
}

const grown = ({ x, y, width, height }: Rect, by: number): Rect => ({ x: x - by, y: y - by, width: width + 2 * by, height: height + 2 * by });

export class EditSession {
    private doc: EditDocument;
    private readonly edits: Edit[] = [];
    private readonly fonts = new Map<string, Uint8Array>();

    constructor(private readonly module: Pdfium, private readonly bytes: Uint8Array, private readonly password = '') {
        this.doc = new EditDocument(module, bytes, password);
    }

    get pageCount() {
        return this.doc.pageCount;
    }

    /** How many changes were made and not taken back. */
    get count() {
        return this.edits.length;
    }

    sizes() {
        return this.doc.sizes();
    }

    pageInfo(page: number) {
        return this.doc.pageInfo(page);
    }

    render(page: number, scale: number) {
        return this.doc.render(page, scale);
    }

    lines(page: number) {
        return this.doc.lines(page);
    }

    /**
     * Keeps a font of this site for the changes that need it. It becomes part of the PDF
     * with the first of them, and whole: so not before, and not when no change needs it.
     */
    addFont(key: string, bytes: Uint8Array) {
        if (!this.fonts.has(key)) this.fonts.set(key, bytes);
    }

    /** Makes a change, with the font that it asks for when that is kept here. Tells whether the font became part of the PDF for it. */
    private runWithFont(edit: Edit) {
        const outcome = this.run(edit);
        const bytes = outcome.status === 'font' && !this.doc.hasFont(fontKey(outcome.need)) ? this.fonts.get(fontKey(outcome.need)) : undefined;
        if (outcome.status !== 'font' || !bytes) return { outcome, isFontAdded: false };
        this.doc.addFont(fontKey(outcome.need), bytes);
        return { outcome: this.run(edit), isFontAdded: true };
    }

    private run(edit: Edit) {
        if (edit.kind === 'line') return this.doc.replaceLine(edit.page, edit.line, edit.change);
        if (edit.kind === 'copy') return this.doc.copyLine(edit.page, edit.from, edit.shift);
        // The paint is made from the page as it is now, so it is the same when the change is made again.
        const { width, height } = this.doc.pageInfo(edit.page);
        const scale = Math.min(PAINT_SCALE, Math.sqrt(MOST_PIXELS / (width * height)));
        const { box } = edit.cover;
        const patch = makePatch(this.doc.render(edit.page, scale), { x: box.x * scale, y: box.y * scale, width: box.width * scale, height: box.height * scale });
        const covered = { x: patch.area.x / scale, y: patch.area.y / scale, width: patch.area.width / scale, height: patch.area.height / scale };
        return this.doc.coverLine(edit.page, { ...edit.cover, box: covered, color: edit.cover.color ?? patch.ink }, patch.picture);
    }

    /** Opens the PDF as it was, and makes the changes again. */
    private replay() {
        this.doc.close();
        this.doc = new EditDocument(this.module, this.bytes, this.password);
        this.edits.forEach(edit => this.runWithFont(edit));
    }

    /**
     * Makes a change. To write a page, PDFium writes all of its content anew, which on
     * rare pages changes how other parts look. So the page is compared with how it
     * looked before, and such a change is taken back.
     */
    apply(edit: Edit): EditOutcome {
        const old = edit.kind === 'line' ? this.doc.lines(edit.page)[edit.line] : undefined;
        // The same text in a group of other pages may be the same group. Whether it is shows after the change.
        const twins = old?.isInGroup ? this.twinsOf(edit.page, old) : [];
        const before = this.doc.render(edit.page, GUARD_SCALE);
        let outcome: ChangeOutcome;
        let isFontAdded = false;
        try {
            ({ outcome, isFontAdded } = this.runWithFont(edit));
        } catch (e) {
            this.replay(); // The page may be half changed.
            throw e;
        }
        if (outcome.status !== 'done') {
            // A font that was of no use would stay in the PDF, and make it larger for nothing.
            if (isFontAdded) this.replay();
            return outcome;
        }
        if (outcome.isTooLong) {
            this.replay();
            return { status: 'refused', reason: 'overflow' };
        }

        const boxes = old ? [grown(old.box, old.size * 0.4 + 2)] : [];
        if (edit.kind === 'cover') boxes.push(grown(edit.cover.box, edit.cover.size * 0.4 + 2));
        const changed = outcome.line >= 0 ? this.doc.lines(edit.page)[outcome.line] : undefined;
        if (changed) boxes.push(grown(changed.box, changed.size * 0.4 + 2));
        if (changedShare(before, this.doc.render(edit.page, GUARD_SCALE), boxes) > DAMAGED_SHARE) {
            this.replay();
            return { status: 'refused', reason: 'page' };
        }
        this.edits.push(edit);

        const gone = twins.filter(twin => !this.twinOn(twin.page, old));
        if (!gone.length) return outcome;
        return {
            ...outcome,
            shared: {
                pages: gone.map(twin => twin.page),
                edits: outcome.line < 0 ? [] : gone.map(twin => ({
                    kind: 'copy' as const,
                    page: twin.page,
                    from: { page: edit.page, line: outcome.line },
                    shift: { x: twin.line.box.x - old.box.x, y: twin.line.baseline - old.baseline },
                })),
            },
        };
    }

    /** Render the serialized draft in isolation. Never put a preview in undo history. */
    preview(edit: Edit, scale: number): { outcome: EditOutcome; picture?: Picture } {
        const draft = new EditSession(this.module, this.bytes, this.password);
        try {
            this.fonts.forEach((bytes, key) => draft.addFont(key, bytes));
            for (const previous of this.edits) {
                if (draft.runWithFont(previous).outcome.status !== 'done') throw new EditError('line');
            }
            const outcome = draft.apply(edit);
            if (outcome.status !== 'done') return { outcome };
            const saved = new EditDocument(this.module, draft.save(), this.password);
            try {
                return { outcome, picture: saved.render(edit.page, scale) };
            } finally {
                saved.close();
            }
        } finally {
            draft.close();
        }
    }

    /** The line of a page that has the same text in a group as a line of another page. */
    private twinOn(page: number, line: TextLine) {
        return this.doc.lines(page).find(other => other.isInGroup && other.text === line.text && Math.abs(other.size - line.size) < 0.1);
    }

    private twinsOf(page: number, line: TextLine) {
        const twins: { page: number; line: TextLine }[] = [];
        for (let other = 0; other < this.doc.pageCount; other++) {
            const twin = other === page ? undefined : this.twinOn(other, line);
            if (twin) twins.push({ page: other, line: twin });
        }
        return twins;
    }

    /** Takes the last change back. Tells the page that it was on, or nothing when there was no change. */
    undo(): number | null {
        const edit = this.edits.pop();
        if (!edit) return null;
        this.replay();
        return edit.page;
    }

    save() {
        return this.doc.save();
    }

    close() {
        this.doc.close();
    }
}
