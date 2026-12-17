// SGD3DGS week-2 object panel: load a scene manifest (scene.json) plus its label
// array (object_id.npy), list the manifest's objects, and select one object's
// Gaussians through the editor's existing undoable selection command.
// Week 3: also answers 'objects.idOf' and 'objects.pick' so the object-click tool can
// select a whole object by clicking one of its Gaussians in the viewport, and holds
// the pick mode (single pixel or 5 x 5 vote) the tool reads.
// Week 4: label views to inspect the labels in the viewport - colour by object,
// object boundaries, unknown/background content and the selection - as a
// render-time recolouring (label-view.ts); the source colours are never changed.
// Moving and undo are left entirely to the existing transform tools.

import { Button, Container, Label } from '@playcanvas/pcui';
import { createChunkDataPool } from '@playcanvas/splat-transform';
import type { ChunkSource } from '@playcanvas/splat-transform';

import type { Events } from '../events';
import { PermutedChunkSource } from '../io';
import { LABEL_VIEW_MODES, defaultBoundaryCell, labelCodes, labelCodeStats, markBoundaries } from '../label-view';
import type { LabelViewMode } from '../label-view';
import { isReservedObjectId, ObjectIndex } from '../object-index';
import { PICK_RADIUS_VOTE } from '../pick-vote';
import { readUint16Npy } from '../sgd3dgs/npy';
import type { Splat } from '../splat';

// x, y, z of every static row (editor row order: a PermutedChunkSource reads
// through its Morton order), stride 3, read chunk by chunk from the retained
// source - the gpu holds the only other copy
const readPositions = async (source: ChunkSource) => {
    const { numGaussians, chunkSize, layouts } = source.meta;
    const positions = new Float32Array(numGaussians * 3);
    const pool = createChunkDataPool({ chunkSize });
    try {
        for (let chunkIndex = 0; chunkIndex * chunkSize < numGaussians; ++chunkIndex) {
            const count = Math.min(chunkSize, numGaussians - chunkIndex * chunkSize);
            const position = pool.acquire('position', layouts.position, count);
            try {
                await source.read({ chunkIndex, position });
                positions.set(new Float32Array(position.data, 0, count * 3), chunkIndex * chunkSize * 3);
            } finally {
                position.release();
            }
        }
    } finally {
        pool.trim(0);
    }
    return positions;
};

const LABEL_VIEW_TEXT: Record<LabelViewMode, string> = {
    off: 'View: normal',
    objects: 'View: objects',
    boundary: 'View: boundaries',
    unknown: 'View: unknown / background',
    selection: 'View: selection'
};

// the subset of a schema-0.1 manifest object this panel needs
// (full schema: schemas/scene-manifest-0.1.schema.json)
type ManifestObject = {
    object_id: number;
    name: string;
    movable: boolean;
};

