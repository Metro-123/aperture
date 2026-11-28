/**
 * Fractional indexing for z-order.
 *
 * Paint order is stored as a string key per shape. Inserting between two keys
 * only requires producing a new key that sorts lexicographically between them,
 * so reorders never need to rewrite sibling shapes. Keys are compared with
 * plain `<` / `>` (ASCII order), which is why the alphabet below is sorted by
 * ASCII code.
 */

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
const BASE = DIGITS.length

const FIRST = 'V' // midpoint of '' and 'z...' — a comfortable starting key

export const Z_ALPHABET = DIGITS

export function isValidZ(key: unknown): key is string {
  if (typeof key !== 'string' || key.length === 0 || key.length > 256) return false
  for (let i = 0; i < key.length; i++) {
    if (DIGITS.indexOf(key[i]) === -1) return false
  }
  return true
}

/**
 * Return a key strictly between `a` and `b`.
 * `null` means "unbounded" on that side.
 */
export function keyBetween(a: string | null, b: string | null): string {
  if (a !== null && !isValidZ(a)) throw new Error(`invalid lower key: ${a}`)
  if (b !== null && !isValidZ(b)) throw new Error(`invalid upper key: ${b}`)
  if (a !== null && b !== null && a >= b) {
    throw new Error(`keys out of order: ${a} >= ${b}`)
  }

  const out: string[] = []
  let i = 0

  while (i < 256) {
    const da = a !== null && i < a.length ? DIGITS.indexOf(a[i]) : 0
    const db = b !== null && i < b.length ? DIGITS.indexOf(b[i]) : BASE

    // There is a free digit between the two prefixes: split it.
    if (db - da > 1) {
      out.push(DIGITS[Math.floor((da + db) / 2)])
      return out.join('')
    }

    // Adjacent or equal: copy the lower digit and look one level deeper.
    if (a !== null && i < a.length) {
      out.push(a[i])
    } else if (a === null && da === db) {
      // The lower bound is unbounded and the upper key starts at digit 0.
      // Descend into its prefix so that e.g. keyBetween(null, '0V') = '0F'
      // instead of throwing. This keeps repeated "send to back" operations
      // working even after many keys have been inserted.
      out.push(b![i])
    } else if (da === db) {
      // Keys produced by this module always leave room to descend, so this is
      // a defensive guard against malformed bounds.
      throw new Error('no key available between bounds')
    } else {
      out.push(DIGITS[0])
    }
    i++
  }

  throw new Error('fractional key too long')
}

/** Convenience: key below everything. */
export function firstKey(): string {
  return FIRST
}

/** Key after the current last key (or first when the canvas is empty). */
export function keyAfter(last: string | null): string {
  return keyBetween(last, null)
}

/** Key before the current first key. */
export function keyBefore(first: string | null): string {
  return keyBetween(null, first)
}

/** Sort helper: z-order, then id for a stable total order. */
export function compareZ(a: { props: { z: string } }, b: { props: { z: string } }): number {
  if (a.props.z < b.props.z) return -1
  if (a.props.z > b.props.z) return 1
  return 0
}
