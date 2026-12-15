// SGD3DGS week 4: validate a completed label artifact (scene.json + object_id.npy)
// before the editor uses it. Every check runs before anything is applied, so an
// invalid artifact never replaces labels that are already loaded.
//
// The checks follow docs/DATA_FORMAT.md and schemas/scene-manifest-0.1.schema.json:
//   manifest  - schema 0.1, has a labels block, format npy-uint16, counts agree
//   labels    - the .npy is a 1-D uint16 array (see npy.ts)
//   checksum  - SHA-256 of the .npy bytes equals labels.sha256
//   counts    - array length equals labels.gaussian_count and source.gaussian_count
//   objects   - every label value is background, reserved, or an object in the manifest
//   layer     - the loaded PLY layer has as many Gaussians as there are labels
//
// The module has no UI and no editor imports, so it runs in the Node test harness.

import { readUint16Npy } from './npy';

// ids from DATA_FORMAT.md section 3
const BACKGROUND_ID = 0;
const OBJECT_ID_MAX = 65533;
const AMBIGUOUS_ID = 65534;
const UNKNOWN_ID = 65535;

type StepId = 'manifest' | 'labels' | 'checksum' | 'counts' | 'objects' | 'layer';
type StepState = 'running' | 'ok' | 'skipped' | 'failed';

// display order and titles of the steps, shared with the panel
const STEPS: { id: StepId; title: string }[] = [
    { id: 'manifest', title: 'Manifest' },
    { id: 'labels', title: 'Label array' },
    { id: 'checksum', title: 'Label checksum' },
    { id: 'counts', title: 'Gaussian counts' },
    { id: 'objects', title: 'Object ids' },
    { id: 'layer', title: 'Loaded PLY' }
];

// the subset of a schema-0.1 manifest object the editor uses
type ManifestObject = {
    object_id: number;
    name: string;
    movable: boolean;
};

// the manifest fields this module reads; JSON values are checked before use
type Manifest = {
    schema_version?: unknown;
    source?: { path?: string; gaussian_count?: unknown };
    labels?: {
        path?: string;
        sha256?: string;
        format?: unknown;
        gaussian_count?: unknown;
        method?: string;
    } | null;
    objects?: ManifestObject[];
};

// an import failure: which step failed, what is wrong, and how to fix it
class LabelImportError extends Error {
    step: StepId;

    hint: string;

    constructor(step: StepId, message: string, hint: string) {
        super(message);
        this.name = 'LabelImportError';
        this.step = step;
        this.hint = hint;
    }
}

type LabelImportInput = {
    manifestText: string;
    npyBuffer: ArrayBuffer;
    npyName: string;
    // Gaussian count and file name of the active PLY layer, or null if none is loaded
    layer: { count: number; name: string } | null;
    // reports each step as it starts and ends; detail is a short result text
    onStep?: (step: StepId, state: StepState, detail?: string) => void;
    // hex SHA-256 of the bytes, or null when hashing is unavailable (tests can inject one)
    sha256?: (buffer: ArrayBuffer) => Promise<string | null>;
};

type LabelImportResult = {
    labels: Uint16Array;
    objects: ManifestObject[];
    method: string;
    // Gaussians per manifest object id
    objectCounts: Map<number, number>;
    // non-fatal findings shown to the user after a successful import
    warnings: string[];
};

// WebCrypto needs a secure context (https or localhost); elsewhere skip the check
const webCryptoSha256 = async (buffer: ArrayBuffer): Promise<string | null> => {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) {
        return null;
    }
    const digest = new Uint8Array(await subtle.digest('SHA-256', buffer));
    return Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
};

const basename = (path: string) => path.split(/[\\/]/).pop() ?? path;

const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

// parse and check the manifest fields the import depends on
const checkManifest = (text: string) => {
    let manifest: Manifest;
    try {
        manifest = JSON.parse(text);
    } catch (err) {
        throw new LabelImportError('manifest', `scene.json is not valid JSON (${(err as Error).message})`, 'Pick the scene.json written by the label converter.');
    }

    if (manifest?.schema_version !== '0.1') {
        throw new LabelImportError('manifest', `unsupported schema_version '${manifest?.schema_version}'`, 'The editor reads schema 0.1 manifests.');
    }

    const labels = manifest.labels;
    if (!labels) {
        throw new LabelImportError('manifest', 'scene.json has no labels block', 'This is a source-only manifest. Pick the scene.json from a converted label package.');
    }
    if (labels.format !== 'npy-uint16') {
        throw new LabelImportError('manifest', `labels.format is '${labels.format}', expected 'npy-uint16'`, 'Convert method output with the label converter first.');
    }
    if (!isCount(labels.gaussian_count) || !isCount(manifest.source?.gaussian_count)) {
        throw new LabelImportError('manifest', 'labels.gaussian_count or source.gaussian_count is missing', 'Regenerate the manifest with the label converter.');
    }
    if (labels.gaussian_count !== manifest.source.gaussian_count) {
        throw new LabelImportError('manifest', `labels describe ${labels.gaussian_count} Gaussians but the source has ${manifest.source.gaussian_count}`, 'The labels were made for a different PLY.');
    }

    const objects: ManifestObject[] = manifest.objects ?? [];
    const seen = new Set<number>();
    for (const obj of objects) {
        if (!Number.isInteger(obj.object_id) || obj.object_id < 1 || obj.object_id > OBJECT_ID_MAX) {
            throw new LabelImportError('manifest', `object '${obj.name}' has object_id ${obj.object_id}, outside 1..${OBJECT_ID_MAX}`, '0, 65534 and 65535 are reserved.');
        }
        if (seen.has(obj.object_id)) {
            throw new LabelImportError('manifest', `object_id ${obj.object_id} is listed twice`, 'Each object needs its own id.');
        }
        seen.add(obj.object_id);
    }

    return { manifest, objects };
};

