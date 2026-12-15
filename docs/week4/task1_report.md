## Week 4, Person 1: label artifact import with progress and errors

### What was implemented

The **Load…** button in the Objects panel now *imports and validates* a completed
label artifact (`scene.json` + `object_id.npy`) instead of only parsing it.

- **Progress:** a bar shows how much of the files has been read. Then one row per
  check appears. Each row shows ○ pending, … running, ✓ ok, – skipped or ✗ failed,
  plus a short result such as `uint16 × 1266122` or `63202 labelled · 1202920 background`.
- **Errors:** a red box names the failed check, says what is wrong with expected
  vs. actual values, and gives a hint on how to fix it.
- **Safe:** the new labels are applied only when every check passes. If an
  import fails, the previously loaded labels stay active
  ("Import failed · previous labels kept").
- **Warnings:** non-fatal findings are listed under the checks, for example
  "no PLY loaded yet" or a file name that differs from `scene.json`.
- Object buttons now also show their Gaussian count, e.g. `yellow bowl (#1) · 63202`.

This is a single import flow for one finished artifact, not a job dashboard.


![File Log](./fileChecking.png)
- A log message is shown that shows what went right and wrong while uploading the necessary files

### How it works

The checks live in [label-artifact.ts](../../apps/editor/src/sgd3dgs/label-artifact.ts).
That file has no UI code. The panel ([object-panel.ts](../../apps/editor/src/ui/object-panel.ts))
only displays the progress it reports.

| Check | Rejects when… |
|---|---|
| Manifest | invalid JSON, schema ≠ 0.1, no `labels` block, format ≠ `npy-uint16`, `labels` and `source` counts differ, object ids outside `1..65533` or duplicated |
| Label array | the `.npy` is not a 1-D `uint16` array, e.g. a raw Boolean `mask.npy` |
| Label checksum | SHA-256 of the `.npy` ≠ `labels.sha256`, i.e. the files come from different packages |
| Gaussian counts | array length ≠ `labels.gaussian_count` |
| Object ids | a label value other than 0/65534/65535 has no entry in `objects` |
| Loaded PLY | the active layer's Gaussian count ≠ label count. Skipped with a warning if no PLY is loaded; the count is then checked when you select. |

The checksum uses the browser's WebCrypto API. That only works on `https` or
`localhost`; elsewhere the check is skipped with a warning. The PLY itself is
not hashed in the browser, because the editor does not keep its bytes. The PLY
check therefore compares Gaussian counts and file names, and the label checksum
ties the labels to the manifest.

### What it achieves

This covers the Week 4 exit criterion "the editor rejects mismatched
counts/checksums clearly". A wrong or mixed-up artifact can no longer be
half-loaded or give silently wrong selections.

### Evidence

- **Success:** the real Gaussian Grouping ramen package (Person 4's converter,
  bowl = object 1) passes all 6 checks: 63,202 labelled Gaussians,
  1,202,920 background, PLY count 1,266,122.
- **Invalid mask:** picking the raw exporter `mask.npy` instead of
  `object_id.npy` is rejected:
  `Import rejected: Label array — mask.npy: expected dtype '<u2' (uint16), got '|b1'`.
- **Tests:** [label-artifact.mjs](../../apps/editor/test/label-artifact.mjs) adds
  9 checks to `npm test`: one valid artifact and every rejection above.
  All 65 editor checks pass; `npm run lint` and `npm run build` are clean.

### Try it

1. Load `point_cloud.ply`.
2. **Objects → Load…** and pick `scene.json` + `object_id.npy` together. All rows
   turn ✓ and the bowl button appears.
3. **Load…** again with `scene.json` + `mask.npy`. The error box appears and the
   bowl labels stay usable.
