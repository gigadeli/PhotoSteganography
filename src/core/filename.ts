const MAX_NAME_BYTES = 255
const MAX_NAME_UNITS = 255
const MAX_EXTENSION_UNITS = 20

const FORBIDDEN = /[\/\\<>:"|?*\u0000-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g

const RESERVED = new Set<string>(['CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$'])
for (let i = 0; i <= 9; i++) {
  RESERVED.add(`COM${i}`)
  RESERVED.add(`LPT${i}`)
}
for (const digit of ['\u00B9', '\u00B2', '\u00B3']) {
  RESERVED.add(`COM${digit}`)
  RESERVED.add(`LPT${digit}`)
}

function codePointBytes(cp: number): number {
  if (cp <= 0x7f) return 1
  if (cp <= 0x7ff) return 2
  if (cp <= 0xffff) return 3
  return 4
}

function utf8Length(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i) ?? 0
    bytes += codePointBytes(cp)
    i += cp > 0xffff ? 2 : 1
  }
  return bytes
}

function trimEnd(text: string): string {
  let end = text.length
  while (end > 0) {
    const c = text.charCodeAt(end - 1)
    if (c === 0x20 || c === 0x2e) end--
    else break
  }
  return text.slice(0, end)
}

function truncate(text: string, maxBytes: number, maxUnits: number): string {
  let bytes = 0
  let units = 0
  let i = 0
  while (i < text.length) {
    const cp = text.codePointAt(i) ?? 0
    const width = cp > 0xffff ? 2 : 1
    const size = codePointBytes(cp)
    if (units + width > maxUnits || bytes + size > maxBytes) break
    bytes += size
    units += width
    i += width
  }
  return text.slice(0, i)
}

function isReserved(name: string): boolean {
  const dot = name.indexOf('.')
  const head = dot === -1 ? name : name.slice(0, dot)
  let end = head.length
  while (end > 0 && head.charCodeAt(end - 1) === 0x20) end--
  return RESERVED.has(head.slice(0, end).toUpperCase())
}

function splitExtension(name: string): { stem: string; ext: string } {
  const dot = name.lastIndexOf('.')
  if (dot > 0) {
    const ext = name.slice(dot)
    if (ext.length <= MAX_EXTENSION_UNITS) return { stem: name.slice(0, dot), ext }
  }
  return { stem: name, ext: '' }
}

function fitBase(name: string): string {
  const { stem, ext } = splitExtension(name)
  let kept = truncate(stem, MAX_NAME_BYTES - utf8Length(ext), MAX_NAME_UNITS - ext.length)
  if (ext.length === 0) {
    kept = trimEnd(kept)
    if (kept.length === 0) return 'file'
  }
  return kept + ext
}

function normalizeName(name: string): string {
  let text = name.replace(FORBIDDEN, '_')
  text = trimEnd(text)
  if (text.length === 0 || text === '.' || text === '..') text = 'file'
  if (isReserved(text)) text = `_${text}`
  return fitBase(text)
}

function collisionKey(name: string): string {
  return name.normalize('NFC').toLowerCase().toUpperCase().normalize('NFC')
}

function numberedName(stem: string, ext: string, index: number): string {
  const marker = ` (${index})`
  const kept = truncate(
    stem,
    MAX_NAME_BYTES - utf8Length(ext) - utf8Length(marker),
    MAX_NAME_UNITS - ext.length - marker.length,
  )
  return kept + marker + ext
}

/** 取り出したファイル名を安全な単一のファイル名の列にする(入力と同じ順、同じ長さ) */
export function safeFileNames(names: string[]): string[] {
  const bases = names.map(normalizeName)
  const originalKeys = new Set(bases.map(collisionKey))
  const used = new Set<string>()
  const result: string[] = []

  for (const base of bases) {
    const key = collisionKey(base)
    if (!used.has(key)) {
      used.add(key)
      result.push(base)
      continue
    }

    const { stem, ext } = splitExtension(base)
    let index = 2
    for (;;) {
      const candidate = numberedName(stem, ext, index)
      const candidateKey = collisionKey(candidate)
      if (!used.has(candidateKey) && !originalKeys.has(candidateKey)) {
        used.add(candidateKey)
        result.push(candidate)
        break
      }
      index++
    }
  }

  return result
}
