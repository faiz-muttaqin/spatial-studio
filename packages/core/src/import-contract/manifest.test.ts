import { describe, expect, test } from 'bun:test'
import {
  canonicalJson,
  computeManifestSha256,
  createManifest,
  isSupportedContractVersion,
  type ManifestEntry,
  manifestCanonicalForm,
  manifestHashMatches,
  SourceManifestSchema,
} from './manifest'
import { collisionKey, compareUtf8, manifestPathProblem } from './paths'

const ZERO = '0'.repeat(64)
const entry = (
  path: string,
  role: ManifestEntry['role'] = 'primary',
  bytes = 5,
): ManifestEntry => ({
  path,
  role,
  bytes,
  sha256: ZERO,
})
const withHash = async (entries: ManifestEntry[]) => ({
  manifestVersion: 1 as const,
  entries,
  manifestSha256: await computeManifestSha256({ manifestVersion: 1, entries }),
})

describe('RFC 8785 canonical form', () => {
  test('sorts keys by UTF-16 code unit at every depth and has no whitespace', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, 2], c: 'x' }, A: null })).toBe(
      '{"A":null,"a":{"c":"x","d":[3,2]},"b":1}',
    )
  })

  test('serialises strings as ECMAScript does', () => {
    expect(canonicalJson('a"\\\n\u0001é😀')).toBe(JSON.stringify('a"\\\n\u0001é😀'))
  })

  test('refuses anything it does not know how to canonicalise exactly', () => {
    for (const bad of [1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60, undefined, () => 1, 1n])
      expect(() => canonicalJson(bad)).toThrow()
  })
})

describe('the manifest hash', () => {
  test('matches an independently computed SHA-256 of the canonical form', async () => {
    const entries = [entry('a/b.dwg', 'primary', 123)]
    expect(manifestCanonicalForm({ manifestVersion: 1, entries })).toBe(
      `{"entries":[{"bytes":123,"path":"a/b.dwg","role":"primary","sha256":"${ZERO}"}],"manifestVersion":1}`,
    )
    expect(await computeManifestSha256({ manifestVersion: 1, entries })).toBe(
      '3a49948b90ce393ee7c3c4854f3c5eb7a9fe0063c5c0b74142c832d164ba5691',
    )
    const two = [
      { ...entry('lib/mat.blend', 'dependency', 10), sha256: '1'.repeat(64) },
      entry('model.blend'),
    ]
    expect(await computeManifestSha256({ manifestVersion: 1, entries: two })).toBe(
      '206f061df0b3e257e62285c4e9b621260b3e297e20b458af87fcc04bf6ef8cd6',
    )
  })

  test('is stable under the order the caller listed the files in', async () => {
    const a = await createManifest([entry('z.blend'), entry('a.png', 'dependency')])
    const b = await createManifest([entry('a.png', 'dependency'), entry('z.blend')])
    expect(a).toEqual(b)
    expect(a.entries.map((e) => e.path)).toEqual(['a.png', 'z.blend'])
  })

  test('changes when any recorded fact changes, and a tampered manifest is detected', async () => {
    const base = await createManifest([entry('m.blend', 'primary', 5)])
    const bigger = await createManifest([entry('m.blend', 'primary', 6)])
    expect(bigger.manifestSha256).not.toBe(base.manifestSha256)
    expect(await manifestHashMatches(base)).toBe(true)
    const tampered = { ...base, entries: [{ ...base.entries[0]!, bytes: 99 }] }
    expect(await manifestHashMatches(tampered)).toBe(false)
  })
})

