# Week 3: Click-to-Object Selection (Person 2)

Scope: connect the Gaussian under a click to its `object_id`, then to every Gaussian of that object (`ObjectIndex` and `SelectObjectOp` from Week 2), start with a single pixel, record failure cases, and add a small weighted neighbourhood. Measure click-to-highlight latency and check that no network call happens.

## 1. Result and recommendation

| Week 3 criterion | Result | Status |
| --- | --- | --- |
| At least 18/20 unambiguous clicks select the intended object | **10/20** single pixel, **14/20** with a 5x5 weighted vote, on exploratory labels (section 4.1) | **Not met** on this data |
| Click-to-highlight below 100 ms | p50 14.2 ms, p95 17.6 ms, max 21.6 ms to the frame that shows the highlight (section 4.2) | Met |
| No network or model call during a click | 0 HTTP requests during the 80 easy and latency clicks of each mode (section 4.3) | Met |
| Index reordering prevented or explicitly mapped | Mapped: `ObjectIndex.build(labels, order)`; the selected count and selection bounds equal those read from the PLY, also after delete and restore (section 4.4) | Met for a plain PLY load |

**The lookup is fast and correct; the picks fail because of what is under the cursor.** Whenever the expected object was selected, it was exactly that object's Gaussians (count and bounding box equal the file); no click selected the right id with the wrong set. The failures are clicks whose frontmost Gaussian carries another label. Of the 284 grid clicks on an object, 158 missed in single-pixel mode; in 115 of those the frontmost Gaussian had a label that is not a listed object (38 times label 0, 77 times one of 28 other labels), and 43 selected a different listed object. That is consistent with the labels being the exploratory Gaussian Grouping classifier output, which is noisy inside large objects; the real bowl package has not arrived (section 6).

For the Tuesday decision:

- Keep the mechanism: id-buffer pick, `ObjectIndex` lookup, `SelectObjectOp` in one command slot. It costs about 14 ms end to end.
- **Do not freeze the picking algorithm on this evidence.** Re-run `click-object-benchmark.mjs` on the real bowl package before deciding; it takes about 8 minutes.
- Keep the **single pixel** as the default. The 5x5 vote (new, off by default, a toggle in the Objects panel) rescues 4 of the 10 failed easy clicks but also selects an object from a background click near it (background clicks answered correctly: 38/64 single pixel, 31/64 vote), and that failed one robustness check.
- If the real package also fails, the next step is opacity- or depth-aware picking (the id buffer has neither) or label cleanup, not a larger vote window.

## 2. What was built

This work sits on top of Person 1's PR #10 (click tool, Objects panel), merged into the branch `week3-person2-click-object`; #10 and my Week 2 PR #7 are not merged into the team `main` yet.

| File | Change |
| --- | --- |
| `apps/editor/src/object-index.ts:106,113` | `idOfRow(row)` and `idOfInstance(instance, instances)`: object id of a static row or editor instance, O(1), `-1` out of range. Reads the original label array through `order` and `sourceRow`, no copy. `isReservedObjectId` (0, 65534, 65535). |
| `apps/editor/src/pick-vote.ts` | `pickWeight` (1 at the click, `1 / (1 + d^2)`), `voteWinner` (heaviest object, ties to the lower id), `PICK_RADIUS_VOTE = 2`. |
| `apps/editor/src/editor.ts:908` | `select.object` reads the id window (1 pixel, or 5x5 in vote mode), asks the panel which selectable object each pixel belongs to, votes, then builds a `SelectObjectOp(set)` inside the command slot. A click on nothing clears the selection; a click on the already selected object adds no undo entry. |
| `apps/editor/src/ui/object-panel.ts` | One `ObjectIndex` per resource, built on first use (about 7 ms, dropped when labels are reloaded). `objects.idOf` and `objects.pick` are lookups, no O(N) mask scan. A `Pick: single pixel / 5x5 vote` button. The status line says `No object under cursor (label N)` when the clicked Gaussian is not a listed object. The list buttons use `instanceIndices` too. |
| `apps/editor/test/object-index.mjs` | 4 checks: id lookups through order, removal and restore; reserved ids; pick weights; vote rules. `npm test`: 68 pass. |
| `apps/editor/scripts/click-object-benchmark.mjs` | The benchmark behind sections 4 and 5. |
| `scripts/make_exploratory_manifest.py` | Writes a throwaway `scene.json` for the exploratory labels so the Objects panel can load them. |

