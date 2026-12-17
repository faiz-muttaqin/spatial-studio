import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attemptDir, IMPORT_LIMITS } from '../contract'
import type { ImportQueue } from '../queue/store'
import {
  consistencyProblems,
  GIT_SHA,
  insertQueuedJob,
  openQueue,
  tempDir,
  walkFiles,
} from '../queue/test-support/fixtures'
import { cannedRunner, MODEL_BYTES } from '../queue/test-support/runners'
import { ImportWorker, type RunOnceResult } from '../worker/loop'
import type { ConverterRunner } from '../worker/runner'
import { admissionBudget, admitModels, glbBounds, type ModelOutput } from './admission'
import {
  drawPreview,
  NO_RENDERER_DETAIL,
  PREVIEW_PX,
  type PreviewModel,
  type PreviewRenderer,
} from './preview'
import { ReviewRecordSchema, reviewOutputs } from './record'
import { previewRequest } from './scene-view'
import { cubeFixture, cubeGlb, HOSTILE_GLBS, solidPng } from './test-support/models'

setDefaultTimeout(60_000)

const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex')
const output = (data: Uint8Array, role: ModelOutput['role'] = 'master', path = 'model.glb') => ({
  path,
  role,
  mediaType: 'model/gltf-binary',
  data,
  sha256: sha256(data),
})
const PNG = solidPng(PREVIEW_PX, PREVIEW_PX)
const drawing: PreviewRenderer = { render: async () => PNG }

describe('admission of model outputs', () => {
  test('a cube is admitted, sized from its bounds, and published when it is the only model', () => {
    const admitted = admitModels([output(cubeGlb([0.8, 0.45, 0.6]))])
    expect(admitted).toMatchObject({
      ok: true,
      models: [
        {
          path: 'model.glb',
          role: 'master',
          publishes: true,
          bounds: { min: [-0.4, 0, -0.3], max: [0.4, 0.45, 0.3] },
          measured: { maxTriangles: 12 },
        },
      ],
    })
  })

  for (const hostile of HOSTILE_GLBS)
    test(`${hostile.name} is refused ${hostile.code}`, () => {
      const refused = admitModels([output(hostile.data)])
      expect(refused).toMatchObject({ ok: false, code: hostile.code })
      expect((refused as { detail: string }).detail).toStartWith('output model.glb (master): ')
    })

  test('one master and at most one delivery file, each a GLB by its media type', () => {
    const cube = cubeGlb()
    for (const models of [
      [],
      [output(cube, 'delivery-desktop')],
      [output(cube), output(cube, 'master', 'b.glb')],
      [
        output(cube),
        output(cube, 'delivery-desktop', 'b.glb'),
        output(cube, 'delivery-mobile', 'c.glb'),
      ],
      [{ ...output(cube), mediaType: 'model/gltf+json' }],
    ])
      expect(admitModels(models)).toMatchObject({ ok: false, code: 'converter_output_invalid' })
  })

  test('the delivery file is the one published; the master keeps its own, larger ceilings', () => {
    // A 3000 px texture is within the master's 4096 but over the library's 2048.
    const b = cubeFixture()
    b.image(3000, 16)
    const master = b.build()
    expect(admitModels([output(master)])).toMatchObject({
      ok: false,
      code: 'resource_budget_exceeded',
    })
    const both = admitModels([output(master), output(cubeGlb(), 'delivery-desktop', 'desktop.glb')])
    expect(both).toMatchObject({
      ok: true,
      models: [
        { role: 'master', publishes: false },
        { role: 'delivery-desktop', publishes: true },
      ],
    })
    expect(admissionBudget('master', false).maxBytes).toBe(IMPORT_LIMITS.maxFileBytes)
    expect(admissionBudget('delivery-mobile', true).maxTriangles).toBe(100_000)
  })
})

