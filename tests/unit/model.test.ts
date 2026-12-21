import { describe, expect, it, vi } from 'vitest'
import { MegakernelModel } from '../../src/models/megakernel'
import { MonokernelModel } from '../../src/models/monokernel'
import { DefaultModel } from '../../src/models/default'
import { parseProject } from '../../src/core/project'
import { fitRange, parseMilliseconds, timeBuckets, unionDuration } from '../../src/core/time'
import type { DensityBin, ParsedTraceSource, RawSpan, RawTrack, TimeRange, TrackGroup } from '../../src/core/types'

function source(id = 'source-a'): ParsedTraceSource {
  const tracks: RawTrack[] = [{ id: 0, parentId: null, name: 'block_0' }, { id: 1, parentId: 0, name: 'group_0' }, { id: 2, parentId: 1, name: 'group_0' }, { id: 3, parentId: null, name: 'block_1' }, { id: 4, parentId: 3, name: 'group_0' }]
  const event: RawSpan = { id: 1, trackId: 2, name: 'TASK_EXAMPLE', depth: 0, argSetId: 0, start: 1000n, end: 2000n, incomplete: false }
  return { metadata: { id, filename: 'demo_rank0_gpu1.trace', bytes: 10, fingerprint: 'a'.repeat(64), parserId: 'custom', parserVersion: '1', start: 1000n, end: 4000n, eventCount: 1, trackCount: 5, counterCount: 0, incompleteCount: 0, engineVersion: 'test' }, tracks: async () => tracks, events: vi.fn(async () => ({ events: [event], truncated: false })), density: async () => [], statistics: async () => ({ count: 1, sumDuration: 1000n, unionDuration: 1000n }), groupedStatistics: vi.fn(async (_range: TimeRange, groups: TrackGroup[]) => groups.map(group => ({ groupId: group.id, count: 1, sumDuration: 1000n, unionDuration: 1000n }))), activity: vi.fn(async (range: TimeRange, _groups: TrackGroup[], buckets: number) => timeBuckets(range, buckets).map(bin => ({ ...bin, busyDuration: 0n }))), search: async () => [event], boundary: async () => 2000n, args: async () => ({}), close: vi.fn() }
}

