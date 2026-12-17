import { describe, expect, test } from 'bun:test'
import { PROCESS_LIMIT_MAXIMA } from '@pascal-app/core/import-contract'
import {
  CONVERSION_SETTING,
  conversionSetting,
  conversionSlot,
  ISOLATION_UNAVAILABLE_DETAIL,
  NO_SLOT_DETAIL,
  REFUSING_RUNNER,
  SLOT_IN_SETTING,
  SLOT_OUT_SETTING,
  selectRunner,
} from './runner'

const slotEnv = {
  [SLOT_IN_SETTING]: '/import-slots/1/in',
  [SLOT_OUT_SETTING]: '/import-slots/1/out',
}
const roots = { inputRoot: '/nonexistent/input', attemptRoot: '/nonexistent' }

describe('which runner the settings select', () => {
  test('conversion is off unless set to enabled; other values stop start-up', () => {
    expect(conversionSetting({})).toBe('disabled')
    expect(conversionSetting({ [CONVERSION_SETTING]: '' })).toBe('disabled')
    expect(conversionSetting({ [CONVERSION_SETTING]: 'disabled' })).toBe('disabled')
    expect(conversionSetting({ [CONVERSION_SETTING]: 'enabled' })).toBe('enabled')
    for (const value of ['yes', 'true', 'ENABLED', 'enabled '])
      expect(() => conversionSetting({ [CONVERSION_SETTING]: value })).toThrow(CONVERSION_SETTING)
  })

  test('the slot is both directories, absolute and distinct, or none', () => {
    expect(conversionSlot({})).toBeNull()
    expect(conversionSlot(slotEnv)).toEqual({
      name: '1',
      inDir: '/import-slots/1/in',
      outDir: '/import-slots/1/out',
    })
    for (const env of [
      { [SLOT_IN_SETTING]: '/import-slots/1/in' },
      { [SLOT_OUT_SETTING]: '/import-slots/1/out' },
      { ...slotEnv, [SLOT_IN_SETTING]: 'import-slots/1/in' },
      { ...slotEnv, [SLOT_OUT_SETTING]: '/import-slots/1/in' },
    ])
      expect(() => conversionSlot(env)).toThrow(SLOT_IN_SETTING)
  })

  test('off: the refusing runner, whatever the slot', async () => {
    expect(selectRunner('disabled', null)).toBe(REFUSING_RUNNER)
    expect(selectRunner('disabled', conversionSlot(slotEnv))).toBe(REFUSING_RUNNER)
    const report = await REFUSING_RUNNER.preflight(roots, PROCESS_LIMIT_MAXIMA)
    expect(report.checks[0]?.detail).toBe(ISOLATION_UNAVAILABLE_DETAIL)
  })

  test('enabled without a slot: a runner that refuses and says why', async () => {
    const runner = selectRunner('enabled', null)
    expect(runner.converts).toBe(false)
    const report = await runner.preflight(roots, PROCESS_LIMIT_MAXIMA)
    expect(report).toEqual({
      ok: false,
      checks: [{ name: 'isolation-gate', passed: false, detail: NO_SLOT_DETAIL }],
    })
  })

  test('enabled with a slot: the slot runner, which converts', () => {
    const runner = selectRunner('enabled', conversionSlot(slotEnv))
    expect(runner.name).toBe('slot:1')
    expect(runner.converts).toBe(true)
  })
})
