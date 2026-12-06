const S32_CHARS = '234567abcdefghijklmnopqrstuvwxyz'

/** Encode a non-negative bigint as atproto "base32-sortable", left-padded to `length`. */
function s32encode(value: bigint, length: number): string {
  let out = ''
  let v = value
  while (v > 0n) {
    out = S32_CHARS[Number(v % 32n)] + out
    v /= 32n
  }
  return out.padStart(length, '2')
}

/** Build a TID (13 chars) from a microsecond timestamp and a 10-bit clock id. */
export function tidFrom(micros: bigint, clockId: number): string {
  if (micros < 0n || micros >= 1n << 53n) throw new Error('TID timestamp out of range')
  const value = (micros << 10n) | BigInt(clockId & 0x3ff)
  return s32encode(value, 13)
}

export function tidNow(): string {
  const micros = BigInt(Date.now()) * 1000n
  return tidFrom(micros, Math.floor(Math.random() * 1024))
}

/**
 * Derive a stable TID from a Ghost post id.
 *
 * Ghost ids are MongoDB-style ObjectIds: 4 bytes of creation time (seconds),
 * 5 random bytes and a 3-byte counter. The creation time becomes the TID
 * timestamp, the counter fills the sub-second microseconds and the random
 * bytes pick the clock id, so the same post always maps to the same rkey and
 * different posts practically never collide.
 */
export function tidFromGhostId(ghostId: string): string {
  if (!/^[0-9a-f]{24}$/i.test(ghostId)) throw new Error(`Ghost の ID の形式が想定外です: ${ghostId}`)
  const seconds = BigInt(parseInt(ghostId.slice(0, 8), 16))
  const random = parseInt(ghostId.slice(8, 18), 16)
  const counter = parseInt(ghostId.slice(18, 24), 16)
  const micros = seconds * 1_000_000n + BigInt(counter % 1_000_000)
  return tidFrom(micros, random % 1024)
}

export function isTid(value: string): boolean {
  return /^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/.test(value)
}
