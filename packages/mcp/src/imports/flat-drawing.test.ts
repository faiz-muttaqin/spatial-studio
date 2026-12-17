/**
 * The 2D drawing guidance matches on the text of a detail, so these tests hold that text to its
 * source: the sentence acadrust-import prints (src/main.rs), what the acadrust adapter passes on,
 * and the crate the install line names.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ACADRUST_EXTRACT_COMMIT,
  ACADRUST_EXTRACT_INSTALL,
  FLAT_DRAWING_NEXT,
  isFlatDrawing,
  NO_3D_FACES_DETAIL,
} from './flat-drawing'
import { Failure, interpretRun } from './worker/slot/acadrust/adapter'

const CRATE = fileURLToPath(new URL('../../../../tools/import-worker/acadrust/', import.meta.url))

/** The detail acadrust-import prints for a drawing with no 3D faces, read from its source. */
function cliDetail(): string {
  const source = readFileSync(join(CRATE, 'src/main.rs'), 'utf8')
  const call = source.match(/failed\(\s*"no_geometry",\s*"([^"]+)"/)
  if (!call) throw new Error('src/main.rs no longer fails no_geometry with a literal detail')
  return call[1]!
}

const failedWith = (code: string, detail: string | null, primary = 'plans/ground floor.DWG') => ({
  state: 'failed' as const,
  error: { code, detail },
  files: [
    { path: 'plans/xref.dwg', role: 'dependency' as const },
    { path: primary, role: 'primary' as const },
  ],
})

describe('a 2D drawing', () => {
  test("is told by acadrust-import's own sentence, which the adapter passes on unchanged", () => {
    const detail = cliDetail()
    expect(detail.startsWith(NO_3D_FACES_DETAIL)).toBe(true)
    let thrown: unknown
    try {
      interpretRun({
        code: 0,
        signal: null,
        stdout: `${JSON.stringify({ outcome: 'no_geometry', detail, parts: 0 })}\n`,
        oomKilled: false,
      })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Failure)
    expect((thrown as Failure).code).toBe('converter_output_invalid')
    expect((thrown as Failure).detail).toBe(detail)
    expect(isFlatDrawing(failedWith('converter_output_invalid', detail))).toBe(true)
  })

  test('is only a failed DWG or DXF import with that code and that sentence', () => {
    const detail = cliDetail()
    expect(isFlatDrawing(failedWith('converter_output_invalid', detail, 'plan.dxf'))).toBe(true)
    expect(isFlatDrawing(failedWith('converter_output_invalid', detail, 'house.blend'))).toBe(false)
    expect(isFlatDrawing(failedWith('converter_crashed', detail))).toBe(false)
    expect(
      isFlatDrawing(
        failedWith('converter_output_invalid', 'result.json lists an output path twice'),
      ),
    ).toBe(false)
    expect(isFlatDrawing(failedWith('converter_output_invalid', null))).toBe(false)
    expect(
      isFlatDrawing({ ...failedWith('converter_output_invalid', detail), state: 'queued' }),
    ).toBe(false)
    expect(isFlatDrawing({ state: 'failed', error: null, files: [] })).toBe(false)
  })
})

describe('the install line', () => {
  test("names this repository's crate and its extractor, at a pinned commit", () => {
    const manifest = readFileSync(join(CRATE, 'Cargo.toml'), 'utf8')
    expect(manifest).toContain('name = "acadrust-import"\n')
    expect(manifest).toMatch(/\[\[bin\]\]\nname = "acadrust-extract"\npath = "src\/extract\.rs"\n/)
    expect(ACADRUST_EXTRACT_COMMIT).toMatch(/^[0-9a-f]{40}$/)
    expect(ACADRUST_EXTRACT_INSTALL).toBe(
      `cargo install --locked --git https://github.com/faiz-muttaqin/spatial-studio --rev ${ACADRUST_EXTRACT_COMMIT} --bin acadrust-extract acadrust-import`,
    )
    expect(FLAT_DRAWING_NEXT).toContain(ACADRUST_EXTRACT_INSTALL)
  })

  test('the skill gives the same install line', () => {
    const skill = readFileSync(
      join(CRATE, '../../../skills/pascal-3d/references/tool-workflows.md'),
      'utf8',
    )
    expect(skill).toContain(`\`${ACADRUST_EXTRACT_INSTALL}\``)
  })

  test('the steps name only options the extractor has', () => {
    const source = readFileSync(join(CRATE, 'src/extract.rs'), 'utf8')
    const named = new Set(FLAT_DRAWING_NEXT.match(/--[a-z-]+/g))
    for (const option of named) {
      if (['--locked', '--git', '--rev', '--bin'].includes(option)) continue
      expect(source).toContain(`"${option}"`)
    }
    expect([...named]).toEqual(
      expect.arrayContaining(['--summary', '--layers', '--explode', '--bbox', '--units']),
    )
  })
})
