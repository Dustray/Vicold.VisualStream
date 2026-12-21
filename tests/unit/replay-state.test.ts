import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createReplayStore, type ReplayStore } from '../../src/stores/replay'
import { useFileHistoryStore } from '../../src/stores/file-history'
import type { ParsedTraceSource, ProjectSnapshot, RawSpan } from '../../src/core/types'

const storage = vi.hoisted(() => ({ open: vi.fn(), read: vi.fn() }))
vi.mock('../../src/core/worker-source', () => ({ WorkerTraceSource: { open: storage.open } }))
vi.mock('../../src/core/file-history', () => ({
  readFileHistory: async () => [], readHistoryFile: storage.read, forgetFile: async () => {}, forgetAllFiles: async () => {},
  rememberFile: async (file: File, fingerprint: string, parserId: string, computeModelId: string) => ({ filename: file.name, fingerprint, parserId, computeModelId, bytes: file.size, lastModified: 0, openedAt: 0 }),
}))

function deferred<Result>() {
  let resolve!: (value: Result) => void
  let reject!: (error: Error) => void
  const promise = new Promise<Result>((success, failure) => { resolve = success; reject = failure })
  return { promise, resolve, reject }
}
function source(filename = 'gpu0.trace', span = 100_000_000n): ParsedTraceSource {
  return {
    metadata: { id: crypto.randomUUID(), filename, fingerprint: (filename.includes('gpu1') ? 'b' : 'a').repeat(64), bytes: 10, parserId: 'perfetto', parserVersion: '1', start: 1000n, end: 1000n + span, eventCount: 1, trackCount: 2, counterCount: 0, incompleteCount: 0, engineVersion: 'test' },
    tracks: async () => [{ id: 0, parentId: null, name: 'block_0' }, { id: 1, parentId: 0, name: 'group_0' }],
    events: vi.fn(async () => ({ events: [] as RawSpan[], truncated: false })), density: async () => [],
    statistics: async () => ({ count: 0, sumDuration: 0n, unionDuration: 0n }), groupedStatistics: async () => [], activity: async () => [],
    search: async () => [], boundary: vi.fn(async (): Promise<bigint | null> => null), args: async () => ({}), close: vi.fn(),
  }
}
function event(id: number, start: bigint, end: bigint): RawSpan {
  return { id, name: `event_${id}`, trackId: 1, depth: 0, argSetId: 0, incomplete: false, start: start + 1000n, end: end + 1000n }
}
function project(): ProjectSnapshot {
  return { version: 1, computeModel: { id: 'default', version: '1' }, sources: [{ filename: 'gpu0.trace', fingerprint: 'a'.repeat(64), parser: { id: 'perfetto', version: '1' }, offset: '0' }], time: '0', speed: 0.0001, viewport: { start: '0', end: '100000000' }, selection: null, loop: false, bookmarks: [] }
}
async function flush(): Promise<void> { await vi.advanceTimersByTimeAsync(0) }

