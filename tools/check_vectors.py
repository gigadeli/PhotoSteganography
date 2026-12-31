#!/usr/bin/env python3
"""固定テストベクトル test/vectors/vectors.json を extract_ref で照合する。

    python tools/check_vectors.py [vectors.json のパス]

すべて一致すれば終了コード 0、違えば項目名と期待値・実際値を出力して 1 を返す。
"file" 以外のキー (将来追加される "sns" など) は無視する。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path

import numpy as np
from nacl.bindings import crypto_aead_xchacha20poly1305_ietf_decrypt

import extract_ref as er

DEFAULT_VECTORS = (
    Path(__file__).resolve().parent.parent / "test" / "vectors" / "vectors.json"
)


def _pack_bits(bits: np.ndarray) -> bytes:
    return np.packbits(np.asarray(bits, dtype=np.uint8), bitorder="little").tobytes()


def _u32_le_bytes(values) -> bytes:
    return np.asarray(values, dtype="<u4").tobytes()


def _json_value(value) -> str:
    try:
        return json.dumps(value, ensure_ascii=False, sort_keys=True)
    except Exception:
        return repr(value)


def _check_vector(vector: dict, base_dir: Path, index: int, mismatches: list) -> None:
    def add(field: str, expected, actual) -> None:
        if expected != actual:
            mismatches.append((f"file[{index}].{field}", expected, actual))

    image_path = base_dir / str(vector.get("image", ""))
    try:
        parity, fmt, width, height = er.load_parity(str(image_path))
    except Exception as exc:
        add("image", "loadable", f"{type(exc).__name__}: {exc}")
        return

    n = int(parity.shape[0])
    add("format", vector.get("format"), fmt)
    add("width", vector.get("width"), width)
    add("height", vector.get("height"), height)
    add("n", vector.get("n"), n)

    passphrase = vector.get("passphrase")
    try:
        salt_positions = er.public_layout(fmt, width, height, n)
        salt_parity = parity[np.asarray(salt_positions, dtype=np.int64)]
        salt = _pack_bits(er.stc_extract(salt_parity, er.SALT_BITS))
        keys = er.derive_keys(passphrase, salt)
    except Exception as exc:
        add("computation", "success", f"{type(exc).__name__}: {exc}")
        return

    add("salt", vector.get("salt"), salt.hex())
    add(
        "saltPositions",
        vector.get("saltPositions"),
        hashlib.sha256(_u32_le_bytes(salt_positions)).hexdigest(),
    )

    actual_keys = {
        "headerKey": keys["header_key"].hex(),
        "headerNonce": keys["header_nonce"].hex(),
        "bodyKey": keys["body_key"].hex(),
        "bodyNonce": keys["body_nonce"].hex(),
        "permutationKey": keys["permutation_key"].hex(),
    }
    expected_keys = vector.get("keys")
    if isinstance(expected_keys, dict):
        for name, actual in actual_keys.items():
            add(f"keys.{name}", expected_keys.get(name), actual)
    else:
        add("keys", expected_keys, actual_keys)

    # 残りの番号を昇順に並べ、extract_ref の permutation で並べ替える。
    used = np.zeros(n, dtype=bool)
    used[np.asarray(salt_positions, dtype=np.int64)] = True
    remaining = np.flatnonzero(~used).astype(np.uint32)
    try:
        order = er.permutation(keys["permutation_key"], remaining)
    except Exception as exc:
        add("permutation", vector.get("permutation"), f"{type(exc).__name__}: {exc}")
        order = None
    else:
        add(
            "permutation",
            vector.get("permutation"),
            hashlib.sha256(_u32_le_bytes(order)).hexdigest(),
        )

    header_plain = None
    if order is not None:
        header_idx = np.asarray(order[: er.HEADER_ELEMENTS], dtype=np.int64)
        sealed_header = _pack_bits(
            er.stc_extract(parity[header_idx], er.HEADER_BITS)
        )
        add("sealedHeader", vector.get("sealedHeader"), sealed_header.hex())

        P = (
            er.DOMAIN
            + bytes((fmt,))
            + n.to_bytes(4, "little")
            + salt
        )
        try:
            header_plain = crypto_aead_xchacha20poly1305_ietf_decrypt(
                sealed_header, P, keys["header_nonce"], keys["header_key"]
            )
        except Exception as exc:
            add(
                "header",
                vector.get("header"),
                f"decrypt failed: {type(exc).__name__}: {exc}",
            )
        else:
            add("header", vector.get("header"), header_plain.hex())

    if order is not None and header_plain is not None and len(header_plain) == 16:
        encrypted_body_len = int.from_bytes(header_plain[4:8], "little")
        M = encrypted_body_len * 8
        body_idx = np.asarray(order[er.HEADER_ELEMENTS :], dtype=np.int64)
        try:
            sealed_body = er.body_extract(parity[body_idx], M)
        except Exception as exc:
            add(
                "sealedBody",
                vector.get("sealedBody"),
                f"body_extract failed: {type(exc).__name__}: {exc}",
            )
        else:
            add(
                "sealedBody",
                vector.get("sealedBody"),
                hashlib.sha256(sealed_body).hexdigest(),
            )
            # §6 の分割で各セグメントを個別に取り出し、ビット列(1 ビット 1 バイト)を比べる
            B = len(body_idx)
            S = -(-B // er.SEGMENT_MAX_ELEMENTS)
            segments = []
            for t in range(S):
                part = parity[body_idx[t * B // S : (t + 1) * B // S]]
                bits = er.stc_extract(part, (t + 1) * M // S - t * M // S)
                segments.append(hashlib.sha256(np.asarray(bits, dtype=np.uint8).tobytes()).hexdigest())
            add("segments", vector.get("segments"), segments)
    else:
        add("sealedBody", vector.get("sealedBody"), "unavailable")

    try:
        entries = er.extract_elements(parity, fmt, width, height, passphrase)
    except Exception as exc:
        add("files", vector.get("files"), f"extract failed: {type(exc).__name__}: {exc}")
        return

    actual_files = [
        {
            "name": name,
            "size": len(data),
            "sha256": hashlib.sha256(data).hexdigest(),
        }
        for name, data in entries
    ]
    expected_files = vector.get("files")
    if not isinstance(expected_files, list):
        add("files", expected_files, actual_files)
        return
    if len(expected_files) != len(actual_files):
        add("files.length", len(expected_files), len(actual_files))
    for j in range(min(len(expected_files), len(actual_files))):
        expected = expected_files[j]
        actual = actual_files[j]
        if not isinstance(expected, dict):
            add(f"files[{j}]", expected, actual)
            continue
        for key in ("name", "size", "sha256"):
            add(f"files[{j}].{key}", expected.get(key), actual[key])


def _check_override_vector(
    vector: dict, base_dir: Path, index: int, mismatches: list
) -> None:
    def add(field: str, expected, actual) -> None:
        if expected != actual:
            mismatches.append((f"override[{index}].{field}", expected, actual))

    image_path = base_dir / str(vector.get("image", ""))
    passphrase = vector.get("passphrase")
    try:
        entries, W = er.extract_override_details(str(image_path), passphrase)
    except Exception as exc:
        add("files", vector.get("files"), f"extract failed: {type(exc).__name__}: {exc}")
        return

    add("limit", vector.get("limit"), W)

    actual_files = [
        {
            "name": name,
            "size": len(data),
            "sha256": hashlib.sha256(data).hexdigest(),
        }
        for name, data in entries
    ]
    expected_files = vector.get("files")
    if not isinstance(expected_files, list):
        add("files", expected_files, actual_files)
        return
    if len(expected_files) != len(actual_files):
        add("files.length", len(expected_files), len(actual_files))
    for j in range(min(len(expected_files), len(actual_files))):
        expected = expected_files[j]
        actual = actual_files[j]
        if not isinstance(expected, dict):
            add(f"files[{j}]", expected, actual)
            continue
        for key in ("name", "size", "sha256"):
            add(f"files[{j}].{key}", expected.get(key), actual[key])


def main(argv=None) -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

    parser = argparse.ArgumentParser(
        description="固定テストベクトルを tools/extract_ref.py と照合する"
    )
    parser.add_argument(
        "vectors",
        nargs="?",
        default=str(DEFAULT_VECTORS),
        help="vectors.json のパス (省略時は test/vectors/vectors.json)",
    )
    args = parser.parse_args(argv)

    vectors_path = Path(args.vectors)
    try:
        data = json.loads(vectors_path.read_text(encoding="utf-8"))
    except Exception as exc:
        print(f"error: cannot read {vectors_path}: {exc}", file=sys.stderr)
        return 1
    if not isinstance(data, dict):
        print("error: vectors.json must contain a JSON object", file=sys.stderr)
        return 1

    file_vectors = data.get("file")
    if not isinstance(file_vectors, list) or not file_vectors:
        print('error: "file" must be a non-empty list', file=sys.stderr)
        return 1

    mismatches: list[tuple[str, object, object]] = []
    for index, vector in enumerate(file_vectors):
        if not isinstance(vector, dict):
            mismatches.append((f"file[{index}]", "object", vector))
            continue
        _check_vector(vector, vectors_path.parent, index, mismatches)

    override_vectors = data.get("override")
    checked_override = 0
    if isinstance(override_vectors, list):
        for index, vector in enumerate(override_vectors):
            if not isinstance(vector, dict):
                mismatches.append((f"override[{index}]", "object", vector))
                continue
            image_name = Path(str(vector.get("image", ""))).name
            if image_name not in ("override.png", "override.jpg", "override-small.png"):
                continue
            checked_override += 1
            _check_override_vector(vector, vectors_path.parent, index, mismatches)

    if mismatches:
        for field, expected, actual in mismatches:
            print(f"MISMATCH {field}")
            print(f"  expected: {_json_value(expected)}")
            print(f"  actual:   {_json_value(actual)}")
        return 1

    print(
        f"OK: {len(file_vectors)} file vector(s), "
        f"{checked_override} override vector(s)"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
