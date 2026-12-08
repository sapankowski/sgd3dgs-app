# Week 2: Object Index and Selection Representation Note

Scope: prototype an in-memory `object_id -> Gaussian index/range` structure and a shared-data selection path, measure selection time on the reference scene, and recommend **layer versus selection-state** for representing an object.

## 1. Recommendation

**Represent objects as selection state over one shared layer, driven by an `ObjectIndex`.** Keep the layer path (`Splat.createLayer`) for operations that really produce a new document element (separate, duplicate, export).

| Criterion | Selection state (`SelectObjectOp`) | One layer per object (`createLayer`) |
| --- | --- | --- |
| Memory for all 115 objects (reference scene) | 4.8 MiB index, one 10.9 MiB instance list | 115 x 10.9 MiB = **1,250 MiB** of instance buffers, before per-layer GPU state |
| CPU time to bring up one object | 0.5-2.4 ms (add), 5.7-8.0 ms (set over an existing selection); op construction and apply, undo not included | 1.1-2.7 ms for `fromSubset` alone; plus palette remap, one new renderer placement and one `Compute` |
| Undo | Existing op history, two bit changes | Needs add/remove-layer ops and layer lifecycle in history |
| Transform | Existing `SplatsTransformHandler` (per-instance palette) | `EntityTransformOp`, one matrix, no per-instance work |
| Draw state | One placement, as today | One placement and one `Compute` per object |
| Fit with the Week 3 click-to-object goal | Direct: a click yields an id, the id yields rows | Needs a layer to exist before it can be clicked |

The CPU cost of either path is a few milliseconds and is not the deciding factor. **Memory is**: `GaussianInstances.fromSubset` sizes every layer to the *source capacity*, not the subset (`gaussian-instances.ts:130`), because `RestoreMissingInstancesOp` scans the full row count. An object of 500 Gaussians therefore costs as much instance memory as the whole scene.

The layer path wins on one thing, transform cost, and the browser measurement (section 8) puts a number on it: an entity transform takes 1.7 ms, a palette transform of the 164K-Gaussian bowl region 13.5 ms (undo 8.3 ms), and of all 1.27 M Gaussians 21.8 ms, because the palette path scans every instance (`splats-transform-handler.ts:110`, `edit-ops.ts:382`, `edit-ops.ts:413`). That is a one-off cost per committed edit, not per drag frame, so it is not a blocker.

## 2. What Was Built

| File | Purpose |
| --- | --- |
| `apps/editor/src/object-index.ts` | `ObjectIndex`: CSR layout (`offsets[id]..offsets[id+1]` into one `rows` array) built by a counting sort from `uint16` labels. 4 bytes per Gaussian plus 4 per id, no Gaussian data copied. `rowsOf`, `rangesOf`, `instanceIndices`, reserved-id constants from `DATA_FORMAT.md`. |
| `apps/editor/src/index-ranges.ts` | `IndexRanges.fromSortedIndices`: O(k) range construction. `fromPredicate` scans the whole domain. |
| `apps/editor/src/edit-ops.ts` | `SelectObjectOp` (`add` / `remove` / `set`): same validity rules as `SelectOp` (locked and hidden instances are never touched), `add`/`remove` walk only the object's indices, `set` scans the flags only when something is already selected. Undo restores both bit changes. |
| `apps/editor/test/object-index.mjs` | 8 checks wired into `npm test` (64 pass): range construction, grouping, Morton `order` mapping, instance mapping after removal and restoration, repeated source rows, op set/add/remove/undo, `set` keeping selected members that follow an unselected one, locked instances. |
| `apps/editor/scripts/bench-object-selection.mjs` | The benchmark below. |
| `scripts/derive_ramen_labels.py` | Derives an exploratory label array from the scene (section 3). |

### Index space: three facts to carry into Week 3

1. **The editor reorders Gaussians.** Non-compressed PLY is Morton-sorted on load (`editor-splat-resource.ts:429`, `:438`), so editor row `r` is file row `order[r]`. `object_id.npy` is in file order, so `ObjectIndex.build(labels, order)` takes the permutation (`resource.source.order` when `resource.source` is a `PermutedChunkSource`; see also `splat-serialize.ts:758`). Matching by position alone would silently select the wrong Gaussians. This is the schema 0.1 rule "converters must preserve order or emit an explicit index map" applied inside the editor.
2. **Rows are not instances.** After a delete, instance `i` no longer references row `i`; after delete plus restore the count equals the row count again but the map is still not the identity (`appendMissing` appends). `instanceIndices` handles both, and a test covers the restore case.
3. **Scattered under Morton order.** The yellow-bowl label (108, 61,547 Gaussians) is 3,737 runs (about 16 Gaussians per run) and its rows span 1,073 K of the 1,266 K rows. Range encoding therefore gives modest compression, and the dirty flag span the GPU upload covers is wide. Per-object contiguity would need re-sorting the source by label, which breaks the "preserve order" contract and is not recommended.

