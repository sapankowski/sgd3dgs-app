# Week 3 Position 4: editor round-trip and index map

## Question

Does a scene that leaves the editor (PLY export or `.ssproj` save) keep the
manifest, object labels, coordinate system and source identity? If Gaussian
order changes, how do labels follow it?

## Setup

- Editor: `main` at `e98e3de`.
- Scene: `lerf-mask-ramen` reference PLY, 1,266,122 Gaussians, 78 properties.
- Outputs from the editor's own `scene.write('ply', …)` and `doc.saveAs`. Each
  output row was compared column by column with the source row predicted by
  `source.order` and `instances.sourceRow`.

## Results

| Case | Rows written | Row order | Columns |
|---|---|---|---|
| Export PLY, no edits | 1,266,122 | `order[r]` (Morton) | `nx ny nz` and `obj_dc_0..15` dropped |
| Save `.ssproj`, no edits | 1,266,122 in `resource_0.ply` | `order[r]` (Morton) | all 78 kept |
| Delete 1,000, export PLY | 1,265,122 | `order[sourceRow[i]]` | as above |
| Delete 1,000, save `.ssproj` | 1,265,122 | `order[sourceRow[i]]` | all 78 kept |
| Reopen that `.ssproj` | 1,265,122 rows | not re-sorted, no `order` | 19 extra columns |

In every case each written row equals the source row predicted by
`order[sourceRow[i]]` in all columns, except `opacity`.

Both writers re-encode `opacity`: values shift slightly, and the 17 largest
logits become `+inf`.

## What the editor keeps

| Item | Export PLY | `.ssproj` |
|---|---|---|
| `scene.json` | not written | not written; `document.json` has no field for it |
| Object labels | not written | not written |
| Coordinate system | entity transform baked into PLY space | transform kept in `document.json` |
| Source identity | new bytes, new sha256; no link to the source | same; the layer keeps only its name (`point_cloud.ply`) |

## Why labels break

1. A plain PLY is Morton-sorted on load (see app#8).
2. Both writers emit rows in editor order
   ([`splat-serialize.ts:448`](../../apps/editor/src/splat-serialize.ts#L448),
   [`splat-serialize.ts:746`](../../apps/editor/src/splat-serialize.ts#L746)).
   Saving also drops rows no layer references
   ([`doc.ts:250`](../../apps/editor/src/doc.ts#L250)).
3. A `.ssproj` resource is opened without sorting
   ([`doc.ts:156`](../../apps/editor/src/doc.ts#L156),
   [`loader.ts:217`](../../apps/editor/src/io/read/loader.ts#L217)), so the
   editor treats the Morton order as the file order.

So `object_id.npy` for the original PLY no longer matches an exported PLY or a
reopened `.ssproj`. If rows were deleted, the count check catches it. Without
deletions the count is unchanged and the labels land on the wrong Gaussians.

Matching by position does not recover the order: 32 source rows share their
exact position with another row.

## Index-map strategy

The editor already knows the map. The source file row of written row `j` is

```text
source_row[j] = order[sourceRow[indices[j]]]
```

with `order` the identity when no sort happened. The measurements above
confirm this for export and save, with and without deletions.

Proposal:

- **Keep the Morton sort.** It is upstream behaviour, and preventing it does not
  help: deletion and compaction still change rows.
- **`.ssproj`:** store `scene.json` and `object_id.npy` unchanged, plus one
  `source_row.u32` per resource. On reopen, rebuild `order` from it so the
  object panel's mapping (app#8) keeps working.
- **Export PLY:** the exported file is a new source. Write `source_row.npy`
  (`uint32[M]`) next to it and a new `scene.json` with the new sha256 and count.
  Labels become `object_id[source_row]`, with provenance pointing to the parent
  source.

`source_row` maps new rows to old ones. `DATA_FORMAT.md` §4 asks for an
old-to-new map. New-to-old fits better here, because deleted rows have no new
index and duplicated rows have two. This needs a decision in `DATA_FORMAT.md`.
