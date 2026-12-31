"""JPEG コーデックの照合用。libjpeg 系(Pillow、jpeglib)だけを使い、src/ とは独立に動く。

    python tools/jpeg_ref.py corpus 出力フォルダー [元の画像...]
    python tools/jpeg_ref.py digest 画像...
    python tools/jpeg_ref.py progressive 入力 出力      係数を変えずにプログレッシブへ変換する

digest は、画像ごとに 1 行の JSON を出す。係数は成分の順、実ブロックの行優先、
ジグザグ順の int16 LE で並べ、その SHA-256 を取る。
"""

import hashlib
import itertools
import json
import sys
from pathlib import Path

import jpeglib
import mozjpeg_lossless_optimization
import numpy as np
from PIL import Image

ZIGZAG = sorted(range(64), key=lambda i: (i // 8 + i % 8, i // 8 if (i // 8 + i % 8) % 2 else i % 8))


def digest(path: str) -> dict:
    image = jpeglib.read_dct(path)
    planes = [image.Y] if image.num_components == 1 else [image.Y, image.Cb, image.Cr]
    sha = hashlib.sha256()
    quant = hashlib.sha256()
    for index, plane in enumerate(planes):
        rows, columns = plane.shape[:2]
        sha.update(np.ascontiguousarray(plane).reshape(rows, columns, 64)[:, :, ZIGZAG].astype("<i2").tobytes())
        quant.update(np.asarray(image.get_component_qt(index)).reshape(64)[ZIGZAG].astype("<u2").tobytes())
    return {
        "width": int(image.width),
        "height": int(image.height),
        "blocks": [list(map(int, p.shape[:2])) for p in planes],
        "coefficients": sha.hexdigest(),
        "quant": quant.hexdigest(),
    }


def scene(width: int, height: int, seed: int) -> Image.Image:
    rng = np.random.default_rng(seed)
    y, x = np.mgrid[0:height, 0:width]
    base = np.stack([x * 255 / width, y * 255 / height, (x + y) * 255 / (width + height)], axis=-1)
    waves = 50 * np.sin(x / 7)[..., None] * np.cos(y / 11)[..., None]
    noise = rng.normal(0, 25, (height, width, 3)) * (x > width / 2)[..., None]
    return Image.fromarray(np.clip(base + waves + noise, 0, 255).astype(np.uint8), "RGB")


def corpus(folder: str, sources: list[str]) -> None:
    out = Path(folder)
    out.mkdir(parents=True, exist_ok=True)
    sizes = [(160, 120), (161, 119), (17, 33), (8, 8), (1, 1), (250, 9)]
    samplings = ["4:4:4", "4:2:2", "4:2:0"]
    # Pillow で書けない比率は jpeglib で書く。(縦, 横) の順
    unusual = {"440": ((2, 1), (1, 1), (1, 1)), "411": ((1, 4), (1, 1), (1, 1)), "410": ((2, 4), (1, 1), (1, 1)),
               "v3": ((3, 1), (1, 1), (1, 1)), "mixed": ((2, 1), (1, 2), (1, 1))}
    restarts = [{}, {"restart_marker_blocks": 5}, {"restart_marker_rows": 1}]
    for (i, size), sampling in itertools.product(enumerate(sizes), samplings):
        image = scene(*size, seed=i)
        for (r, restart), progressive, quality in itertools.product(enumerate(restarts), [False, True], [30, 92]):
            name = f"{size[0]}x{size[1]}-{sampling.replace(':', '')}-r{r}-{'prog' if progressive else 'base'}-q{quality}.jpg"
            image.save(out / name, quality=quality, subsampling=sampling, progressive=progressive, **restart)
        image.save(out / f"{size[0]}x{size[1]}-{sampling.replace(':', '')}-opt.jpg", quality=80, subsampling=sampling, optimize=True)
    for (i, size), (label, factors) in itertools.product(enumerate(sizes), unusual.items()):
        for name, flags in (("base", []), ("prog", ["+PROGRESSIVE_MODE"])):
            image = jpeglib.from_spatial(np.asarray(scene(*size, seed=i)))
            image.samp_factor = factors
            image.write_spatial(str(out / f"{size[0]}x{size[1]}-{label}-{name}.jpg"), qt=80, flags=flags)
    for i, size in enumerate(sizes):
        for progressive in (False, True):
            image = scene(*size, seed=i).convert("L")
            image.save(out / f"{size[0]}x{size[1]}-gray-{'prog' if progressive else 'base'}.jpg", quality=85, progressive=progressive)
    for i, source in enumerate(sources):
        image = Image.open(source).convert("RGB")
        image.save(out / f"photo{i}-prog.jpg", quality=88, progressive=True)
        image.save(out / f"photo{i}-base.jpg", quality=95, subsampling="4:4:4", restart_marker_rows=1)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    command, *args = sys.argv[1:]
    if command == "corpus":
        corpus(args[0], args[1:])
    elif command == "digest":
        for path in args:
            print(json.dumps(digest(path)))
    elif command == "progressive":
        Path(args[1]).write_bytes(mozjpeg_lossless_optimization.optimize(Path(args[0]).read_bytes()))
    else:
        sys.exit(__doc__)
