import type { CommandContext, CommandQueue } from './command-queue';
import { SelectObjectOp } from './edit-ops';
import type { Splat } from './splat';

// Makes `splat`'s selection exactly `instances` (ascending instance indices, as
// ObjectIndex.instanceIndices returns them); null clears it. Must run inside the
// caller's command slot so the op records the flags as they are in that slot.
// Pushes nothing onto the undo stack when the selection would not change.
const applyObjectSelection = async (ctx: CommandContext, splat: Splat, instances: Uint32Array | null) => {
    if (!instances && splat.instances.numSelected === 0) {
        return;
    }

    const op = new SelectObjectOp(splat, instances ?? new Uint32Array(0), 'set');
    if (op.toSelect.empty && op.toDeselect.empty) {
        op.destroy();
        return;
    }

    await ctx.apply(op);
};

// Object selection for callers outside a command slot (the Objects list). The
// targets and their instance indices are resolved inside the slot, so a
// selection queued behind other work (another object, a delete, an undo) sees
// the flags and instance order those commands leave behind. `resolve` returning
// null leaves that target alone.
const queueObjectSelection = (
    commandQueue: CommandQueue,
    targets: () => Splat[],
    resolve: (splat: Splat) => Uint32Array | null
): Promise<void> => {
    return commandQueue.enqueue(async (ctx) => {
        for (const splat of targets()) {
            const instances = resolve(splat);
            if (instances) {
                await applyObjectSelection(ctx, splat, instances);
            }
        }
    });
};

export { applyObjectSelection, queueObjectSelection };