describe('Megakernel compute interpretation', () => {
  it.each(['default', 'megakernel'])('keeps event, search and boundary responses in their original offset snapshot in %s mode', async mode => {
    const raw = source()
    const event: RawSpan = { id: 1, trackId: 2, name: 'event', start: 1100n, end: 3900n, depth: 0, argSetId: 0, incomplete: false }
    let finishEvents!: () => void
    let finishSearch!: () => void
    let finishBoundary!: () => void
    raw.events = () => new Promise(resolve => { finishEvents = () => resolve({ events: [event], truncated: false }) })
    raw.search = () => new Promise(resolve => { finishSearch = () => resolve([event]) })
    raw.boundary = () => new Promise(resolve => { finishBoundary = () => resolve(2500n) })
    const model = await (mode === 'default' ? new DefaultModel() : new MegakernelModel()).build(raw)
    model.offset = 500n
    const events = model.events({ start: 1000n, end: 1500n })
    const search = model.search('event')
    const boundary = model.boundary(1500n, 1)
    model.offset = -100n
    finishEvents(); finishSearch(); finishBoundary()
    expect(await events).toMatchObject({ events: [{ start: 600n, end: 3400n }] })
    expect(await search).toMatchObject([{ start: 600n, end: 3400n }])
    expect(await boundary).toBe(2000n)
  })

  it.each(['default', 'megakernel'])('normalizes exact density event bounds with the query offset snapshot in %s mode', async mode => {
    const raw = source()
    let finish!: (value: DensityBin[]) => void
    raw.density = () => new Promise(resolve => { finish = resolve })
    const model = await (mode === 'default' ? new DefaultModel() : new MegakernelModel()).build(raw)
    model.offset = 500n
    const pending = model.density({ start: 1000n, end: 1500n, buckets: 5 })
    model.offset = -100n
    const event = { id: 0, start: 1100n, end: 3900n }
    finish([{ trackId: 2, start: 1500n, end: 2000n, count: 1, name: 'long', event }])
    expect(await pending).toMatchObject([{ start: 1000n, end: 1500n, event: { id: 0, start: 600n, end: 3400n } }])
    expect(event).toEqual({ id: 0, start: 1100n, end: 3900n })
  })

  it('is independent from file encoding and keeps group identity local to each CU', async () => {
    const raw = source()
    const model = await new MegakernelModel().build(raw)
    expect(model.device.cus.map(cu => cu.index)).toEqual([0, 1])
    expect(model.device.cus.every(cu => cu.groups.length === 1)).toBe(true)
    expect(model.device.cus[0]!.groups[0]!.id).not.toBe(model.device.cus[1]!.groups[0]!.id)
    expect(model.trackMap.get(2)).toEqual(model.trackMap.get(1))
    model.offset = 500n
    const result = await model.events({ start: 500n, end: 1500n })
    expect(raw.events).toHaveBeenCalledWith({ start: 1000n, end: 2000n })
    expect(result.events[0]).toMatchObject({ start: 500n, end: 1500n, sourceId: 'source-a' })
    const other = await new MegakernelModel().build(source('source-b'))
    expect(other.device.cus[0]!.id).not.toBe(model.device.cus[0]!.id)
    expect(await model.boundary(500n, 1)).toBe(1500n)
    const statistics = await model.cuStatistics({ start: 500n, end: 1500n })
    expect(raw.groupedStatistics).toHaveBeenCalledWith({ start: 1000n, end: 2000n }, [
      { id: model.device.cus[0]!.id, trackIds: [0, 1, 2] },
      { id: model.device.cus[1]!.id, trackIds: [3, 4] },
    ], undefined)
    expect(statistics[0]!.groupId).toBe(model.device.cus[0]!.id)
    const activity = model.activity({ start: 500n, end: 1500n }, 2)
    model.offset = -100n
    expect(await activity).toEqual([{ start: 500n, end: 1000n, busyDuration: 0n }, { start: 1000n, end: 1500n, busyDuration: 0n }])
    expect(raw.activity).toHaveBeenCalledWith({ start: 1000n, end: 2000n }, [
      { id: model.device.cus[0]!.id, trackIds: [0, 1, 2] },
      { id: model.device.cus[1]!.id, trackIds: [3, 4] },
    ], 2, undefined)
  })

  it('rejects an unrelated trace with no block hierarchy', async () => {
    const raw = source()
    raw.tracks = async () => [{ id: 1, parentId: null, name: 'thread' }]
    await expect(new MegakernelModel().build(raw)).rejects.toThrow('block_')
  })
})

