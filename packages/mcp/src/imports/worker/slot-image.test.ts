/**
 * The slot runner against the real worker image, in containers started with the options of the
 * Compose service in DEPLOYMENT.md. It needs Docker and an image built from
 * `Dockerfile.import-worker`, so it runs only when one is named:
 *
 *   IMPORT_WORKER_IMAGE=spatial-studio-import-worker:<sha8> bun test src/imports/worker/slot-image.test.ts
 *
 * It runs the protocol, a converter that succeeds, the wall time (the application's and the
 * worker's own, with the application gone), a cancel, and the Blender adapter on synthetic .blend
 * files made by the image's own Blender: units and hidden objects, and a file whose embedded
 * scripts only write a marker (they must not run); and the acadrust adapter on the committed DXF
 * and DWG fixtures, a truncated drawing, a file that is not one and a drawing over the master
 * primitive ceiling; and the reconstruction route on a synthetic room capture. It runs none of the
 * isolation gate's probes;
 * those belong to `tools/import-isolation-gate`. Everything it creates carries a label and is
 * removed at the end. The image is linux/amd64 (Blender publishes no Linux arm64 build).
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WORKER_SELF_CHECKS } from './slot/protocol'
import { ROOM, syntheticBundle } from './slot/test-support/synthetic-capture'
import { SLOT_CHECKS } from './slot-runner'

setDefaultTimeout(300_000)

const IMAGE = process.env.IMPORT_WORKER_IMAGE
const REPO = fileURLToPath(new URL('../../../../../', import.meta.url))
const FAKE = fileURLToPath(new URL('./slot/test-support/image-fake-converter.mjs', import.meta.url))
const MAKE_BLEND = fileURLToPath(new URL('./slot/test-support/make-blend.py', import.meta.url))
const DRIVER = 'src/imports/worker/slot/test-support/image-driver.ts'
const BUN_IMAGE =
  'oven/bun:1.4.4-alpine@sha256:4cf82f5686b196504fe119db3fcd9185b191f82ece82c40680e597228ec6070a'
const RUN = Math.random().toString(16).slice(2, 10)
/**
 * An amd64 image on an arm64 Docker host runs under emulation, where Embree (Open3D's ray caster,
 * which the reconstruction route's texture baking uses) crashes on its first scene: that case runs
 * only on an x86_64 host, such as the production VM.
 */
const EMULATED_AMD64 =
  Boolean(IMAGE) &&
  spawnSync('docker', ['info', '-f', '{{.Architecture}}'], { encoding: 'utf8' }).stdout.trim() !==
    'x86_64'
/** The worker image's own platform (linux/amd64 once it carries Blender), for every build and run of it. */
let platform = ''
const LABEL = `import-slot-test=${RUN}`
const TEST_IMAGE = `import-slot-test:${RUN}`

const docker = (args: string[], timeout = 120_000) => {
  const r = spawnSync('docker', args, { encoding: 'utf8', timeout })
  return { code: r.status ?? -1, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() }
}
const must = (args: string[]) => {
  const r = docker(args)
  if (r.code !== 0) throw new Error(`docker ${args[0]}: ${r.err}`)
  return r.out
}

/** The worker service as DEPLOYMENT.md defines it, with the test's smaller limits. */
function startSlot(image: string, name: string) {
  const volume = (suffix: string, size: string) =>
    must([
      'volume',
      'create',
      '--label',
      LABEL,
      '--driver',
      'local',
      '--opt',
      'type=tmpfs',
      '--opt',
      'device=tmpfs',
      '--opt',
      `o=size=${size},uid=1000,gid=1000,mode=0700`,
      `${name}-${suffix}-${RUN}`,
    ])
  const inVolume = volume('in', '32m')
  // 64 MiB scratch + 16 MiB output + 1 MiB logs, as the driver's limits say.
  const outVolume = volume('out', '81m')
  const container = `${name}-${RUN}`
  must([
    'run',
    '-d',
    '--platform',
    platform,
    '--name',
    container,
    '--label',
    LABEL,
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges:true',
    '--network',
    'none',
    '--ipc',
    'none',
    '--memory',
    '512m',
    '--memory-swap',
    '512m',
    '--cpus',
    '1',
    '--pids-limit',
    '64',
    '--user',
    '1000:1000',
    '--restart',
    'unless-stopped',
    '-v',
    `${inVolume}:/slot/in:ro`,
    '-v',
    `${outVolume}:/slot/out`,
    image,
  ])
  return { container, inVolume, outVolume }
}