## 3. Test Setup

| Item | Value |
| --- | --- |
| Machine | Intel Core Ultra 7 270K Plus, 31 GiB RAM, Windows 11, Node v26.13.1 |
| Scene | LERF-Mask ramen, `reconstruction/point_cloud.ply`, 1,266,122 Gaussians, degree-3 SH, SHA-256 `d2fee173...a5866a` verified |
| Labels | **Exploratory.** There is no `object_id.npy` for the scene yet. Labels were derived as `argmax(classifier(obj_dc_0..15))` from the shipped Gaussian Grouping `classifier.pth` (SHA-256 verified), giving 115 distinct ids (sizes 502 to 222,962 after dropping ids under 500; ids are method classes, 0 is *not* the contract background). They are only used to get a realistic size distribution |
| Row order | Real Morton order, recomputed with `sortMortonInterleaved` from the PLY positions (42 ms), as the editor does |
| What runs | The real `GaussianInstances`, `SelectOp`, `SelectObjectOp`, `IndexRanges`; GPU buffer writes are stubbed |
| Not measured | `SelectObjectOp` in the running editor (it is not wired to the loader or a UI yet), GPU upload of the selection flags, and frame rate while dragging. Browser latency of the existing selection and transform commands is in section 8 |

Reproduce:

```powershell
uv run --no-project --python 3.12 --with numpy python scripts/derive_ramen_labels.py data/cache/lerf-mask-ramen --out data/cache/lerf-mask-ramen/labels_exploratory.npy
cd apps/editor
npm test
node --no-warnings --import ./test/register.mjs scripts/bench-object-selection.mjs ../../data/cache/lerf-mask-ramen/point_cloud.ply ../../data/cache/lerf-mask-ramen/labels_exploratory.npy 108
```

## 4. Results

Median of 9 runs after a warm-up. Two full runs agree within about 0.2 ms except the `fromSubset` column (up to 0.7 ms, allocation noise) and the first row of the first run (warm-up). Each selection timing covers building the op and applying it; the undo that restores the state for the next run is not timed, so these are one-way costs comparable to the `fromSubset` column. Every `set` row starts from a different, non-overlapping object's selection, so it measures a real replacement.

One-time costs: `ObjectIndex.build` **6.5 ms**, 4.83 MiB. Identity check of an untouched layer: 0.58 ms.

| Object | Gaussians | Runs | Row span (K) | scan + `SelectOp` set (ms) | index + `SelectObjectOp` set (ms) | index + `SelectObjectOp` add (ms) | Mapping on a layer with 1% removed (ms) | `fromSubset` layer (ms) | Layer instance memory (MiB) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 34 | 502 | 163 | 468 | 6.7 | 6.2 | 0.60 | 0.89 | 1.1 | 10.9 |
| 89 | 2,105 | 419 | 111 | 7.8 | 5.7 | 0.48 | 0.96 | 1.7 | 10.9 |
| 62 | 5,867 | 1,152 | 1,148 | 8.6 | 6.2 | 0.56 | 0.86 | 1.2 | 10.9 |
| 150 | 12,257 | 2,191 | 1,109 | 8.5 | 6.2 | 0.61 | 0.93 | 1.4 | 10.9 |
| 1 | 222,962 | 13,971 | 1,242 | 10.3 | 8.0 | 2.38 | 1.23 | 2.7 | 10.9 |
| 108 (yellow bowl) | 61,547 | 3,737 | 1,073 | 8.8 | 6.7 | 1.00 | 1.02 | 1.5 | 10.9 |

- **scan + `SelectOp`** is the baseline with existing code: find the object's rows by scanning the labels, then `SelectOp` scans every instance.
- **`set` with a prior selection** is dominated by one scan of the flags to find the selection to clear (about 5 ms, including a membership test for every instance). With nothing selected, `set` costs the same as `add`.
- **`add`** is O(object size) apart from the identity check, 0.5-0.6 ms for objects up to 12 K Gaussians.
- **Bowl label.** Label 108 was identified by selecting the box around it in the editor and rendering it: the region contains the yellow bowl with its food. The "yellowest label by mean colour" heuristic picked label 238 (2,159 Gaussians, a small yellow part), which is not the bowl. The exploratory label is still **not verified against the reference masks**; confirm the id once a method run produces `object_id.npy`.

