"""Derive a per-Gaussian label array for LERF-Mask ramen (benchmark input only).

Gaussian Grouping stores a 16-d identity feature (`obj_dc_*`) per Gaussian and a
256-class linear classifier (`classifier.pth`). The argmax over the classifier
output is the per-Gaussian class used by the method. This script reproduces that
without torch, so it can run on any machine.

The output is *exploratory*: it is in PLY vertex order, uncorrected, and is not
the canonical `object_id.npy` of the scene contract. Use it to benchmark
object -> Gaussian index structures only.

    uv run --with numpy python scripts/derive_ramen_labels.py \
        data/cache/lerf-mask-ramen --out data/cache/lerf-mask-ramen/labels_exploratory.npy
"""

from __future__ import annotations

import argparse
import pickle
import zipfile
from pathlib import Path

import numpy as np


class _Storage:
    def __init__(self, key: str, dtype: np.dtype) -> None:
        self.key = key
        self.dtype = dtype


_DTYPES = {"FloatStorage": np.float32, "HalfStorage": np.float16, "LongStorage": np.int64}


class _Unpickler(pickle.Unpickler):
    def __init__(self, fp, archive: zipfile.ZipFile, prefix: str) -> None:
        super().__init__(fp)
        self.archive = archive
        self.prefix = prefix

    def find_class(self, module: str, name: str):
        if name in _DTYPES:
            return _DTYPES[name]
        if name == "_rebuild_tensor_v2":
            return self._rebuild
        if name == "OrderedDict":
            from collections import OrderedDict

            return OrderedDict
        raise pickle.UnpicklingError(f"unsupported global {module}.{name}")

    def persistent_load(self, pid):
        _, dtype, key, _, _ = pid
        raw = self.archive.read(f"{self.prefix}/data/{key}")
        return np.frombuffer(raw, dtype=dtype)

    @staticmethod
    def _rebuild(storage, offset, size, stride, *_):
        flat = storage[offset:]
        return np.lib.stride_tricks.as_strided(
            flat, shape=size, strides=[s * flat.itemsize for s in stride]
        ).copy()


def load_classifier(path: Path) -> tuple[np.ndarray, np.ndarray]:
    with zipfile.ZipFile(path) as archive:
        pkl = next(n for n in archive.namelist() if n.endswith("data.pkl"))
        prefix = pkl.rsplit("/", 1)[0]
        with archive.open(pkl) as fp:
            state = _Unpickler(fp, archive, prefix).load()
    weight = state["weight"].reshape(state["weight"].shape[0], -1)
    return weight, state["bias"]


def read_ply_features(path: Path) -> tuple[np.ndarray, int]:
    with path.open("rb") as fp:
        header = b""
        while not header.endswith(b"end_header\n"):
            header += fp.readline()
        lines = header.decode("ascii").splitlines()
        count = int(next(l for l in lines if l.startswith("element vertex")).split()[-1])
        names = [l.split()[-1] for l in lines if l.startswith("property float")]
        data = np.fromfile(fp, dtype=np.float32, count=count * len(names)).reshape(count, len(names))
    cols = [names.index(f"obj_dc_{i}") for i in range(16)]
    return data[:, cols], count


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("scene_dir", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()

    weight, bias = load_classifier(args.scene_dir / "classifier.pth")
    features, count = read_ply_features(args.scene_dir / "point_cloud.ply")
    labels = np.empty(count, dtype=np.uint16)
    for start in range(0, count, 200_000):
        block = features[start : start + 200_000]
        labels[start : start + len(block)] = np.argmax(block @ weight.T + bias, axis=1)

    np.save(args.out, labels)
    ids, sizes = np.unique(labels, return_counts=True)
    print(f"wrote {args.out}: {count} gaussians, {len(ids)} distinct labels")
    for i in np.argsort(sizes)[::-1][:10]:
        print(f"  label {ids[i]:3d}: {sizes[i]:8d}")


if __name__ == "__main__":
    main()