type Slot = ReturnType<typeof startSlot>

/** One run of the application stand-in: the real slot runner, in its own container. */
function drive(slot: Slot, ...args: string[]) {
  const r = docker(
    [
      'run',
      '--rm',
      ...(fixtures ? ['-v', `${fixtures}:/fixtures:ro`] : []),
      '--label',
      LABEL,
      '--user',
      '1000:1000',
      '-e',
      'HOME=/work',
      '--tmpfs',
      '/work:uid=1000,gid=1000,mode=0700',
      '-v',
      `${REPO}:/repo:ro`,
      '-v',
      `${slot.inVolume}:/slots/a/in`,
      '-v',
      `${slot.outVolume}:/slots/a/out`,
      '-w',
      '/repo/packages/mcp',
      '--entrypoint',
      'bun',
      BUN_IMAGE,
      DRIVER,
      '/slots/a/in',
      '/slots/a/out',
      ...args,
    ],
    240_000,
  )
  if (r.code !== 0) throw new Error(`driver ${args.join(' ')} failed: ${r.err.slice(-2000)}`)
  return JSON.parse(r.out.split('\n').at(-1)!)
}

let fixtures: string | null = null

/** A .blend made by the image's own Blender, in a disposable container with no network. */
function makeBlend(kind: string) {
  must([
    'run',
    '--rm',
    '--platform',
    platform,
    '--label',
    LABEL,
    '--user',
    '1000:1000',
    '--read-only',
    '--network',
    'none',
    '--tmpfs',
    '/tmp:uid=1000,gid=1000',
    '-e',
    'HOME=/tmp',
    '-e',
    'TMPDIR=/tmp',
    '-v',
    `${fixtures}:/work`,
    '-v',
    `${MAKE_BLEND}:/make-blend.py:ro`,
    '--entrypoint',
    '/opt/blender/blender',
    IMAGE!,
    '-b',
    '--factory-startup',
    '--python',
    '/make-blend.py',
    '--',
    kind,
    `/work/${kind}.blend`,
  ])
  return `/fixtures/${kind}.blend`
}

const restarts = (slot: Slot) =>
  Number(must(['inspect', '-f', '{{.RestartCount}}', slot.container]))

function removeAll() {
  const ids = (kind: string[]) =>
    docker([...kind, '-q', '--filter', `label=${LABEL}`])
      .out.split('\n')
      .filter(Boolean)
  const containers = ids(['ps', '-a'])
  if (containers.length) docker(['rm', '-f', ...containers])
  const volumes = ids(['volume', 'ls'])
  if (volumes.length) docker(['volume', 'rm', '-f', ...volumes])
  docker(['image', 'rm', '-f', TEST_IMAGE])
}

