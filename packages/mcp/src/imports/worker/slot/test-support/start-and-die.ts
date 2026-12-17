/**
 * For the recovery test: an application process that hands a job to a slot and is then killed
 * mid-attempt. Prints `started` once the go is written.
 *
 *   bun start-and-die.ts <json: { inDir, outDir, attemptRoot, request, limits }>
 */
import { createSlotRunner } from '../../slot-runner'

const { inDir, outDir, attemptRoot, request, limits } = JSON.parse(process.argv[2]!)
const runner = createSlotRunner({
  slot: { name: 'test', inDir, outDir },
  requiredChecks: ['slot-owner'],
  readyTimeoutMs: 10_000,
  pollMs: 25,
})
const roots = { inputRoot: `${attemptRoot}/input`, attemptRoot }
const preflight = await runner.preflight(roots, limits)
if (!preflight.ok) throw new Error(JSON.stringify(preflight))
await runner.start(request, roots, limits)
process.stdout.write('started\n')
setInterval(() => {}, 1000)
