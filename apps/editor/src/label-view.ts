// SGD3DGS week-4 label views: inspect a loaded label array in the viewport
// without touching the Gaussians' own colours. The views are a render-time
// recolouring in the projector (projected-splat-projector-shader, labelMode);
// this module only computes the one byte per static row they read.
//
// Byte layout (packed four rows to a u32 word, row r in byte r & 3 of word r >> 2):
//   bits 0-6  class: 0 background (id 0), 1 unknown (reserved 65534/65535, or an
//             id the manifest does not list), 2-127 a listed object, by its slot
//             in the manifest (slot % 126 + 2, so colours repeat past 126 objects)
//   bit 7     boundary: a Gaussian within one grid cell of a Gaussian on the other
//             side of an object boundary (markBoundaries)

import { OBJECT_AMBIGUOUS, OBJECT_BACKGROUND, OBJECT_UNKNOWN } from './object-index';
import type { ObjectIndex } from './object-index';

const LABEL_CLASS_BACKGROUND = 0;
const LABEL_CLASS_UNKNOWN = 1;
const LABEL_CLASS_OBJECT_BASE = 2;
const LABEL_OBJECT_SLOTS = 126;
const LABEL_CLASS_MASK = 0x7f;
const LABEL_BOUNDARY = 0x80;

// what the label view shows; 'off' is normal rendering
type LabelViewMode = 'off' | 'objects' | 'boundary' | 'unknown' | 'selection';
const LABEL_VIEW_MODES: LabelViewMode[] = ['off', 'objects', 'boundary', 'unknown', 'selection'];
// the projector's labelMode uniform for each mode
const LABEL_MODE_UNIFORM: Record<LabelViewMode, number> = { off: 0, objects: 1, boundary: 2, unknown: 3, selection: 4 };

const objectClass = (slot: number) => LABEL_CLASS_OBJECT_BASE + (slot % LABEL_OBJECT_SLOTS);

// One class byte per static row (the ObjectIndex's row space, so it follows the
// editor's Morton order), padded to whole words. `listed` are the manifest's
// object ids in manifest order. O(rows + listed rows); no labels are copied.
const labelCodes = (index: ObjectIndex, listed: readonly number[]) => {
    const codes = new Uint8Array(Math.ceil(index.numRows / 4) * 4);
    // every non-background row starts as unknown; listed objects overwrite theirs
    codes.fill(LABEL_CLASS_UNKNOWN, 0, index.numRows);
    const background = index.rowsOf(OBJECT_BACKGROUND);
    for (let k = 0; k < background.length; ++k) codes[background[k]] = LABEL_CLASS_BACKGROUND;
    listed.forEach((id, slot) => {
        if (id === OBJECT_BACKGROUND || id === OBJECT_AMBIGUOUS || id === OBJECT_UNKNOWN) return;
        const rows = index.rowsOf(id);
        const cls = objectClass(slot);
        for (let k = 0; k < rows.length; ++k) codes[rows[k]] = cls;
    });
    return codes;
};

// the boundary side a class falls on: an object's own class, or 0 for anything
// that is not a listed object (background and unknown are one side, so their
// mutual border is not reported - it is everywhere in noisy labels)
const side = (code: number) => {
    const cls = code & LABEL_CLASS_MASK;
    return cls >= LABEL_CLASS_OBJECT_BASE ? cls : 0;
};