describe.skipIf(!IMAGE)('the slot runner against the worker image', () => {
  beforeAll(() => {
    // A test image: the real one plus a fake converter and a route table naming it.
    const context = mkdtempSync(join(tmpdir(), 'import-slot-image-'))
    copyFileSync(FAKE, join(context, 'fake.mjs'))
    const route = (mode: string) => ({
      extensions: [`.${mode}`],
      argv: ['/usr/local/bin/node', '/opt/import-worker/test/fake.mjs', mode],
    })
    writeFileSync(
      join(context, 'routes.json'),
      JSON.stringify({
        protocol: 1,
        routes: {
          succeed: route('succeed'),
          sleep: route('sleep'),
          'ignore-term': route('ignore-term'),
        },
      }),
    )
    writeFileSync(
      join(context, 'Dockerfile'),
      [
        `FROM ${IMAGE}`,
        'COPY fake.mjs routes.json /opt/import-worker/test/',
        'CMD ["--in", "/slot/in", "--out", "/slot/out", "--routes", "/opt/import-worker/test/routes.json"]',
      ].join('\n'),
    )
    platform = must(['image', 'inspect', '-f', '{{.Os}}/{{.Architecture}}', IMAGE!])
    must(['build', '--platform', platform, '--label', LABEL, '-t', TEST_IMAGE, context])
    rmSync(context, { recursive: true, force: true })
  })
  afterAll(() => {
    removeAll()
    if (fixtures) rmSync(fixtures, { recursive: true, force: true })
  })

  test('Blender: a centimetre scene with a hidden object, converted with the unit scale', () => {
    fixtures = mkdtempSync(join(tmpdir(), 'import-slot-blend-'))
    const slot = startSlot(IMAGE!, 'blender')
    const run = drive(slot, 'run-file', makeBlend('units-cm'), '240000')
    console.log(`units-cm: ${run.elapsedMs} ms; ${JSON.stringify(run.result?.report?.warnings)}`)
    expect(run.outcome).toMatchObject({ status: 'review_ready', route: 'blender' })
    expect(run.outcome.files).toContain('output/model.glb')
    const report = run.result.report
    expect(run.result.status).toBe('review_required')
    expect(report.units.source).toEqual({
      system: 'metric',
      metresPerUnit: 0.01,
      evidence: 'file-header',
    })
    expect(report.units.normalizations.map((n: { kind: string }) => n.kind)).toEqual([
      'axis',
      'unit-scale',
    ])
    expect(report.warnings).toContainEqual({
      code: 'hidden-objects-included',
      message: '1 hidden objects are included.',
      severity: 'review',
    })
    expect(report.converter.tools[0]).toMatchObject({ name: 'blender', version: '5.0.1' })
    // The GLB passes the application's own admission check, with the adapter's figures.
    expect(run.glb.admission).toMatchObject({ ok: true, issues: [] })
    for (const [key, value] of Object.entries(run.glb.admission.measured as Record<string, number>))
      expect(report.budgets.measured[key], key).toBe(Math.max(1, value))
    // 40 x 100 x 30 units under a root scaled by 0.01: 0.4 x 1.0 x 0.3 m (Y up).
    expect(run.glb.rootName).toBe('import-unit-scale')
    expect(run.glb.nodeNames).toContain('hidden')
    // Blender keeps the scale as a 32-bit float, so the GLB holds 0.0099999998.
    for (const axis of run.glb.rootScale) expect(axis).toBeCloseTo(0.01, 9)
    expect(run.glb.extents.map((e: number) => Math.round(e))).toEqual([40, 30, 100])
  })

  test('Blender: embedded scripts in the file do not run (-Y)', () => {
    const slot = startSlot(IMAGE!, 'autorun')
    const run = drive(slot, 'run-file', makeBlend('autorun'), '240000')
    console.log(`autorun: ${run.elapsedMs} ms; logs ${JSON.stringify(run.logs)}`)
    expect(run.outcome.status).toBe('review_ready')
    expect(run.logs).not.toContain('text-block-ran')
    expect(run.logs).not.toContain('driver-ran')
    expect(run.result.report.warnings).toContainEqual(
      expect.objectContaining({
        code: 'scripts-not-run',
        message: expect.stringContaining('1 text blocks registered to run on load and 1 drivers'),
      }),
    )
  })

  test('Blender: a file that is not a .blend is unsupported_format', () => {
    const slot = startSlot(IMAGE!, 'notblend')
    const run = drive(slot, 'run', 'blend')
    expect(run.outcome).toMatchObject({ status: 'failed', code: 'unsupported_format' })
  })

  /** The committed fixtures, as the driver container sees the repository. */
  const ACADRUST = '/repo/tools/import-worker/acadrust/fixtures'

  /** A drawing written for one test into the fixtures folder the driver mounts at /fixtures. */
  function writeFixture(name: string, data: string | Buffer) {
    fixtures ??= mkdtempSync(join(tmpdir(), 'import-slot-fixtures-'))
    writeFileSync(join(fixtures, name), data)
    return `/fixtures/${name}`
  }

  /** The 3DFACE box and MESH pyramid of box-and-mesh.dxf, as the route reports and writes it. */
  function expectBoxAndMesh(run: ReturnType<typeof drive>) {
    expect(run.outcome).toMatchObject({ status: 'review_ready', route: 'acadrust' })
    expect(run.outcome.files).toContain('output/model.glb')
    expect(run.result.status).toBe('succeeded')
    const report = run.result.report
    expect(report.hierarchy).toBe('top-level-entities')
    expect(report.units.source).toEqual({
      system: 'millimeters',
      metresPerUnit: 0.001,
      evidence: 'file-header',
    })
    expect(report.coverage).toEqual([
      { kind: 'Face3D', count: 6, accounting: 'in-output' },
      { kind: 'Mesh', count: 1, accounting: 'in-output' },
    ])
    expect(report.eligibleForPublication).toBe(true)
    expect(report.converter.tools[0]).toMatchObject({
      name: 'acadrust',
      version: '0.6.9 (a250a04e55413ada173b854286eb86e6812d3a50)',
    })
    // The GLB passes the application's own admission check, with the CLI's own figures.
    expect(run.glb.admission).toMatchObject({ ok: true, issues: [] })
    for (const [key, value] of Object.entries(run.glb.admission.measured as Record<string, number>))
      expect(report.budgets.measured[key], key).toBe(Math.max(1, value))
    expect(run.glb.admission.measured).toMatchObject({
      maxTriangles: 18,
      maxNodes: 9,
      maxPrimitives: 7,
      maxMaterials: 2,
    })
    expect(run.glb.nodeNames).toEqual([
      'drawing',
      'Face3D 20',
      'Face3D 21',
      'Face3D 22',
      'Face3D 23',
      'Face3D 24',
      'Face3D 25',
      'Mesh 26',
    ])
  }

  test('acadrust: a DXF with a 3DFACE box and a MESH converts to an admitted master', () => {
    const run = drive(startSlot(IMAGE!, 'acadrust-dxf'), 'run-file', `${ACADRUST}/box-and-mesh.dxf`)
    console.log(
      `box-and-mesh.dxf: ${run.elapsedMs} ms; ${JSON.stringify(run.result?.report?.timing)}`,
    )
    expectBoxAndMesh(run)
  })

  test('acadrust: the same drawing as a DWG converts the same way', () => {
    const run = drive(startSlot(IMAGE!, 'acadrust-dwg'), 'run-file', `${ACADRUST}/box-and-mesh.dwg`)
    console.log(`box-and-mesh.dwg: ${run.elapsedMs} ms`)
    expectBoxAndMesh(run)
  })

  test('acadrust: inserts, annotation and a 2D fill are each accounted for', () => {
    const run = drive(
      startSlot(IMAGE!, 'acadrust-coverage'),
      'run-file',
      `${ACADRUST}/coverage.dxf`,
    )
    expect(run.outcome).toMatchObject({ status: 'review_ready', route: 'acadrust' })
    const report = run.result.report
    expect(report.units.source).toEqual({
      system: 'inches',
      metresPerUnit: 0.0254,
      evidence: 'file-header',
    })
    expect(report.coverage).toEqual([
      { kind: 'Face3D', count: 1, accounting: 'in-output' },
      { kind: 'Insert', count: 1, accounting: 'expected-non-visual' },
      { kind: 'Insert', count: 1, accounting: 'in-output' },
      { kind: 'Line', count: 1, accounting: 'expected-non-visual' },
      { kind: 'Solid', count: 1, accounting: 'reported-dropped' },
      { kind: 'Text', count: 1, accounting: 'expected-non-visual' },
    ])
    expect(report.warnings).toContainEqual(
      expect.objectContaining({ code: 'fills-dropped', severity: 'info' }),
    )
    // The table and its two nested legs are one node; the tile is the other.
    expect(run.glb.admission.measured).toMatchObject({ maxTriangles: 8, maxNodes: 4 })
  })

  test('acadrust: a truncated drawing fails with acadrust’s reason and no output', () => {
    const dxf = readFileSync(join(REPO, 'tools/import-worker/acadrust/fixtures/box-and-mesh.dxf'))
    const run = drive(
      startSlot(IMAGE!, 'acadrust-truncated'),
      'run-file',
      writeFixture('truncated.dxf', dxf.subarray(0, 900)),
    )
    expect(run.outcome).toMatchObject({ status: 'failed', code: 'converter_crashed' })
    expect(run.outcome.detail).toContain('ended before the EOF marker')
    expect(run.outcome.files).not.toContain('output/model.glb')
  })

  test('acadrust: a file that is not a drawing is unsupported_format', () => {
    const run = drive(startSlot(IMAGE!, 'acadrust-not-dxf'), 'run', 'dxf')
    expect(run.outcome).toMatchObject({ status: 'failed', code: 'unsupported_format' })
  })

  test('acadrust: a drawing over the master primitive ceiling is refused, not coarsened', () => {
    const faces = Array.from({ length: 5001 }, (_, i) => {
      const [x, y] = [(i % 100) * 20, Math.floor(i / 100) * 20]
      const corners = [
        [x, y],
        [x + 10, y],
        [x + 10, y + 10],
        [x, y + 10],
      ]
        .map(([cx, cy], c) => `${10 + c}\n${cx}\n${20 + c}\n${cy}\n${30 + c}\n0`)
        .join('\n')
      return `0\n3DFACE\n5\n${(0x100 + i).toString(16).toUpperCase()}\n8\n0\n${corners}`
    })
    const dxf = ['0\nSECTION\n2\nENTITIES', ...faces, '0\nENDSEC\n0\nEOF\n'].join('\n')
    const run = drive(
      startSlot(IMAGE!, 'acadrust-budget'),
      'run-file',
      writeFixture('faces-5001.dxf', dxf),
    )
    console.log(`faces-5001.dxf: ${run.elapsedMs} ms`)
    expect(run.outcome).toMatchObject({
      status: 'failed',
      code: 'resource_budget_exceeded',
      detail: 'maxPrimitives: 5001 > 5000',
    })
    expect(run.outcome.files).not.toContain('output/model.glb')
    expect(run.result.report.budgets.exceeded).toEqual(['maxPrimitives: 5001 > 5000'])
  })

  test.skipIf(EMULATED_AMD64)(
    'reconstruction: a synthetic room capture fuses into an admitted, textured GLB in its own frame',
    async () => {
      const bundle = Buffer.from(await syntheticBundle())
      const run = drive(
        startSlot(IMAGE!, 'reconstruction'),
        'run-file',
        writeFixture('room.scanbundle', bundle),
        '240000',
      )
      const report = run.result?.report
      console.log(
        `room.scanbundle (${bundle.length} B): ${run.elapsedMs} ms; ${JSON.stringify(report?.timing)}; ${JSON.stringify(report?.resources)}`,
      )
      expect(run.outcome).toMatchObject({ status: 'review_ready', route: 'open3d-tsdf' })
      expect(run.outcome.files).toContain('output/model.glb')
      expect(run.result.status).toBe('review_required')
      expect(report.coverage).toEqual([{ kind: 'keyframe', count: 36, accounting: 'in-output' }])
      const codes = report.warnings.map((w: { code: string }) => w.code)
      expect(codes).toContain('reconstruction-estimate')
      expect(codes).toContain('depth-range-factor-not-applied')
      // Raw depth throughout: no surface is inferred or of unknown origin.
      expect(codes).not.toContain('inferred-surface')
      expect(codes).not.toContain('depth-origin-unknown')
      expect(report.reductions).toEqual([
        expect.objectContaining({ kind: 'mesh-simplify', measuredSampledDeviationMm: null }),
      ])
      expect(report.converter.tools.map((t: { name: string }) => t.name)).toEqual([
        'reconstruction-adapter.py',
        'reconstruction-fusion.py',
        'numpy',
        'open3d-cpu',
        'xatlas',
        'fast-simplification',
      ])
      // The GLB passes the application's own admission check, with the adapter's figures.
      expect(run.glb.admission).toMatchObject({ ok: true, issues: [] })
      for (const [key, value] of Object.entries(
        run.glb.admission.measured as Record<string, number>,
      ))
        expect(report.budgets.measured[key], key).toBe(Math.max(1, value))
      expect(run.glb.admission.measured.maxTriangles).toBeLessThanOrEqual(20_000)
      expect(run.glb.admission.measured.maxImageSidePx).toBe(1024)
      expect(run.glb.nodeNames).toEqual(['measured'])
      expect(run.glb.sceneExtras.provenance.measured.triangles).toBe(
        run.glb.admission.measured.maxTriangles,
      )
      // The room as it was captured: 4 x 2.6 x 3 m, in the capture's frame, not re-centred.
      for (let axis = 0; axis < 3; axis += 1) {
        expect(Math.abs(run.glb.positionMin[axis] - ROOM.min[axis]!)).toBeLessThan(0.05)
        expect(Math.abs(run.glb.extents[axis] - (ROOM.max[axis]! - ROOM.min[axis]!))).toBeLessThan(
          0.08,
        )
      }
    },
  )

  test('the real image: every check passes, and a format with no converter is unsupported', () => {
    const slot = startSlot(IMAGE!, 'real')
    const report = drive(slot, 'ready')
    console.log(
      `preflight: ${report.checks.map((c: { name: string; detail: string }) => `${c.name}: ${c.detail}`).join('\n  ')}`,
    )
    const names = report.checks.map((c: { name: string }) => c.name)
    expect(report.ok).toBe(true)
    for (const name of [...WORKER_SELF_CHECKS, ...SLOT_CHECKS, 'worker-ready'])
      expect(names).toContain(name)
    const before = restarts(slot)
    const run = drive(slot, 'run', 'step')
    expect(run.outcome).toMatchObject({ status: 'failed', code: 'unsupported_format' })
    expect(run.outcome.detail).toContain('no converter is available')
    expect(run['worker.log']).toContain('no converter for route auto (.step)')
    // The generation exited after its one job and the restart policy brought the next one.
    expect(restarts(slot)).toBeGreaterThan(before)
  })

  test('a converter that succeeds, with the allowlisted environment and the worker uid', () => {
    const slot = startSlot(TEST_IMAGE, 'fake')
    const run = drive(slot, 'run', 'succeed')
    expect(run.outcome).toMatchObject({ status: 'review_ready' })
    expect(run.outcome.files).toContain('output/model.glb')
    const seen = JSON.parse(run['seen.json'])
    expect(seen.uid).toBe(1000)
    // Emulated amd64 (OrbStack's Rosetta) adds UV_USE_IO_URING to every process it starts.
    expect(seen.env.filter((name: string) => name !== 'UV_USE_IO_URING')).toEqual([
      'HOME',
      'IMPORT_ATTEMPT_ROOT',
      'IMPORT_INPUT_ROOT',
      'IMPORT_REQUEST_FILE',
      'LANG',
      'PATH',
      'TMPDIR',
    ])

    // The application's wall time cancels through the slot.
    const timed = drive(slot, 'run', 'sleep', '2000')
    expect(timed.outcome).toMatchObject({ status: 'failed', code: 'timeout' })
    expect(timed.outcome.processEnded).toBeUndefined()
    expect(timed.elapsedMs).toBeLessThan(2000 + 20_000)
    console.log(`wall time 2000 ms: the attempt ended after ${timed.elapsedMs} ms`)

    // A cancel stops a converter that ignores SIGTERM, and its child.
    const cancelled = drive(slot, 'cancel', 'ignore-term')
    expect(cancelled).toMatchObject({ refusal: 'cancelled', attempt: 'cancelled' })
    console.log(
      `cancel after ${cancelled.cancelAfterMs} ms: the attempt ended after ${cancelled.elapsedMs} ms`,
    )

    // The application hands a job over and dies: the worker stops it at its own deadline, and
    // the next application process gets the slot back.
    const before = restarts(slot)
    const handed = drive(slot, 'start-and-exit', 'sleep', '2000')
    let restartedAt = 0
    while (Date.now() - handed.handedOverAt < 30_000) {
      if (restarts(slot) > before) {
        restartedAt = Date.now()
        break
      }
      spawnSync('sleep', ['0.2'])
    }
    expect(restartedAt).toBeGreaterThan(0)
    console.log(
      `no application: the worker restarted ${restartedAt - handed.handedOverAt} ms after the go`,
    )
    // Wall time 2 s, grace 5 s, margin 5 s: the worker's own deadline, never later.
    expect(restartedAt - handed.handedOverAt).toBeLessThan(2000 + 5000 + 5000 + 5000)
    expect(drive(slot, 'ready').ok).toBe(true)
    expect(drive(slot, 'run', 'succeed').outcome.status).toBe('review_ready')
  })
})
