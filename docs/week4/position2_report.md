# Week 4: Label and Selection Views (Person 2)

Scope (Week 4 plan): add the label/selection visualization modes needed to inspect boundaries and unknown content without changing source colour permanently. Evidence due: a three-view visual inspection recording and implementation tests where practical.

Carried over from Week 3: re-run the click benchmark on the real bowl package before judging the picking algorithm (Week 3 report, section 6). Person 3's Week 4 pipeline now produces that package, so this was done first.

## 1. Result

| Item | Result | Status |
| --- | --- | --- |
| Label views: objects, boundaries, unknown/background, selection | Four live modes in the Objects panel (`View:` button), recolouring in the projector only (section 3) | Done |
| Source colour never changed | Normal render before vs after cycling every mode differs no more than two normal renders in a row (1,189 vs 1,472 of 148,480 pixels, max delta 13 vs 13; the renderer is not bit-exact) | Met |
| Views do not change what a click selects | 20/20 easy clicks select the same Gaussians in normal, objects and unknown views | Met |
| Cost | Forced-redraw interval 2.93 ms (normal) vs 2.93 (objects) vs 2.92 (boundaries), 120 frames each; boundary band built once per label load in 1.6 s | Met |
| Three views, recording | 3 views x 4 modes as screenshots (section 3.3); a 3.1 MB WebM of the same sequence, to go to Hugging Face, not Git (section 7) | Done, upload pending |
| Tests | 3 new unit checks (label classes through the row order, boundary band, robust default cell); `npm test` 71 pass | Done |
| Week 3 rerun on the real package | Easy clicks 14/20 single pixel, 15/20 5x5 vote (Week 3: 10/20, 14/20); p95 click-to-highlight 12.6 ms; 0 network requests; all robustness checks pass | 18/20 **not met** (section 2) |

**Main finding.** The views show that the remaining easy-click failures have three causes, and two of them do not come from the picking lookup:

1. **The benchmark's ground truth overstates the bowl.** It comes from `render_view` selection mode, which raises every selected Gaussian to at least 0.5 opacity (`max(color.a, 0.5)` in the projector shader). Faint bowl Gaussians behind the food then count as "bowl" pixels. The failure at (537, 466) is a click on the egg and noodles; the click rightly selects nothing.
2. **The bowl mask has holes.** The boundary view shows background-labelled Gaussians embedded in the bowl's outer wall (red patches on the wall in section 3.3). A click there gets label 0.
3. **Faint front Gaussians.** Overview clicks 12, 13, 16, 17 and 20 land on pixels that the objects view colours as bowl, yet the frontmost Gaussian in the id pass has label 0. The id pass ignores opacity (`projected-splat-shader.ts`: "every fragment of the footprint ellipse, however faint").

An experimental switch for cause 3 (skip Gaussians fainter than alpha 0.1 at the pixel; section 4) moves the easy clicks to 15/20 and 17/20 and rejects every background click, but it loses on-object clicks in the sweep. I recommend keeping it off and fixing the ground truth first (section 5).

## 2. Week 3 benchmark on the real bowl package

The package is Person 3's Week 4 pipeline output (research branch `person3/week04-ramen-pipeline`, commit `ad2b522`), reproduced here on a second machine. Result: 63,202 / 1,266,122 Gaussians, 5.8 s end to end, app validator `Valid`. `object_id.npy` has SHA-256 `88d56564…c212eb0e`, identical to Person 3's receipt. It has one listed object (id 1, "yellow bowl"); everything else is 0.

Script changes needed for this package (`click-object-benchmark.mjs`):

- the PLY path is read from the manifest's `source.path` (the package keeps it in `reconstruction/`);
- the target object is no longer hard-coded to label 108 (`TARGET_ID`, default the object named "bowl");
- with one listed object, the 20 easy clicks all go to that object, at least 40 px apart, and each starts from an empty selection so every click is timed;
- the two checks that need a second object are reported as skipped;
- the robustness checks start from a bowl point that passed in that mode, so one failed easy click no longer cascades.

