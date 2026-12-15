// SGD3DGS week-2 object panel: load a scene manifest (scene.json) plus its label
// array (object_id.npy), list the manifest's objects, and select one object's
// Gaussians through the editor's existing undoable selection command.
// Week 3: also answers 'objects.pick' so the object-click tool can select a
// whole object by clicking one of its Gaussians in the viewport.
// Week 4: importing a label artifact shows a progress bar and one row per
// validation step (sgd3dgs/label-artifact.ts). An invalid artifact is rejected
// with the failed step, the reason and a hint, and the previous labels stay.
// Moving and undo are left entirely to the existing transform tools.

import { Button, Container, Label } from '@playcanvas/pcui';

import type { Events } from '../events';
import { PermutedChunkSource } from '../io';
import { LabelImportError, STEPS, validateLabelArtifact } from '../sgd3dgs/label-artifact';
import type { ManifestObject, StepId, StepState } from '../sgd3dgs/label-artifact';
import type { Splat } from '../splat';

// symbol shown in front of each validation step
const STATE_ICON: Record<StepState | 'pending', string> = {
    pending: '○',
    running: '…',
    ok: '✓',
    skipped: '–',
    failed: '✗'
};

// read a File into memory, reporting the fraction read so far
const readWithProgress = async (file: File, onProgress: (bytes: number) => void): Promise<ArrayBuffer> => {
    const reader = file.stream().getReader();
    const out = new Uint8Array(file.size);
    let offset = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        out.set(value, offset);
        offset += value.length;
        onProgress(offset);
    }
    return out.buffer;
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

        // import progress: a bar for reading the files, then one row per check
        const importBox = new Container({ class: 'object-import', hidden: true });
        const bar = new Container({ class: 'object-import-bar' });
        const barFill = document.createElement('div');
        barFill.className = 'object-import-bar-fill';
        bar.dom.appendChild(barFill);
        importBox.append(bar);
        const stepRows = new Map<StepId, Label>();
        for (const step of STEPS) {
            const row = new Label({ class: ['object-import-step', 'pending'] });
            stepRows.set(step.id, row);
            importBox.append(row);
        }

        // error box: failed step, what is wrong, how to fix it
        const errorBox = new Container({ class: 'object-import-error', hidden: true });
        const errorTitle = new Label({ class: 'object-import-error-title' });
        const errorMessage = new Label({ class: 'object-import-error-message' });
        const errorHint = new Label({ class: 'object-import-error-hint' });
        errorBox.append(errorTitle);
        errorBox.append(errorMessage);
        errorBox.append(errorHint);

        // non-fatal findings of the last successful import
        const warningList = new Container({ class: 'object-import-warnings', hidden: true });

        // container that will hold one button per object
        const list = new Container({ flex: true });

        // assemble the panel: header, status line, import progress, errors, object list
        this.append(header);
        this.append(status);
        this.append(importBox);
        this.append(errorBox);
        this.append(warningList);
        this.append(list);

        const setBar = (fraction: number) => {
            barFill.style.width = `${Math.round(Math.min(1, fraction) * 100)}%`;
        };

        const setStep = (id: StepId, state: StepState | 'pending', detail = '') => {
            const row = stepRows.get(id);
            const title = STEPS.find(s => s.id === id).title;
            row.text = `${STATE_ICON[state]} ${title}${detail ? ` — ${detail}` : ''}`;
            row.class.remove('pending', 'running', 'ok', 'skipped', 'failed');
            row.class.add(state);
        };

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

        // a function mapping an editor instance index of `splat` to its PLY file
        // row (= index into object_id.npy), or an error message if the labels
        // cannot be used with this layer
        const fileRowMapper = (splat: Splat): ((instance: number) => number) | string => {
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

            // on load the editor Morton-sorts a plain PLY for rendering speed
            // (editor-splat-resource.ts, upload). If it did, `order[row]` gives the
            // PLY file row that ended up at editor row `row`; otherwise rows are unchanged
            const order = source instanceof PermutedChunkSource ? source.order : null;

            // the layer's live instances; instance i shows static row sourceRow[i]
            // (identity after a fresh load; differs after delete/duplicate/separate)
            const { sourceRow } = splat.instances;

            // editor instance -> static row -> PLY file row
            return (instance: number) => {
                const row = sourceRow[instance];
                return order ? order[row] : row;
            };
        };

        // build a selection mask of every Gaussian in `splat` labelled objectId.
        // one byte per editor instance: 255 = "hit" (the format SelectOp expects)
        const buildObjectMask = (splat: Splat, objectId: number, toFileRow: (instance: number) => number) => {
            const { count } = splat.instances;
            const mask = new Uint8Array(count);

            // count how many Gaussians belong to the object, for the status line
            let hits = 0;

            // single pass over the instances; no Gaussian data is read or copied
            for (let i = 0; i < count; i++) {
                if (labels[toFileRow(i)] === objectId) {
                    mask[i] = 255;
                    hits++;
                }
            }

            return { mask, hits };
        };

        // select every Gaussian whose label equals obj.object_id (object-list button)
        const selectObject = (obj: ManifestObject) => {
            // the editor selects within the active layer, so one must exist
            const splat = activeSplat();
            if (!splat) {
                status.text = 'Load a PLY first';
                return;
            }

            const toFileRow = fileRowMapper(splat);
            if (typeof toFileRow === 'string') {
                status.text = toFileRow;
                return;
            }

            const { mask, hits } = buildObjectMask(splat, obj.object_id, toFileRow);

            // existing editor command (editor.ts, 'select.mask'): wraps the mask in a
            // SelectOp, applies it to the active layer and records it for undo.
            // 'set' makes the selection equal to this object (replacing the old one)
            events.fire('select.mask', 'set', mask);

            // report what happened
            status.text = `${obj.name}: ${hits} Gaussians selected`;
        };

        // click-to-object lookup used by the object-click tool (editor.ts,
        // 'select.object'): given the Gaussian the user clicked, return the mask
        // of its whole object, or null when the click should clear the selection
        // (no labels, unlabelled/background Gaussian, or a non-movable object).
        //
        // SGD3DGS: this is the single-pixel MVP. Person 2's picking work (weighted
        // neighbourhood vote, ambiguity handling) replaces how `instance` is chosen
        // in editor.ts; this lookup stays the same.
        events.function('objects.pick', (splat: Splat, instance: number) => {
            const toFileRow = fileRowMapper(splat);
            if (typeof toFileRow === 'string') {
                status.text = toFileRow;
                return null;
            }

            const obj = objectsById.get(labels[toFileRow(instance)]);
            if (!obj || !obj.movable) {
                status.text = 'No object under cursor';
                return null;
            }

            const { mask, hits } = buildObjectMask(splat, obj.object_id, toFileRow);
            status.text = `${obj.name}: ${hits} Gaussians selected`;
            return mask;
        });

        // rebuild the list of object buttons from the manifest
        const showObjects = (objects: ManifestObject[], counts: Map<number, number>) => {
            // remove buttons from a previously loaded manifest
            list.clear();
            objectsById.clear();

            for (const obj of objects) {
                objectsById.set(obj.object_id, obj);

                // one button per object, labelled "name (#id) · Gaussian count"
                const button = new Button({ text: `${obj.name} (#${obj.object_id}) · ${counts.get(obj.object_id) ?? 0}` });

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

            // reset the progress view; the previous labels stay until all checks pass
            loadButton.enabled = false;
            importBox.hidden = false;
            errorBox.hidden = true;
            warningList.hidden = true;
            warningList.clear();
            STEPS.forEach(step => setStep(step.id, 'pending'));
            setBar(0);
            status.text = `Reading ${npyFile.name}…`;

            try {
                // read both files, reporting bytes read
                const total = jsonFile.size + npyFile.size;
                const manifestText = await jsonFile.text();
                const npyBuffer = await readWithProgress(npyFile, bytes => setBar((jsonFile.size + bytes) / total));
                setBar(1);
                status.text = 'Validating…';

                // compare against the active PLY layer when one is loaded
                const splat = activeSplat();
                const layer = splat ? { count: splat.resource.source.meta.numGaussians, name: splat.name } : null;

                const result = await validateLabelArtifact({
                    manifestText,
                    npyBuffer,
                    npyName: npyFile.name,
                    layer,
                    onStep: setStep
                });

                // every check passed: apply the new labels and objects
                labels = result.labels;
                showObjects(result.objects, result.objectCounts);

                for (const text of result.warnings) {
                    warningList.append(new Label({ text: `⚠ ${text}`, class: 'object-import-warning' }));
                }
                warningList.hidden = result.warnings.length === 0;

                status.text = `Imported ${result.objects.length} objects · labels by ${result.method}`;
            } catch (err) {
                // show which check failed, why, and how to fix it
                const step = err instanceof LabelImportError ? STEPS.find(s => s.id === err.step).title : 'Reading files';
                errorTitle.text = `Import rejected: ${step}`;
                errorMessage.text = (err as Error).message;
                errorHint.text = err instanceof LabelImportError ? err.hint : '';
                errorBox.hidden = false;
                status.text = labels ? 'Import failed · previous labels kept' : 'Import failed · no labels loaded';
            } finally {
                loadButton.enabled = true;
            }
        });
    }
}

export { ObjectPanel };
