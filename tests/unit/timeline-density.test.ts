import { describe, expect, it } from 'vitest'
import type { ReplayDensity, ReplayEvent } from '../../src/core/types'
import { TimelineDensityCache } from '../../src/engine/timeline-density'
import { TimelineGeometryCache, type TimelineGeometry } from '../../src/engine/timeline-geometry'

function bin(name: string, start: bigint, end: bigint, extra: Partial<ReplayDensity> = {}): ReplayDensity {
  return { sourceId: 'source', trackId: 1, name, start, end, count: 1, ...extra }
}

function geometry(bins: ReplayDensity[], origin = 0n): TimelineGeometry {
  return new TimelineGeometryCache(name => name, name => name).read('row', [{ events: [], bins, dense: true }], origin)
}

describe('stable timeline density painting', () => {
  it('reuses prepared mipmap slices as the viewport zooms within their buffered range', () => {
    const cache = new TimelineDensityCache()
    const parent = bin('long', 0n, 200n, { count: 4, event: { id: 1, start: 0n, end: 200n } })
    const child = bin('short', 40n, 50n, { event: { id: 2, start: 40n, end: 50n } })
    const distant = bin('distant', 500n, 510n, { event: { id: 3, start: 500n, end: 510n } })
    const input = geometry([child, distant, parent])
    const initial = cache.read(input, 10, { start: 0, end: 100 })
    expect(initial.map(span => span.item.name)).toEqual(['long', 'short'])
    expect(cache.read(input, 1, { start: 25, end: 75 })).toBe(initial)
    expect(cache.read(input, 8, { start: 450, end: 550 }).map(span => span.item.name)).toEqual(['distant'])
  })

  it('marks oversized aggregates as previews only at finer scales and preserves long tasks', () => {
    const cache = new TimelineDensityCache()
    const coarse = bin('many', 0n, 1000n, { count: 50, representativeDuration: 20n })
    const long = bin('long', 0n, 1000n, { event: { id: 1, start: 0n, end: 1000n } })
    const overlapping = bin('overlap', 0n, 1000n, { count: 2, representativeDuration: 990n })
    const input = geometry([coarse, long, overlapping])
    const detailed = cache.read(input, 10)
    expect(detailed.filter(span => span.preview).map(span => span.item)).toEqual([coarse])
    expect(cache.read(input, 200).some(span => span.preview)).toBe(false)
    expect(cache.read(input, 10)).toBe(detailed)
    expect(input.bins.every(span => !('preview' in span))).toBe(true)
  })

  it('uses the full aggregate extent when a cache boundary clips its preview', () => {
    const coarse = bin('many', 0n, 1000n, { count: 50, representativeDuration: 20n })
    const prepared = new TimelineGeometryCache(name => name).read('row', [{ events: [], bins: [], dense: true, segments: [
      { range: { start: 980n, end: 1000n }, data: { events: [], bins: [coarse], dense: true } },
    ] }], 0n)
    expect(new TimelineDensityCache().read(prepared, 10)).toMatchObject([{ start: 980, end: 1000, preview: true }])
  })

  it('keeps nearby long operators separate and draws shorter overlapping operators last', () => {
    const cache = new TimelineDensityCache()
    const parent = bin('parent', 100n, 400n)
    const child = bin('child', 101n, 200n)
    const prepared = geometry([child, parent])
    const spans = cache.read(prepared, 10)
    expect(spans.map(span => span.label)).toEqual(['parent', 'child'])
    expect(spans.map(span => [span.start, span.end])).toEqual([[100, 400], [101, 200]])
    expect(spans[0]!.item).toBe(parent)
    expect(spans[1]!.item).toBe(child)
    expect(cache.read(prepared, 10)).toBe(spans)
  })

  it.each([0n, 10n ** 19n, -(10n ** 19n)])('anchors tiny operator groups to time across geometry rebasing near %s', origin => {
    const cache = new TimelineDensityCache()
    const bins = Array.from({ length: 40 }, (_, index) => bin(`op_${index}`, origin + BigInt(index * 3), origin + BigInt(index * 3 + 2)))
    const paint = (anchor: bigint) => cache.read(geometry(bins, anchor), 10).map(span => ({ name: span.label, start: anchor + BigInt(span.start), end: anchor + BigInt(span.end), count: span.item.count }))
    const expected = paint(origin)
    expect(expected.length).toBeGreaterThan(1)
    expect(expected.length).toBeLessThan(bins.length)
    for (let step = -20; step < 20; step++) expect(paint(origin + BigInt(step))).toEqual(expected)
  })

  it('chooses representative colors and labels deterministically without mutating source bins', () => {
    const cache = new TimelineDensityCache()
    const inputs = [bin('later', 7n, 12n), bin('earlier', 1n, 6n), bin('short', 9n, 11n)]
    const original = structuredClone(inputs)
    const first = cache.read(geometry(inputs), 10)
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({ label: 'earlier', paint: 'earlier', start: 1, end: 12, item: { name: 'earlier', count: 3, start: 1n, end: 12n } })
    expect(cache.read(geometry([...inputs].reverse()), 10)).toEqual(first)
    expect(inputs).toEqual(original)
  })

  it('uses representative task duration for merged colors instead of the growing aggregate extent', () => {
    const cache = new TimelineDensityCache()
    const spans = cache.read(geometry([
      bin('first', 1n, 3n, { representativeDuration: 10n }),
      bin('second', 10n, 12n, { representativeDuration: 11n }),
      bin('longest', 20n, 22n, { representativeDuration: 12n }),
    ]), 10)
    expect(spans).toHaveLength(1)
    expect(spans[0]).toMatchObject({ label: 'longest', paint: 'longest', item: { count: 3, name: 'longest' } })
  })

  it('keeps clipped cache fragments separate so aggregation cannot cover a loaded fine gap', () => {
    const cache = new TimelineDensityCache()
    const source = bin('coarse', 0n, 30n)
    const prepared = new TimelineGeometryCache(name => name).read('row', [{ events: [], bins: [], dense: true, segments: [
      { range: { start: 0n, end: 1n }, data: { events: [], bins: [source], dense: true } },
      { range: { start: 2n, end: 3n }, data: { events: [], bins: [source], dense: true } },
    ] }], 0n)
    const spans = cache.read(prepared, 10)
    expect(spans.map(span => [span.start, span.end])).toEqual([[0, 1], [2, 3]])
    expect(cache.read(prepared, 10, undefined, 1)).toEqual(spans)
  })

  it('keeps coarse buckets stable across changes of origin and sparse input', () => {
    const cache = new TimelineDensityCache()
    const base = -(10n ** 19n)
    const bins = Array.from({ length: 1000 }, (_, index) => bin('op_' + index, base + BigInt(index * 100), base + BigInt(index * 100 + 5)))
    const paint = (origin: bigint) => cache.read(geometry(bins, origin), 1, undefined, 100).map(span => span.item)
    const expected = paint(base)
    expect(expected.length).toBeLessThanOrEqual(100)
    expect(expected.reduce((sum, item) => sum + item.count, 0)).toBe(bins.length)
    expect(paint(base + 75n)).toEqual(expected)
  })

  it('does not bridge an empty exact range between complete density bins', () => {
    const first = bin('left', 0n, 2n, { count: 2 })
    const last = bin('right', 14n, 16n, { event: { id: 3, start: 14n, end: 16n } })
    const prepared = new TimelineGeometryCache(name => name).read('row', [{ events: [], bins: [], dense: true, segments: [
      { range: { start: 0n, end: 4n }, data: { events: [], bins: [first], dense: true } },
      { range: { start: 4n, end: 12n }, data: { events: [], bins: [], dense: false } },
      { range: { start: 12n, end: 16n }, data: { events: [], bins: [last], dense: true } },
    ] }], 0n)
    const spans = new TimelineDensityCache().read(prepared, 5)
    expect(spans.map(span => [span.start, span.end])).toEqual([[0, 2], [14, 16]])
  })

  it('samples subpixel events without losing the selection, long events or zoomed detail', () => {
    const cache = new TimelineDensityCache()
    const events: ReplayEvent[] = Array.from({ length: 1000 }, (_, id) => ({
      id, trackId: 1, sourceId: 'source', name: 'op_' + id, start: BigInt(id), end: BigInt(id + 1), depth: 0, argSetId: 0, incomplete: false,
    }))
    const parent = { ...events[0]!, id: 1000, start: -500n, end: 2000n }
    const input = new TimelineGeometryCache(name => name).read('row', [{ events: [parent, ...events], bins: [], dense: false }], 0n)
    const view = { start: 0, end: 1000 }
    const sample = cache.readEvents(input, 10, view, events[3]!)
    expect(sample.length).toBeLessThan(150)
    expect(sample[0]!.item).toBe(parent)
    expect(sample.some(span => span.item === events[3])).toBe(true)
    expect(cache.readEvents(input, 10, { start: 5, end: 1005 }, events[3]!)).toBe(sample)
    const detail = cache.readEvents(input, 0.1, { start: 0, end: 20 }, null)
    expect(detail.filter(span => span.start >= 0 && span.start < 20)).toHaveLength(20)
    expect(detail.length).toBeLessThan(50)
    expect(input.events).toHaveLength(1001)
  })

  it('releases distant zoom levels for rows that remain on screen', () => {
    const cache = new TimelineDensityCache()
    const input = geometry([bin('first', 0n, 2n), bin('second', 6n, 8n)])
    const initial = cache.read(input, 1)
    for (let i = 1; i < 12; i++) cache.read(input, 2 ** i)
    expect(cache.read(input, 1)).not.toBe(initial)
  })

  it('updates prepared density after zoom or replacement data while panning reuses it', () => {
    const cache = new TimelineDensityCache()
    const input = geometry([bin('first', 0n, 2n), bin('second', 6n, 8n)])
    const wide = cache.read(input, 10)
    expect(wide).toHaveLength(1)
    for (let frame = 0; frame < 60; frame++) expect(cache.read(input, 10)).toBe(wide)
    const close = cache.read(input, 1)
    expect(close).not.toBe(wide)
    expect(close).toHaveLength(2)
    expect(cache.read(geometry([bin('replacement', 0n, 2n)]), 1)[0]!.label).toBe('replacement')
    expect(cache.read(geometry([]), 1)).toEqual([])
  })

  it('prepares only a buffered visible range and reuses it until panning needs more data', () => {
    const cache = new TimelineDensityCache()
    const prepared = geometry(Array.from({ length: 10000 }, (_, index) => bin(`op_${index}`, BigInt(index * 10), BigInt(index * 10 + 5))))
    const visible = cache.read(prepared, 1, { start: 1000, end: 1100 })
    expect(visible.length).toBeLessThan(25)
    expect(visible.length).toBeGreaterThan(15)
    expect(cache.read(prepared, 1, { start: 1030, end: 1130 })).toBe(visible)
    const moved = cache.read(prepared, 1, { start: 1200, end: 1300 })
    expect(moved).not.toBe(visible)
    expect(moved.some(span => span.label === 'op_125')).toBe(true)
    // 无视口的全程读取也受每行 span 预算约束：超量时自动聚合。
    const full = cache.read(prepared, 1)
    expect(full.length).toBeLessThanOrEqual(800)
    expect(full.length).toBeGreaterThan(100)
  })

  it('coarsens buckets when the span budget is exceeded and restores detail when zoomed in', () => {
    const cache = new TimelineDensityCache()
    const prepared = geometry(Array.from({ length: 5000 }, (_, index) => bin(`op_${index}`, BigInt(index * 4), BigInt(index * 4 + 3))))
    const zoomedOut = cache.read(prepared, 0.5)
    expect(zoomedOut.length).toBeLessThanOrEqual(800)
    expect(zoomedOut.at(-1)!.item.count).toBeGreaterThan(1)
    // 放大后（小 resolution + 可视范围）恢复独立细节，不再聚合。
    const zoomedIn = cache.read(prepared, 0.1, { start: 100, end: 200 })
    expect(zoomedIn.length).toBeGreaterThan(20)
    expect(zoomedIn.length).toBeLessThan(60)
    expect(zoomedIn.every(span => span.item.count === 1)).toBe(true)
    // 再次读取粗粒度返回缓存的聚合结果（同一桶宽级别）。
    expect(cache.read(prepared, 0.5)).toBe(zoomedOut)
  })

  it('keeps long operators crossing the buffered range and includes complete tiny buckets at its edges', () => {
    const cache = new TimelineDensityCache()
    const prepared = geometry([
      bin('long', 0n, 1000n), bin('tiny_first', 107n, 109n), bin('tiny_second', 116n, 118n),
    ])
    const full = cache.read(prepared, 10)
    const partial = new TimelineDensityCache().read(prepared, 10, { start: 100, end: 110 })
    expect(partial.find(span => span.label === 'long')).toBe(full.find(span => span.label === 'long'))
    const visible = (spans: typeof full) => spans.filter(span => span.start < 110 && span.end > 100)
    expect(visible(partial)).toEqual(visible(full))
  })
})