const validateLabelArtifact = async (input: LabelImportInput): Promise<LabelImportResult> => {
    const { npyBuffer, npyName, layer } = input;
    const onStep = input.onStep ?? (() => undefined);
    const sha256 = input.sha256 ?? webCryptoSha256;
    const warnings: string[] = [];

    // the step being run, so an unexpected error is reported against it
    let current: StepId = 'manifest';
    const begin = (step: StepId) => {
        current = step;
        onStep(step, 'running');
    };

    try {
        // 1. manifest
        begin('manifest');
        const { manifest, objects } = checkManifest(input.manifestText);
        const expected = manifest.labels.gaussian_count as number;
        const labelsPath = String(manifest.labels.path ?? '');
        if (labelsPath && basename(labelsPath) !== npyName) {
            warnings.push(`scene.json names '${basename(labelsPath)}', you picked '${npyName}'`);
        }
        onStep('manifest', 'ok', `${objects.length} objects · ${manifest.labels.method ?? 'unknown method'}`);

        // 2. the .npy array itself
        begin('labels');
        let labels: Uint16Array;
        try {
            labels = readUint16Npy(npyBuffer);
        } catch (err) {
            throw new LabelImportError('labels', `${npyName}: ${(err as Error).message}`, 'object_id.npy must be a 1-D uint16 array.');
        }
        onStep('labels', 'ok', `uint16 × ${labels.length}`);

        // 3. checksum: proves the .npy is the file the manifest describes
        begin('checksum');
        const want = String(manifest.labels.sha256 ?? '').toLowerCase();
        const got = await sha256(npyBuffer);
        if (got === null) {
            warnings.push('label checksum not verified (WebCrypto needs https or localhost)');
            onStep('checksum', 'skipped', 'needs https or localhost');
        } else if (got !== want) {
            throw new LabelImportError('checksum', `${npyName} has SHA-256 ${got.slice(0, 12)}…, scene.json expects ${want.slice(0, 12)}…`, 'The label file does not belong to this scene.json. Pick both files from the same package.');
        } else {
            onStep('checksum', 'ok', `${got.slice(0, 12)}…`);
        }

        // 4. counts: one label per Gaussian of the source PLY
        begin('counts');
        if (labels.length !== expected) {
            throw new LabelImportError('counts', `${npyName} has ${labels.length} labels, scene.json expects ${expected}`, 'Labels and manifest come from different runs.');
        }
        onStep('counts', 'ok', `${expected} Gaussians`);

        // 5. object ids: histogram of label values in one pass
        begin('objects');
        const histogram = new Uint32Array(65536);
        for (let i = 0; i < labels.length; i++) {
            histogram[labels[i]]++;
        }
        const known = new Set(objects.map(o => o.object_id));
        const unknownIds: number[] = [];
        for (let id = 1; id <= OBJECT_ID_MAX; id++) {
            if (histogram[id] > 0 && !known.has(id)) {
                unknownIds.push(id);
            }
        }
        if (unknownIds.length > 0) {
            const shown = unknownIds.slice(0, 5).join(', ') + (unknownIds.length > 5 ? ', …' : '');
            throw new LabelImportError('objects', `label values ${shown} are not objects in scene.json`, 'Every non-reserved label value needs an entry in objects.');
        }
        const objectCounts = new Map<number, number>();
        for (const obj of objects) {
            objectCounts.set(obj.object_id, histogram[obj.object_id]);
            if (histogram[obj.object_id] === 0) {
                warnings.push(`object '${obj.name}' (#${obj.object_id}) has no Gaussians`);
            }
        }
        const reserved = histogram[AMBIGUOUS_ID] + histogram[UNKNOWN_ID];
        const labelled = labels.length - histogram[BACKGROUND_ID] - reserved;
        onStep('objects', 'ok', `${labelled} labelled · ${histogram[BACKGROUND_ID]} background${reserved ? ` · ${reserved} reserved` : ''}`);

        // 6. the PLY currently loaded in the editor
        begin('layer');
        if (!layer) {
            warnings.push('no PLY loaded yet; its count is checked when you select');
            onStep('layer', 'skipped', 'no PLY loaded');
        } else if (layer.count !== labels.length) {
            throw new LabelImportError('layer', `'${layer.name}' has ${layer.count} Gaussians, the labels describe ${labels.length}`, 'Load the PLY named in scene.json source.path, or the labels for this PLY.');
        } else {
            const sourceName = basename(String(manifest.source.path ?? ''));
            if (sourceName && sourceName !== layer.name) {
                warnings.push(`scene.json names '${sourceName}', the loaded layer is '${layer.name}'`);
            }
            onStep('layer', 'ok', `${layer.name} · ${layer.count}`);
        }

        return { labels, objects, method: manifest.labels.method ?? 'unknown', objectCounts, warnings };
    } catch (err) {
        const error = err instanceof LabelImportError ? err : new LabelImportError(current, (err as Error).message, 'Unexpected error; see the browser console.');
        onStep(error.step, 'failed', error.message);
        throw error;
    }
};

export { STEPS, LabelImportError, validateLabelArtifact };
export type { ManifestObject, StepId, StepState, LabelImportResult };