At 60 fps a frame is 16.7 ms. Every case above fits in one frame on the CPU, so the selection data structure is not a bottleneck on this scene. The remaining cost of a selection is the flag upload (dirty span up to the full row span, 111 K to 1,242 K rows, i.e. up to about 1.2 MB at one byte per instance) and the bound recomputation in `updateState`; section 8 shows the editor's existing GPU selection (`select_property`) at about 20 ms per call, the same order as the CPU numbers here.

## 5. Code References

- `apps/editor/src/gaussian-instances.ts:123-130`: `fromSubset`, capacity-sized layer.
- `apps/editor/src/splat.ts:290`: `createLayer` shares static data but allocates its own palettes and instance list.
- `apps/editor/src/projected-splat-renderer.ts:397`, `:610`: one placement and one `Compute` per layer.
- `apps/editor/src/edit-ops.ts:122` (`SelectOp`, full-instance scan), `:174` (`SelectObjectOp`), `:333` (`EntityTransformOp`), `:363` (`SplatsTransformOp`).
- `apps/editor/src/splats-transform-handler.ts:86-125`: transform start allocates palette entries for selected instances only.
- `apps/editor/src/splat.ts:434`: the pivot is the layer's own frame, not the selection. After selecting an object, set the local frame to its bound centre (`SetLocalFrameOp`) to rotate about the object; otherwise it rotates about the layer origin.

## 6. Risks

1. **Index space mismatch (Morton order).** Using file-order labels as editor rows selects the wrong Gaussians without any error. Mitigation: `ObjectIndex.build(labels, order)` and a manifest-level check that label count equals `source.gaussian_count` (already in the schema). The `order` mapping is covered by a test but **not yet exercised against a real editor load**.
2. **Layer memory scales with scene size times object count.** A per-object layer design would need `fromSubset` sized to the subset, which breaks the `RestoreMissingInstancesOp` invariant documented at `gaussian-instances.ts:124-129`. Avoid unless that is redesigned.
3. **Pivot semantics.** The pivot does not follow the selection (above), so the first object-move demo would rotate around the wrong point.
4. **Scattered objects make GPU flag uploads wide.** One dirty span covers the lowest to highest selected row, so small objects can still upload most of the flag buffer. Not measured; likely fine at about 1.2 MB, but worth confirming.
5. **Label ids are provisional.** Exploratory ids are method classes, not contract ids; 65534/65535 handling is only declared as constants and is untested end to end.

## 7. Not Done / Next

- Selection-to-visible-highlight latency and frame rate during an object drag in the browser, once `ObjectIndex` is wired to the loader.
- Wire `ObjectIndex` into the loader and into Person 1's object panel (needs the manifest loader and label file, which are Person 4's converter output).
- Cache the identity check on `GaussianInstances` (invalidate in `remove`, `insert`, `appendMissing`, `truncate`) to take 0.6 ms off every query.
- Optional stretch from the plan: show producing method and selected Gaussian count (`instances.numSelected` is already maintained) and distinct colours for ids 65534/65535.

## 8. Week 1 Follow-up: SH Behaviour Under Rotation (degree-3 ramen)

The Week 1 SH test could not run on `Apartment.ply` (degree 0). The ramen scene has `f_rest_0..44`, so it was run here.

**Setup.** Chrome 158.0.8127.37 on the Week 1 machine (RTX 5080), editor `dist` build, driven through the editor's WebMCP tools. Camera fixed at the bowl, pivot at the bowl region centre, rotation about world +Y. "Region" is a world-space box around the bowl selected with `select_property`; it holds 163,962 Gaussians and also clips part of the table and the nori, so it is a stand-in for the object, not the object. Renders are 640x480; all differences are mean absolute RGB difference in 0-255 units. The results in 8.1-8.4 were collected with a script that took the third render after each edit without checking that frames agreed; only the post-import state was verified (risk 6). `browser-sh-rotation.mjs` now returns a frame only after two consecutive frames differ by less than 0.05 and fails otherwise, but **the browser measurements have not been re-run with that check**, so treat these numbers as provisional until they are.

### 8.1 SH turns with the object, on both transform paths

