// SGD3DGS week-2 object panel: load a scene manifest (scene.json) plus its label
// array (object_id.npy), list the manifest's objects, and select one object's
// Gaussians through the editor's existing undoable selection command.
// Week 3: also answers 'objects.idOf' and 'objects.pick' so the object-click tool can
// select a whole object by clicking one of its Gaussians in the viewport, and holds
// the pick mode (single pixel or 5 x 5 vote) the tool reads.
// Moving and undo are left entirely to the existing transform tools.

import { Button, Container, Label } from '@playcanvas/pcui';

import type { Events } from '../events';
import { PermutedChunkSource } from '../io';
import { isReservedObjectId, ObjectIndex } from '../object-index';
import { PICK_RADIUS_VOTE } from '../pick-vote';
import { readUint16Npy } from '../sgd3dgs/npy';
import type { Splat } from '../splat';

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

        // the pick mode and the status line stack like the object list below them
        const controls = new Container({ flex: true });
        controls.append(pickMode);
        controls.append(status);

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

                // show which method produced the labels (week-2 stretch goal)
                status.text = `${manifest.objects?.length ?? 0} objects · labels by ${manifest.labels?.method ?? 'unknown'}`;
            } catch (err) {
                // invalid JSON, wrong dtype, wrong count, etc.
                status.text = `Load failed: ${(err as Error).message}`;
            }
        });
    }
}

export { ObjectPanel };