describe('bounds', () => {
  test('carried through node transforms: translation, scale, rotation and a matrix', () => {
    const b = cubeFixture()
    b.json.nodes = [{ children: [1], translation: [10, 2, 0], scale: [2, 2, 2] }, { mesh: 0 }]
    b.json.scenes = [{ nodes: [0] }]
    expect(glbBounds(b.build())).toEqual({ min: [9, 2, -1], max: [11, 4, 1] })
    // A quarter turn about Y swaps the x and z extents of a 2 × 1 × 1 box.
    const turned = cubeFixture([2, 1, 1])
    const s = Math.SQRT1_2
    turned.json.nodes[0].rotation = [0, s, 0, s]
    const bounds = glbBounds(turned.build()) as { min: number[]; max: number[] }
    expect(bounds.min.map((n) => +n.toFixed(6))).toEqual([-0.5, 0, -1])
    expect(bounds.max.map((n) => +n.toFixed(6))).toEqual([0.5, 1, 1])
    const matrix = cubeFixture()
    matrix.json.nodes[0].matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1]
    expect(glbBounds(matrix.build())).toEqual({ min: [4.5, 0, -0.5], max: [5.5, 1, 0.5] })
  })

  test('a normalized POSITION is scaled as three scales it, and morph targets widen the box', () => {
    const b = cubeFixture()
    Object.assign(b.json.accessors[0], {
      componentType: 5122,
      normalized: true,
      min: [-32767, 0, -32767],
      max: [32767, 32767, 32767],
    })
    expect(glbBounds(b.build())).toEqual({ min: [-1, 0, -1], max: [1, 1, 1] })
    const morph = cubeFixture()
    morph.json.accessors.push({ ...morph.json.accessors[0], min: [0, 0, 0], max: [0, 0.5, 0] })
    morph.json.meshes[0].primitives[0].targets = [{ POSITION: 2 }]
    expect(glbBounds(morph.build())).toEqual({ min: [-0.5, -0.5, -0.5], max: [0.5, 1.5, 0.5] })
  })
})

describe('drawing a preview', () => {
  const model: PreviewModel = {
    name: 'model.glb',
    sha256: 'a'.repeat(64),
    data: cubeGlb(),
    bounds: { min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] },
  }
  const live = () => new AbortController().signal

  test('without a renderer the preview is missing, and says so', async () => {
    expect(await drawPreview(undefined, model, live())).toEqual({
      state: 'missing',
      reason: 'renderer_unavailable',
      detail: NO_RENDERER_DETAIL,
    })
  })

  test('a PNG of the preview size is ready, with its hash', async () => {
    expect(await drawPreview(drawing, model, live())).toEqual({
      state: 'ready',
      png: PNG,
      sha256: sha256(PNG),
    })
  })

  test('a renderer that never answers is cut at the time limit and told to stop', async () => {
    let aborted = false
    const hanging: PreviewRenderer = {
      render: (_, signal) =>
        new Promise(() => {
          signal.addEventListener('abort', () => {
            aborted = true
          })
        }),
    }
    const started = Date.now()
    expect(await drawPreview(hanging, model, live(), 50)).toMatchObject({
      state: 'missing',
      reason: 'timeout',
    })
    expect(Date.now() - started).toBeLessThan(5000)
    expect(aborted).toBe(true)
  })

  test('a stopped attempt stops the drawing', async () => {
    const controller = new AbortController()
    const hanging: PreviewRenderer = { render: () => new Promise(() => {}) }
    const drawn = drawPreview(hanging, model, controller.signal, 60_000)
    controller.abort()
    expect(await drawn).toMatchObject({ state: 'missing', reason: 'cancelled' })
  })

  test('a failure or an answer that is not a preview PNG is a missing preview, paths masked', async () => {
    const failing: PreviewRenderer = {
      render: async () => {
        throw Object.assign(new Error('no index.html in /srv/page/dist'), {
          code: 'view_unavailable',
        })
      },
    }
    expect(await drawPreview(failing, model, live())).toEqual({
      state: 'missing',
      reason: 'render_failed',
      detail: 'view_unavailable: no index.html in <path>',
    })
    for (const answer of [
      PNG.subarray(0, 20),
      solidPng(64, 64),
      new TextEncoder().encode('<svg/>'),
    ])
      expect(await drawPreview({ render: async () => answer }, model, live())).toMatchObject({
        state: 'missing',
        reason: 'render_failed',
      })
  })
})