The shader takes the world view direction to the transformed centre and multiplies it by the transpose of the model rotation (`projected-splat-projector-shader.ts:505-508`), so SH is evaluated in the object's local frame. To test this in the running editor: rotating the object by an angle must give the same picture as orbiting the camera by the opposite angle, which can only hold if SH rotates with the object. The whole scene was rotated through the entity transform (`scope: layer`) and through the per-instance palette (`scope: selection`, all selected):

| Rotation | Layer vs orbit | Selection vs orbit | Layer vs selection | Undo restores |
| ---: | ---: | ---: | ---: | ---: |
| 45 | 0.016 | 0.017 | 0.015 | 0.004 |
| 90 | 0.010 | 0.010 | 0.009 | 0.004 |
| 180 | 0.003 | 0.003 | 0.002 | 0.004 |

With SH off (0 bands) the same comparison gives 0.003-0.013, so the residual is render noise. SH contributes 9.4 on average over this picture, so a wrong SH rotation would show up about 600 times larger than the residual. **Both paths rotate SH with the object, identically, and undo restores the picture.** This answers the Week 1 open question: "SH appearance rotates with the object" is the real behaviour, not a code-reading guess.

### 8.2 How large is the SH contribution, and what does rotation change

SH contribution in the pixels covered by the selected region (mask taken from the `selection` render mode), `|SH degree 3 - SH off|`:

| Region rotation | Mask pixels | Mean | Max | Whole image mean |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 82,557 | 10.9 | 114 | 9.4 |
| 90 | 109,925 | 12.6 | 116 | 10.2 |
| 180 | 100,773 | 9.0 | 146 | 9.4 |

View-dependent colour is therefore about 4% of the range on average and up to 57% at the strongest pixels. Rotating the region by 90 degrees changes the whole picture by 19.2 on average, mostly geometry.

SH rotating with the object is one choice; the other is SH fixed in the world (the object moves but its lighting does not). `scripts/sh-rotation-model.mjs` reproduces the shader maths on the real coefficients of label 108 (61,547 Gaussians; the exploratory label whose region contains the yellow bowl, identified by eye in the render) and compares the two per Gaussian:

| Rotation | Mean abs SH | Mean difference | p95 | Max |
| ---: | ---: | ---: | ---: | ---: |
| 15 | 15.9 | 6.3 | 17.4 | 69 |
| 30 | 16.7 | 12.2 | 32.6 | 134 |
| 45 | 17.3 | 17.3 | 45.0 | 181 |
| 90 | 18.4 | 26.1 | 62.6 | 223 |
| 180 | 13.1 | 21.1 | 54.0 | 241 |

Already at 15 degrees the two conventions differ by 6 on average (a visible highlight shift), and at 90 degrees by more than the SH magnitude itself. Neither is physically exact: SH stores radiance for the capture-time geometry and light, which a rigid move changes. The editor's choice is the usual "lighting travels with the object". Week 5 decides whether to keep it, document it, or add a world-fixed mode.

### 8.3 Visual observations

Saved in `data/outputs/week2-sh/` (not committed): `subset_{0,90,180}_sh3.png` (SH on), `_sh0.png` (SH off) and `_sh_diff_x6.png` (difference, 6x).

- In the three renders inspected (0, 90 and 180 degrees, SH on), the bowl and its rim turn as a rigid body and its colours look coherent; no colour discontinuities were seen. Only static frames were inspected, not a drag, so flicker during interaction is untested.
- The 6x difference image at 0 degrees shows the SH contribution concentrated on glossy surfaces (the bowl and the steel pot) and on the wood grain.
- The only hard artifact is the region boundary: the box cuts the nori and the table, and after rotation the cut is visible as a straight edge. That is a property of box selection, not of SH, and goes away with object-id selection.

### 8.4 Latency in the browser (median of 5, same session)

| Operation | ms |
| --- | ---: |
| `select_property` (GPU, per axis; first call 81 ms) | 17.5-20.7 |
| Transform, 164K-Gaussian selection (palette) | 13.5 |
| Undo of that transform | 8.3 |
| Transform, all 1.27 M selected (palette) | 21.8 |
| Transform, whole layer (entity) | 1.7 |
| Import of the 395 MB PLY (HTTP from localhost) | 1,500 |

### 8.5 Added risks

