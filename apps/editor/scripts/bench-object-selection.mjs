// CPU-side benchmark of the two ways to bring up one object of a labelled scene:
// selection state (SelectObjectOp over a shared layer) versus a layer of its own
// (GaussianInstances.fromSubset). It uses the real editor classes from the tsc
// output with the GPU uploads stubbed, and reproduces the editor's Morton
// row order from the PLY positions so the index spaces are the real ones.
//
//   npm test                       # emits test/.build
//   node --import ./test/register.mjs scripts/bench-object-selection.mjs \
//       <point_cloud.ply> <labels.npy> [bowl-label]
//
// bowl-label defaults to the yellowest label by mean colour.
//
// Not measured: GPU buffer writes, sorting and drawing. Browser numbers need the
// running editor.
import fs from 'node:fs';
import os from 'node:os';

import { sortMortonInterleaved } from '@playcanvas/splat-transform';

import { SelectObjectOp, SelectOp } from '../test/.build/src/edit-ops.js';
import { GaussianInstances } from '../test/.build/src/gaussian-instances.js';
import { IndexRanges } from '../test/.build/src/index-ranges.js';
import { ObjectIndex } from '../test/.build/src/object-index.js';

const [plyPath, npyPath] = process.argv.slice(2);
if (!plyPath || !npyPath) {
    console.error('usage: bench-object-selection.mjs <point_cloud.ply> <labels.npy>');
    process.exit(2);
}

const readNpyUint16 = (path) => {
    const buf = fs.readFileSync(path);
    const headerLen = buf.readUInt16LE(8);
    const header = buf.toString('latin1', 10, 10 + headerLen);
    if (!header.includes("'<u2'")) throw new Error(`expected uint16 npy, got ${header}`);
    const start = 10 + headerLen;
    return new Uint16Array(buf.buffer.slice(buf.byteOffset + start, buf.byteOffset + buf.length));
};

const readPlyColumns = (path, wanted) => {
    const buf = fs.readFileSync(path);
    const end = buf.indexOf('end_header\n') + 'end_header\n'.length;
    const lines = buf.toString('latin1', 0, end).split('\n');
    const count = Number(lines.find((l) => l.startsWith('element vertex')).split(' ')[2]);
    const names = lines.filter((l) => l.startsWith('property float')).map((l) => l.split(' ')[2]);
    const view = new Float32Array(buf.buffer.slice(buf.byteOffset + end, buf.byteOffset + end + count * names.length * 4));
    const columns = {};
    for (const name of wanted) {
        const c = names.indexOf(name);
        const col = new Float32Array(count);
        for (let i = 0; i < count; ++i) col[i] = view[i * names.length + c];
        columns[name] = col;
    }
    return { count, columns };
};

const median = (values) => values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)];
// fn may return a teardown function; it runs after the measurement and is not timed
const time = async (fn, runs = 9) => {
    const run = async () => {
        const t = performance.now();
        const teardown = await fn();
        const elapsed = performance.now() - t;
        if (typeof teardown === 'function') await teardown();
        return elapsed;
    };
    await run();
    const samples = [];
    for (let i = 0; i < runs; ++i) samples.push(await run());
    return median(samples);
};
const fmt = (ms) => (ms < 10 ? ms.toFixed(2) : ms.toFixed(1));

const device = {
    buffers: new Set(),
    _vram: { sb: 0 },
    createBufferImpl: () => ({ allocate() {}, write() {}, destroy() {} })
};
const makeSplat = (instances) => ({
    instances,
    async updateState() {
        this.instances.flush();
    }
});

console.log(`node ${process.version}, ${os.cpus()[0].model.trim()}, ${Math.round(os.totalmem() / 2 ** 30)} GiB RAM`);