describe('the preview scene', () => {
  test('the model stands base-centred on one floor, served by its hash, framed whole', () => {
    const request = previewRequest({
      name: 'chair.glb',
      sha256: 'b'.repeat(64),
      data: new Uint8Array(),
      bounds: { min: [1, 0.5, -2], max: [3, 2.5, 0] },
    })
    const item = request.scene.nodes.item_preview as {
      parentId: string
      asset: { src: string; offset: number[]; dimensions: number[] }
    }
    expect(item.parentId).toBe('level_preview')
    expect(item.asset).toMatchObject({
      src: `artifact://${'b'.repeat(64)}`,
      dimensions: [2, 2, 2],
      offset: [-2, -0.5, 1],
    })
    expect(request.size).toEqual({ w: PREVIEW_PX, h: PREVIEW_PX })
    expect(request.pose).toMatchObject({ projection: 'perspective', target: [0, 1, 0], fov: 35 })
    // The camera is outside the model's bounding sphere, so the whole model is in view.
    const [x, y, z] = request.pose.position
    expect(Math.hypot(x, y - 1, z)).toBeGreaterThan(Math.hypot(2, 2, 2))
  })
})

describe('the review step of an attempt (canned runner; no converter runs)', () => {
  let dir: string
  let cleanup: () => void
  let queue: ImportQueue

  beforeEach(async () => {
    ;({ dir, cleanup } = tempDir('import-review-'))
    queue = await openQueue(join(dir, 'scenes.db'))
  })
  afterEach(() => {
    queue.close()
    cleanup()
  })

  const run = async (
    runner: ConverterRunner,
    preview?: PreviewRenderer,
    previewTimeoutMs?: number,
  ) => {
    const { jobId } = await insertQueuedJob(queue)
    const result: RunOnceResult = await new ImportWorker({
      queue,
      runner,
      applicationGitSha: GIT_SHA,
      preview,
      previewTimeoutMs,
    }).runOnce()
    if (result.kind !== 'ran') throw new Error(result.kind)
    const attempt = queue.listAttempts(jobId)[0]!
    const root = attemptDir(queue.root, jobId, attempt.id)
    const record = () =>
      ReviewRecordSchema.parse(JSON.parse(readFileSync(join(root, 'review.json'), 'utf8')))
    return { jobId, result, root, record }
  }

  test('with a renderer: a preview per model, recorded with the attempt and in review.json', async () => {
    const delivery = cubeGlb([0.5, 0.5, 0.5])
    const { jobId, root, record } = await run(cannedRunner('succeed', { delivery }), drawing)
    expect(queue.getJob(jobId)!.state).toBe('review_ready')
    expect(record().models).toEqual([
      expect.objectContaining({
        path: 'model.glb',
        role: 'master',
        sha256: sha256(MODEL_BYTES),
        publishes: false,
        preview: {
          state: 'ready',
          path: `previews/${sha256(MODEL_BYTES)}.png`,
          bytes: PNG.byteLength,
          sha256: sha256(PNG),
        },
      }),
      expect.objectContaining({
        path: 'model-desktop.glb',
        role: 'delivery-desktop',
        publishes: true,
        preview: expect.objectContaining({
          state: 'ready',
          path: `previews/${sha256(delivery)}.png`,
        }),
      }),
    ])
    const recorded = queue
      .listFiles(jobId)
      .filter((f) => f.attempt_id)
      .map((f) => `${f.role} ${f.manifest_path!.split('/').slice(2).join('/')}`)
      .sort()
    expect(recorded).toEqual(
      [
        'log logs/converter.log',
        'output output/model-desktop.glb',
        'output output/model.glb',
        `preview previews/${sha256(MODEL_BYTES)}.png`,
        `preview previews/${sha256(delivery)}.png`,
        'report result.json',
        'report review.json',
      ].sort(),
    )
    expect(new Uint8Array(readFileSync(join(root, `previews/${sha256(MODEL_BYTES)}.png`)))).toEqual(
      PNG,
    )
    expect(consistencyProblems(queue, Date.now())).toEqual([])
  })

  test('without a renderer the job still reaches review, its previews recorded missing', async () => {
    const { jobId, root, record } = await run(cannedRunner('succeed'))
    expect(queue.getJob(jobId)!.state).toBe('review_ready')
    expect(record().models[0]!.preview).toEqual({
      state: 'missing',
      reason: 'renderer_unavailable',
      detail: NO_RENDERER_DETAIL,
    })
    expect(existsSync(join(root, 'previews'))).toBe(false)
    expect(consistencyProblems(queue, Date.now())).toEqual([])
  })

  test('a renderer past its time limit leaves the preview missing, not the job', async () => {
    const hanging: PreviewRenderer = { render: () => new Promise(() => {}) }
    const { jobId, record } = await run(cannedRunner('succeed'), hanging, 50)
    expect(queue.getJob(jobId)!.state).toBe('review_ready')
    expect(record().models[0]!.preview).toMatchObject({ state: 'missing', reason: 'timeout' })
  })

  for (const hostile of HOSTILE_GLBS.slice(0, 6))
    test(`a converter output with ${hostile.name} ends the job failed ${hostile.code}`, async () => {
      let drawn = 0
      const { jobId, result } = await run(cannedRunner('succeed', { model: hostile.data }), {
        render: async () => {
          drawn++
          return PNG
        },
      })
      expect(result.outcome).toMatchObject({ status: 'failed', code: hostile.code })
      expect(queue.getJob(jobId)).toMatchObject({ state: 'failed', error_code: hostile.code })
      expect(drawn).toBe(0)
      expect(queue.listFiles(jobId).filter((f) => ['output', 'preview'].includes(f.role))).toEqual(
        [],
      )
      expect(consistencyProblems(queue, Date.now())).toEqual([])
    })

  test('what the converter planted at review.json and previews/ is replaced, never followed', async () => {
    const outside = join(dir, 'outside')
    writeFileSync(join(dir, 'outside-file'), 'keep')
    const canned = cannedRunner('succeed')
    const planting: ConverterRunner = {
      ...canned,
      async start(request, roots, limits) {
        const running = await canned.start(request, roots, limits)
        symlinkSync(dir, join(roots.attemptRoot, 'previews'))
        symlinkSync(join(dir, 'outside-file'), join(roots.attemptRoot, 'review.json'))
        return running
      },
    }
    const { jobId, root, record } = await run(planting, drawing)
    expect(queue.getJob(jobId)!.state).toBe('review_ready')
    expect(record().models[0]!.preview.state).toBe('ready')
    expect(readFileSync(join(dir, 'outside-file'), 'utf8')).toBe('keep')
    expect(existsSync(outside)).toBe(false)
    expect(walkFiles(dir).filter((p) => p.endsWith('.png') && !p.startsWith(root))).toEqual([])
  })

  test('an output larger than the production limit is refused before it is read', async () => {
    const refused = await reviewOutputs(queue.root, join(queue.root, 'nowhere'), [
      {
        role: 'master',
        path: 'model.glb',
        bytes: IMPORT_LIMITS.maxFileBytes + 1,
        sha256: 'c'.repeat(64),
        mediaType: 'model/gltf-binary',
      },
    ])
    expect(refused).toMatchObject({ ok: false, code: 'resource_budget_exceeded' })
  })
})