6. **First frames after an edit are not converged.** The first render after import or an edit differs from the converged one by about 9.6 on average, and the scene also settles a few seconds after import. Latency, screenshot and recording tests must wait until two frames agree (the script waits for a difference under 0.05) or they will compare transients.
7. **SH is quantised.** The editor stores SH as 11/10/11-bit values with one scale per Gaussian (`editor-splat-resource.ts:283-288`), about 0.05% of the largest coefficient; this is unrelated to rotation, but export round trips should not be expected to be bit-exact.
8. **"SH moves with the object" is a policy, not a bug.** Rotating a glossy object more than about 15 degrees visibly shifts its highlights relative to the room. Say so in the MVP notes so it is not reported as an artifact.

### 8.6 Reproduce

```powershell
cd apps/editor
npm run build
node scripts/browser-sh-rotation.mjs ../../data/cache/lerf-mask-ramen/point_cloud.ply ../../data/outputs/week2-sh
node scripts/sh-rotation-model.mjs ../../data/cache/lerf-mask-ramen/point_cloud.ply ../../data/cache/lerf-mask-ramen/labels_exploratory.npy 108
```

## 9. Interface for Person 1 (object list and selection)

What you get from Person 2: given an object id, select exactly that object's Gaussians through the existing edit history (so highlight, transform and undo work as for any selection). Nothing here reads files or the manifest; that stays in the loader/panel.

```ts
import { SelectObjectOp } from './edit-ops';
import { PermutedChunkSource } from './io';
import { ObjectIndex } from './object-index';

// once per loaded layer, from the uint16 label array (object_id.npy, file order)
const source = splat.resource.source;
const order = source instanceof PermutedChunkSource ? source.order : undefined;
const index = ObjectIndex.build(labels, order);

// per click in the object list: map the indices and build the op inside one
// command slot, so the selection flags it records are the ones at that moment.
// Building it outside the queue lets two quick clicks both record "nothing to
// deselect", and 'set' then leaves both objects selected.
await splat.scene.commandQueue.enqueue(async (ctx) => {
    const instances = index.instanceIndices(objectId, splat.instances);
    await ctx.apply(new SelectObjectOp(splat, instances, 'set'));
});
// then the existing transform tools act on the selection
```

| Call | Meaning |
| --- | --- |
| `ObjectIndex.build(labels, order?)` | Build once, about 7 ms for 1.27 M Gaussians. `labels.length` must equal the layer's row count. |
| `index.ids()` | Ids that own at least one Gaussian, ascending. Ids 0, 65534 and 65535 are reserved (background, ambiguous, unknown); the panel should not list them as movable objects. |
| `index.count(id)` | Number of Gaussians of an object (for a "selected count" label). |
| `index.instanceIndices(id, splat.instances)` | The object's instances in this layer, ascending, including every instance of a row that several instances share. Always use this rather than raw rows. |
| `new SelectObjectOp(splat, instances, 'set' \| 'add' \| 'remove')` | `set` replaces the selection with the object, `add` and `remove` keep the rest. Locked/hidden Gaussians are never touched. Undo restores the previous selection. |

Rules to respect:

0. **Two ways in.** The plan names the existing `select.mask` event (`editor.ts:503`). It already accepts the sorted `Uint32Array` that `instanceIndices` returns, so `events.fire('select.mask', 'set', index.instanceIndices(objectId, splat.instances))` works with no new op; it just scans every instance (about 4-8 ms here). `select.mask` builds its `SelectOp` when the event fires, outside the command queue, so it has the same two-quick-clicks caveat as above; from code already running in a command slot use `select.applyMask` (`editor.ts:513`) instead. `SelectObjectOp` is the faster, object-aware version of the same thing; use either, but build it inside a queue slot as in the example.
1. **Pass `order`.** The editor Morton-reorders most PLY files on load, so label position is not editor row. Without `order` the wrong Gaussians are selected and nothing reports an error. For `.ssproj` or already ordered formats `source` is not a `PermutedChunkSource`, and `order` is `undefined`.
2. **Do not cache `instanceIndices` across edits.** Delete, restore and separate change which instance holds which row; call it again for each click (about 1 ms).
3. **Pivot.** The transform pivot stays at the layer's own frame, not the selected object's centre. For rotation about the object, set the local frame to the object's selection bound centre first (`SetLocalFrameOp`).
4. **Fixture.** Until the real `object_id.npy` exists, any `uint16` array of the right length works; `scripts/derive_ramen_labels.py` makes an exploratory one for the ramen scene (not committed; label arrays are never committed).
5. **Tests.** `apps/editor/test/object-index.mjs` shows the expected calls with a stub layer.