## 3. Test setup

| Item | Value |
| --- | --- |
| Machine | Intel Core Ultra 7 270K Plus, 31 GiB RAM, Windows 11 (10.0.26300), Chrome 158 on an NVIDIA Blackwell GPU (Chrome reports no model name; the Week 1 and 2 notes give an RTX 5080), viewport 1264 x 716, driven through the Chrome DevTools Protocol |
| Scene | LERF-Mask ramen, 1,266,122 Gaussians, plain PLY (Morton-sorted on load) |
| Labels | **Exploratory**, not the canonical `object_id.npy`: `argmax(classifier(obj_dc))` from the Gaussian Grouping classifier, 115 distinct ids. The fake `scene.json` lists 12 of them (at least 20,000 Gaussians each, plus 108 named `yellow_bowl`); a click on any other id selects nothing. Id 0 is treated as background |
| Views | `closeup` (the Week 2 bowl camera) and `overview` (that camera pulled back 1.6x and orbited 40 degrees) |
| Clicks | Real mouse events (move, press, release) at CSS pixel positions, so the click tool's own drag logic runs |
| Ground truth | Each object is selected through the Objects list and rendered in the editor's `selection` mode; a pixel belongs to the object whose render shows it orange and to no other. This does not use the click path. Every selection is also checked against the PLY: selected count and selection bounding box must equal those of the label's Gaussians read from the file |
| Easy click | A pixel at least 10 px (L1) inside one object's visible region, clear of the panels and toolbars. 20 are generated, at most 3 per object, deepest first; labels 27 and 180 have none |

The "agreed set of 20 easy clicks" has not been agreed with Persons 3 and 6; this set is generated from the rule above and is in `results.json`.

![The editor with the Objects panel, the click tool active (cube button) and nothing selected](position2/01_ui_loaded.jpg)

## 4. Results

### 4.1 Twenty easy clicks

Screenshots: the numbered easy clicks in each view.

![Easy clicks 10 to 20, overview](position2/02_easy_points_overview.jpg)

![Easy clicks 1 to 9, closeup](position2/03_easy_points_closeup.jpg)

| # | View | Pixel | Expected | Depth inside (px) | Single pixel | 5x5 vote |
|---:|---|---|---|---:|---|---|
| 1 | closeup | (478, 189) | label_15 | 26 | pass | pass |
| 2 | closeup | (854, 502) | yellow_bowl | 122 | pass | pass |
| 3 | closeup | (719, 176) | label_113 | 79 | FAIL: nothing (frontmost label 0) | FAIL: nothing (frontmost label 0) |
| 4 | closeup | (345, 623) | label_196 | 39 | pass | pass |
| 5 | closeup | (1160, 181) | label_1 | 103 | FAIL: nothing (frontmost label 111) | pass |
| 6 | closeup | (498, 579) | yellow_bowl | 97 | pass | pass |
| 7 | closeup | (414, 339) | label_176 | 65 | FAIL: nothing (frontmost label 26) | pass |
| 8 | closeup | (512, 131) | label_29 | 27 | FAIL: nothing (frontmost label 12) | FAIL: nothing (frontmost label 12) |
| 9 | closeup | (350, 550) | label_99 | 19 | FAIL: nothing (frontmost label 55) | FAIL: selected label_196 |
| 10 | overview | (1125, 184) | label_1 | 138 | pass | pass |
| 11 | overview | (396, 189) | label_29 | 29 | FAIL: nothing (frontmost label 132) | FAIL: nothing (frontmost label 132) |
| 12 | overview | (1119, 532) | label_99 | 44 | pass | pass |
| 13 | overview | (879, 602) | label_119 | 19 | pass | pass |
| 14 | overview | (536, 146) | label_129 | 13 | FAIL: selected label_113 | FAIL: selected label_113 |
| 15 | overview | (358, 506) | label_176 | 74 | FAIL: nothing (frontmost label 37) | pass |
| 16 | overview | (1015, 287) | label_1 | 110 | pass | pass |
| 17 | overview | (571, 515) | yellow_bowl | 51 | pass | pass |
| 18 | overview | (637, 214) | label_113 | 35 | FAIL: nothing (frontmost label 137) | pass |
| 19 | overview | (490, 578) | label_176 | 16 | FAIL: selected label_196 | FAIL: selected label_196 |
| 20 | overview | (373, 639) | label_196 | 15 | pass | pass |