class ObjectPanel extends Container {
    constructor(events: Events, args = {}) {
        // give the panel an id (for styling) and merge any caller-supplied options
        super({ ...args, id: 'object-panel' });

        // the label array for the loaded scene; labels[i] = object_id of Gaussian i
        let labels: Uint16Array | null = null;

        // header row, reusing the scene panel's existing header styling
        const header = new Container({ class: 'panel-header' });

        // header title text
        const title = new Label({ text: 'Objects', class: 'panel-header-label' });

        // button that opens the file picker
        const loadButton = new Button({ text: 'Load…' });

        // put the title and button into the header row
        header.append(title);
        header.append(loadButton);

        // one-line status / error message under the header
        const status = new Label({ text: 'Load scene.json + object_id.npy' });

        // click picking: one pixel, or a 5 x 5 weighted vote (pick-vote.ts); read by
        // 'select.object' through 'objects.pickRadius'
        let pickRadius = 0;
        const pickMode = new Button({ text: 'Pick: single pixel' });
        pickMode.on('click', () => {
            pickRadius = pickRadius ? 0 : PICK_RADIUS_VOTE;
            pickMode.text = pickRadius ? 'Pick: 5×5 vote' : 'Pick: single pixel';
        });
        events.function('objects.pickRadius', () => pickRadius);

        // week 4 experiment, off by default: skip Gaussians whose alpha at the
        // clicked pixel is below a threshold, so a nearly invisible Gaussian in
        // front of an object no longer wins the click
        const PICK_MIN_ALPHA = 0.1;
        let pickMinAlpha = 0;
        const faintMode = new Button({ text: 'Faint Gaussians: clickable' });
        const showFaintMode = () => {
            faintMode.text =
                pickMinAlpha > 0 ? `Faint Gaussians: skipped (α < ${pickMinAlpha})` : 'Faint Gaussians: clickable';
        };
        faintMode.on('click', () => {
            pickMinAlpha = pickMinAlpha ? 0 : PICK_MIN_ALPHA;
            showFaintMode();
        });
        events.function('objects.pickMinAlpha', () => pickMinAlpha);
        events.on('objects.setPickMinAlpha', (value: number) => {
            pickMinAlpha = value > 0 && value < 1 ? value : 0;
            showFaintMode();
        });

        // week 4: label views (label-view.ts), a render-time recolouring only -
        // the Gaussians' own colours, export and picking are untouched. The
        // button cycles the modes; 'labels.setViewMode' sets one directly
        let labelView: LabelViewMode = 'off';
        const viewButton = new Button({ text: LABEL_VIEW_TEXT.off });
        const viewStatus = new Label({ text: '' });

        // the controls stack like the object list below them
        const controls = new Container({ flex: true });
        controls.append(pickMode);
        controls.append(faintMode);
        controls.append(status);
        controls.append(viewButton);
        controls.append(viewStatus);

        // container that will hold one button per object
        const list = new Container({ flex: true });

        // assemble the panel: header, pick mode and status line, object list
        this.append(header);
        this.append(controls);
        this.append(list);

        // a hidden native file input; the "Load…" button clicks it programmatically
        const fileInput = document.createElement('input');
        fileInput.type = 'file'; // a file picker
        fileInput.multiple = true; // allow picking scene.json and object_id.npy together
        fileInput.accept = '.json,.npy'; // only offer manifest and label files

        // forward clicks on the visible button to the hidden input
        loadButton.on('click', () => fileInput.click());

        // helper: returns the editor's currently active splat layer (or null)
        const activeSplat = () => events.invoke('selection') as Splat | null;

        // objects of the loaded manifest, by object_id (for click lookups)
        const objectsById = new Map<number, ManifestObject>();

        // one ObjectIndex per loaded resource, built lazily on first use (about
        // 7 ms for 1.27 M Gaussians) and dropped whenever new labels are loaded
        let indexes = new WeakMap<object, ObjectIndex>();

        // the ObjectIndex of `splat`'s resource, or an error message if the labels
        // cannot be used with this layer
        const objectIndexFor = (splat: Splat): ObjectIndex | string => {
            if (!labels) {
                return 'Load scene.json + object_id.npy first';
            }

            // the static data the layer was loaded from (one row per Gaussian in the file)
            const source = splat.resource.source;

            // label index = row in the PLY *file*, so the label count must equal the
            // file's Gaussian count; a mismatch means the wrong or a re-exported PLY
            if (labels.length !== source.meta.numGaussians) {
                return `Label count ${labels.length} ≠ PLY count ${source.meta.numGaussians}`;
            }

            let index = indexes.get(source);
            if (!index) {
                // on load the editor Morton-sorts a plain PLY for rendering speed
                // (editor-splat-resource.ts, upload). If it did, `order[row]` gives the
                // PLY file row that ended up at editor row `row`; otherwise rows are unchanged
                const order = source instanceof PermutedChunkSource ? source.order : undefined;
                index = ObjectIndex.build(labels, order);
                indexes.set(source, index);
            }
            return index;
        };

        // ---- label views -------------------------------------------------------
        // manifest object ids in manifest order: their slot picks the view colour
        let listedIds: number[] = [];
        // every new code array gets a new version, so the renderer re-uploads it
        let codesVersion = 0;
        // bumped when labels are reloaded, so a boundary pass still running for
        // the old labels does not publish its result
        let generation = 0;
        // null: defaultBoundaryCell (0.5% of the listed objects' robust bounds diagonal)
        let boundaryCell: number | null = null;
        type Codes = {
            version: number;
            bytes: Uint8Array;
            words: Uint32Array;
            numRows: number;
            boundary: 'none' | 'pending' | 'done' | 'failed';
            positions?: Float32Array;
            cell?: number;
            boundaryCount?: number;
            boundaryMs?: number;
            error?: string;
        };
        let codesBySource = new WeakMap<object, Codes>();

        const updateViewStatus = () => {
            const splat = activeSplat();
            const codes = splat && codesFor(splat, false);
            const n = (v: number) => v.toLocaleString('en-US');
            if (labelView === 'off' || labelView === 'selection') {
                viewStatus.text = '';
            } else if (!codes) {
                viewStatus.text = 'Load labels for this layer to use this view';
            } else if (labelView === 'boundary' && codes.boundary !== 'done') {
                viewStatus.text =
                    codes.boundary === 'failed' ? `Boundaries failed: ${codes.error}` : 'Finding boundaries…';
            } else {
                const s = labelCodeStats(codes.bytes, codes.numRows);
                viewStatus.text =
                    labelView === 'objects'
                        ? `${n(s.objects)} in objects · ${n(s.unknown)} unknown · ${n(s.background)} background`
                        : labelView === 'unknown'
                          ? `${n(s.unknown)} unknown (magenta) · ${n(s.background)} background (amber)`
                          : `${n(s.boundary)} boundary Gaussians · cell ${codes.cell.toPrecision(3)} · ${Math.round(codes.boundaryMs)} ms`;
            }
        };

        // reads the layer's positions once, then marks the boundary band
        const computeBoundaries = async (source: ChunkSource, codes: Codes) => {
            const started = generation;
            codes.boundary = 'pending';
            updateViewStatus();
            try {
                const t0 = performance.now();
                codes.positions ??= await readPositions(source);
                if (started !== generation) return;
                const cell = boundaryCell ?? defaultBoundaryCell(codes.bytes, codes.positions, codes.numRows);
                codes.boundaryCount = markBoundaries(codes.bytes, codes.positions, codes.numRows, cell);
                codes.cell = cell;
                codes.boundaryMs = performance.now() - t0;
                codes.boundary = 'done';
                codes.version = ++codesVersion;
                events.fire('labels.codesChanged');
            } catch (err) {
                codes.boundary = 'failed';
                codes.error = (err as Error).message;
            }
            updateViewStatus();
        };

        // the label class bytes of `splat`'s resource, built on first use; with
        // `ensureBoundaries` the boundary view's band is started if missing
        function codesFor(splat: Splat, ensureBoundaries = true): Codes | null {
            const index = objectIndexFor(splat);
            if (typeof index === 'string') return null;
            const source = splat.resource.source;
            let codes = codesBySource.get(source);
            if (!codes) {
                const bytes = labelCodes(index, listedIds);
                codes = {
                    version: ++codesVersion,
                    bytes,
                    words: new Uint32Array(bytes.buffer),
                    numRows: index.numRows,
                    boundary: 'none'
                };
                codesBySource.set(source, codes);
            }
            if (ensureBoundaries && labelView === 'boundary' && codes.boundary === 'none') {
                computeBoundaries(source, codes);
            }
            return codes;
        }

        const setLabelView = (mode: LabelViewMode) => {
            if (!LABEL_VIEW_MODES.includes(mode) || mode === labelView) return;
            labelView = mode;
            viewButton.text = LABEL_VIEW_TEXT[mode];
            const splat = activeSplat();
            if (splat) codesFor(splat);
            updateViewStatus();
            events.fire('labels.viewMode', mode);
        };
        viewButton.on('click', () => {
            setLabelView(LABEL_VIEW_MODES[(LABEL_VIEW_MODES.indexOf(labelView) + 1) % LABEL_VIEW_MODES.length]);
        });

        // read by the renderer every frame (projected-splat-renderer.ts)
        events.function('labels.viewMode', () => labelView);
        events.on('labels.setViewMode', (mode: LabelViewMode) => setLabelView(mode));
        events.function('labels.codes', (splat: Splat) => {
            const codes = codesFor(splat);
            return codes ? { version: codes.version, words: codes.words } : null;
        });
        // the boundary grid cell in scene units, or null for the default; the
        // band is recomputed from the positions already read
        events.on('labels.setBoundaryCell', (cell: number | null) => {
            boundaryCell = cell && cell > 0 ? cell : null;
            const splat = activeSplat();
            const codes = splat && codesFor(splat, false);
            if (codes && codes.boundary !== 'pending') codes.boundary = 'none';
            if (splat) codesFor(splat);
            updateViewStatus();
        });
        // counts for the active layer, for tests and reports
        events.function('labels.stats', () => {
            const splat = activeSplat();
            const codes = splat && codesFor(splat, false);
            if (!codes) return null;
            return {
                mode: labelView,
                ...labelCodeStats(codes.bytes, codes.numRows),
                boundaryState: codes.boundary,
                boundaryCell: codes.cell ?? null,
                boundaryMs: codes.boundaryMs ?? null
            };
        });

        // select every Gaussian whose label equals obj.object_id (object-list button)
        const selectObject = (obj: ManifestObject) => {
            // the editor selects within the active layer, so one must exist
            const splat = activeSplat();
            if (!splat) {
                status.text = 'Load a PLY first';
                return;
            }

            const index = objectIndexFor(splat);
            if (typeof index === 'string') {
                status.text = index;
                return;
            }

            // editor.ts 'select.objectInstances': the indices are mapped and the undoable
            // 'set' op is built in its command slot, so it replaces whatever selection the
            // commands queued ahead of it (e.g. another object button) leave behind
            events
                .invoke<Promise<void>>('select.objectInstances', (target: Splat) => {
                    const targetIndex = objectIndexFor(target);
                    if (typeof targetIndex === 'string') {
                        status.text = targetIndex;
                        return null;
                    }
                    const instances = targetIndex.instanceIndices(obj.object_id, target.instances);
                    status.text = `${obj.name}: ${instances.length} Gaussians selected`;
                    return instances;
                })
                .catch((err: Error) => {
                    status.text = `Selection failed: ${err.message}`;
                });
        };

        // The selectable object a viewport pick landed on: the id of the clicked
        // instance when the manifest lists it as movable, else null. Pure lookup,
        // used by the click vote ('select.object') for every pixel it reads.
        events.function('objects.idOf', (splat: Splat, instance: number) => {
            const index = objectIndexFor(splat);
            if (typeof index === 'string') {
                return null;
            }

            const id = index.idOfInstance(instance, splat.instances);
            return !isReservedObjectId(id) && objectsById.get(id)?.movable ? id : null;
        });

        // click-to-object lookup used by the object-click tool (editor.ts,
        // 'select.object'): given the editor instance the user clicked, return the
        // ascending instance indices of its whole object, or null when the click
        // should clear the selection (no labels, a reserved or unlisted id, or a
        // non-movable object). Pure lookup: no per-Gaussian scan of the labels.
        //
        // SGD3DGS: this is the single-pixel MVP. A weighted neighbourhood vote only
        // changes how `instance` is chosen in editor.ts; this lookup stays the same.
        events.function('objects.pick', (splat: Splat, instance: number) => {
            const index = objectIndexFor(splat);
            if (typeof index === 'string') {
                status.text = index;
                return null;
            }

            const id = index.idOfInstance(instance, splat.instances);
            const obj = objectsById.get(id);
            if (isReservedObjectId(id) || !obj || !obj.movable) {
                status.text = `No object under cursor (label ${id})`;
                return null;
            }

            const instances = index.instanceIndices(id, splat.instances);
            status.text = `${obj.name}: ${instances.length} Gaussians selected`;
            return instances;
        });

        // rebuild the list of object buttons from the manifest
        const showObjects = (objects: (Omit<ManifestObject, 'movable'> & { movable?: boolean })[]) => {
            // remove buttons from a previously loaded manifest
            list.clear();
            objectsById.clear();

            for (const entry of objects) {
                // the schema defaults an omitted `movable` to true; JSON.parse does not
                const obj = { ...entry, movable: entry.movable ?? true };
                objectsById.set(obj.object_id, obj);

                // one button per object, labelled "name (#id)"
                const button = new Button({ text: `${obj.name} (#${obj.object_id})` });

                // non-movable objects are listed but cannot be picked
                button.enabled = obj.movable;

                // clicking the button selects that object's Gaussians
                button.on('click', () => selectObject(obj));

                // add the button to the list
                list.append(button);
            }
        };

        // runs after the user picks files in the file dialog
        fileInput.addEventListener('change', async () => {
            // turn the FileList into a normal array
            const files = Array.from(fileInput.files ?? []);

            // find the manifest and label file by extension
            const jsonFile = files.find((f) => f.name.endsWith('.json'));
            const npyFile = files.find((f) => f.name.endsWith('.npy'));

            // reset the input so picking the same files again still fires 'change'
            fileInput.value = '';

            // both files are required
            if (!jsonFile || !npyFile) {
                status.text = 'Pick both scene.json and object_id.npy';
                return;
            }

            try {
                // read and parse the manifest JSON
                const manifest = JSON.parse(await jsonFile.text());

                // read the label file's raw bytes and parse them into a Uint16Array
                const parsed = readUint16Npy(await npyFile.arrayBuffer());

                // the manifest records how many labels it expects; check the file agrees
                if (manifest.labels?.gaussian_count !== parsed.length) {
                    throw new Error(
                        `manifest expects ${manifest.labels?.gaussian_count} labels, file has ${parsed.length}`
                    );
                }

                // keep the labels for later clicks; indexes built from the old ones are stale
                labels = parsed;
                indexes = new WeakMap();

                // build one button per manifest object
                showObjects(manifest.objects ?? []);

                // label view codes of the old labels are stale; colours follow manifest order
                generation++;
                codesBySource = new WeakMap();
                listedIds = (manifest.objects ?? []).map((o: ManifestObject) => o.object_id);
                events.fire('labels.codesChanged');

                // show which method produced the labels (week-2 stretch goal)
                status.text = `${manifest.objects?.length ?? 0} objects · labels by ${manifest.labels?.method ?? 'unknown'}`;
                const splat = activeSplat();
                if (splat) codesFor(splat);
                updateViewStatus();
            } catch (err) {
                // invalid JSON, wrong dtype, wrong count, etc.
                status.text = `Load failed: ${(err as Error).message}`;
            }
        });
    }
}

export { ObjectPanel };