describe('Monokernel compute interpretation', () => {
  function monoSource(id = 'mono-a', filename = 'inference.mono_only.cu_stages.json.gz'): ParsedTraceSource {
    const tracks: RawTrack[] = [
      { id: -1, parentId: null, name: 'rank 0 device stages' },
      { id: -2, parentId: null, name: 'rank 0 per-CU occupancy' },
      { id: 10, parentId: -2, name: 'SE0.SH0.CU0 (80 blocks)' },
      { id: 11, parentId: -2, name: 'SE0.SH0.CU2 (80 blocks)' },
      { id: -3, parentId: null, name: 'rank 1 per-CU occupancy' },
      { id: 12, parentId: -3, name: 'SE0.SH0.CU1 (80 blocks)' },
    ]
    const event: RawSpan = { id: 1, trackId: 10, name: 'compute', depth: 0, argSetId: 0, start: 1000n, end: 2000n, incomplete: false }
    return { metadata: { id, filename, bytes: 10, fingerprint: 'b'.repeat(64), parserId: 'perfetto', parserVersion: '1', start: 1000n, end: 4000n, eventCount: 1, trackCount: 6, counterCount: 0, incompleteCount: 0, engineVersion: 'test' }, tracks: async () => tracks, events: vi.fn(async () => ({ events: [event], truncated: false })), density: async () => [], statistics: async () => ({ count: 1, sumDuration: 1000n, unionDuration: 1000n }), groupedStatistics: vi.fn(async (_range: TimeRange, groups: TrackGroup[]) => groups.map(group => ({ groupId: group.id, count: 1, sumDuration: 1000n, unionDuration: 1000n }))), activity: vi.fn(async (range: TimeRange, _groups: TrackGroup[], buckets: number) => timeBuckets(range, buckets).map(bin => ({ ...bin, busyDuration: 0n }))), search: async () => [event], boundary: async () => 2000n, args: async () => ({}), close: vi.fn() }
  }

  it('maps rank processes to devices and CU threads to single occupancy groups', async () => {
    const model = await new MonokernelModel().build(monoSource())
    expect(model.modelId).toBe('monokernel')
    expect(model.devices).toHaveLength(2)
    const [rank0, rank1] = model.devices
    expect(rank0!.rank).toBe(0)
    expect(rank0!.cus).toHaveLength(2)
    expect(rank0!.cus[0]!.groups).toHaveLength(1)
    expect(rank1!.rank).toBe(1)
    expect(rank1!.cus).toHaveLength(1)
    // CU 编号在每张计算卡内独立从 0 开始
    expect(model.devices.map(device => device.cus.map(cu => cu.index))).toEqual([[0, 1], [0]])
    // 事件携带 deviceId，归属 CU 所在设备；时间转换为会话相对坐标（原 1000-2000ns 减去 metadata.start）
    const events = await model.events({ start: 500n, end: 1500n })
    expect(events.events[0]).toMatchObject({ deviceId: rank0!.id, sourceId: 'mono-a', start: 0n, end: 1000n })
  })

  it('rejects a trace without SE/SH/CU thread hierarchy', async () => {
    const raw = monoSource()
    raw.tracks = async () => [{ id: 1, parentId: null, name: 'device stages' }]
    await expect(new MonokernelModel().build(raw)).rejects.toThrow('SE{n}.SH{n}.CU{n}')
  })

  it('infers rank from filename when process name has no rank', async () => {
    const raw = monoSource('mono-b', 'demo_rank3_gpu1.json.gz')
    raw.tracks = async () => [{ id: -1, parentId: null, name: 'per-CU occupancy' }, { id: 10, parentId: -1, name: 'SE0.SH0.CU0 (80 blocks)' }]
    const model = await new MonokernelModel().build(raw)
    expect(model.devices[0]!.rank).toBe(3)
  })

  it('merges duplicate tracks of the same CU (overflow lanes) into one resource', async () => {
    // Perfetto 为同一 CU 线程产生 thread_execution 主轨道 + thread_overlapping_slice 溢出轨道：
    // JSON X 事件重叠时 gap 事件被移到溢出轨道。同一 CU 必须合并为一个资源（一个格子、一行轨道）。
    const raw = monoSource()
    raw.tracks = async () => [
      { id: -1, parentId: null, name: 'rank 0 per-CU occupancy' },
      { id: 10, parentId: -1, name: 'SE0.SH0.CU0 (80 blocks)' },
      { id: 900, parentId: -1, name: 'SE0.SH0.CU0 (80 blocks)' },
      { id: 11, parentId: -1, name: 'SE0.SH0.CU2 (80 blocks)' },
    ]
    const model = await new MonokernelModel().build(raw)
    expect(model.devices).toHaveLength(1)
    const cus = model.devices[0]!.cus
    expect(cus).toHaveLength(2)
    expect(cus[0]!.groups[0]!.trackIds).toEqual([10, 900])
    expect(cus[0]!.groups[0]!.trackIds).toHaveLength(2)
    expect(cus[1]!.groups[0]!.trackIds).toEqual([11])
    // 两条轨道的事件都映射到同一 CU
    expect(model.trackMap.get(10)).toEqual(model.trackMap.get(900))
    expect(model.trackMap.get(10)!.cuId).toBe(cus[0]!.id)
  })

  it('attaches device stage threads (decode steps / grid) to the matching rank device', async () => {
    const raw = monoSource()
    raw.tracks = async () => [
      { id: -1, parentId: null, name: 'rank 0 (device stages)' },
      { id: 18, parentId: -1, name: 'auxiliary' },
      { id: 19, parentId: -1, name: 'grid (all CUs): first block start -> last block arrival', threadId: 2 },
      { id: 20, parentId: -1, name: 'decode steps', threadId: 1, maxDepth: 3 },
      { id: 21, parentId: -1, name: 'decode steps', threadId: 1 },
      { id: -2, parentId: null, name: 'rank 0 (per-CU occupancy)' },
      { id: 10, parentId: -2, name: 'SE0.SH0.CU0 (80 blocks)' },
      { id: -3, parentId: null, name: 'rank 1 (per-CU occupancy)' },
      { id: 11, parentId: -3, name: 'SE0.SH0.CU0 (80 blocks)' },
    ]
    const model = await new MonokernelModel().build(raw)
    expect(model.devices).toHaveLength(2)
    // stage 轨道挂到同 rank 的设备；进程占位轨道不收
    expect(model.devices[0]!.stageTracks?.map(stage => stage.id)).toEqual([20, 21, 19, 18])
    expect(model.devices[1]!.stageTracks).toBeUndefined()
    // stage 事件映射 deviceId（无 cuId），CU 事件正常
    raw.events = vi.fn(async () => ({
      events: [
        { id: 1, trackId: 20, name: 'entry', depth: 0, argSetId: 0, start: 1000n, end: 4000n, incomplete: false },
        { id: 2, trackId: 10, name: 'compute', depth: 0, argSetId: 0, start: 1000n, end: 2000n, incomplete: false },
      ],
      truncated: false,
    }))
    const events = await model.events({ start: 0n, end: 3000n })
    expect(events.events.find(event => event.id === 1)?.deviceId).toBe(model.devices[0]!.id)
    expect(events.events.find(event => event.id === 1)?.cuId).toBeUndefined()
    expect(events.events.find(event => event.id === 2)).toMatchObject({ deviceId: model.devices[0]!.id, cuId: model.devices[0]!.cus[0]!.id })
  })
})

