import { describe, expect, it } from 'vitest'
import { heatColumns, TraceAnalysis, type AnalysisQuery } from '../../src/engine/trace-analysis'
import { compare, deviceLoads } from '../../src/engine/analysis-report'
import { createTraceReader } from '../../src/ai/trace-tools'
import type { DeviceResource, RawSpan } from '../../src/core/types'
import type { ReplayStore } from '../../src/stores/replay'

const groups = [{ id: 'cu0', trackIds: [1, 2] }, { id: 'cu1', trackIds: [3] }]
const range = { start: 0n, end: 100n }
const settings = { ...range, groups, mergeNumbers: false }

describe('performance analysis', () => {
  it('returns individual CU gap statistics and references in replay time', async () => {
    const spans: RawSpan[] = [
      [1, 'A', 0, 10], [3, 'A', 0, 10], [1, 'B', 20, 30], [3, 'B', 25, 35],
      [1, 'A', 40, 50], [1, 'B', 80, 90],
    ].map(([trackId, name, start, end], id) => ({
      id: id + 1, trackId: Number(trackId), name: String(name),
      start: 1000n + BigInt(start), end: 1000n + BigInt(end), depth: 0, argSetId: 0, incomplete: false,
    }))
    const device = { id: 'card', label: '卡 0', rank: 0, cus: groups.map((group, index) => ({
      id: group.id, index, groups: [group],
    })) }
    const store = { displayedSources: [{
      modelId: 'megakernel', offset: 50n, device,
      trackMap: new Map([[1, { cuId: 'cu0' }], [3, { cuId: 'cu1' }]]),
      source: {
        metadata: { id: 'trace', start: 1000n, end: 1100n, filename: 'sample.json' },
        events: async () => ({ events: [{ ...spans[0], id: 0, trackId: 9, name: 'decode', end: 1100n }], truncated: false }),
        analyze: async (query: AnalysisQuery) => {
          const analysis = new TraceAnalysis(query)
          for (const event of spans) analysis.add(event.trackId, event.name, event.start, event.end, { ...event })
          return analysis.finish()
        },
      },
    }], selection: null } as unknown as ReplayStore
    const reader = await createTraceReader(store, new AbortController().signal)
    const result = await reader.read('rank_gaps', { decode: 1, source: 1, sort: 'mean' })
    expect(result).toMatchObject({ totalRows: 3, rows: [
      { name: 'A → B', count: 2, maxNs: '30', minNs: '10', meanNs: '20',
        peak: { cu: 0, startNs: '100', endNs: '130', refs: [1, 2] }, shortest: { startNs: '60', endNs: '70', refs: [3, 4] } },
      { name: 'A → B', count: 1, maxNs: '15', minNs: '15', meanNs: '15', peak: { cu: 1 } },
      { name: 'B → A' },
    ] })
    expect(JSON.stringify(result)).not.toContain('totalNs')
    expect(reader.events.get(3)).toMatchObject({ name: 'A', start: 50n, end: 60n })
    expect(reader.events.get(4)).toMatchObject({ name: 'B', start: 70n, end: 80n })
    const overview = await reader.read('get_overview', { decode: 1, source: 1 })
    expect(JSON.stringify(overview)).not.toContain('gapNs')
  })

  it('counts distinct simultaneous CUs separately from tasks and clips each device to the query', () => {
    const analysis = new TraceAnalysis({
      ...settings, operator: 'Gemm', start: 10n, end: 50n,
      groups: groups.map(group => ({ ...group, deviceId: 'card0' })).concat({ id: 'cu2', deviceId: 'card1', trackIds: [4] }),
    })
    analysis.add(1, 'Gemm', 0n, 30n)
    analysis.add(2, 'Gemm', 15n, 25n)
    analysis.add(4, 'Gemm', 20n, 60n)
    analysis.add(3, 'Gemm', 30n, 40n)
    const result = analysis.finish()
    expect(result.peakConcurrency).toEqual(new Map([['card0', 1], ['card1', 1]]))
    expect(result.lanes[0]!.profile).toMatchObject({ count: 2, total: 30n, min: 10n, max: 20n, clipped: 1 })
    expect(result.lanes[0]!.busy).toBe(20n)
    expect(result.lanes[2]!.profile).toMatchObject({ count: 1, total: 30n, clipped: 1 })
  })

  it('keeps the original task on each side of a clipped gap, including across tracks', () => {
    const analysis = new TraceAnalysis({ ...settings, evidence: true, start: 20n, end: 30n })
    const first = { id: 1, trackId: 1, name: 'A', start: 0n, end: 10n, depth: 0, argSetId: 0, incomplete: false }
    const second = { ...first, id: 2, trackId: 2, name: 'B', start: 40n, end: 50n }
    for (const event of [first, second]) analysis.add(event.trackId, event.name, event.start, event.end, event)
    expect(analysis.finish().gaps[0]!.peak).toEqual({ start: 20n, end: 30n, trackId: 2, events: [first, second] })
  })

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
