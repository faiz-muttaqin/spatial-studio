import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_SYSTEM_FILE_BYTES, readSmallFile } from './protocol'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'slot-protocol-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

// Kernel files report a size of 0 and are not empty. Linux has them; this host may not.
const PROC_FILE = '/proc/self/status'

describe('readSmallFile', () => {
  test.skipIf(!existsSync(PROC_FILE))(
    'a file that reports 0 bytes and is not empty is read to its end',
    () => {
      expect(statSync(PROC_FILE).size).toBe(0)
      const data = readSmallFile(PROC_FILE, MAX_SYSTEM_FILE_BYTES)
      expect(data).not.toBeNull()
      expect(data!.length).toBeGreaterThan(0)
      expect(data!.toString('utf8')).toContain('Name:')
      // The cap still holds when the size cannot be trusted.
      expect(readSmallFile(PROC_FILE, 8)).toBeNull()
    },
  )

  test('a regular file is read whole, up to and including the cap, and refused past it', () => {
    const file = join(dir, 'file')
    writeFileSync(file, 'x'.repeat(100_000))
    expect(readSmallFile(file, 100_000)?.length).toBe(100_000)
    expect(readSmallFile(file, 99_999)).toBeNull()
    writeFileSync(join(dir, 'empty'), '')
    expect(readSmallFile(join(dir, 'empty'), 10)?.length).toBe(0)
  })

  test('a link, a directory, a missing path and a FIFO are refused, the FIFO without waiting', () => {
    writeFileSync(join(dir, 'target'), 'secret')
    symlinkSync(join(dir, 'target'), join(dir, 'link'))
    mkdirSync(join(dir, 'directory'))
    expect(readSmallFile(join(dir, 'link'), 100)).toBeNull()
    expect(readSmallFile(join(dir, 'directory'), 100)).toBeNull()
    expect(readSmallFile(join(dir, 'missing'), 100)).toBeNull()
    expect(spawnSync('mkfifo', [join(dir, 'fifo')]).status).toBe(0)
    const started = Date.now()
    expect(readSmallFile(join(dir, 'fifo'), 100)).toBeNull()
    expect(Date.now() - started).toBeLessThan(1000)
  })
})