describe('time and project validation', () => {
  it('handles exact nanoseconds, negative offsets, clipping and overlapping durations', () => {
    expect(parseMilliseconds(' -1.000001 ')).toBe(-1000001n)
    expect(parseMilliseconds('1.0000001')).toBeNull()
    expect(fitRange({ start: 999n, end: 999n }, { start: 0n, end: 1000n })).toEqual({ start: 900n, end: 1000n })
    expect(unionDuration([{ start: 0n, end: 20n }, { start: 3n, end: 5n }, { start: 15n, end: 30n }, { start: 50n, end: 70n }])).toBe(50n)
  })

  it('validates project references and 64 bit times', () => {
    const project = { version: 1, computeModel: { id: 'megakernel', version: '1' }, sources: [{ filename: 'a', fingerprint: 'a'.repeat(64), parser: { id: 'perfetto', version: '1' }, offset: '0' }], time: '9007199254740993', viewport: { start: '0', end: '9223372036854775807' }, speed: 0.001, selection: null, loop: false, bookmarks: [] }
    expect(parseProject(JSON.stringify(project)).time).toBe('9007199254740993')
    expect(() => parseProject(JSON.stringify({ ...project, time: '9223372036854775808' }))).toThrow()
    expect(() => parseProject(JSON.stringify({ ...project, sources: [{ ...project.sources[0], fingerprint: 'bad' }] }))).toThrow()
    expect(() => parseProject(JSON.stringify({ ...project, computeModel: { id: 'hipprof', version: '1' } }))).toThrow()
  })
})