| | Week 3, exploratory labels | Week 4, real package |
| --- | --- | --- |
| Easy clicks, single pixel | 10/20 | **14/20** |
| Easy clicks, 5x5 vote | 14/20 | **15/20** |
| Grid sweep, single / vote | 164/348, 170/348 | 308/396, 312/396 |
| Sweep on the object(s), single / vote | 126/284, 139/284 | 83/146, 90/146 |
| Sweep on background (expect nothing), single / vote | 38/64, 31/64 | 225/250, 222/250 |
| Click-to-highlight to frame p50 / p95, single | 14.2 / 17.6 ms | 9.3 / 12.6 ms |
| HTTP requests during clicks | 0 | 0 |
| Robustness checks failed | vote: 1 (background click selected the bowl) | none (2 skipped: need a second object) |

The sweep totals differ in size because the real package lists one object, so most sweep points are background.

Failed easy clicks (single pixel): 9 (closeup), 12, 13, 16, 17, 20 (overview). Every one reports frontmost label 0. No click selected the wrong count or wrong bounds: whenever the bowl was selected, all 63,202 Gaussians were selected, and the bounds matched the file.

![Clicking the bowl selects its 63,202 Gaussians](position2/rerun_click_bowl.jpg)

![A "failure" on the egg and noodles: the ground truth calls this pixel bowl](position2/rerun_failure_noodles_single.jpg)

## 3. Label views

### 3.1 What each mode shows

