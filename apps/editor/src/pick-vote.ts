// Click-to-object picking by a small weighted vote over the id buffer around the click.
//
// The id pass gives the frontmost Gaussian per pixel. In a captured scene that Gaussian is
// often a faint splat in front of the object, labelled as something else, so a single pixel
// can miss an object that clearly covers the click. Voting over a few neighbouring pixels,
// ignoring pixels that carry no selectable object, recovers the object most of the pixel
// neighbourhood belongs to.

// half-width of the voting window: 0 is a single pixel, 2 is 5 x 5 pixels
const PICK_RADIUS_VOTE = 2;

// weight of the pixel (dx, dy) pixels away from the click: 1 at the click, falling off
// with distance, so the clicked pixel counts most and the window edge least
const pickWeight = (dx: number, dy: number) => 1 / (1 + dx * dx + dy * dy);

// Winner of a weighted vote. candidates[i] is the object id found at pixel i, or -1 when that
// pixel holds no selectable object; weights[i] is its weight. Returns the object with the
// largest total weight and the index of its single heaviest pixel (ties: the lower id), or
// null when nobody voted.
const voteWinner = (candidates: ArrayLike<number>, weights: ArrayLike<number>) => {
    const totals = new Map<number, { total: number; best: number; bestWeight: number }>();
    for (let i = 0; i < candidates.length; ++i) {
        const id = candidates[i];
        if (id < 0) continue;
        const entry = totals.get(id);
        if (!entry) {
            totals.set(id, { total: weights[i], best: i, bestWeight: weights[i] });
        } else {
            entry.total += weights[i];
            if (weights[i] > entry.bestWeight) {
                entry.best = i;
                entry.bestWeight = weights[i];
            }
        }
    }

    let winner: { id: number; index: number; total: number } | null = null;
    for (const [id, entry] of totals) {
        if (!winner || entry.total > winner.total || (entry.total === winner.total && id < winner.id)) {
            winner = { id, index: entry.best, total: entry.total };
        }
    }
    return winner && { id: winner.id, index: winner.index };
};

export { PICK_RADIUS_VOTE, pickWeight, voteWinner };