Totals: single pixel 10/20, vote 14/20. A pass means the right object was selected and its count and bounding box match the file. The "frontmost label" is read from the panel status line.

### 4.2 Click-to-highlight latency

Measured in the page from the `pointerup` event to the `selectionChanged` event (`toSelection`) and to two animation frames later (`toFrame`, the frame by which the highlight is drawn). Only clicks that changed the selection count; the first click of the run is reported separately.

| Mode | Clicks timed | toSelection p50 / p95 / max (ms) | toFrame p50 / p95 / max (ms) | First click, toFrame (ms) |
| --- | ---: | --- | --- | ---: |
| Single pixel | 68 | 12.3 / 14.8 / 18.7 | 14.2 / 17.6 / 21.6 | 38.7 |
| 5x5 vote | 76 | 13.8 / 16.0 / 16.9 | 16.0 / 17.7 / 19.4 | 9.1 (already warm) |

Not included: mouse hardware and display latency, since the events are injected. The first click of a fresh page costs about 39 ms (GPU pipeline warm-up). The 5x5 vote costs about 2 ms more than one pixel (25 id lookups).

### 4.3 Network

`Network.requestWillBeSent` was counted during all clicks of each mode: **0 HTTP requests**, and the page's resource timing list did not grow.

### 4.4 Robustness

Both modes ran the same checks, each starting from a known selection. The 5x5 vote failed one.

| Check | Single pixel | 5x5 vote |
| --- | --- | --- |
| Click selects the whole object (count and bounds equal the file) | pass | pass |
| Undo clears it, redo restores it | pass | pass |
| Clicking another object replaces the selection | pass | pass |
| Clicking the selected object again adds no undo entry | pass | pass |
| Clicking background clears the selection (undo brings it back) | pass | **FAIL**: the click selected the bowl |
| A drag orbits the camera and leaves the selection alone | pass | pass |
| After deleting an object (1,204,575 Gaussians left), another object is picked correctly | pass | pass |
| After undoing the delete (restored rows appended, instance order no longer identity), the object is picked correctly | pass | pass |

The last two cover the case where editor instances no longer match rows (`sourceRow` is not the identity).

![The bowl clicked again after deleting it and undoing the delete](position2/06_after_delete_restore.jpg)

### 4.5 Grid sweep (finding failures)

A click on every 48 px of both views (348 clicks; pixels where two objects overlap are skipped) against the render-based expectation. A pass, the bowl:

![Clicking the bowl selects its 61,547 Gaussians](position2/04_click_yellow_bowl.jpg)

| | Single pixel | 5x5 vote |
| --- | ---: | ---: |
| Agree with the expectation | 164 / 348 | 170 / 348 |
| On an object | 126 / 284 | 139 / 284 |
| On background (expect no selection) | 38 / 64 | 31 / 64 |
| 13 px or more inside a region | 108 / 193 | 114 / 193 |
| 5 to 12 px | 31 / 74 | 32 / 74 |
| 0 to 4 px (boundary) | 25 / 81 | 24 / 81 |

By object (single pixel / vote): label_1 38/93 and 42/93, yellow_bowl 62/110 and 67/110, label_29 2/15 and 2/15, label_113 8/28 and 10/28, label_176 8/25 and 10/25, label_99 4/5 and 4/5, label_15 2/3 and 2/3, label_119 1/4 and 1/4, label_196 1/1 and 1/1.

Single-pixel misses: 115 object clicks that selected nothing, 43 that selected another object, 26 background clicks that selected an object. The label of a "nothing" click is read from the status line, so a click that hit no Gaussian at all (the status then stays as it was) can carry a stale label.

## 5. Failure cases

1. **A faint Gaussian of another label in front of the object.** Table surface at (1161, 274), 73 px inside label_1's region: the frontmost Gaussian has label 111, not a listed object, so nothing is selected. The 5x5 vote at the same point finds label_1 in the window and selects the table. At (1161, 226) both modes fail on label 111.

![Single pixel at (1161, 274): No object under cursor (label 111)](position2/05_failure_table_single.jpg)

![5x5 vote at the same point: label_1 selected](position2/05_failure_table_vote.jpg)

2. **The bowl itself.** Bowl wall at (489, 562), 89 px inside the bowl's region: the frontmost label is 109, unlisted; at (825, 370) it is 0. The vote does not help, because no pixel of the 5x5 window shows a listed label. The bowl passes 62 of its 110 sweep clicks.