| Mode (`View:` button) | Colour |
| --- | --- |
| normal | The scene as usual |
| objects | Each listed object in its own colour (golden-angle hues, the first one teal so it is not mistaken for the yellow bowl); unknown magenta; background grey |
| boundaries | The band where a listed object meets anything else: object side in the object's colour, other side red-orange; interiors dimmed. Between background and unknown no band is drawn: in noisy labels that border is everywhere |
| unknown / background | Unknown (reserved 65534/65535, or an id the manifest does not list) magenta, background amber, objects grey |
| selection | The current selection orange, everything else grey, live (render_view's selection mode only exists offscreen) |

Every mode keeps the splat's luminance so form still reads, and none changes opacity. The picture's coverage therefore stays the normal one, and so does every pick (check 2 in section 1).

### 3.2 What was built

| File | Change |
| --- | --- |
| `apps/editor/src/label-view.ts` (new) | `labelCodes(index, listedIds)`: one class byte per static row (0 background, 1 unknown, 2-127 listed object slot), in the ObjectIndex's row space, so it follows the editor's Morton order. `markBoundaries(codes, positions, n, cell)`: sets bit 7 on rows within one grid cell (27-cell neighbourhood, one hashed cell map, O(n)) of a row on the other side of an object boundary. `defaultBoundaryCell`: 0.5% of the listed objects' robust diagonal (2nd-98th percentile per axis), so stray far-away mask Gaussians do not widen the band; 0.0193 on the ramen bowl |
| `apps/editor/src/shaders/projected-splat-projector-shader.ts` | New `labelCodes` storage binding (texture bindings shifted by one) and `labelMode` uniform; the recolouring runs after SH and colour grading and only when no `render_view` analysis view is active |
| `apps/editor/src/projected-splat-renderer.ts` | Uploads each resource's codes once per version into a storage buffer and binds a one-word stand-in when the view is off |
| `apps/editor/src/ui/object-panel.ts` | `View:` button and a status line with counts; codes are built lazily per resource (one pass over the labels). The boundary band reads positions back from the retained chunk source (the GPU holds the only other copy) on first use, then once per label load |
| `apps/editor/src/editor.ts` | Redraw on `labels.viewMode` / `labels.codesChanged` |
| `apps/editor/test/object-index.mjs` | 3 checks: classes through a reordered row map, boundary band on a line of points (both sides marked, unknown/background border not marked, stale bits cleared, non-finite positions skipped), outlier-robust default cell |
| `apps/editor/scripts/label-view-capture.mjs` (new) | Screenshots of 3 views x 4 modes, the three checks in section 1, failed-click overlays and the WebM |

On the real package: 63,202 object, 0 unknown, 1,202,920 background, 57,058 boundary Gaussians (cell 0.0193, 1,613 ms including reading the positions).

### 3.3 Three views

Overview, normal rendering, for reference:

![Overview, normal](position2/overview_off.jpg)

| | Objects | Boundaries | Unknown / background |
| --- | --- | --- | --- |
| Closeup | ![](position2/closeup_objects.jpg) | ![](position2/closeup_boundary.jpg) | ![](position2/closeup_unknown.jpg) |
| Overview | ![](position2/overview_objects.jpg) | ![](position2/overview_boundary.jpg) | ![](position2/overview_unknown.jpg) |
| Side | ![](position2/side_objects.jpg) | ![](position2/side_boundary.jpg) | ![](position2/side_unknown.jpg) |

What the views show about the bowl mask (Gaussian Grouping class 108, probability > 0.3):

- **The bowl is its outer and inner wall only.** The food, the inside floor and the nori are background (objects, unknown views). That is the intended target ("the yellow bowl, excluding the food").
- **Holes in the wall.** Red-orange background Gaussians sit inside the bowl's outer wall (side view, boundaries). These are clicks that will always say "label 0", whatever the picking rule.
- **The rim mixes with the food and nori.** A continuous band along the inner rim and where the nori crosses it (overview, boundaries).
- **Leakage under the bowl.** A teal smear below the bowl, towards the table (side view, objects), and red-orange background next to it at the foot.
- **Stray islands.** Small bowl-labelled clusters far from the bowl show up as isolated boundary spots (overview, boundaries; Person 5's cleanup candidates). They also made a plain bounding box of the bowl about 7x too large (diagonal 28.8 vs 3.9 for the 2nd-98th percentile box), hence the robust default cell.

### 3.4 The failed clicks in the objects view

![Failed overview clicks 12, 13, 16, 17, 20 on pixels the objects view colours as bowl](position2/failed_clicks_overview_objects.jpg)

![Failed closeup click 9, on the inner rim next to the food](position2/failed_clicks_closeup_objects.jpg)

## 4. Experiment: skip faint Gaussians when clicking

A threshold in the id pick (`pickMinAlpha`) makes the object-click tool ignore fragments whose alpha at the pixel is below the threshold, so a nearly invisible Gaussian no longer wins the click. It is off by default (`Faint Gaussians: clickable` button in the Objects panel). Other tools never set it, and the shader treats 0 as the old behaviour. Same 20 easy points in every run:

| Labels, threshold | Easy single / vote | Sweep on objects single / vote | Sweep on background single / vote | p95 to frame |
| --- | --- | --- | --- | --- |
| Exploratory, off (Week 3) | 10 / 14 | 126 / 139 of 284 | 38 / 31 of 64 | 17.6 ms |
| Exploratory, alpha 0.1 | 13 / 17 | 165 / 209 of 284 | 63 / 56 of 64 | 19.0 ms |
| Real, off | 14 / 15 | 83 / 90 of 146 | 225 / 222 of 250 | 12.6 ms |
| Real, alpha 0.1 | 15 / **17** | 67 / 87 of 146 | **250** / 238 of 250 | 11.1 ms |

With the real labels the threshold turns background clicks perfect, but it loses on-object sweep clicks and moves the failing easy clicks (10, 11, 12, 14, 19 instead of 9, 12, 13, 16, 17, 20). Part of this is the biased ground truth from section 1: once faint bowl Gaussians are skipped, clicks on the faint haze that the truth calls "bowl" count as misses. The experiment cannot be judged until the truth is fixed. All robustness checks pass in both modes.

## 5. For the Tuesday decision

- **Do not freeze the picking algorithm yet**, and keep the faint-Gaussian threshold off. Neither the single pixel nor the vote reaches 18/20 on the real package, and part of the gap is measurement error.
- **Fix the benchmark ground truth first** (small, Week 5): take "which object owns this pixel" from the composited picture with the objects view, which keeps opacity, instead of the selection view, which forces it to 0.5. Then re-run both thresholds.
- **The holes in the mask are a segmentation question, not a picking one.** The boundary view shows where they are; a neighbourhood label vote or island cleanup (Person 5's Week 4 refinement choice) is the lever. The probability threshold 0.3 (Person 3) is another.
- **The Week 4 views are ready for the other tasks:** Person 1's import UI can switch to the objects view after a successful load; Person 5 can compare raw vs refined labels in the boundary and unknown views on the same camera.

## 6. Interface notes (Person 1, Person 5, Person 6)

| Event | Meaning |
| --- | --- |
| `labels.setViewMode(mode)` | `'off' \| 'objects' \| 'boundary' \| 'unknown' \| 'selection'`; the `View:` button cycles them |
| `labels.viewMode()` | Current mode (read by the renderer every frame) |
| `labels.stats()` | `{ mode, background, unknown, objects, boundary, boundaryState, boundaryCell, boundaryMs }` for the active layer |
| `labels.setBoundaryCell(cell \| null)` | Boundary grid cell in scene units; `null` restores the default |
| `labels.codes(splat)` | `{ version, words }` packed class bytes; used by the renderer |
| `objects.setPickMinAlpha(a)` / `objects.pickMinAlpha()` | Faint-Gaussian threshold for the object click, 0 = off |

Person 6: `position2/rerun_results.json` and `position2/rerun_alpha0.1_results.json` are the metrics files (every click, latency sample and sweep difference); `position2/label_views.json` holds the three checks.

## 7. Reproduce

The real package (research checkout beside this one, branch `person3/week04-ramen-pipeline`; see its README for the three environments and the pinned `ramen.zip`):

```powershell
cd ..\sgd3dgs-research
.venv\Scripts\python.exe scripts/gaussian_grouping/run_ramen_pipeline.py --archive path\to\ramen.zip --export-python .venv-gg/Scripts/python.exe --app-python ../sgd3dgs-app/.venv/Scripts/python.exe --output artifacts/ramen-week04
```

Editor, tests and evidence (from `apps/editor`, about 5 minutes per benchmark run):

```powershell
npm test                                   # 71 pass
npm run build
$pkg = '..\..\..\sgd3dgs-research\artifacts\ramen-week04\package'
node scripts/click-object-benchmark.mjs $pkg object_id.npy ..\..\data\outputs\week4-rerun-real
$env:PICK_MIN_ALPHA = '0.1'; node scripts/click-object-benchmark.mjs $pkg object_id.npy ..\..\data\outputs\week4-rerun-real-alpha0.1; Remove-Item Env:PICK_MIN_ALPHA
node scripts/label-view-capture.mjs $pkg object_id.npy ..\..\data\outputs\week4-label-views ..\..\data\outputs\week4-rerun-real\results.json
```

`label-view-capture.mjs` writes the screenshots, `label_views.json` and `label_views.webm`. The WebM (3.1 MB) stays out of Git, following the plan's rule for recordings; it should be uploaded to the SGD3DGS Hugging Face artifact repository.

By hand: load the PLY, Objects > Load, pick `scene.json` and `object_id.npy`, then press the `View:` button.

## 8. Limitations

- The boundary band is computed in the PLY's own coordinates, so it does not follow a moved object; that is where the segmentation boundary is, but it is not the post-move contact.
- The band is 3D grid adjacency, not a screen-space edge; a thin wall thinner than one cell is all boundary.
- The views keep opacity, so a faint Gaussian is as hard to see in them as in the normal view. That is deliberate, because it keeps the views honest about what a click picks.
- One scene, one machine (Intel Core Ultra 7 270K Plus, NVIDIA Blackwell, Chrome 158, Windows 11), injected input.
- `.ssproj` reopen still loses the Morton order (Person 4, app PR #9); not tested here.
- This branch is stacked on the Week 3 branch (PR #11), which is not merged yet.