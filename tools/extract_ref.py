#!/usr/bin/env python3
"""PhotoSteganography ファイルモード抽出の独立リファレンス実装。

信頼できる画像(自分で作った固定テストベクトルなど)の照合専用。
§12 の資源上限のうち、メモリの見積もりとチャンク数・セグメント数の上限は実装していないので、
他人から受け取った画像には使わないこと。
PNG は 8bit の RGB / RGBA だけを読む。§4 の、グレースケールやパレットからの展開は実装していない。

docs/DESIGN.md (§4 PNG、§5.1、§6、§7、§8) だけを根拠に書いた独立実装で、
TypeScript 実装 (src/) とはコードを共有しない。PNG (RGB/RGBA 8bit) と
JPEG (Gray/YCbCr、AC の active-block 方式) に対応。

主な公開関数:
    stream_u32(key, count) -> list[int]
    class Stream(key)  # .uniform(r)
    public_layout(format, width, height, n) -> list[int]
    permutation(key, remaining) -> np.ndarray[uint32]
    stc_extract(parity, m) -> np.ndarray[uint8]  # メッセージビット列 (0/1)
    body_extract(parity, M) -> bytes
    derive_keys(passphrase_or_None, salt) -> dict[str, bytes]
    extract_elements(parity, format, width, height, passphrase) -> list[tuple[str, bytes]]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import operator
import os
import sys
import unicodedata
import warnings
import zlib
from array import array
from typing import Iterable, Sequence

import numpy as np
from argon2.low_level import Type as Argon2Type
from argon2.low_level import hash_secret_raw
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from nacl.bindings import crypto_aead_xchacha20poly1305_ietf_decrypt
from nacl.exceptions import CryptoError
from PIL import Image
import jpeglib

# ---------------------------------------------------------------------------
# 定数 (設計書の値をそのまま使う)
# ---------------------------------------------------------------------------

FORMAT_PNG = 1
FORMAT_JPEG = 2

MIN_ELEMENTS = 4_096
# §16.1: 最初の 384 要素のほかに、本文の要素が要る
OVERRIDE_MIN_ELEMENTS = 385
MAX_ELEMENTS = 75_000_000

SALT_ELEMENTS = 1_024
SALT_BITS = 128
SALT_BYTES = 16
HEADER_ELEMENTS = 2_048
HEADER_BITS = 256
HEADER_ENCRYPTED_BYTES = 32
OVERHEAD_ELEMENTS = SALT_ELEMENTS + HEADER_ELEMENTS  # 3,072
SEGMENT_MAX_ELEMENTS = 1_000_000

MAX_UNPACKED_BYTES = 256 * 1024 * 1024
MAX_INPUT_FILE_BYTES = 512 * 1024 * 1024
MAX_FILES = 1_000
MAX_NAME_BYTES = 255

DOMAIN = b"PhotoSteganography/v1"
PUBLIC_LAYOUT_LABEL = b"PhotoSteganography/v1/public-layout"

KDF_TIME_COST = 3
KDF_MEMORY_KIB = 64 * 1024
KDF_PARALLELISM = 1
KDF_HASH_LEN = 32

HKDF_INFO = {
    "header_key": (b"PhotoSteganography/v1/header-key", 32),
    "header_nonce": (b"PhotoSteganography/v1/header-nonce", 24),
    "body_key": (b"PhotoSteganography/v1/body-key", 32),
    "body_nonce": (b"PhotoSteganography/v1/body-nonce", 24),
    "permutation_key": (b"PhotoSteganography/v1/permutation-key", 32),
}

# C[j] = 65 + 2 * ((11*j + 3) mod 32), j = 0..31 (§6)
_C_TABLE = np.array(
    [65 + 2 * ((11 * j + 3) % 32) for j in range(32)], dtype=np.uint8
)

_CHACHA_NONCE_ZERO_16 = b"\x00" * 16
_STREAM_CHUNK_WORDS = 1 << 18
_ZERO_CHUNK = bytes(_STREAM_CHUNK_WORDS * 4)

GENERIC_FAILURE = "extraction failed (no data, wrong passphrase, or corrupted data)"


# ---------------------------------------------------------------------------
# 例外
# ---------------------------------------------------------------------------


class StegoError(Exception):
    """このモジュールが投げる例外の基底。"""


class ExtractionError(StegoError):
    """G3b: データなし・パスフレーズ違い・破損を区別しない一般的な失敗。"""


class FormatError(StegoError):
    """対応外・不正な画像形式。"""


class ResourceLimitError(StegoError):
    """要素数・画素数・展開長などの資源上限超過。"""


def _extraction_failed() -> ExtractionError:
    return ExtractionError(GENERIC_FAILURE)


def _check_input_file_size(path: str) -> None:
    size = os.path.getsize(path)
    if size > MAX_INPUT_FILE_BYTES:
        raise ResourceLimitError("input file size exceeds 512 MiB limit")


# ---------------------------------------------------------------------------
# §8.1 一様乱数 / ChaCha20 鍵ストリーム
# ---------------------------------------------------------------------------


def _new_chacha20_encryptor(key: bytes):
    if not isinstance(key, (bytes, bytearray, memoryview)) or len(key) != 32:
        raise ValueError("ChaCha20 key must be 32 bytes")
    return Cipher(
        algorithms.ChaCha20(bytes(key), _CHACHA_NONCE_ZERO_16), mode=None
    ).encryptor()


def stream_u32(key: bytes, count: int) -> list[int]:
    """ChaCha20(IETF, nonce 0, counter 0) の鍵ストリームを u32 (LE) の列で返す。"""
    count = operator.index(count)
    if count < 0:
        raise ValueError("count must be non-negative")
    if count == 0:
        return []
    enc = _new_chacha20_encryptor(key)
    out: list[int] = []
    remaining = count
    while remaining > 0:
        k = min(remaining, _STREAM_CHUNK_WORDS)
        data = enc.update(_ZERO_CHUNK[: k * 4])
        out.extend(np.frombuffer(data, dtype="<u4").tolist())
        remaining -= k
    return out


class Stream:
    """§8.1 Stream(key)。鍵ストリームを u32 列として読み、uniform(r) を提供する。"""

    def __init__(self, key: bytes):
        self._enc = _new_chacha20_encryptor(key)
        self._buf: list[int] = []
        self._pos = 0

    def _refill(self) -> None:
        data = self._enc.update(_ZERO_CHUNK)
        self._buf = np.frombuffer(data, dtype="<u4").tolist()
        self._pos = 0

    def next_u32(self) -> int:
        if self._pos >= len(self._buf):
            self._refill()
        v = self._buf[self._pos]
        self._pos += 1
        return v

    def uniform(self, r: int) -> int:
        r = operator.index(r)
        if r <= 0 or r > (1 << 32):
            raise ValueError("r must be in 1..2^32")
        limit = ((1 << 32) // r) * r
        while True:
            if self._pos >= len(self._buf):
                self._refill()
            v = self._buf[self._pos]
            self._pos += 1
            if v < limit:
                return v % r


# ---------------------------------------------------------------------------
# §8.2 配置
# ---------------------------------------------------------------------------


def public_layout(
    format: int, width: int, height: int, n: int
) -> list[int]:
    """公開 salt の 1,024 要素の番号を「得た順」に返す。

    残りの番号 (使わなかった番号を昇順に並べたもの) は呼び出し側で作る。
    """
    format = operator.index(format)
    width = operator.index(width)
    height = operator.index(height)
    n = operator.index(n)
    if not (0 <= format <= 0xFF):
        raise ValueError("format must fit in one byte")
    if not (1 <= width <= 0xFFFFFFFF) or not (1 <= height <= 0xFFFFFFFF):
        raise ValueError("width and height must fit in u32 and be positive")
    if not (1 <= n <= 0xFFFFFFFF):
        raise ValueError("n must fit in u32 and be positive")
    if n < SALT_ELEMENTS:
        raise ValueError("n must be at least 1024")

    seed = hashlib.sha256(
        PUBLIC_LAYOUT_LABEL
        + bytes((format,))
        + width.to_bytes(4, "little")
        + height.to_bytes(4, "little")
        + n.to_bytes(4, "little")
    ).digest()
    stream = Stream(seed)
    seen: set[int] = set()
    result: list[int] = []
    while len(result) < SALT_ELEMENTS:
        v = stream.uniform(n)  # 重複は棄却する
        if v not in seen:
            seen.add(v)
            result.append(v)
    return result


def permutation(key: bytes, remaining: Iterable[int]) -> np.ndarray:
    """昇順の remaining に §8.2 の Fisher-Yates を適用した配列を返す。

    i = 末尾..1、j = uniform(i+1)、i と j を交換する。
    """
    if isinstance(remaining, np.ndarray):
        vals_arr = np.ascontiguousarray(remaining, dtype=np.uint32)
        vals = array("I")
        vals.frombytes(memoryview(vals_arr).cast("B"))
    else:
        vals = array("I", (operator.index(x) for x in remaining))

    n = len(vals)
    if n > 1:
        stream = Stream(key)
        uniform = stream.uniform
        a = vals
        for i in range(n - 1, 0, -1):
            j = uniform(i + 1)
            a[i], a[j] = a[j], a[i]

    # frombuffer の base (memoryview) が vals のバッファを保持する。
    return np.frombuffer(vals, dtype=np.uint32)


# ---------------------------------------------------------------------------
# §6 STC 抽出
# ---------------------------------------------------------------------------


def stc_extract(parity: np.ndarray, m: int) -> np.ndarray:
    """§6 の STC 抽出。parity の長さ n の要素から m ビットを復調する。

    返り値は uint8 の 0/1 配列 (長さ m)。先頭はメッセージビット 0。
    """
    p = np.asarray(parity, dtype=np.uint8)
    if p.ndim != 1:
        raise ValueError("parity must be one-dimensional")
    p = p & 1
    n = int(p.shape[0])
    m = operator.index(m)
    if m < 0:
        raise ValueError("m must be non-negative")
    if m == 0:
        return np.empty(0, dtype=np.uint8)
    if n == 0:
        # 要素がなければ全グループが空で出力は 0 ビットになる
        return np.zeros(m, dtype=np.uint8)

    # グループ i は [floor(i*n/m), floor((i+1)*n/m)) を受け持つ。
    starts = (np.arange(m + 1, dtype=np.int64) * n) // m

    active = np.flatnonzero(p)
    if active.size == 0:
        return np.zeros(m, dtype=np.uint8)

    # side="right" なので、幅 0 のグループが複数あっても実際に要素を持つ
    # 後ろのグループへ正しく割り当てられる。
    grp = np.searchsorted(starts, active, side="right") - 1
    local = active - starts[grp]
    cols = local & 31
    vals = _C_TABLE[cols]

    g = np.zeros(m, dtype=np.uint8)
    np.bitwise_xor.at(g, grp, vals)

    # グループ i の XOR 値 g_i のビット b は、メッセージビット i+b に寄与する
    # (状態の右シフトを畳み込みに展開したもの)。
    bits = g & np.uint8(1)
    for b in range(1, 7):
        if b >= m:
            break
        bits[b:] ^= (g[: m - b] >> b) & np.uint8(1)
    return bits


def _bits_to_bytes(bits: np.ndarray) -> bytes:
    b = np.asarray(bits, dtype=np.uint8)
    if b.ndim != 1 or (b.size % 8) != 0:
        raise ValueError("bit count must be a multiple of 8")
    return np.packbits(b, bitorder="little").tobytes()


def body_extract(parity: np.ndarray, M: int) -> bytes:
    """§6 の本文セグメント分割に従って M ビットを抽出し、LE ビット順でバイト列にする。"""
    p = np.asarray(parity, dtype=np.uint8)
    if p.ndim != 1:
        raise ValueError("parity must be one-dimensional")
    M = operator.index(M)
    if M < 0 or (M % 8) != 0:
        raise ValueError("M must be a non-negative multiple of 8")
    B = int(p.shape[0])
    if B == 0:
        if M == 0:
            return b""
        raise ValueError("empty parity cannot carry message bits")

    S = (B + SEGMENT_MAX_ELEMENTS - 1) // SEGMENT_MAX_ELEMENTS
    max_M = S * (B // (2 * S))
    if M > max_M:
        raise ValueError("M violates the column-width condition of section 6")

    all_bits = np.empty(M, dtype=np.uint8)
    for t in range(S):
        e0 = (t * B) // S
        e1 = ((t + 1) * B) // S
        b0 = (t * M) // S
        b1 = ((t + 1) * M) // S
        if b1 > b0:
            all_bits[b0:b1] = stc_extract(p[e0:e1], b1 - b0)
    if M == 0:
        return b""
    return np.packbits(all_bits, bitorder="little").tobytes()


# ---------------------------------------------------------------------------
# §7 暗号
# ---------------------------------------------------------------------------


def derive_keys(passphrase_or_None: str | None, salt: bytes) -> dict[str, bytes]:
    """Argon2id + HKDF-SHA-256 で 5 つの鍵/ノンスを導出する。"""
    if not isinstance(salt, (bytes, bytearray, memoryview)) or len(salt) != SALT_BYTES:
        raise ValueError("salt must be 16 bytes")
    salt_b = bytes(salt)

    if passphrase_or_None is None:
        password_input = b"\x00"
    else:
        if not isinstance(passphrase_or_None, str):
            raise TypeError("passphrase must be str or None")
        if passphrase_or_None == "":
            raise ValueError("empty passphrase is rejected")
        normalized = unicodedata.normalize("NFC", passphrase_or_None)
        if normalized == "":
            raise ValueError("empty passphrase is rejected")
        password_input = b"\x01" + normalized.encode("utf-8")

    ikm = hash_secret_raw(
        secret=password_input,
        salt=salt_b,
        time_cost=KDF_TIME_COST,
        memory_cost=KDF_MEMORY_KIB,
        parallelism=KDF_PARALLELISM,
        hash_len=KDF_HASH_LEN,
        type=Argon2Type.ID,
        version=19,
    )

    keys: dict[str, bytes] = {}
    for name, (info, length) in HKDF_INFO.items():
        keys[name] = HKDF(
            algorithm=hashes.SHA256(), length=length, salt=salt_b, info=info
        ).derive(ikm)
    return keys


# ---------------------------------------------------------------------------
# §8.3 ヘッダ / §8.4 コンテナ
# ---------------------------------------------------------------------------


def _unused_elements(n: int, salt_positions: Sequence[int]) -> np.ndarray:
    """0..n-1 から salt の位置を除き、昇順の uint32 配列で返す。"""
    salt_sorted = np.sort(np.asarray(salt_positions, dtype=np.int64))
    out = np.empty(n - int(salt_sorted.size), dtype=np.uint32)
    pos = 0
    prev = 0
    for x in salt_sorted.tolist():
        if x < prev or x >= n:
            raise ValueError("invalid salt position")
        if x > prev:
            k = x - prev
            out[pos : pos + k] = np.arange(prev, x, dtype=np.uint32)
            pos += k
        prev = x + 1
    if prev < n:
        k = n - prev
        out[pos : pos + k] = np.arange(prev, n, dtype=np.uint32)
        pos += k
    if pos != out.size:
        raise ValueError("duplicate salt position")
    return out


def _parse_header_plaintext(plain: bytes) -> tuple[bool, int, int]:
    if len(plain) != 16:
        raise _extraction_failed()
    version = plain[0]
    flags = plain[1]
    profile = plain[2]
    reserved0 = plain[3]
    encrypted_length = int.from_bytes(plain[4:8], "little")
    unpacked_length = int.from_bytes(plain[8:12], "little")
    reserved1 = plain[12:16]
    if version != 1:
        raise _extraction_failed()
    if (flags & ~0x01) != 0:
        raise _extraction_failed()
    if profile != 1:
        raise _extraction_failed()
    if reserved0 != 0 or reserved1 != b"\x00\x00\x00\x00":
        raise _extraction_failed()
    return bool(flags & 0x01), encrypted_length, unpacked_length


def _raw_inflate_exact(data: bytes, expected_len: int) -> bytes:
    """raw deflate を展開し、長さが expected_len に完全一致することを検査する。"""
    try:
        d = zlib.decompressobj(-15)
        out = d.decompress(data, expected_len + 1)
        if d.unconsumed_tail:
            raise _extraction_failed()
        if not d.eof:
            raise _extraction_failed()
        if d.unused_data:
            raise _extraction_failed()
        tail = d.flush()
        if tail:
            if len(out) + len(tail) > expected_len:
                raise _extraction_failed()
            out += tail
        if len(out) != expected_len:
            raise _extraction_failed()
        return out
    except zlib.error:
        raise _extraction_failed() from None


def _parse_container(data: bytes, unpacked_len: int) -> list[tuple[str, bytes]]:
    if len(data) != unpacked_len:
        raise _extraction_failed()
    total_len = len(data)
    if total_len < 2:
        raise _extraction_failed()
    count = int.from_bytes(data[0:2], "little")
    if count in (0, 0xFFFF):
        # 文章。名前のない 1 件として、UTF-8 に直して返す
        try:
            text = data[2:].decode("utf-8" if count == 0 else "utf-16-le")
        except UnicodeDecodeError:
            raise _extraction_failed() from None
        if not text:
            raise _extraction_failed()
        return [("", text.encode("utf-8"))]
    if count > MAX_FILES:
        raise ResourceLimitError("file count exceeds limit")

    pos = 2
    descriptors: list[tuple[str, int]] = []
    for _ in range(count):
        if pos + 2 > total_len:
            raise _extraction_failed()
        name_len = int.from_bytes(data[pos : pos + 2], "little")
        pos += 2
        if name_len == 0:
            raise _extraction_failed()
        if name_len > MAX_NAME_BYTES:
            raise ResourceLimitError("file name length exceeds limit")
        if pos + name_len + 4 > total_len:
            raise _extraction_failed()
        name_bytes = data[pos : pos + name_len]
        pos += name_len
        try:
            name = name_bytes.decode("utf-8", errors="strict")
        except UnicodeDecodeError:
            raise _extraction_failed() from None
        size = int.from_bytes(data[pos : pos + 4], "little")
        pos += 4
        descriptors.append((name, size))

    data_total = sum(size for _, size in descriptors)
    if pos + data_total != total_len:
        raise _extraction_failed()

    entries: list[tuple[str, bytes]] = []
    for name, size in descriptors:
        if pos + size > total_len:
            raise _extraction_failed()
        entries.append((name, bytes(data[pos : pos + size])))
        pos += size
    if pos != total_len:
        raise _extraction_failed()
    return entries


# ---------------------------------------------------------------------------
# 抽出本体 (形式非依存)
# ---------------------------------------------------------------------------


def extract_elements(
    parity: np.ndarray,
    format: int,
    width: int,
    height: int,
    passphrase: str | None,
) -> list[tuple[str, bytes]]:
    """要素の偶奇配列からコンテナを抽出し、[(ファイル名, データ)] を返す。

    format/width/height は画像形式ごとのローダーが渡す。形式ごとの差は
    パリティ配列を作るところだけに閉じ込め、ここでは扱わない。
    """
    p = np.asarray(parity, dtype=np.uint8)
    if p.ndim != 1:
        raise ValueError("parity must be one-dimensional")
    p = p & 1
    n = int(p.shape[0])
    if n < MIN_ELEMENTS or n > MAX_ELEMENTS:
        raise ResourceLimitError(
            f"element count {n} is outside {MIN_ELEMENTS}..{MAX_ELEMENTS}"
        )

    format = operator.index(format)
    if format not in (FORMAT_PNG, FORMAT_JPEG):
        raise ValueError("unknown format value")
    width = operator.index(width)
    height = operator.index(height)
    if not (1 <= width <= 0xFFFFFFFF) or not (1 <= height <= 0xFFFFFFFF):
        raise ValueError("width and height must fit in u32 and be positive")

    # 1. salt (1,024 要素, 128 bit) — 公開配置
    salt_positions = public_layout(format, width, height, n)
    salt_parity = p[np.asarray(salt_positions, dtype=np.int64)]
    salt = _bits_to_bytes(stc_extract(salt_parity, SALT_BITS))

    # 2. 鍵導出と残りの置換
    keys = derive_keys(passphrase, salt)
    remaining = _unused_elements(n, salt_positions)
    order = permutation(keys["permutation_key"], remaining)
    del remaining
    permuted_parity = p[order]
    del order, p

    # 3. ヘッダ (先頭 2,048 要素, 256 bit)
    enc_header = _bits_to_bytes(
        stc_extract(permuted_parity[:HEADER_ELEMENTS], HEADER_BITS)
    )
    P = (
        DOMAIN
        + bytes((format,))
        + n.to_bytes(4, "little")
        + salt
    )
    try:
        header_plain = crypto_aead_xchacha20poly1305_ietf_decrypt(
            enc_header, P, keys["header_nonce"], keys["header_key"]
        )
    except CryptoError:
        raise _extraction_failed() from None

    compressed, encrypted_body_len, unpacked_len = _parse_header_plaintext(
        header_plain
    )

    # ヘッダの認証後、本文を読む前に §8.3 の検査を行う。
    if encrypted_body_len < 16:
        raise _extraction_failed()
    B = n - OVERHEAD_ELEMENTS
    S = (B + SEGMENT_MAX_ELEMENTS - 1) // SEGMENT_MAX_ELEMENTS
    M = encrypted_body_len * 8
    if S <= 0 or M > S * (B // (2 * S)):
        raise _extraction_failed()
    if unpacked_len > MAX_UNPACKED_BYTES:
        raise ResourceLimitError("unpacked length exceeds limit")
    if not compressed and encrypted_body_len - 16 != unpacked_len:
        raise _extraction_failed()

    # 4. 本文 (残り n - 3,072 要素)
    encrypted_body = body_extract(permuted_parity[HEADER_ELEMENTS:], M)
    if len(encrypted_body) != encrypted_body_len:
        raise _extraction_failed()
    body_aad = P + enc_header
    try:
        body_plain = crypto_aead_xchacha20poly1305_ietf_decrypt(
            encrypted_body, body_aad, keys["body_nonce"], keys["body_key"]
        )
    except CryptoError:
        raise _extraction_failed() from None
    if len(body_plain) != encrypted_body_len - 16:
        raise _extraction_failed()

    if compressed:
        container = _raw_inflate_exact(body_plain, unpacked_len)
    else:
        if len(body_plain) != unpacked_len:
            raise _extraction_failed()
        container = body_plain

    return _parse_container(container, unpacked_len)


# ---------------------------------------------------------------------------
# PNG ローダー (§4, §5.1, §12 の PNG 検査)
# ---------------------------------------------------------------------------

_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
_PNG_REJECT_CHUNKS = {
    b"tRNS": "PNG with tRNS is not supported",
    b"acTL": "APNG is not supported",
    b"fcTL": "APNG is not supported",
    b"fdAT": "APNG is not supported",
}
_PNG_ALLOWED_CRITICAL = {b"IHDR", b"PLTE", b"IDAT", b"IEND"}


def _read_exact(f, count: int) -> bytes:
    chunks = []
    remaining = count
    while remaining > 0:
        b = f.read(remaining)
        if not b:
            raise FormatError("truncated PNG")
        chunks.append(b)
        remaining -= len(b)
    return b"".join(chunks)


def _validate_png_file(path: str) -> tuple[int, int, int]:
    """PNG のシグネチャ・全チャンク CRC・IHDR・展開サイズを検査する。

    抽出では来歴 (caBX) や IEND 後の余分なデータは無視する。
    返り値: (width, height, color_type)。color_type は 2 (RGB) か 6 (RGBA)。
    """
    _check_input_file_size(path)
    with open(path, "rb") as f:
        signature = f.read(8)
        if signature != _PNG_SIGNATURE:
            if signature[:2] == b"\xff\xd8":
                raise FormatError("not a PNG file")
            raise FormatError("unsupported image format (PNG required)")

        width = height = color_type = 0
        channels = 0
        expected_size = 0
        seen_ihdr = False
        seen_idat = False
        seen_iend = False
        idat_finished = False
        decomp = None
        produced = 0
        chunk_index = 0

        while True:
            header = f.read(8)
            if len(header) != 8:
                raise FormatError("truncated PNG (missing IEND)")
            length = int.from_bytes(header[0:4], "big")
            ctype = header[4:8]
            if length > 0x7FFFFFFF:
                raise FormatError("invalid PNG chunk length")
            if chunk_index == 0 and ctype != b"IHDR":
                raise FormatError("PNG must begin with IHDR")
            if ctype in _PNG_REJECT_CHUNKS:
                raise FormatError(_PNG_REJECT_CHUNKS[ctype])
            is_critical = (ctype[0] & 0x20) == 0
            if is_critical and ctype not in _PNG_ALLOWED_CRITICAL:
                raise FormatError(f"unknown critical PNG chunk {ctype!r}")
            if ctype == b"IHDR":
                if seen_ihdr or chunk_index != 0 or length != 13:
                    raise FormatError("invalid IHDR")
            elif ctype == b"IEND":
                if seen_iend or length != 0:
                    raise FormatError("invalid IEND")
            elif ctype == b"IDAT":
                if not seen_ihdr or idat_finished:
                    raise FormatError("invalid IDAT placement")
                seen_idat = True
            else:
                if seen_idat:
                    idat_finished = True

            crc = zlib.crc32(ctype)

            if ctype == b"IHDR":
                data = _read_exact(f, 13)
                crc = zlib.crc32(data, crc)
                width = int.from_bytes(data[0:4], "big")
                height = int.from_bytes(data[4:8], "big")
                bit_depth = data[8]
                color_type = data[9]
                compression = data[10]
                filter_method = data[11]
                interlace = data[12]
                stored_crc = int.from_bytes(_read_exact(f, 4), "big")
                if (crc & 0xFFFFFFFF) != stored_crc:
                    raise FormatError("PNG CRC mismatch (IHDR)")
                if width == 0 or height == 0:
                    raise FormatError("invalid PNG dimensions")
                if (
                    bit_depth != 8
                    or color_type not in (2, 6)
                    or compression != 0
                    or filter_method != 0
                    or interlace != 0
                ):
                    raise FormatError(
                        "unsupported PNG (need 8-bit non-interlaced RGB/RGBA, no tRNS/palette/gray)"
                    )
                channels = 3 if color_type == 2 else 4
                max_elements = width * height * 3
                if max_elements < OVERRIDE_MIN_ELEMENTS or (
                    color_type == 2 and max_elements > MAX_ELEMENTS
                ):
                    raise ResourceLimitError("element count is out of range")
                expected_size = height * (1 + width * channels)
                seen_ihdr = True
            else:
                remaining = length
                while remaining > 0:
                    block = _read_exact(f, min(65536, remaining))
                    crc = zlib.crc32(block, crc)
                    remaining -= len(block)
                    if ctype == b"IDAT":
                        if decomp is None:
                            decomp = zlib.decompressobj()
                        while block:
                            if decomp.eof:
                                raise FormatError("extra data after PNG zlib stream")
                            rem_out = expected_size - produced
                            if rem_out < 0:
                                raise FormatError("PNG decompressed size mismatch")
                            try:
                                out = decomp.decompress(
                                    block, min(rem_out + 1, 1 << 20)
                                )
                            except zlib.error:
                                raise FormatError("invalid PNG zlib stream") from None
                            produced += len(out)
                            if produced > expected_size:
                                raise FormatError("PNG decompressed size mismatch")
                            if decomp.unused_data:
                                raise FormatError("extra data after PNG zlib stream")
                            block = decomp.unconsumed_tail
                stored_crc = int.from_bytes(_read_exact(f, 4), "big")
                if (crc & 0xFFFFFFFF) != stored_crc:
                    raise FormatError("PNG CRC mismatch")

            if ctype == b"IEND":
                seen_iend = True
                # 抽出では IEND 後の余分なデータを無視する (§4)。
                break
            chunk_index += 1

        if not seen_ihdr or not seen_idat or not seen_iend:
            raise FormatError("incomplete PNG")
        if decomp is None:
            raise FormatError("PNG has no zlib data")
        try:
            tail = decomp.flush()
        except zlib.error:
            raise FormatError("invalid PNG zlib stream") from None
        if tail:
            produced += len(tail)
            if produced > expected_size:
                raise FormatError("PNG decompressed size mismatch")
        if not decomp.eof or decomp.unused_data or decomp.unconsumed_tail:
            raise FormatError("PNG zlib stream is incomplete or has trailing data")
        if produced != expected_size:
            raise FormatError("PNG decompressed size mismatch")

    return width, height, color_type


def load_png_parity(path: str) -> tuple[np.ndarray, int, int, int]:
    """PNG を読み、(要素の偶奇配列, format=1, 幅, 高さ) を返す。

    RGB は画素を上→下、左→右、R→G→B の順に並べる。
    RGBA は A=0 の画素を除外し、残りの R,G,B のみを同順に並べる。
    """
    width, height, color_type = _validate_png_file(path)
    expected_mode = "RGB" if color_type == 2 else "RGBA"

    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error")
            # 画素数ではなく要素数上限で判定するため、Pillow の画素数の警告は
            # 無視する (過大な確保への既定の上限超過エラーは下で資源上限にする)。
            warnings.simplefilter("ignore", Image.DecompressionBombWarning)
            with Image.open(path) as im:
                if im.format != "PNG":
                    raise FormatError("unsupported image format (PNG required)")
                if im.mode != expected_mode:
                    raise FormatError("unsupported PNG mode")
                if im.size != (width, height):
                    raise FormatError("PNG size mismatch")
                im.load()
                arr = np.asarray(im, dtype=np.uint8)
    except (FormatError, ResourceLimitError):
        raise
    except Image.DecompressionBombError:
        raise ResourceLimitError("image dimensions exceed limit") from None
    except Exception:
        raise FormatError("failed to decode PNG") from None

    if color_type == 2:
        if arr.shape != (height, width, 3):
            raise FormatError("unexpected PNG pixel layout")
        elements = arr.reshape(-1)
    else:
        if arr.shape != (height, width, 4):
            raise FormatError("unexpected PNG pixel layout")
        mask = arr[:, :, 3] != 0
        elements = arr[:, :, :3][mask].reshape(-1)

    parity = np.ascontiguousarray(elements & np.uint8(1), dtype=np.uint8)
    if parity.size < MIN_ELEMENTS or parity.size > MAX_ELEMENTS:
        raise ResourceLimitError(
            f"element count {parity.size} is outside {MIN_ELEMENTS}..{MAX_ELEMENTS}"
        )
    return parity, FORMAT_PNG, width, height


# ---------------------------------------------------------------------------
# JPEG ローダー (§5.2, §6 の偶奇, §7 の format=2)
# ---------------------------------------------------------------------------

# 自然順 (8x8 の行優先インデックス) をジグザグ順に並べたもの。先頭は DC。
_JPEG_ZIGZAG = np.array(
    sorted(
        range(64),
        key=lambda i: (
            i // 8 + i % 8,
            i // 8 if (i // 8 + i % 8) % 2 else i % 8,
        ),
    ),
    dtype=np.intp,
)
_JPEG_ZIGZAG_AC = _JPEG_ZIGZAG[1:]


def jpeg_plane_parity(plane: np.ndarray) -> np.ndarray:
    """1 成分の係数 [行, 列, 8, 8] から active-block の偶奇を並べる。

    ジグザグ 1〜63 の AC のどれかが非ゼロのブロックだけを選び、
    ブロックの行優先、ジグザグ 1〜63 の順に abs(係数) mod 2 を返す。
    """
    arr = np.asarray(plane)
    if arr.ndim != 4 or arr.shape[2:] != (8, 8):
        raise FormatError("unexpected JPEG coefficient layout")
    rows, columns = int(arr.shape[0]), int(arr.shape[1])
    if rows == 0 or columns == 0:
        return np.empty(0, dtype=np.uint8)
    # [行, 列, 8, 8] -> [行, 列, 64 (自然順)] -> AC をジグザグ順に並べる
    ac = arr.reshape(rows, columns, 64)[:, :, _JPEG_ZIGZAG_AC]
    active = np.any(ac != 0, axis=-1)
    if not np.any(active):
        return np.empty(0, dtype=np.uint8)
    selected = ac[active].astype(np.int32, copy=False)
    parity = (np.abs(selected) & 1).astype(np.uint8, copy=False)
    return np.ascontiguousarray(parity.reshape(-1))


def load_jpeg_parity(path: str) -> tuple[np.ndarray, int, int, int]:
    """JPEG を libjpeg の係数 API で読み、(偶奇配列, format=2, 幅, 高さ) を返す。

    成分は SOF の順 (Gray は Y、YCbCr は Y, Cb, Cr) で、各成分内は実ブロックの
    行優先、active-block ごとにジグザグ 1〜63 の AC 係数を並べる。
    """
    _check_input_file_size(path)
    try:
        image = jpeglib.read_dct(path)
        width = int(image.width)
        height = int(image.height)
        num_components = int(image.num_components)
        color_space = image.jpeg_color_space
    except Exception:
        raise FormatError("failed to decode JPEG coefficients") from None

    if width <= 0 or height <= 0:
        raise FormatError("invalid JPEG dimensions")
    # jpeglib の Colorspace enum は == が常に真になるため整数値で比較する。
    color_space_value = int(color_space)
    if color_space_value == int(jpeglib.JCS_GRAYSCALE):
        if num_components != 1:
            raise FormatError("unsupported JPEG component layout")
        planes = [image.Y]
    elif color_space_value == int(jpeglib.JCS_YCbCr):
        if num_components != 3:
            raise FormatError("unsupported JPEG component layout")
        planes = [image.Y, image.Cb, image.Cr]
    else:
        # §4 のとおり Gray / YCbCr 以外 (CMYK/YCCK/RGB など) は拒否する。
        raise FormatError("unsupported JPEG color space (need grayscale or YCbCr)")

    try:
        parts = [jpeg_plane_parity(plane) for plane in planes]
    except FormatError:
        raise
    except Exception:
        raise FormatError("failed to read JPEG coefficients") from None

    parts = [part for part in parts if part.size > 0]
    if not parts:
        parity = np.empty(0, dtype=np.uint8)
    elif len(parts) == 1:
        parity = parts[0]
    else:
        parity = np.concatenate(parts)
    return parity, FORMAT_JPEG, width, height


def load_parity(path: str) -> tuple[np.ndarray, int, int, int]:
    """画像ファイルから (要素の偶奇配列, format, 幅, 高さ) を作る。

    形式ごとの差はここに閉じ込める。先頭バイトで PNG と JPEG を判別する。
    """
    _check_input_file_size(path)
    with open(path, "rb") as f:
        magic = f.read(8)
    if magic == _PNG_SIGNATURE:
        return load_png_parity(path)
    if magic[:2] == b"\xff\xd8":
        return load_jpeg_parity(path)
    raise FormatError("unsupported image format (PNG or JPEG required)")


# ---------------------------------------------------------------------------
# §16.1 オーバーライド (ファイルモード)
# ---------------------------------------------------------------------------

OVERRIDE_DOMAIN = b"PhotoSteganography/v1/override"
OVERRIDE_ALLOWED_W = (2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64)


def _load_png_override_elements(path: str) -> tuple[np.ndarray, None, int, int, int]:
    """PNG のサンプル値そのもの (§5.1 と同じ列挙順) を返す。"""
    width, height, color_type = _validate_png_file(path)
    expected_mode = "RGB" if color_type == 2 else "RGBA"

    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error")
            warnings.simplefilter("ignore", Image.DecompressionBombWarning)
            with Image.open(path) as im:
                if im.format != "PNG":
                    raise FormatError("unsupported image format (PNG required)")
                if im.mode != expected_mode:
                    raise FormatError("unsupported PNG mode")
                if im.size != (width, height):
                    raise FormatError("PNG size mismatch")
                im.load()
                arr = np.asarray(im, dtype=np.uint8)
    except (FormatError, ResourceLimitError):
        raise
    except Image.DecompressionBombError:
        raise ResourceLimitError("image dimensions exceed limit") from None
    except Exception:
        raise FormatError("failed to decode PNG") from None

    if color_type == 2:
        if arr.shape != (height, width, 3):
            raise FormatError("unexpected PNG pixel layout")
        elements = arr.reshape(-1)
    else:
        if arr.shape != (height, width, 4):
            raise FormatError("unexpected PNG pixel layout")
        mask = arr[:, :, 3] != 0
        elements = arr[:, :, :3][mask].reshape(-1)

    n = int(elements.size)
    if n < OVERRIDE_MIN_ELEMENTS or n > MAX_ELEMENTS:
        raise ResourceLimitError(
            f"element count {n} is outside {OVERRIDE_MIN_ELEMENTS}..{MAX_ELEMENTS}"
        )
    values = np.ascontiguousarray(elements, dtype=np.int32)
    return values, None, FORMAT_PNG, width, height


def _load_jpeg_override_elements(path: str) -> tuple[np.ndarray, np.ndarray, int, int, int]:
    """JPEG の実ブロックすべての AC 係数と量子化幅を §5.2 の順で返す。"""
    _check_input_file_size(path)
    try:
        image = jpeglib.read_dct(path)
        width = int(image.width)
        height = int(image.height)
        num_components = int(image.num_components)
        color_space = image.jpeg_color_space
    except Exception:
        raise FormatError("failed to decode JPEG coefficients") from None

    if width <= 0 or height <= 0:
        raise FormatError("invalid JPEG dimensions")
    color_space_value = int(color_space)
    if color_space_value == int(jpeglib.JCS_GRAYSCALE):
        if num_components != 1:
            raise FormatError("unsupported JPEG component layout")
        planes = [image.Y]
    elif color_space_value == int(jpeglib.JCS_YCbCr):
        if num_components != 3:
            raise FormatError("unsupported JPEG component layout")
        planes = [image.Y, image.Cb, image.Cr]
    else:
        raise FormatError("unsupported JPEG color space (need grayscale or YCbCr)")

    value_parts: list[np.ndarray] = []
    q_parts: list[np.ndarray] = []
    try:
        for index, plane in enumerate(planes):
            arr = np.asarray(plane)
            if arr.ndim != 4 or arr.shape[2:] != (8, 8):
                raise FormatError("unexpected JPEG coefficient layout")
            rows, columns = int(arr.shape[0]), int(arr.shape[1])
            if rows == 0 or columns == 0:
                continue
            ac = arr.reshape(rows * columns, 64)[:, _JPEG_ZIGZAG_AC]
            ac = np.ascontiguousarray(ac, dtype=np.int32)
            qt = np.asarray(
                image.get_component_qt(index), dtype=np.int32
            ).reshape(64)[_JPEG_ZIGZAG_AC]
            qt = np.ascontiguousarray(qt)
            q = np.tile(qt, rows * columns)
            value_parts.append(ac.reshape(-1))
            q_parts.append(q)
    except FormatError:
        raise
    except Exception:
        raise FormatError("failed to read JPEG coefficients") from None

    if value_parts:
        values = np.concatenate(value_parts)
        quant = np.concatenate(q_parts)
    else:
        values = np.empty(0, dtype=np.int32)
        quant = np.empty(0, dtype=np.int32)

    n = int(values.size)
    if n < OVERRIDE_MIN_ELEMENTS or n > MAX_ELEMENTS:
        raise ResourceLimitError(
            f"element count {n} is outside {OVERRIDE_MIN_ELEMENTS}..{MAX_ELEMENTS}"
        )
    return values, quant, FORMAT_JPEG, width, height


def _override_order(n: int) -> np.ndarray:
    """§16.1 の訪れる順序 i -> (i * g) mod n を並べた配列を返す。"""
    start = max(1, int(math.floor(n * 0.6180339887498949)))
    g = start
    while math.gcd(g, n) != 1:
        g += 1
    indices = np.arange(n, dtype=np.int64)
    return (indices * g) % n


def _parse_override_header_plaintext(plain: bytes) -> tuple[bool, int, int, int]:
    if len(plain) != 16:
        raise _extraction_failed()
    version = plain[0]
    flags = plain[1]
    W = plain[2]
    reserved0 = plain[3]
    encrypted_length = int.from_bytes(plain[4:8], "little")
    unpacked_length = int.from_bytes(plain[8:12], "little")
    reserved1 = plain[12:16]
    if version != 1:
        raise _extraction_failed()
    if (flags & ~0x01) != 0:
        raise _extraction_failed()
    if W not in OVERRIDE_ALLOWED_W:
        raise _extraction_failed()
    if reserved0 != 0 or reserved1 != b"\x00\x00\x00\x00":
        raise _extraction_failed()
    return bool(flags & 0x01), W, encrypted_length, unpacked_length


def extract_override_details(
    image_path: str, passphrase: str | None
) -> tuple[list[tuple[str, bytes]], int]:
    """§16.1 のオーバーライドを抽出し、([(ファイル名, データ)], W) を返す。"""
    _check_input_file_size(image_path)
    with open(image_path, "rb") as f:
        magic = f.read(8)
    if magic == _PNG_SIGNATURE:
        values, quant, fmt, width, height = _load_png_override_elements(image_path)
    elif magic[:2] == b"\xff\xd8":
        values, quant, fmt, width, height = _load_jpeg_override_elements(image_path)
    else:
        raise FormatError("unsupported image format (PNG or JPEG required)")

    n = int(values.shape[0])
    if n < OVERRIDE_MIN_ELEMENTS or n > MAX_ELEMENTS:
        raise ResourceLimitError(
            f"element count {n} is outside {OVERRIDE_MIN_ELEMENTS}..{MAX_ELEMENTS}"
        )

    order = _override_order(n)

    # 1. 最初の 384 要素: salt[16] || 暗号化ヘッダ[32] を 1 ビットずつ
    header_elements = values[order[:SALT_BYTES * 8 + HEADER_ENCRYPTED_BYTES * 8]]
    header_bits = (header_elements & 1).astype(np.uint8)
    header_bytes = _bits_to_bytes(header_bits)
    salt = header_bytes[:SALT_BYTES]
    enc_header = header_bytes[SALT_BYTES:]

    keys = derive_keys(passphrase, salt)
    P = (
        OVERRIDE_DOMAIN
        + bytes((fmt,))
        + n.to_bytes(4, "little")
        + salt
    )
    try:
        header_plain = crypto_aead_xchacha20poly1305_ietf_decrypt(
            enc_header, P, keys["header_nonce"], keys["header_key"]
        )
    except CryptoError:
        raise _extraction_failed() from None

    compressed, W, encrypted_body_len, unpacked_len = (
        _parse_override_header_plaintext(header_plain)
    )

    if encrypted_body_len < 16:
        raise _extraction_failed()
    if unpacked_len > MAX_UNPACKED_BYTES:
        raise ResourceLimitError("unpacked length exceeds limit")
    if not compressed and encrypted_body_len - 16 != unpacked_len:
        raise _extraction_failed()

    # 2. 続く要素: 各要素の量子化幅 q から b を求め、b ビットずつ本文を読む
    body_vals = values[order[384:]]
    if quant is None:
        q_body = None
    else:
        q_body = quant[order[384:]]

    n_body = int(body_vals.shape[0])
    if q_body is None:
        b_arr = np.full(n_body, W.bit_length() - 1, dtype=np.uint8)
    else:
        b_arr = np.zeros(n_body, dtype=np.uint8)
        for b in range(1, W.bit_length()):
            b_arr[q_body <= (W >> b)] = b

    M = encrypted_body_len * 8
    nz = np.flatnonzero(b_arr)
    if nz.size == 0:
        raise _extraction_failed()
    b_nz = b_arr[nz].astype(np.int64, copy=False)
    total_bits = int(b_nz.sum())
    if total_bits < M:
        raise _extraction_failed()

    offsets = np.cumsum(b_nz) - b_nz
    vals_nz = body_vals[nz]
    bits = np.empty(M, dtype=np.uint8)
    max_b = int(b_nz.max())
    for k in range(max_b):
        local = np.flatnonzero(b_nz > k)
        positions = offsets[local] + k
        keep = positions < M
        selected = local[keep]
        bits[positions[keep]] = (
            (vals_nz[selected] >> k) & 1
        ).astype(np.uint8)

    encrypted_body = np.packbits(bits, bitorder="little").tobytes()
    if len(encrypted_body) != encrypted_body_len:
        raise _extraction_failed()

    body_aad = P + enc_header
    try:
        body_plain = crypto_aead_xchacha20poly1305_ietf_decrypt(
            encrypted_body, body_aad, keys["body_nonce"], keys["body_key"]
        )
    except CryptoError:
        raise _extraction_failed() from None
    if len(body_plain) != encrypted_body_len - 16:
        raise _extraction_failed()

    if compressed:
        container = _raw_inflate_exact(body_plain, unpacked_len)
    else:
        if len(body_plain) != unpacked_len:
            raise _extraction_failed()
        container = body_plain

    return _parse_container(container, unpacked_len), W


def extract_override(
    image_path: str, passphrase: str | None
) -> list[tuple[str, bytes]]:
    """§16.1 のオーバーライドを抽出し、[(ファイル名, データ)] を返す。"""
    entries, _ = extract_override_details(image_path, passphrase)
    return entries


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


_BIDI_CONTROLS = frozenset(
    "\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069"
)


def _display_safe_name(name: str) -> str:
    """通常表示用に制御文字と双方向制御文字を除いたファイル名を返す。"""
    return "".join(
        ch
        for ch in name
        if unicodedata.category(ch) != "Cc" and ch not in _BIDI_CONTROLS
    )


def _load_passphrase_file(path: str) -> str:
    """UTF-8 厳密のパスフレーズファイルを読む。

    先頭 BOM は拒否し、末尾の LF または CRLF を 1 つだけ除き、空を拒否する。
    """
    _check_input_file_size(path)
    with open(path, "rb") as f:
        data = f.read()
    if data.startswith(b"\xef\xbb\xbf"):
        raise ValueError("passphrase file must not start with a UTF-8 BOM")
    if data.endswith(b"\r\n"):
        data = data[:-2]
    elif data.endswith(b"\n"):
        data = data[:-1]
    try:
        text = data.decode("utf-8", errors="strict")
    except UnicodeDecodeError:
        raise ValueError("passphrase file is not valid UTF-8") from None
    if text == "":
        raise ValueError("passphrase must not be empty")
    return text


def _build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="PhotoSteganography ファイルモードの独立抽出器 (PNG / JPEG)"
    )
    parser.add_argument("image", help="入力画像ファイル")
    group = parser.add_mutually_exclusive_group()
    group.add_argument(
        "--pass",
        dest="passphrase",
        metavar="文字列",
        help="パスフレーズ (検証専用。履歴に残るため通常は --pass-file を使う)",
    )
    group.add_argument(
        "--pass-file",
        dest="pass_file",
        metavar="ファイル",
        help="UTF-8 のパスフレーズファイル (先頭 BOM 不可、末尾の LF/CRLF を 1 つ除く)",
    )
    group.add_argument(
        "--no-passphrase",
        action="store_true",
        help="公開モード (誰でも取り出せる)",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help='[{"name":..., "size":..., "sha256":...}] を標準出力に出す',
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

    parser = _build_arg_parser()
    args = parser.parse_args(argv)

    if args.no_passphrase:
        passphrase: str | None = None
    elif args.pass_file is not None:
        try:
            passphrase = _load_passphrase_file(args.pass_file)
        except (OSError, ValueError, StegoError) as exc:
            parser.error(str(exc))
    elif args.passphrase is not None:
        if args.passphrase == "":
            parser.error("passphrase must not be empty")
        passphrase = args.passphrase
    else:
        # 公開モードは --no-passphrase を明示したときだけ。対話入力はこの
        # リファレンス CLI の対象外なので、非対話環境で止まらないようエラーにする。
        parser.error(
            "specify --pass, --pass-file, or --no-passphrase explicitly"
        )

    try:
        parity, fmt, width, height = load_parity(args.image)
        entries = extract_elements(parity, fmt, width, height, passphrase)
    except (StegoError, OSError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    results = [
        {
            "name": name,
            "size": len(data),
            "sha256": hashlib.sha256(data).hexdigest(),
        }
        for name, data in entries
    ]

    if args.json:
        sys.stdout.write(json.dumps(results, ensure_ascii=False) + "\n")
    else:
        if not results:
            print("(no files)")
        else:
            for item in results:
                print(f"name: {_display_safe_name(item['name'])}")
                print(f"  size: {item['size']}")
                print(f"  sha256: {item['sha256']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
