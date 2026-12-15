// Checks for the week-4 label artifact import (src/sgd3dgs/label-artifact.ts):
// one valid artifact and every rejection the object panel can show.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { LabelImportError, validateLabelArtifact } from './.build/src/sgd3dgs/label-artifact.js';

// build .npy bytes for a 1-D array (format version 1.0, header padded to 64 bytes)
const npy = (descr, values) => {
    const itemSize = descr === '|b1' ? 1 : 2;
    let header = `{'descr': '${descr}', 'fortran_order': False, 'shape': (${values.length},), }`;
    header += ' '.repeat(64 - ((10 + header.length + 1) % 64)) + '\n';
    const bytes = new Uint8Array(10 + header.length + values.length * itemSize);
    bytes.set([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 1, 0]);
    new DataView(bytes.buffer).setUint16(8, header.length, true);
    bytes.set(new TextEncoder().encode(header), 10);
    const data = new DataView(bytes.buffer, 10 + header.length);
    values.forEach((v, i) => (itemSize === 1 ? data.setUint8(i, v) : data.setUint16(i * 2, v, true)));
    return bytes.buffer;
};

const sha256 = buffer => createHash('sha256').update(new Uint8Array(buffer)).digest('hex');

// 6 Gaussians: background, the bowl (#1), one unknown (65535)
const LABELS = [0, 1, 1, 0, 65535, 1];

const manifestFor = (buffer, patch = {}) => ({
    schema_version: '0.1',
    source: { path: 'point_cloud.ply', gaussian_count: LABELS.length },
    labels: {
        path: 'object_id.npy',
        sha256: sha256(buffer),
        format: 'npy-uint16',
        gaussian_count: LABELS.length,
        method: 'gaussian-grouping'
    },
    objects: [{ object_id: 1, name: 'yellow bowl', movable: true }],
    ...patch
});

// run the import and record the step states it reports
const run = async ({ buffer = npy('<u2', LABELS), manifest, layer = { count: LABELS.length, name: 'point_cloud.ply' } } = {}) => {
    const steps = [];
    const promise = validateLabelArtifact({
        manifestText: typeof manifest === 'string' ? manifest : JSON.stringify(manifest ?? manifestFor(buffer)),
        npyBuffer: buffer,
        npyName: 'object_id.npy',
        layer,
        onStep: (step, state) => steps.push(`${step}:${state}`),
        sha256: async b => sha256(b)
    });
    return { promise, steps };
};

// assert the import is rejected at `step` with a message matching `pattern`
const rejects = async (args, step, pattern) => {
    const { promise, steps } = await run(args);
    await assert.rejects(promise, (err) => {
        assert.ok(err instanceof LabelImportError);
        assert.equal(err.step, step);
        assert.match(err.message, pattern);
        assert.ok(err.hint.length > 0);
        return true;
    });
    assert.equal(steps.at(-1), `${step}:failed`);
};

const labelArtifactChecks = {
    async 'label import accepts a valid artifact and counts objects'() {
        const { promise, steps } = await run();
        const result = await promise;
        assert.deepEqual(Array.from(result.labels), LABELS);
        assert.equal(result.objectCounts.get(1), 3);
        assert.equal(result.method, 'gaussian-grouping');
        assert.deepEqual(result.warnings, []);
        assert.deepEqual(steps.filter(s => s.endsWith(':ok')).length, 6);
    },

    async 'label import skips the layer check when no PLY is loaded'() {
        const { promise, steps } = await run({ layer: null });
        const result = await promise;
        assert.ok(steps.includes('layer:skipped'));
        assert.match(result.warnings[0], /no PLY loaded/);
    },

    async 'label import rejects a raw Boolean mask.npy'() {
        const buffer = npy('|b1', [0, 1, 1, 0, 0, 1]);
        await rejects({ buffer, manifest: manifestFor(buffer) }, 'labels', /expected dtype '<u2'/);
    },

    async 'label import rejects a label file with the wrong checksum'() {
        const other = npy('<u2', [0, 1, 1, 0, 0, 0]);
        await rejects({ manifest: manifestFor(other) }, 'checksum', /SHA-256/);
    },

    async 'label import rejects a label count that differs from the manifest'() {
        const buffer = npy('<u2', LABELS.slice(0, 5));
        await rejects({ buffer, manifest: manifestFor(buffer) }, 'counts', /has 5 labels, scene\.json expects 6/);
    },

    async 'label import rejects labels for a different loaded PLY'() {
        await rejects({ layer: { count: 1266122, name: 'other.ply' } }, 'layer', /1266122 Gaussians, the labels describe 6/);
    },

    async 'label import rejects label values missing from the manifest'() {
        const buffer = npy('<u2', [0, 1, 2, 0, 0, 1]);
        await rejects({ buffer, manifest: manifestFor(buffer) }, 'objects', /label values 2 are not objects/);
    },

    async 'label import rejects a source-only manifest'() {
        const buffer = npy('<u2', LABELS);
        await rejects({ buffer, manifest: manifestFor(buffer, { labels: null }) }, 'manifest', /no labels block/);
    },

    async 'label import rejects invalid JSON'() {
        await rejects({ manifest: '{ not json' }, 'manifest', /not valid JSON/);
    }
};

export { labelArtifactChecks };
