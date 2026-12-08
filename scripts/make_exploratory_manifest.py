"""Write a throwaway scene.json for an exploratory label array (editor testing only).

The editor's object panel needs a manifest next to `object_id.npy`. Until the real
canonical package exists, this builds one for the output of
`derive_ramen_labels.py`: one object per label with at least `--min-size`
Gaussians (plus any `--include` ids). Names are placeholders and the ids are
method classes, not verified objects; do not publish the result.

    uv run --no-project --python 3.12 --with numpy python scripts/make_exploratory_manifest.py \
        data/cache/lerf-mask-ramen --labels labels_exploratory.npy --include 108:yellow_bowl
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

import numpy as np

# the contract's static background id; never listed as an object
BACKGROUND = 0


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fp:
        for block in iter(lambda: fp.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("scene_dir", type=Path)
    parser.add_argument("--labels", default="labels_exploratory.npy")
    parser.add_argument("--ply", default="point_cloud.ply")
    parser.add_argument("--min-size", type=int, default=20_000)
    parser.add_argument(
        "--include", nargs="*", default=[], metavar="ID:NAME", help="extra ids with a name"
    )
    parser.add_argument("--out", type=Path, help="default: <scene_dir>/scene.json")
    args = parser.parse_args()

    labels_path = args.scene_dir / args.labels
    ply_path = args.scene_dir / args.ply
    labels = np.load(labels_path)
    if labels.dtype != np.uint16 or labels.ndim != 1:
        raise SystemExit(
            f"{labels_path}: expected uint16[N], got {labels.dtype}{list(labels.shape)}"
        )

    names = {int(i): n for i, n in (item.split(":", 1) for item in args.include)}
    ids, sizes = np.unique(labels, return_counts=True)
    large = {int(i) for i, n in zip(ids, sizes, strict=True) if n >= args.min_size}
    chosen = sorted((large - {BACKGROUND}) | set(names))

    manifest = {
        "schema_version": "0.1",
        "scene_id": args.scene_dir.name,
        "display_name": f"{args.scene_dir.name} (exploratory labels)",
        "coordinate_system": {
            "up_axis": "+Y",
            "handedness": "right",
            "unit": "unknown",
            "meters_per_unit": None,
        },
        "source": {
            "path": args.ply,
            "sha256": sha256(ply_path),
            "format": "3dgs-ply",
            "gaussian_count": int(labels.shape[0]),
        },
        "cameras": None,
        "labels": {
            "path": args.labels,
            "sha256": sha256(labels_path),
            "format": "npy-uint16",
            "gaussian_count": int(labels.shape[0]),
            "method": "gaussian-grouping-classifier-argmax (exploratory)",
            "method_version": "0",
            "confidence_path": None,
        },
        "objects": [
            {
                "object_id": i,
                "name": names.get(i, f"label_{i}"),
                "movable": True,
                "initial_transform": {
                    "translation": [0.0, 0.0, 0.0],
                    "rotation_xyzw": [0.0, 0.0, 0.0, 1.0],
                    "uniform_scale": 1.0,
                },
                "notes": "exploratory label, not verified",
            }
            for i in chosen
        ],
    }

    out = args.out or args.scene_dir / "scene.json"
    out.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {out}: {len(chosen)} objects, {labels.shape[0]} gaussians")


if __name__ == "__main__":
    main()