describe('replay state transitions', () => {
  let store: ReplayStore
  beforeEach(() => {
    vi.useFakeTimers()
    setActivePinia(createPinia())
    storage.open.mockReset().mockImplementation(async (file: File) => source(file.name))
    storage.read.mockReset().mockResolvedValue(null)
    store = createReplayStore(crypto.randomUUID())
  })
  afterEach(() => { store.$dispose(); vi.clearAllTimers(); vi.useRealTimers() })

  it.each(['resolve', 'reject'] as const)('returns to cached activity without buffering or stale %s replacing it', async outcome => {
    const raw = source()
    vi.mocked(raw.events).mockResolvedValue({ events: [event(1, 0n, 1_000_000n)], truncated: false })
    storage.open.mockResolvedValueOnce(raw)
    await store.importFiles([new File(['one'], 'gpu0.trace')])
    await flush()
    expect(store.activeEvents.map(item => item.id)).toEqual([1])
    const pending = deferred<Awaited<ReturnType<ParsedTraceSource['events']>>>()
    vi.mocked(raw.events).mockReturnValueOnce(pending.promise)
    store.seek(50_000_000n)
    await flush()
    expect(store.buffering).toBe(true)
    store.seek(0n)
    await flush()
    expect(store.buffering).toBe(false)
    if (outcome === 'resolve') pending.resolve({ events: [event(2, 49_000_000n, 52_000_000n)], truncated: false })
    else pending.reject(new Error('obsolete query failure'))
    await flush()
    expect(store.activeEvents.map(item => item.id)).toEqual([1])
    expect(store.toast?.message).not.toContain('obsolete query failure')
  })

  it('keeps already imported files playable after a later file fails', async () => {
    storage.open.mockResolvedValueOnce(source()).mockRejectedValueOnce(new Error('invalid second file'))
    await store.importFiles([new File(['one'], 'gpu0.trace'), new File(['bad'], 'invalid.trace')])
    expect(store.loading).toBe(false)
    expect(store.sources).toHaveLength(1)
    expect(store.viewport).toEqual(store.bounds)
    store.seek(50_000_000n)
    expect(store.currentTime).toBe(50_000_000n)
    expect(store.toast?.message).toContain('invalid second file')
  })

  it('uses the selected task for looping only when there is no explicit selection', async () => {
    await store.importFiles([new File(['one'], 'gpu0.trace')])
    const sourceId = store.sources[0]!.source.metadata.id
    await store.selectEvent({ ...event(1, 300n, 800n), sourceId })
    store.toggleLoop()
    expect(store.selection).toEqual({ start: 1300n, end: 1800n })
    expect(store.looping).toBe(true)
    store.toggleLoop()
    store.setSelection({ start: 100n, end: 200n })
    store.toggleLoop()
    expect(store.selection).toEqual({ start: 100n, end: 200n })
    store.clock.toggle()
    expect(store.currentTime).toBe(100n)
  })

  it('clips the loop and restores its clock state after removing a file that extends the bounds', async () => {
    storage.open.mockResolvedValueOnce(source()).mockResolvedValueOnce(source('gpu1.trace', 200_000_000n))
    await store.importFiles([new File(['one'], 'gpu0.trace'), new File(['two'], 'gpu1.trace')])
    await flush()
    store.setSelection({ start: 80_000_000n, end: 150_000_000n })
    store.toggleLoop()
    store.seek(90_000_000n)
    store.removeSource(store.sources[1]!.source.metadata.id)
    expect(store.currentTime).toBe(90_000_000n)
    expect(store.selection).toEqual({ start: 80_000_000n, end: 100_000_000n })
    expect(store.looping).toBe(true)
    store.seek(99_000_000n)
    await flush()
    store.clock.setSpeed(1)
    store.clock.play()
    store.clock.advance(performance.now() + 3)
    expect(store.currentTime).toBe(82_000_000n)
    expect(store.playing).toBe(true)
  })

  it('discards a boundary query after the user seeks elsewhere', async () => {
    const raw = source()
    const boundary = deferred<bigint | null>()
    vi.mocked(raw.boundary).mockReturnValueOnce(boundary.promise)
    storage.open.mockResolvedValueOnce(raw)
    await store.importFiles([new File(['one'], 'gpu0.trace')])
    await flush()
    const stepping = store.step(1)
    store.seek(20_000_000n)
    boundary.resolve(40_001_000n)
    await stepping
    expect(store.currentTime).toBe(20_000_000n)
  })

  it('queries the selected rank and drops late boundaries when the rank changes within a file', async () => {
    const raw = source()
    raw.tracks = async () => [
      { id: -1, parentId: null, name: 'rank 0 per-CU occupancy', virtual: true },
      { id: 10, parentId: -1, name: 'SE0.SH0.CU0 (80 blocks)' },
      { id: -2, parentId: null, name: 'rank 1 per-CU occupancy', virtual: true },
      { id: 11, parentId: -2, name: 'SE0.SH0.CU0 (80 blocks)' },
    ]
    const boundary = deferred<bigint | null>()
    vi.mocked(raw.boundary).mockReturnValueOnce(boundary.promise).mockResolvedValueOnce(25_001_000n)
    storage.open.mockResolvedValueOnce(raw)
    await store.importFiles([new File(['one'], 'gpu0.trace')])
    await store.setComputeModel('monokernel')
    store.selectRankFilter(0)
    store.seek(30_000_000n)
    const stepping = store.step(1)
    store.selectRankFilter(1)
    boundary.resolve(40_001_000n)
    await stepping
    expect(store.currentTime).toBe(30_000_000n)
    expect(raw.boundary).toHaveBeenCalledWith(30_001_000n, 1, [10])
    await store.step(-1)
    expect(raw.boundary).toHaveBeenLastCalledWith(30_001_000n, -1, [11])
    expect(store.currentTime).toBe(25_000_000n)
  })

  it('keeps the newest step when boundary queries finish out of order', async () => {
    const raw = source()
    const first = deferred<bigint | null>()
    const second = deferred<bigint | null>()
    vi.mocked(raw.boundary).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    storage.open.mockResolvedValueOnce(raw)
    await store.importFiles([new File(['one'], 'gpu0.trace')])
    store.seek(30_000_000n)
    const older = store.step(1)
    const newer = store.step(-1)
    second.resolve(25_001_000n)
    await newer
    first.resolve(40_001_000n)
    await older
    expect(store.currentTime).toBe(25_000_000n)
  })

  it('does not start importing a history file after its read was cancelled', async () => {
    const read = deferred<File | null>()
    storage.read.mockReturnValueOnce(read.promise)
    useFileHistoryStore().files = [{ fingerprint: 'a'.repeat(64), filename: 'gpu0.trace', bytes: 3, lastModified: 0, openedAt: 0, parserId: 'perfetto', computeModelId: 'default' }]
    const opening = store.openHistory('a'.repeat(64))
    store.cancelImport()
    read.resolve(new File(['one'], 'gpu0.trace'))
    await opening
    expect(storage.open).not.toHaveBeenCalled()
    expect(store.sources).toHaveLength(0)
    expect(store.loading).toBe(false)
  })

  it('aligns a second file to the anchor set on the first file and resets all timelines', async () => {
    storage.open.mockResolvedValueOnce(source('gpu0.trace')).mockResolvedValueOnce(source('gpu1.trace', 200_000_000n))
    await store.importFiles([new File(['one'], 'gpu0.trace'), new File(['two'], 'gpu1.trace')])
    await flush()
    const first = store.sources[0]!
    const second = store.sources[1]!
    expect(store.anchor).toBeNull()
    expect(store.alignToAnchor(second.source.metadata.id, 50_000_000n)).toBe(false)
    store.setViewport({ start: 10_000_000n, end: 60_000_000n })
    expect(store.setAnchor(first.source.metadata.id, 30_000_000n)).toBe(true)
    expect(store.anchor).toEqual({ sourceId: first.source.metadata.id, time: 30_000_000n })
    // 锚定点所在文件不需要对齐，也不会改变偏移。
    expect(store.alignToAnchor(first.source.metadata.id, 10_000_000n)).toBe(false)
    expect(first.offset).toBe(0n)
    // 第二文件 50ms 处对齐到第一文件 30ms 锚点：整体偏移 -20ms。
    expect(store.alignToAnchor(second.source.metadata.id, 50_000_000n)).toBe(true)
    expect(second.offset).toBe(-20_000_000n)
    expect(second.range).toEqual({ start: -20_000_000n, end: 180_000_000n })
    expect(store.bounds).toEqual({ start: -20_000_000n, end: 180_000_000n })
    expect(store.anchor).toEqual({ sourceId: first.source.metadata.id, time: 30_000_000n })
    // 对齐不会把缩放窗口重置为全览。
    expect(store.viewport).toEqual({ start: 10_000_000n, end: 60_000_000n })
    store.resetAlignment()
    expect(store.anchor).toBeNull()
    expect(store.sources.map(item => item.offset)).toEqual([0n, 0n])
    expect(store.bounds).toEqual({ start: 0n, end: 200_000_000n })
    expect(store.viewport).toEqual({ start: 10_000_000n, end: 60_000_000n })
  })

  it('keeps the anchor on its original task across manual offsets and refreshes once per change', async () => {
    await store.importFiles([new File(['one'], 'gpu0.trace'), new File(['two'], 'gpu1.trace')])
    await flush()
    const owner = store.sources[0]!.source.metadata.id
    const second = store.sources[1]!
    const target = second.source.metadata.id
    store.setOffset(owner, 5_000_000n)
    await flush()
    store.setAnchor(owner, 30_000_000n)
    store.setOffset(owner, -5_000_000n)
    await flush()
    expect(store.anchor).toEqual({ sourceId: owner, time: 20_000_000n })
    const overview = vi.spyOn(second, 'density')
    const activity = vi.spyOn(second, 'events')
    const retain = vi.spyOn(store.timelineCache, 'retain')
    store.alignToAnchor(target, 10_000_000n)
    await flush()
    expect(second.offset).toBe(10_000_000n)
    expect(store.anchor?.time).toBe(20_000_000n)
    expect(retain).toHaveBeenCalledTimes(1)
    expect(overview).toHaveBeenCalledTimes(1)
    expect(activity).toHaveBeenCalledTimes(1)
    store.setOffset(owner, 15_000_000n)
    await flush()
    expect(store.currentTime).toBe(10_000_000n)
    expect(activity).toHaveBeenCalledTimes(2)
  })

  it('lets a later file own the anchor and aligns the original first file to it', async () => {
    storage.open.mockResolvedValueOnce(source('gpu0.trace')).mockResolvedValueOnce(source('gpu1.trace', 200_000_000n))
    await store.importFiles([new File(['one'], 'gpu0.trace'), new File(['two'], 'gpu1.trace')])
    await flush()
    const first = store.sources[0]!
    const second = store.sources[1]!
    expect(store.setAnchor(second.source.metadata.id, 60_000_000n)).toBe(true)
    expect(store.anchor).toEqual({ sourceId: second.source.metadata.id, time: 60_000_000n })
    // 锚点在第二个文件时，第一个文件同样可以对齐过去。
    expect(store.alignToAnchor(first.source.metadata.id, 20_000_000n)).toBe(true)
    expect(first.offset).toBe(40_000_000n)
    expect(first.range).toEqual({ start: 40_000_000n, end: 140_000_000n })
    expect(second.offset).toBe(0n)
    expect(store.anchor).toEqual({ sourceId: second.source.metadata.id, time: 60_000_000n })
    store.resetAlignment()
    expect(store.sources.map(item => item.offset)).toEqual([0n, 0n])
    expect(store.anchor).toBeNull()
  })

  it('clears the anchor when its source is removed', async () => {
    storage.open.mockResolvedValueOnce(source('gpu0.trace')).mockResolvedValueOnce(source('gpu1.trace', 200_000_000n))
    await store.importFiles([new File(['one'], 'gpu0.trace'), new File(['two'], 'gpu1.trace')])
    await flush()
    const first = store.sources[0]!
    store.setAnchor(first.source.metadata.id, 30_000_000n)
    store.removeSource(first.source.metadata.id)
    expect(store.anchor).toBeNull()
  })

  it('does not let a pending project read import into a newly chosen compute mode', async () => {
    const read = deferred<File | null>()
    storage.read.mockReturnValueOnce(read.promise)
    const restoring = store.restoreProject(project())
    await flush()
    expect(store.pendingProject).not.toBeNull()
    await store.setComputeModel('megakernel')
    read.resolve(new File(['one'], 'gpu0.trace'))
    await restoring
    expect(store.computeModelId).toBe('megakernel')
    expect(store.sources).toHaveLength(0)
    expect(storage.open).not.toHaveBeenCalled()
  })
})