const labels = readNpyUint16(npyPath);
const { count: N, columns } = readPlyColumns(plyPath, ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2']);
if (labels.length !== N) throw new Error(`labels ${labels.length} != gaussians ${N}`);

// the editor's load-time Morton sort: positions at stride 4, order[row] = file row
const positions = new Float32Array(N * 4);
for (let i = 0; i < N; ++i) {
    positions[i * 4] = columns.x[i];
    positions[i * 4 + 1] = columns.y[i];
    positions[i * 4 + 2] = columns.z[i];
}
const order = new Uint32Array(N);
for (let i = 0; i < N; ++i) order[i] = i;
const sortMs = await time(() => {
    for (let i = 0; i < N; ++i) order[i] = i;
    sortMortonInterleaved(positions, order, 4);
}, 1);
console.log(`gaussians ${N}, Morton sort ${fmt(sortMs)} ms (editor load cost, not ours)`);

let index;
const buildMs = await time(() => {
    index = ObjectIndex.build(labels, order);
}, 5);
console.log(`ObjectIndex.build: ${fmt(buildMs)} ms, ${(index.byteSize / 2 ** 20).toFixed(2)} MiB, ${index.ids().length} ids`);

// pick objects across the size range, plus the yellowest one as the bowl candidate
const ids = index.ids();
const bySize = ids.slice().sort((a, b) => index.count(a) - index.count(b)).filter((id) => index.count(id) >= 500);
const yellow = (id) => {
    let sum = 0;
    const rows = index.rowsOf(id);
    for (let k = 0; k < rows.length; ++k) {
        const f = order[rows[k]];
        const r = 0.5 + 0.2820948 * columns.f_dc_0[f];
        const g = 0.5 + 0.2820948 * columns.f_dc_1[f];
        const b = 0.5 + 0.2820948 * columns.f_dc_2[f];
        sum += (r + g) / 2 - b;
    }
    return sum / rows.length;
};
const bowl = process.argv[4] ? Number(process.argv[4]) : bySize.slice().sort((a, b) => yellow(b) - yellow(a))[0];
const picks = [...new Set([bySize[0], bySize[Math.floor(bySize.length * 0.25)], bySize[Math.floor(bySize.length * 0.5)], bySize[Math.floor(bySize.length * 0.75)], bySize[bySize.length - 1], bowl])];

const source = new GaussianInstances(device, N);
const splat = makeSplat(source);
const priorId = bySize[Math.floor(bySize.length * 0.5)];
// a prior selection that is never the object being selected, so 'set' really replaces it
const priorRows = (id) => index.rowsOf(id === priorId ? bySize[1] : priorId);

// selection-state: baseline scans the labels for the rows, then SelectOp scans the instances
const scanRows = (id) => {
    const out = new Uint32Array(index.count(id));
    let n = 0;
    for (let row = 0; row < N; ++row) {
        if (labels[order[row]] === id) out[n++] = row;
    }
    return out;
};
const identityMs = await time(() => ObjectIndex.isIdentity(source));

console.log(`\nidentity check of an untouched layer: ${fmt(identityMs)} ms (paid once per query today; cache it)`);
console.log('\n| object | gaussians | runs | row span (K) | scan+SelectOp set | index+SelectObjectOp set | index+SelectObjectOp add | removed-layer map | fromSubset layer | layer MiB |');
console.log('|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
for (const id of picks) {
    const rows = index.rowsOf(id);
    const ranges = index.rangesOf(id);
    let runs = 0;
    ranges.forEachRun(() => runs++);
    const spanK = ((rows[rows.length - 1] - rows[0] + 1) / 1000).toFixed(0);

    // start every run from the same prior selection (another object), undone after
    const prior = new SelectObjectOp(splat, priorRows(id), 'add');
    await prior.do();
    // measured: build the op and apply it; undo is returned as untimed teardown
    const runSet = async (build) => {
        const op = build();
        await op.do();
        return () => op.undo();
    };
    const scanMs = await time(() => runSet(() => new SelectOp(splat, 'set', scanRows(id))));
    const setMs = await time(() => runSet(() => new SelectObjectOp(splat, index.instanceIndices(id, source), 'set')));
    await prior.undo();
    const addMs = await time(() => runSet(() => new SelectObjectOp(splat, index.instanceIndices(id, source), 'add')));

    // a layer that lost 1% of its instances is no longer the identity map
    const holed = new GaussianInstances(device, N);
    const holes = new Uint32Array(Math.floor(N / 100));
    for (let i = 0; i < holes.length; ++i) holes[i] = i * 100 + 50;
    holed.remove(IndexRanges.fromSortedIndices(holes));
    const mapMs = await time(() => index.instanceIndices(id, holed));

    let layer;
    const layerMs = await time(() => {
        layer = GaussianInstances.fromSubset(device, source, ranges);
    });
    console.log(`| ${id}${id === bowl ? ' (yellow candidate)' : ''} | ${rows.length} | ${runs} | ${spanK} | ${fmt(scanMs)} | ${fmt(setMs)} | ${fmt(addMs)} | ${fmt(mapMs)} | ${fmt(layerMs)} | ${(layer.byteSize / 2 ** 20).toFixed(1)} |`);
}

const perLayer = GaussianInstances.fromSubset(device, source, index.rangesOf(picks[0])).byteSize;
console.log(`\none layer-per-object over ${ids.length} ids: ${((perLayer * ids.length) / 2 ** 20).toFixed(0)} MiB of instance buffers (${(perLayer / 2 ** 20).toFixed(1)} MiB each), vs ${(index.byteSize / 2 ** 20).toFixed(1)} MiB for the index plus ${(source.byteSize / 2 ** 20).toFixed(1)} MiB for the single layer's instances`);
