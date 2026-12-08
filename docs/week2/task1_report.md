## Achievements of Task 1
- creation of dummy .npy and scene.json files only for testing (and not uploaded here),  
which sets an object_id for every gaussian on the scene
- Gaussians which fall inside a predetermined cube are set object_id=1
- this helps to prove that gaussians on the scene can be pre-selected and grouped under the same object_id 
- Gaussians are stored differently in the editor than in the .ply file (they undergo Morton Order Sorting) [see this for more details](https://en.wikipedia.org/wiki/Z-order_curve)
- When the editor loads a plain .ply, it re-sorts the Gaussians in space (a "Morton order") so they render faster 
[this code snippet](../../apps/editor/src/editor-splat-resource.ts#L412-L438).
- e.g.: this makes that, Gaussian #5 in the editor is generally not row #5 of the .ply file 
- object-panel.ts creates a panel and button to upload the .npy and scene.json files (both at the same time)
- this file also corrects the mapping for the correct selection of gaussians (explained later)

![Selected Gaussians](./week2_selected_gaussians.png)
- Left red box: shows the added panel with the button for uploading the .npy and scene.json files 
- Center red box: shows the selected gaussians that fell inside the predetermined box (as this box's half
sits over the surface, where there were no gaussians, only one half contains gaussians)

## Mapping labels to editor Gaussians

### The problem

`object_id.npy` is indexed by **PLY file row**: `labels[f]` is the object ID of
the Gaussian stored in row `f` of the source `.ply` (see
[DATA_FORMAT.md §4](../DATA_FORMAT.md)). The editor's selection works on
**editor instances**, whose order is different. Using the instance index
directly as a label index selects the wrong Gaussians: the right number of them,
but scattered across the scene. The count check does not catch this, because
the total is unchanged.

### The three index spaces

| Index | Meaning | Where it lives |
|---|---|---|
| file row `f` | Row in the `.ply` file. This is the index into `object_id.npy`. | the PLY on disk |
| static row `r` | Row in the editor's loaded GPU data, after the optional Morton sort | `splat.resource` |
| instance `i` | One Gaussian as currently shown and edited in a layer. Selection, transforms and undo act on these. | `splat.instances` |

### The two lookups

```
editor instance i ──instances.sourceRow[i]──► static row r ──source.order[r]──► PLY file row f
                                                                                    │
                                                                         labels[f] = object_id
```

1. **Instance → static row: `splat.instances.sourceRow[i]`**
   ([gaussian-instances.ts:61-62](../../apps/editor/src/gaussian-instances.ts#L61-L62)).
   After a fresh load this is the identity (`sourceRow[i] = i`). It changes
   after edits such as delete, duplicate or separate, where a layer references
   only some of the static rows, or references them in a different order.

2. **Static row → file row: `source.order[r]`**
   ([editor-splat-resource.ts:424-438](../../apps/editor/src/editor-splat-resource.ts#L424-L438)).
   When the editor Morton-sorts a plain `.ply` during upload, it keeps the sort
   permutation in a `PermutedChunkSource`, where `order[r]` is the file row that
   ended up at static row `r`.
   - `.sog` and `.compressed.ply` files are already stored in Morton order, so
     they are **not** re-sorted. Their source is not a `PermutedChunkSource`,
     and the static row equals the file row.
   - Whether a sort happened is decided in
     [loader.ts:213-217](../../apps/editor/src/io/read/loader.ts#L213-L217).

### How the object panel uses it

In [object-panel.ts:75-117](../../apps/editor/src/ui/object-panel.ts#L75-L117):

```ts
const source = splat.resource.source;
// labels must describe the whole file, not the current on-screen count
if (labels.length !== source.meta.numGaussians) { /* error */ }

const order = source instanceof PermutedChunkSource ? source.order : null;
const { count, sourceRow } = splat.instances;
const mask = new Uint8Array(count);           // one byte per instance

for (let i = 0; i < count; i++) {
    const row = sourceRow[i];                 // instance -> static row
    const fileRow = order ? order[row] : row; // static row -> file row
    if (labels[fileRow] === obj.object_id) mask[i] = 255;
}

events.fire('select.mask', 'set', mask);      // existing undoable selection command
```

### Consequences for the team

- **Person 2 (`object_id → index/range` structure):** any range built from
  `object_id.npy` is in file-row space. It must go through `order` and
  `sourceRow` before it is used as editor instance indices. Contiguous file
  ranges are generally **not** contiguous after the Morton sort.
- **Person 4 / converters:** labels must be produced against the **original**
  source PLY. A PLY exported from SuperSplat is written in the editor's order,
  so labels made for the original file would no longer match it, even though
  the Gaussian count is the same.
- **Count equality is necessary but not sufficient** to prove that the labels
  match the scene. The SHA-256 in `scene.json` is what binds them to the exact
  file. The browser panel does not check it yet; the Python validator
  (`sgd3dgs validate --check-files`) does.