describe('manifest entries', () => {
  const valid = async (entries: ManifestEntry[]) =>
    SourceManifestSchema.safeParse(await withHash(entries))

  test('a primary and a dependency in byte order is valid', async () => {
    expect((await valid([entry('a/tex.png', 'dependency'), entry('model.blend')])).success).toBe(
      true,
    )
  })

  test.each([
    ['..', '../x.blend'],
    ['dot-dot inside', 'a/../x.blend'],
    ['absolute', '/etc/passwd'],
    ['drive prefix', 'C:/x.blend'],
    ['backslash', 'a\\x.blend'],
    ['NUL', 'a\u0000.blend'],
    ['control character', 'a\n.blend'],
    ['not NFC', 'cafe\u0301.blend'],
    ['empty segment', 'a//b.blend'],
    ['dot segment', './a.blend'],
    ['trailing slash', 'a/'],
    ['empty', ''],
  ])('refuses a path: %s', async (_name, path) => {
    expect((await valid([entry(path)])).success).toBe(false)
  })

  test('refuses two paths that collide on a case-insensitive filesystem', async () => {
    const r = await valid(
      [entry('A.png', 'dependency'), entry('a.png', 'dependency'), entry('m.blend')].sort((x, y) =>
        compareUtf8(x.path, y.path),
      ),
    )
    expect(r.success).toBe(false)
  })

  test('refuses duplicates, unsorted entries, and anything but exactly one primary', async () => {
    expect((await valid([entry('a.blend'), entry('a.blend')])).success).toBe(false)
    expect((await valid([entry('b.blend'), entry('a.png', 'dependency')])).success).toBe(false)
    expect((await valid([entry('a.png', 'dependency')])).success).toBe(false)
    expect((await valid([entry('a.blend'), entry('b.blend')])).success).toBe(false)
  })

  test('sorts by UTF-8 bytes, not UTF-16 code units', () => {
    // U+FF5A is one UTF-16 unit above the surrogates but sorts below U+1F600 in UTF-8.
    expect(compareUtf8('\uff5a', '\u{1f600}')).toBeLessThan(0)
    expect('\uff5a' > '\u{1f600}').toBe(true)
  })

  test('refuses extra keys, bad hashes and negative sizes', async () => {
    const m = await withHash([entry('m.blend')])
    expect(SourceManifestSchema.safeParse({ ...m, extra: 1 }).success).toBe(false)
    expect(SourceManifestSchema.safeParse({ ...m, manifestSha256: 'A'.repeat(64) }).success).toBe(
      false,
    )
    expect(
      SourceManifestSchema.safeParse({ ...m, entries: [{ ...m.entries[0], bytes: -1 }] }).success,
    ).toBe(false)
  })

  test('path helpers', () => {
    expect(manifestPathProblem('a/b/c.dwg')).toBeNull()
    expect(collisionKey('Ä.PNG')).toBe(collisionKey('ä.png'))
  })
})

describe('contract version', () => {
  test('a consumer accepts its own major and no other', () => {
    expect(isSupportedContractVersion('1.0')).toBe(true)
    expect(isSupportedContractVersion('1.7')).toBe(true)
    expect(isSupportedContractVersion('2.0')).toBe(false)
    expect(isSupportedContractVersion('0.9')).toBe(false)
  })
})

describe('review of PR #37', () => {
  test('a manifest cannot be arbitrarily long, whatever the file ceiling says', () => {
    const entries = Array.from({ length: 4097 }, (_, i) =>
      entry(`f${String(i).padStart(5, '0')}.bin`, i === 0 ? 'primary' : 'dependency'),
    )
    const result = SourceManifestSchema.safeParse({
      manifestVersion: 1,
      entries,
      manifestSha256: ZERO,
    })
    expect(result.error?.issues.some((issue) => issue.code === 'too_big')).toBe(true)
  })

  test('a lone surrogate is not a path', () => {
    expect(manifestPathProblem('model\uD800.glb')).toBe('not_well_formed')
    expect(manifestPathProblem('\uDC00.glb')).toBe('not_well_formed')
    expect(manifestPathProblem('model-😀.glb')).toBeNull()
  })

  test('collisions follow case folding, not only lower case', () => {
    expect(collisionKey('straße.glb')).toBe(collisionKey('STRASSE.glb'))
    expect(collisionKey('ς.glb')).toBe(collisionKey('σ.glb'))
    expect(collisionKey('ẞ.glb')).toBe(collisionKey('ss.glb'))
    expect(collisionKey('\u0390.glb')).toBe(collisionKey('\u03AA\u0301.glb'))
  })

  test('exactly 4,096 entries is still a manifest', () => {
    const entries = Array.from({ length: 4096 }, (_, i) =>
      entry(`f${String(i).padStart(5, '0')}.bin`, i === 0 ? 'primary' : 'dependency'),
    )
    const parsed = SourceManifestSchema.safeParse({
      manifestVersion: 1,
      entries,
      manifestSha256: ZERO,
    })
    expect(parsed.error?.issues.some((i) => i.code === 'too_big')).not.toBe(true)
  })
})
