import type { GaussianInstances } from './gaussian-instances';
import { IndexRanges } from './index-ranges';

// Reserved ids of the scene label contract (docs/DATA_FORMAT.md): 0 is static
// background, 65534 an ambiguous boundary, 65535 unknown/noise.
const OBJECT_BACKGROUND = 0;
const OBJECT_AMBIGUOUS = 65534;
const OBJECT_UNKNOWN = 65535;

// In-memory `object_id -> static rows` lookup, built once from a per-Gaussian
// label array. A counting sort groups the rows of every object contiguously
// (CSR layout): object `id` owns `rows[offsets[id] .. offsets[id + 1])`, in
// ascending row order. Memory is 4 bytes per Gaussian plus 4 per id, independent
// of how many objects are selected, and no Gaussian data is copied.
//
// Rows are *static rows* of the shared resource, the same index space as
// GaussianInstances.sourceRow, not instance indices. Use `instanceIndices` to
// translate when a layer has had instances removed or restored.
//
// The reverse direction (row or instance -> id, for click picking) reads the
// original label array through the same row order instead of copying it, so the
// labels passed to `build` must not be modified afterwards.
class ObjectIndex {
    readonly numRows: number;
    readonly numIds: number;
    // numIds + 1 entries
    readonly offsets: Uint32Array;
    readonly rows: Uint32Array;
    private readonly labels: Uint16Array;
    private readonly order?: Uint32Array;

    private constructor(
        numRows: number,
        offsets: Uint32Array,
        rows: Uint32Array,
        labels: Uint16Array,
        order?: Uint32Array
    ) {
        this.numRows = numRows;
        this.numIds = offsets.length - 1;
        this.offsets = offsets;
        this.rows = rows;
        this.labels = labels;
        this.order = order;
    }

    // `labels` is in file order (the order of object_id.npy). The editor
    // Morton-reorders most formats on load, so pass `order` (order[row] = the
    // file row that landed at editor row `row`, i.e. PermutedChunkSource.order)
    // to index editor rows instead of file rows. Never match by position.
    static build(labels: Uint16Array, order?: Uint32Array) {
        const numRows = order ? order.length : labels.length;
        if (order && order.length !== labels.length) {
            throw new Error(`row order has ${order.length} entries for ${labels.length} labels`);
        }

        let maxId = 0;
        for (let i = 0; i < labels.length; ++i) {
            if (labels[i] > maxId) maxId = labels[i];
        }

        const offsets = new Uint32Array(maxId + 2);
        for (let row = 0; row < numRows; ++row) {
            offsets[labels[order ? order[row] : row] + 1]++;
        }
        for (let id = 0; id <= maxId; ++id) {
            offsets[id + 1] += offsets[id];
        }

        const cursors = offsets.slice(0, maxId + 1);
        const rows = new Uint32Array(numRows);
        for (let row = 0; row < numRows; ++row) {
            rows[cursors[labels[order ? order[row] : row]]++] = row;
        }
        return new ObjectIndex(numRows, offsets, rows, labels, order);
    }

    get byteSize() {
        return this.offsets.byteLength + this.rows.byteLength;
    }

    // ids that own at least one row, ascending
    ids() {
        const result: number[] = [];
        for (let id = 0; id < this.numIds; ++id) {
            if (this.offsets[id + 1] > this.offsets[id]) result.push(id);
        }
        return result;
    }

    count(id: number) {
        return id >= 0 && id < this.numIds ? this.offsets[id + 1] - this.offsets[id] : 0;
    }

    // ascending static rows of an object; a view, do not mutate
    rowsOf(id: number) {
        return this.count(id) ? this.rows.subarray(this.offsets[id], this.offsets[id + 1]) : this.rows.subarray(0, 0);
    }

    // static rows as ranges: O(count(id)), compact when the object is spatially coherent
    rangesOf(id: number) {
        return IndexRanges.fromSortedIndices(this.rowsOf(id));
    }

    // object id of a static row, or -1 when the row does not exist. O(1)
    idOfRow(row: number) {
        if (!(row >= 0 && row < this.numRows)) return -1;
        return this.labels[this.order ? this.order[row] : row];
    }

    // object id of one instance of a layer (what a viewport pick returns), via
    // the layer's instance -> row map; -1 when the instance does not exist. O(1)
    idOfInstance(instance: number, instances: GaussianInstances) {
        if (!(instance >= 0 && instance < instances.count)) return -1;
        return this.idOfRow(instances.sourceRow[instance]);
    }

    // Ascending *instance* indices of an object's rows in a layer. Rows the layer
    // no longer holds are skipped, and a row referenced by several instances
    // yields all of them. An untouched layer is the identity map, so the rows are
    // returned as they are; otherwise one membership pass over the instances.
    instanceIndices(id: number, instances: GaussianInstances): Uint32Array {
        const rows = this.rowsOf(id);
        if (instances.count === this.numRows && ObjectIndex.isIdentity(instances)) {
            return rows;
        }

        const { sourceRow, count } = instances;
        const member = new Uint8Array(this.numRows);
        for (let k = 0; k < rows.length; ++k) {
            member[rows[k]] = 1;
        }
        const mapped = new Uint32Array(count);
        let n = 0;
        for (let i = 0; i < count; ++i) {
            if (member[sourceRow[i]]) mapped[n++] = i;
        }
        return mapped.subarray(0, n);
    }

    // instance i references row i for every instance
    static isIdentity(instances: GaussianInstances) {
        const { sourceRow, count } = instances;
        for (let i = 0; i < count; ++i) {
            if (sourceRow[i] !== i) return false;
        }
        return true;
    }
}

// ids that never name a movable object
const isReservedObjectId = (id: number) => id === OBJECT_BACKGROUND || id === OBJECT_AMBIGUOUS || id === OBJECT_UNKNOWN;

export { ObjectIndex, OBJECT_BACKGROUND, OBJECT_AMBIGUOUS, OBJECT_UNKNOWN, isReservedObjectId };
