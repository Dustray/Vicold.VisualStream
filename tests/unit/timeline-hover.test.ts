import { describe, expect, it, vi } from 'vitest'
import type { ReplayDataSource, ReplayDensity, ReplayEvent, TimelineRow } from '../../src/core/types'
import { hoverEventAt, readHoverEvents } from '../../src/engine/timeline-hover'

const row: TimelineRow = { id: 'row', kind: 'group', sourceId: 'gpu', trackIds: [1, 2], label: 'CU', subtitle: '' }
const bin: ReplayDensity = { sourceId: 'gpu', trackId: 1, count: 2, start: 10n, end: 100n }
const parent: ReplayEvent = {
  sourceId: 'gpu', trackId: 1, id: 1, name: 'parent', start: 10n, end: 100n, depth: 0, argSetId: 0, incomplete: false,
}
const child: ReplayEvent = { ...parent, trackId: 2, id: 2, name: 'child', depth: 1, start: 15n, end: 18n }

describe('timeline hover', () => {
  it('matches the topmost active span at the requested depth, with an exclusive end', () => {
    expect(hoverEventAt([child, parent], 15n)).toBe(child)
    expect(hoverEventAt([child, parent], 15n, 0)).toBe(parent)
    expect(hoverEventAt([child, parent], 18n, 1)).toBeUndefined()
    expect(hoverEventAt([parent, child], 18n)).toBe(parent)
    expect(hoverEventAt([parent, child], 100n)).toBeUndefined()
  })

  it('queries the full row, limits dense results and discards truncated candidates', async () => {
    const events = vi.fn<ReplayDataSource['events']>()
      .mockResolvedValueOnce({ truncated: true, events: [parent] })
      .mockResolvedValue({ truncated: false, events: [parent, child] })
    const source = { events } as unknown as ReplayDataSource
    const detail = await readHoverEvents(source, row, bin, 16n)
    expect(events.mock.calls.map(([query]) => query)).toEqual([
      { start: 10n, end: 100n, trackIds: [1, 2], limit: 256 },
      { start: 16n, end: 17n, trackIds: [1, 2], limit: 256 },
    ])
    expect(detail.events).toEqual([parent, child])
    events.mockClear()
    await readHoverEvents(source, row, { ...bin, count: 10000 }, 16n)
    expect(events).toHaveBeenCalledExactlyOnceWith({ start: 16n, end: 17n, trackIds: [1, 2], limit: 256 })
  })
})
