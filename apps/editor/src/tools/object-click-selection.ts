// SGD3DGS week-3 object-click tool ("click mode").
//
// While active, a left click on the viewport selects the whole labelled object
// under the cursor ('select.object' in editor.ts); a click on empty space or an
// unlabelled Gaussian clears the selection. A press that moves more than a few
// pixels is a camera drag, not a click: the tool never stops the pointer events,
// so the camera controller on #canvas-container keeps orbiting/panning as usual.

import type { Events } from '../events';

// pointer travel (css px) above which a press counts as a camera drag
const CLICK_DRAG_THRESHOLD = 4;

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

class ObjectClickSelection {
    activate: () => void;
    deactivate: () => void;

    constructor(events: Events, parent: HTMLElement) {
        // the press being tracked, or null between presses
        let press: { pointerId: number; x: number; y: number; dragged: boolean } | null = null;

        // a click's pick is still running; ignore new clicks until it settles
        let picking = false;

        const pointerdown = (event: PointerEvent) => {
            // a second pointer (e.g. the other finger of a pinch) moves the camera
            // even while the first one holds still, so the pending press is no click
            if (press && event.pointerId !== press.pointerId) {
                press.dragged = true;
            }
            const primary = event.pointerType === 'mouse' ? event.button === 0 : event.isPrimary;
            if (!primary || press) {
                return;
            }
            // no preventDefault/stopPropagation: the camera must see the press
            press = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, dragged: false };
        };

        // the camera controller captures the pointer on #canvas-container, so
        // move/up events no longer target this element; listen on window instead
        const pointermove = (event: PointerEvent) => {
            if (press && event.pointerId === press.pointerId && !press.dragged) {
                const dx = event.clientX - press.x;
                const dy = event.clientY - press.y;
                if (dx * dx + dy * dy > CLICK_DRAG_THRESHOLD * CLICK_DRAG_THRESHOLD) {
                    press.dragged = true;
                }
            }
        };

        const pointerup = async (event: PointerEvent) => {
            if (!press || event.pointerId !== press.pointerId) {
                return;
            }
            const { dragged } = press;
            press = null;

            if (dragged || picking) {
                return;
            }

            // normalized (0-1) viewport coordinates of the release point
            const rect = parent.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) {
                return;
            }
            const point = {
                x: clamp01((event.clientX - rect.left) / rect.width),
                y: clamp01((event.clientY - rect.top) / rect.height)
            };

            picking = true;
            try {
                await events.invoke('select.object', point);
            } finally {
                picking = false;
            }
        };

        const pointercancel = (event: PointerEvent) => {
            if (press && event.pointerId === press.pointerId) {
                press = null;
            }
        };

        this.activate = () => {
            parent.style.display = 'block';
            parent.addEventListener('pointerdown', pointerdown);
            window.addEventListener('pointermove', pointermove, true);
            window.addEventListener('pointerup', pointerup, true);
            window.addEventListener('pointercancel', pointercancel, true);
        };

        this.deactivate = () => {
            parent.style.display = 'none';
            press = null;
            parent.removeEventListener('pointerdown', pointerdown);
            window.removeEventListener('pointermove', pointermove, true);
            window.removeEventListener('pointerup', pointerup, true);
            window.removeEventListener('pointercancel', pointercancel, true);
        };
    }
}

export { ObjectClickSelection };
