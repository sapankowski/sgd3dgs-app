// SGD3DGS week-2 object panel: load a scene manifest (scene.json) plus its label
// array (object_id.npy), list the manifest's objects, and select one object's
// Gaussians through the editor's existing undoable selection command.
// Moving and undo are left entirely to the existing transform tools.

import { Button, Container, Label } from '@playcanvas/pcui';

import type { Events } from '../events';
import { PermutedChunkSource } from '../io';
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

        // container that will hold one button per object
        const list = new Container({ flex: true });

        // assemble the panel: header, status line, object list
        this.append(header);
        this.append(status);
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

        // select every Gaussian whose label equals objectId
        const selectObject = (obj: ManifestObject) => {
            // the editor selects within the active layer, so one must exist
            const splat = activeSplat();
            if (!splat || !labels) {
                status.text = 'Load a PLY and the labels first';
                return;
            }

            // the static data the layer was loaded from (one row per Gaussian in the file)
            const source = splat.resource.source;

            // label index = row in the PLY *file*, so the label count must equal the
            // file's Gaussian count; a mismatch means the wrong or a re-exported PLY
            if (labels.length !== source.meta.numGaussians) {
                status.text = `Label count ${labels.length} ≠ PLY count ${source.meta.numGaussians}`;
                return;
            }

            // on load the editor Morton-sorts a plain PLY for rendering speed
            // (editor-splat-resource.ts, upload). If it did, `order[row]` gives the
            // PLY file row that ended up at editor row `row`; otherwise rows are unchanged
            const order = source instanceof PermutedChunkSource ? source.order : null;

            // the layer's live instances; instance i shows static row sourceRow[i]
            // (identity after a fresh load; differs after delete/duplicate/separate)
            const { count, sourceRow } = splat.instances;

            // one byte per editor instance: 255 = "hit" (the format SelectOp expects), 0 = not hit
            const mask = new Uint8Array(count);

            // count how many Gaussians belong to the object, for the status line
            let hits = 0;

            // single pass over the instances; no Gaussian data is read or copied
            for (let i = 0; i < count; i++) {
                // editor instance -> static row
                const row = sourceRow[i];

                // static row -> PLY file row (= index into object_id.npy)
                const fileRow = order ? order[row] : row;

                // mark the instance if its Gaussian carries this object's label
                if (labels[fileRow] === obj.object_id) {
                    mask[i] = 255;
                    hits++;
                }
            }

            // existing editor command (editor.ts, 'select.mask'): wraps the mask in a
            // SelectOp, applies it to the active layer and records it for undo.
            // 'set' makes the selection equal to this object (replacing the old one)
            events.fire('select.mask', 'set', mask);

            // report what happened
            status.text = `${obj.name}: ${hits} Gaussians selected`;
        };

        // rebuild the list of object buttons from the manifest
        const showObjects = (objects: ManifestObject[]) => {
            // remove buttons from a previously loaded manifest
            list.clear();

            for (const obj of objects) {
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

                // keep the labels for later clicks
                labels = parsed;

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
