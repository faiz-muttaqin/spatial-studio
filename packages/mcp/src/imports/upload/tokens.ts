import { createHash, timingSafeEqual } from 'node:crypto'

/** 32 random bytes, base64url without padding: 43 characters. */
const TOKEN_BYTES = 32
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/

/**
 * A fresh upload capability. It is shown to the caller once; only its SHA-256 is stored, so the
 * database, a backup or a log of SQL never holds a usable token.
 */
export function newUploadToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(TOKEN_BYTES))).toString('base64url')
}

export const hashUploadToken = (token: string): string =>
  createHash('sha256').update(token, 'utf8').digest('hex')

/**
 * Compares the supplied token's hash with the stored one in constant time. A value of the wrong
 * shape is hashed all the same, so the time taken says nothing about why it failed.
 */
export function uploadTokenMatches(supplied: string, storedSha256: string): boolean {
  const wellFormed = TOKEN_SHAPE.test(supplied)
  const actual = createHash('sha256')
    .update(wellFormed ? supplied : '', 'utf8')
    .digest()
  const expected = Buffer.from(storedSha256, 'hex')
  if (expected.length !== actual.length) return false
  return timingSafeEqual(actual, expected) && wellFormed
}
