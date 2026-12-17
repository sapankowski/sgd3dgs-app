import assert from 'node:assert/strict';

import { CommandQueue } from './.build/src/command-queue.js';
import { EditHistory } from './.build/src/edit-history.js';
import { SelectObjectOp } from './.build/src/edit-ops.js';
import { Events } from './.build/src/events.js';
import { GaussianInstances } from './.build/src/gaussian-instances.js';
import { IndexRanges } from './.build/src/index-ranges.js';
import {
    LABEL_BOUNDARY,
    LABEL_CLASS_BACKGROUND,
    LABEL_CLASS_OBJECT_BASE,
    LABEL_CLASS_UNKNOWN,
    defaultBoundaryCell,
    labelCodes,
    labelCodeStats,
    markBoundaries
} from './.build/src/label-view.js';
import { ObjectIndex, isReservedObjectId } from './.build/src/object-index.js';
import { applyObjectSelection, queueObjectSelection } from './.build/src/object-selection.js';
import { pickWeight, voteWinner } from './.build/src/pick-vote.js';
import { State } from './.build/src/splat-state.js';

const device = {
    buffers: new Set(),
    _vram: { sb: 0 },
    createBufferImpl: () => ({ allocate() {}, write() {}, destroy() {} })
};

const makeSplat = (numRows) => ({
    instances: new GaussianInstances(device, numRows),
    async updateState() {
        this.instances.flush();
    }
});

const selected = (splat) => Array.from(splat.instances.flags.subarray(0, splat.instances.count), (s, i) => (s === State.selected ? i : -1)).filter((i) => i >= 0);
const toArray = (ranges) => {
    const out = [];
    ranges.forEach((i) => out.push(i));
    return out;
};

