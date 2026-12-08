## Achievements of Task 1 (Week 3): click-to-object selection

- New **object click tool** ("click mode"): clicking one visible Gaussian of a
  labelled object selects **all** Gaussians with the same `object_id`, including
  the ones hidden behind it.
- Selection runs entirely in the browser: no network or Python call.
- Clicking empty space or an unlabelled (background) Gaussian clears the selection.
- A camera drag is not a click: if the pointer moves more than 4 px while
  pressed, the camera orbits/pans as usual and the selection is not touched.
- Selections go through the editor's normal `SelectOp`, so **Ctrl+Z** undoes them
  and the existing move/rotate tools work on the result.
- Tested with the week-2 dummy files (`object_id = 1` for Gaussians inside the
  predefined cube), so it does not depend on Person 2's picking work yet.

> Note: the new tool sits **next to the eyedropper** in the bottom toolbar, but it
> is a separate tool. The eyedropper (Ctrl+E) still selects Gaussians by
> *colour*; the object tool selects by *object label*. Both use the same
> single-pixel GPU pick to find the Gaussian under the cursor.

### Notes 
- This still uses the dummy .npy and scene.json files created last week, which should be replaced with the actual files determined by the group 
- Before that happen I kept using these dummy files

![Selecting Gaussians](./gaussianSelection.png)
- The buttom bar has now an 'object Selection' tool (shortcut: K)
- For now, the dummy .npy file only assigns an object id to certain gaussians inside of the bowl
- when the tool is selected, the user can click on a gaussian in the bowl and every
 one of them with the same object_id will be selected
- clicking elsewhere (when still with the 'object Selection' tool) will deselect the gaussians
- Keep in mind that this uses the dummy files and not the ones done by person 4

## How to select an object by clicking

1. Load the scene `.ply`.
2. In the **Objects** panel, click **Load…** and pick `scene.json` **and**
   `object_id.npy` together (Ctrl+click both in the same dialog).
   The object buttons appear and the status line shows the label method.
3. Turn on click mode: the cube-with-pointer button right of the eyedropper, or
   press **K**. Press **K** again or **Esc** to leave it.
4. Click a Gaussian of the object (for the dummy files: anything inside the cube).
   The whole object is highlighted and the panel shows e.g.
   `cube: 1234 Gaussians selected`.
5. Move it with the normal move/rotate tools; **Ctrl+Z** undoes.
6. Click empty space or background to deselect.

If the panel says **"No object under cursor"**, the clicked Gaussian's label is
not in `scene.json`, or the object has `movable: false`. A **label count ≠ PLY
count** message means the labels belong to a different PLY.

## How it works

```
click (x, y)
  → pickIds: frontmost Gaussian under the cursor (editor instance i)   editor.ts, 'select.object'
  → instance i → static row → PLY file row (week-2 mapping)            object-panel.ts, 'objects.pick'
  → labels[fileRow] = object_id
  → mask of every Gaussian with that object_id → SelectOp('set')
```

## Changed files

| File | Change |
|---|---|
| [object-panel.ts](../../apps/editor/src/ui/object-panel.ts) | Mask building shared by the list buttons and clicks; new `objects.pick(splat, instance)` lookup |
| [editor.ts](../../apps/editor/src/editor.ts) | New `select.object(point)` command: single-pixel pick → `objects.pick` → `SelectOp` |
| [object-click-selection.ts](../../apps/editor/src/tools/object-click-selection.ts) | New click-mode tool with click-vs-drag detection |
| [main.ts](../../apps/editor/src/main.ts) | Registers the tool as `objectSelection` |
| [bottom-toolbar.ts](../../apps/editor/src/ui/bottom-toolbar.ts), [select-object.svg](../../apps/editor/src/ui/svg/select-object.svg) | Toolbar button and icon |
| [shortcut-manager.ts](../../apps/editor/src/shortcut-manager.ts), [shortcuts-popup.ts](../../apps/editor/src/ui/shortcuts-popup.ts) | **K** shortcut |
| `static/locales/*.json` | Tooltip/shortcut text (English in every locale so `lint:locales` passes) |
| [npy.ts](../../apps/editor/src/sgd3dgs/npy.ts) | Restored `.npy` reader (needed for loading labels) |

## Handover to Person 2

Only the choice of the clicked Gaussian (the `pickIds` call in `select.object`)
is single-pixel. Neighbourhood voting and ambiguity handling can replace that
call without changing the panel or the tool.