// Sets the boundary bit of every row that has a row of another side within its
// own or a neighbouring cell of a uniform grid (so within about one to two
// cells), and clears it elsewhere. `positions` are x, y, z per row (stride 3) in
// the same row order as `codes`. Rows with a non-finite position are skipped.
// Returns the number of boundary rows. O(rows), one map entry per occupied cell.
const markBoundaries = (codes: Uint8Array, positions: Float32Array, numRows: number, cell: number) => {
    if (!(cell > 0)) throw new Error(`boundary cell size must be positive, got ${cell}`);
    const inv = 1 / cell;
    // a cell's first side, and whether it also holds another side (-1)
    const cells = new Map<number, number>();
    // keys pack three 17-bit signed cell coordinates; finite coordinates
    // outside that range are clamped, which only merges far-away cells
    const BIAS = 65536;
    const clampCoord = (v: number) => Math.max(-BIAS, Math.min(BIAS - 1, Math.floor(v * inv))) + BIAS;
    const keyOf = (ix: number, iy: number, iz: number) => (ix * 131072 + iy) * 131072 + iz;
    const keys = new Float64Array(numRows);
    for (let row = 0; row < numRows; ++row) {
        const x = positions[row * 3];
        const y = positions[row * 3 + 1];
        const z = positions[row * 3 + 2];
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
            keys[row] = -1;
            continue;
        }
        const key = keyOf(clampCoord(x), clampCoord(y), clampCoord(z));
        keys[row] = key;
        const s = side(codes[row]);
        const seen = cells.get(key);
        if (seen === undefined) cells.set(key, s);
        else if (seen !== s && seen !== -1) cells.set(key, -1);
    }

    // a mixed cell marks all its rows; otherwise a row is a boundary when a
    // neighbouring cell holds another side
    let count = 0;
    const STEP_Y = 131072;
    const STEP_X = 131072 * 131072;
    for (let row = 0; row < numRows; ++row) {
        const key = keys[row];
        codes[row] &= LABEL_CLASS_MASK;
        if (key < 0) continue;
        const s = side(codes[row]);
        let boundary = false;
        for (let dx = -1; dx <= 1 && !boundary; ++dx) {
            for (let dy = -1; dy <= 1 && !boundary; ++dy) {
                for (let dz = -1; dz <= 1 && !boundary; ++dz) {
                    const other = cells.get(key + dx * STEP_X + dy * STEP_Y + dz);
                    if (other !== undefined && other !== s) boundary = true;
                }
            }
        }
        if (boundary) {
            codes[row] |= LABEL_BOUNDARY;
            count++;
        }
    }
    return count;
};

// A default cell for markBoundaries: 0.5% of the diagonal of the listed objects'
// robust bounds - per axis, the 2nd to 98th percentile of their rows, so a few
// stray far-away Gaussians in a mask do not blow the band up - or of the whole
// scene if no object has rows.
const defaultBoundaryCell = (codes: Uint8Array, positions: Float32Array, numRows: number) => {
    const pick = (objectsOnly: boolean) => {
        const rows: number[] = [];
        for (let row = 0; row < numRows; ++row) {
            if (!objectsOnly || side(codes[row]) !== 0) rows.push(row);
        }
        return rows;
    };
    let rows = pick(true);
    if (!rows.length) rows = pick(false);
    // at most 100k evenly spaced rows: percentiles do not need every one
    const stride = Math.max(1, Math.floor(rows.length / 100000));
    let squared = 0;
    for (let k = 0; k < 3; ++k) {
        const values: number[] = [];
        for (let i = 0; i < rows.length; i += stride) {
            const v = positions[rows[i] * 3 + k];
            if (Number.isFinite(v)) values.push(v);
        }
        if (!values.length) continue;
        values.sort((a, b) => a - b);
        const lo = values[Math.floor(0.02 * (values.length - 1))];
        const hi = values[Math.ceil(0.98 * (values.length - 1))];
        squared += (hi - lo) ** 2;
    }
    const diagonal = Math.sqrt(squared);
    return diagonal > 0 ? diagonal * 0.005 : 1;
};

// counts per class group, for the panel's status line and the report
const labelCodeStats = (codes: Uint8Array, numRows: number) => {
    let background = 0;
    let unknown = 0;
    let objects = 0;
    let boundary = 0;
    for (let row = 0; row < numRows; ++row) {
        const cls = codes[row] & LABEL_CLASS_MASK;
        if (cls === LABEL_CLASS_BACKGROUND) background++;
        else if (cls === LABEL_CLASS_UNKNOWN) unknown++;
        else objects++;
        if (codes[row] & LABEL_BOUNDARY) boundary++;
    }
    return { background, unknown, objects, boundary };
};

export {
    LABEL_BOUNDARY,
    LABEL_CLASS_BACKGROUND,
    LABEL_CLASS_MASK,
    LABEL_CLASS_OBJECT_BASE,
    LABEL_CLASS_UNKNOWN,
    LABEL_MODE_UNIFORM,
    LABEL_VIEW_MODES,
    defaultBoundaryCell,
    labelCodes,
    labelCodeStats,
    markBoundaries
};
export type { LabelViewMode };