const checks = {
    'IndexRanges.fromSortedIndices emits runs and lone indices'() {
        const ranges = IndexRanges.fromSortedIndices(Uint32Array.of(1, 2, 3, 7, 9, 10));
        assert.deepEqual(toArray(ranges), [1, 2, 3, 7, 9, 10]);
        assert.equal(ranges.count, 6);
        assert.equal(ranges.data.length, 2 + 1 + 2);
        assert.ok(IndexRanges.fromSortedIndices([]).empty);
    },

    'ObjectIndex groups ascending rows per id and counts them'() {
        const index = ObjectIndex.build(Uint16Array.of(2, 0, 2, 65535, 0, 2));
        assert.deepEqual(index.ids(), [0, 2, 65535]);
        assert.deepEqual(Array.from(index.rowsOf(0)), [1, 4]);
        assert.deepEqual(Array.from(index.rowsOf(2)), [0, 2, 5]);
        assert.deepEqual(Array.from(index.rowsOf(65535)), [3]);
        assert.equal(index.count(1), 0);
        assert.equal(index.count(70000), 0);
        assert.equal(index.rowsOf(1).length, 0);
        assert.deepEqual(toArray(index.rangesOf(2)), [0, 2, 5]);
    },

    'ObjectIndex.build maps file-order labels onto reordered editor rows'() {
        // order[row] = file row at editor row `row`, as PermutedChunkSource.order
        const labels = Uint16Array.of(5, 6, 5, 6);
        const order = Uint32Array.of(3, 2, 1, 0);
        const index = ObjectIndex.build(labels, order);
        assert.deepEqual(Array.from(index.rowsOf(5)), [1, 3]);
        assert.deepEqual(Array.from(index.rowsOf(6)), [0, 2]);
        assert.throws(() => ObjectIndex.build(labels, Uint32Array.of(0, 1)), /row order/);
    },

    'instanceIndices follows instances through removal and restoration'() {
        const index = ObjectIndex.build(Uint16Array.of(1, 1, 2, 1, 2, 2));
        const instances = new GaussianInstances(device, 6);
        assert.deepEqual(Array.from(index.instanceIndices(1, instances)), [0, 1, 3]);

        // removing row 1 shifts later instances down by one and drops that row
        const removed = instances.remove(IndexRanges.fromSortedIndices([1]));
        assert.deepEqual(Array.from(index.instanceIndices(1, instances)), [0, 2]);
        assert.deepEqual(Array.from(index.instanceIndices(2, instances)), [1, 3, 4]);

        // restoring appends it: count matches the row count again, but it is no
        // longer the identity map, and the appended row is the last instance
        instances.appendMissing(6);
        assert.equal(instances.count, 6);
        assert.deepEqual(Array.from(index.instanceIndices(1, instances)), [0, 2, 5]);
        assert.ok(removed.sourceRow.length === 1);
    },

    'idOfRow and idOfInstance read the label through the row order, removals and restores'() {
        // file-order labels; order[row] = the file row at editor row `row`
        const labels = Uint16Array.of(5, 6, 5, 7);
        const order = Uint32Array.of(3, 2, 1, 0);
        const index = ObjectIndex.build(labels, order);
        assert.deepEqual([0, 1, 2, 3].map((row) => index.idOfRow(row)), [7, 5, 6, 5]);
        assert.equal(index.idOfRow(-1), -1);
        assert.equal(index.idOfRow(4), -1);

        const instances = new GaussianInstances(device, 4);
        assert.deepEqual([0, 1, 2, 3].map((i) => index.idOfInstance(i, instances)), [7, 5, 6, 5]);
        assert.equal(index.idOfInstance(4, instances), -1);

        // removing row 1 shifts later instances down by one; restoring appends it last
        instances.remove(IndexRanges.fromSortedIndices([1]));
        assert.deepEqual([0, 1, 2].map((i) => index.idOfInstance(i, instances)), [7, 6, 5]);
        assert.equal(index.idOfInstance(3, instances), -1);
        instances.appendMissing(4);
        assert.deepEqual([0, 1, 2, 3].map((i) => index.idOfInstance(i, instances)), [7, 6, 5, 5]);

        // every instance a click can land on belongs to the object whose instances include it
        for (let i = 0; i < instances.count; ++i) {
            const id = index.idOfInstance(i, instances);
            assert.ok(Array.from(index.instanceIndices(id, instances)).includes(i));
        }
    },

    'reserved object ids are background, ambiguous and unknown'() {
        assert.deepEqual([0, 1, 65533, 65534, 65535].map(isReservedObjectId), [true, false, false, true, true]);
    },

    'pickWeight is 1 at the click and falls off with distance'() {
        assert.equal(pickWeight(0, 0), 1);
        assert.equal(pickWeight(1, 0), pickWeight(0, -1));
        assert.ok(pickWeight(2, 2) < pickWeight(1, 1) && pickWeight(1, 1) < pickWeight(1, 0));
    },

    'voteWinner picks the heaviest object, ignores empty pixels and breaks ties by id'() {
        // a centre pixel of object 9 outweighs two edge pixels of object 4
        assert.deepEqual(voteWinner([4, 9, 4], [0.2, 1, 0.2]), { id: 9, index: 1 });
        // but three edge pixels outweigh the centre; the representative is the heaviest of them
        assert.deepEqual(voteWinner([4, 9, 4, 4], [0.5, 0.9, 0.6, 0.1]), { id: 4, index: 2 });
        // pixels without a selectable object do not vote
        assert.deepEqual(voteWinner([-1, -1, 3], [1, 1, 0.1]), { id: 3, index: 2 });
        assert.equal(voteWinner([-1, -1], [1, 1]), null);
        assert.equal(voteWinner([], []), null);
        // equal totals: the lower id wins
        assert.equal(voteWinner([8, 2], [0.5, 0.5]).id, 2);
    },

    'instanceIndices returns every instance of a repeated source row'() {
        const index = ObjectIndex.build(Uint16Array.of(1, 2, 1));
        const instances = GaussianInstances.fromRecords(
            device,
            3,
            Uint32Array.of(0, 0, 2),
            new Uint8Array(3),
            new Uint32Array(3)
        );
        assert.deepEqual(Array.from(index.instanceIndices(1, instances)), [0, 1, 2]);
        assert.deepEqual(Array.from(index.instanceIndices(2, instances)), []);
    },

    async 'queued object selections each replace the selection the one before leaves'() {
        // the Objects list clicked A then B while the queue was busy: B must end up alone
        const events = new Events();
        const queue = new CommandQueue();
        const history = new EditHistory(events, queue);
        const splat = makeSplat(8);
        const gate = new Promise((resolve) => setTimeout(resolve, 0));
        const busy = queue.enqueue(() => gate);

        const a = queueObjectSelection(queue, () => [splat], () => Uint32Array.of(0, 1));
        const b = queueObjectSelection(queue, () => [splat], () => Uint32Array.of(4, 5));
        await Promise.all([busy, a, b]);
        assert.deepEqual(selected(splat), [4, 5]);

        await history.undo();
        assert.deepEqual(selected(splat), [0, 1]);
        await history.undo();
        assert.deepEqual(selected(splat), []);
    },

    async 'applyObjectSelection adds no undo entry when the selection would not change'() {
        const events = new Events();
        const queue = new CommandQueue();
        const history = new EditHistory(events, queue);
        const splat = makeSplat(4);

        await queue.enqueue((ctx) => applyObjectSelection(ctx, splat, null));
        assert.equal(history.cursor, 0);
        await queue.enqueue((ctx) => applyObjectSelection(ctx, splat, Uint32Array.of(2)));
        await queue.enqueue((ctx) => applyObjectSelection(ctx, splat, Uint32Array.of(2)));
        assert.equal(history.cursor, 1);
        await queue.enqueue((ctx) => applyObjectSelection(ctx, splat, null));
        assert.deepEqual(selected(splat), []);
        assert.equal(history.cursor, 2);
    },

    async 'SelectObjectOp set replaces the selection and undo restores it'() {
        const splat = makeSplat(8);
        splat.instances.setBits(IndexRanges.fromSortedIndices([0, 1]), State.selected);
        const op = new SelectObjectOp(splat, Uint32Array.of(1, 4, 5), 'set');
        await op.do();
        assert.deepEqual(selected(splat), [1, 4, 5]);
        assert.equal(splat.instances.numSelected, 3);
        await op.undo();
        assert.deepEqual(selected(splat), [0, 1]);
        assert.equal(splat.instances.numSelected, 2);
    },

    async 'SelectObjectOp set keeps selected members that follow an unselected member'() {
        const splat = makeSplat(8);
        splat.instances.setBits(IndexRanges.fromSortedIndices([0, 5]), State.selected);
        const op = new SelectObjectOp(splat, Uint32Array.of(1, 5), 'set');
        await op.do();
        assert.deepEqual(selected(splat), [1, 5]);
        await op.undo();
        assert.deepEqual(selected(splat), [0, 5]);
    },

    async 'SelectObjectOp add and remove leave other selection and locked instances alone'() {
        const splat = makeSplat(8);
        splat.instances.setBits(IndexRanges.fromSortedIndices([0]), State.selected);
        splat.instances.setBits(IndexRanges.fromSortedIndices([3]), State.locked);

        const add = new SelectObjectOp(splat, Uint32Array.of(2, 3, 4), 'add');
        await add.do();
        assert.deepEqual(selected(splat), [0, 2, 4]);
        assert.equal(splat.instances.flags[3], State.locked);

        const remove = new SelectObjectOp(splat, Uint32Array.of(0, 4, 6), 'remove');
        await remove.do();
        assert.deepEqual(selected(splat), [2]);
        await remove.undo();
        await add.undo();
        assert.deepEqual(selected(splat), [0]);
        assert.equal(splat.instances.numSelected, 1);
        assert.equal(splat.instances.numLocked, 1);
    },

    'labelCodes classes rows as background, unknown or a listed object slot, through the row order'() {
        // file labels: 0 background, 7 and 9 listed, 4 unlisted, 65535 reserved
        const labels = Uint16Array.of(7, 0, 4, 9, 65535, 7);
        const order = Uint32Array.of(5, 4, 3, 2, 1, 0);
        const codes = labelCodes(ObjectIndex.build(labels, order), [9, 7]);
        assert.equal(codes.length, 8);
        // editor rows: file rows 5 4 3 2 1 0 = labels 7 65535 9 4 0 7
        assert.deepEqual(Array.from(codes.subarray(0, 6)), [
            LABEL_CLASS_OBJECT_BASE + 1,
            LABEL_CLASS_UNKNOWN,
            LABEL_CLASS_OBJECT_BASE,
            LABEL_CLASS_UNKNOWN,
            LABEL_CLASS_BACKGROUND,
            LABEL_CLASS_OBJECT_BASE + 1
        ]);
        assert.deepEqual(labelCodeStats(codes, 6), { background: 1, unknown: 2, objects: 3, boundary: 0 });
    },

    'markBoundaries marks both sides of an object edge only, and clears stale bits'() {
        // a row of points 1 apart along x: object 0..4, background 5..9, an
        // unknown point next to the background and a far unknown island
        const xs = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 50];
        const codes = new Uint8Array(12);
        codes.fill(LABEL_CLASS_OBJECT_BASE, 0, 5);
        codes.fill(LABEL_CLASS_BACKGROUND, 5, 10);
        codes[10] = LABEL_CLASS_UNKNOWN;
        codes[11] = LABEL_CLASS_UNKNOWN | LABEL_BOUNDARY;
        const positions = new Float32Array(xs.flatMap((x) => [x + 0.5, 0, 0]));
        const count = markBoundaries(codes, positions, 12, 1);
        const marked = Array.from(codes, (c, i) => (c & LABEL_BOUNDARY ? i : -1)).filter((i) => i >= 0);
        // a row sees its own cell and the next one either way: only rows 4 and 5
        // touch across the edge; the unknown/background border is not reported
        assert.deepEqual(marked, [4, 5]);
        assert.equal(count, 2);
        // the class bits are untouched; a non-finite position is skipped
        assert.equal(codes[11], LABEL_CLASS_UNKNOWN);
        positions[0] = NaN;
        codes[1] = LABEL_CLASS_BACKGROUND;
        markBoundaries(codes, positions, 12, 1);
        assert.equal(codes[0] & LABEL_BOUNDARY, 0);
        assert.notEqual(codes[1] & LABEL_BOUNDARY, 0);
        assert.throws(() => markBoundaries(codes, positions, 12, 0), /positive/);
    },

    'defaultBoundaryCell ignores a few far-away object Gaussians'() {
        // 100 object rows 0.01 apart along x, one stray object row at x = 1000
        const n = 101;
        const codes = new Uint8Array(n).fill(LABEL_CLASS_OBJECT_BASE);
        const positions = new Float32Array(n * 3);
        for (let i = 0; i < 100; ++i) positions[i * 3] = i * 0.01;
        positions[100 * 3] = 1000;
        const cell = defaultBoundaryCell(codes, positions, n);
        assert.ok(cell > 0.002 && cell < 0.01, `cell ${cell}`);
    }
};

export { checks as objectIndexChecks };