![Single pixel on the bowl wall at (489, 562): No object under cursor (label 109)](position2/05_failure_bowl_single.jpg)
3. **A different listed object in front** (easy clicks 14 and 19: label_129 picked as label_113, label_176 as label_196). Both clicks were only 13 and 16 px inside their region, the shallowest of the 20.
4. **A background click near an object selects it under the vote.** 33 of 64 background clicks selected an object, against 26 for a single pixel, and the robustness check above failed. A wider window widens this.
5. **The id pass is not the picture.** The id buffer holds the frontmost Gaussian per pixel, however faint (`picker.ts:210`). The ground truth here is the composited picture, where a faint front Gaussian barely shows. A click is judged by the first, the user by the second.

## 6. Why the labels matter, and what is still open

- The labels are `argmax` over 256 classes per Gaussian, with no cleanup, so large smooth objects carry scattered Gaussians of many other classes. The real package will be one bowl mask (63,202 Gaussians in Person 3's run, against 61,547 for label 108 here) and 0 elsewhere, so the failure mix will differ: there are no unlisted small labels, but a front Gaussian of label 0 can still cover the bowl. **Re-run on the real package before judging the algorithm** (blocked on the Gaussian Grouping arrays and the converter, research PRs #12 and #10).
- The "agreed set of 20 easy clicks" is generated, not agreed. Persons 3 and 6 should confirm the rule (at least 10 px inside, at most 3 per object, two views) or supply the points.
- Opacity- or depth-weighted voting is not implemented: the id pass returns only the Gaussian index, so weighting by opacity needs another readback or pass. The vote here is spatial only.
- The pick uses the `set` mode of the id pass, so an object that is already selected can be clicked again (an `add` pick would exclude it).
- `.ssproj` reopen loses the Morton `order`, so labels no longer map (Person 4's report, app PR #9). Not tested here.
- One machine, one browser, one scene; injected input; labels 27 and 180 have no easy point in either view.

## 7. Reproduce

```powershell
cd apps/editor
npm test                                   # 68 pass
npm run build
cd ../..
uv run --no-project --python 3.12 --with numpy python scripts/derive_ramen_labels.py data/cache/lerf-mask-ramen --out data/cache/lerf-mask-ramen/labels_exploratory.npy
uv run --no-project --python 3.12 --with numpy python scripts/make_exploratory_manifest.py data/cache/lerf-mask-ramen --include 108:yellow_bowl
cd apps/editor
node scripts/click-object-benchmark.mjs ../../data/cache/lerf-mask-ramen labels_exploratory.npy ../../data/outputs/week3-click
```

`docs/week3/position2/results.json` holds every click, latency sample and sweep difference (the metrics file for Person 6). `CHROME_PATH` overrides the browser; the camera poses are for the ramen scene.

By hand: load the PLY, Objects > Load, pick `scene.json` and `labels_exploratory.npy`, press K (or the cube button next to the eyedropper), click an object. The `Pick:` button switches between one pixel and the 5x5 vote. For latency, paste into the DevTools console:

```js
window.__lat = [];
let t0 = 0;
addEventListener('pointerup', () => { t0 = performance.now(); }, true);
editor.on('selectionChanged', () => {
  if (!t0 || performance.now() - t0 > 500) return; // a later change is not this click
  const t1 = performance.now(), start = t0;
  t0 = 0;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    __lat.push({ toSelection: t1 - start, toFrame: performance.now() - start });
  }));
});
```

## 8. Interface notes (Person 1, Person 6)

| Event | Meaning |
| --- | --- |
| `select.object({ x, y })` | Normalised viewport point; reads the id window, votes, selects the object. Called by the click tool; unchanged signature. |
| `objects.idOf(splat, instance)` | Selectable object id of an editor instance, or `null` (reserved, unlisted or not movable). |
| `objects.pick(splat, instance)` | Ascending instance indices of that instance's object, or `null`; sets the status line. |
| `objects.pickRadius()` | `0` (single pixel) or `2` (5x5 vote), from the `Pick:` button. |
| `select.objectInstances(resolve)` | Objects-list selection. `resolve(splat)` returns the object's instance indices (or `null` to skip) and runs inside the command slot, where the `SelectObjectOp` is also built, so quick clicks on two buttons leave only the second object selected. |

Objects whose `movable` is omitted in `scene.json` are treated as movable, the schema default.

Person 6: `results.json` carries the click-to-highlight samples and the network counts; the script is the repeatable protocol.
