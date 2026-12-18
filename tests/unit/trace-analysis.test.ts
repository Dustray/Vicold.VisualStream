import { describe, expect, it } from 'vitest'
import { heatColumns, TraceAnalysis } from '../../src/engine/trace-analysis'
import { compare, deviceLoads } from '../../src/engine/analysis-report'
import type { DeviceResource } from '../../src/core/types'

const groups = [{ id: 'cu0', trackIds: [1, 2] }, { id: 'cu1', trackIds: [3] }]
const range = { start: 0n, end: 100n }
const settings = { ...range, groups, mergeNumbers: false }

describe('performance analysis', () => {
  it('attributes only internal holes between merged CU spans, never stage tracks or synthetic labels', () => {
    const analysis = new TraceAnalysis(settings)
    analysis.add(10, 'stage', 0n, 100n)
    analysis.add(1, 'A', 5n, 35n)
    analysis.add(2, 'nested', 10n, 25n)
    analysis.add(3, 'other', 15n, 95n)
    analysis.add(2, 'B', 30n, 50n)
    analysis.add(1, 'wait old', 50n, 52n)
    analysis.add(2, 'gap: wrong', 52n, 55n)
    analysis.add(1, 'C', 60n, 75n)
    analysis.add(2, 'D', 75n, 90n)
    const report = analysis.finish()
    expect(report.operators).toHaveLength(6)
    expect(report.gaps).toEqual([{ name: 'B → C', count: 1, total: 10n, p95: 10n, peak: { start: 50n, end: 60n, trackId: 1 } }])
    const first = report.lanes[0]!
    expect(first.busy).toBe(75n)
    expect(first.activity.reduce((sum, value) => sum + value, 0)).toBeCloseTo(heatColumns * 0.75)
    expect(first.bubbles.reduce((sum, value) => sum + value, 0)).toBeCloseTo(heatColumns * 0.1)
    expect(report.lanes[1]!.gap).toBe(0n)
    const cards = groups.map(group => ({ id: group.id, cus: [{ id: group.id }] } as DeviceResource))
    expect(deviceLoads(cards, report, range).map(d => d.ratio)).toEqual([0.75, 0.8])
  })

  it('clips a gap enclosed by events entirely outside a selection, including large timestamps', () => {
    const start = 10n ** 18n
    const analysis = new TraceAnalysis({ ...settings, start, end: start + 10n })
    analysis.add(2, 'A', start - 100n, start - 50n)
    analysis.add(3, 'other', start - 10n, start - 1n)
    analysis.add(1, 'B', start + 20n, start + 30n)
    const report = analysis.finish()
    expect(report.operators).toHaveLength(0)
    expect(report.gaps[0]!.total).toBe(10n)
    expect(report.lanes[0]!.bubbles.every(x => x === 1)).toBe(true)
    expect(report.lanes[1]!.gap).toBe(0n)
  })

  it('clips ranked durations, merges numeric names on request and compares added and removed rows', () => {
    const a = new TraceAnalysis({ ...settings, groups: null, mergeNumbers: true })
    const b = new TraceAnalysis({ ...settings, groups: null, mergeNumbers: true })
    for (let i = 1n; i <= 20n; i++) a.add(1, 'task' + i, -1n, i)
    a.add(1, 'removed', 99n, 120n)
    b.add(2, 'task1', 0n, 30n)
    b.add(2, 'added', 40n, 50n)
    const result = a.finish()
    expect(result.operators[0]).toMatchObject({ name: 'task#', total: 210n, count: 20, p95: 19n })
    expect(result.gaps).toHaveLength(0)
    expect(compare(result.operators, b.finish().operators).map(row => row.delta)).toEqual([-180n, 10n, -1n])
  })
})
