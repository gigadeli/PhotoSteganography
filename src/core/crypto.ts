import { chacha20, xchacha20poly1305 } from '@noble/ciphers/chacha.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { argon2id } from 'hash-wasm'
import { ascii, concat, u32le } from './bytes.ts'
import { StegoError } from './errors.ts'

export const SALT_BYTES = 16
export const TAG_BYTES = 16
export const PROTOCOL = 'PhotoSteganography/v1'

/** パスフレーズ。`null` は誰でも取り出せる公開モード */
export type Passphrase = string | null

export function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length))
}

/**
 * KDF の入力。先頭の識別バイトで、パスフレーズと公開モードの衝突を防ぐ。
 * hash-wasm は長さ 0 の入力を受け付けないため、公開モードも 1 バイトを渡す。
 */
export function passwordInput(passphrase: Passphrase): Uint8Array {
  if (passphrase === null) return Uint8Array.of(0)
  if (passphrase === '') throw new StegoError('input', 'パスフレーズが空です')
  if (!passphrase.isWellFormed()) throw new StegoError('input', 'パスフレーズに不正な文字が含まれています')
  return concat(Uint8Array.of(1), new TextEncoder().encode(passphrase.normalize('NFC')))
}

/** Argon2id(v=19、64 MiB、t=3、p=1) */
export async function masterKey(passphrase: Passphrase, salt: Uint8Array): Promise<Uint8Array> {
  return argon2id({
    password: passwordInput(passphrase),
    salt,
    parallelism: 1,
    iterations: 3,
    memorySize: 65536,
    hashLength: 32,
    outputType: 'binary',
  })
}

export function derive(master: Uint8Array, salt: Uint8Array, label: string, length: number): Uint8Array {
  return hkdf(sha256, master, salt, ascii(`${PROTOCOL}/${label}`), length)
}

export interface FileKeys {
  headerKey: Uint8Array
  headerNonce: Uint8Array
  bodyKey: Uint8Array
  bodyNonce: Uint8Array
  permutationKey: Uint8Array
}

export async function fileKeys(passphrase: Passphrase, salt: Uint8Array): Promise<FileKeys> {
  const master = await masterKey(passphrase, salt)
  return {
    headerKey: derive(master, salt, 'header-key', 32),
    headerNonce: derive(master, salt, 'header-nonce', 24),
    bodyKey: derive(master, salt, 'body-key', 32),
    bodyNonce: derive(master, salt, 'body-nonce', 24),
    permutationKey: derive(master, salt, 'permutation-key', 32),
  }
}

/** ファイルモードの AAD の共通部分 P(§7) */
export function associatedData(format: number, n: number, salt: Uint8Array): Uint8Array {
  return concat(ascii(PROTOCOL), Uint8Array.of(format), u32le(n), salt)
}

/** 暗号文 || タグ を返す */
export function seal(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, plain: Uint8Array): Uint8Array {
  return xchacha20poly1305(key, nonce, aad).encrypt(plain)
}

/** 認証に失敗したら null */
export function open(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, sealed: Uint8Array): Uint8Array | null {
  if (sealed.length < TAG_BYTES) return null
  try {
    return xchacha20poly1305(key, nonce, aad).decrypt(sealed)
  } catch {
    return null
  }
}

/** 公開配置の鍵: SHA-256(文字列定数 || 各フィールド) */
export function publicKey(label: string, ...fields: Uint8Array[]): Uint8Array {
  return sha256(concat(ascii(`${PROTOCOL}/${label}`), ...fields))
}

const STREAM_WORDS = 1 << 14

/** ChaCha20(IETF、nonce 0、counter 0)の鍵ストリームを u32 LE の列として読む(§8.1) */
export class Stream {
  readonly #key: Uint8Array
  readonly #bytes = new Uint8Array(STREAM_WORDS * 4)
  readonly #view = new DataView(this.#bytes.buffer)
  readonly #words = new Uint32Array(STREAM_WORDS)
  #used = STREAM_WORDS
  #block = 0

  constructor(key: Uint8Array) {
    this.#key = key
  }

  next(): number {
    if (this.#used === STREAM_WORDS) this.#refill()
    return this.#words[this.#used++]
  }

  /** 0 以上 range 未満の一様乱数 */
  uniform(range: number): number {
    for (;;) {
      const value = this.next()
      // どちらも 2^32 未満なので、倍精度の除算と切り捨てで商はずれない
      const bucket = Math.floor(value / range) * range
      // L = floor(2^32 / range) * range 以上の値は、最後の半端な区間に入る
      if (bucket + range <= 4294967296) return value - bucket
    }
  }

  #refill(): void {
    this.#bytes.fill(0)
    this.#bytes.set(chacha20(this.#key, new Uint8Array(12), this.#bytes, undefined, this.#block))
    this.#block += (STREAM_WORDS * 4) / 64
    for (let i = 0; i < STREAM_WORDS; i++) this.#words[i] = this.#view.getUint32(i * 4, true)
    this.#used = 0
  }
}

/** 変更方向などに使う、秘密の種から始まる乱数列 */
export function secretStream(): Stream {
  return new Stream(randomBytes(32))
}
