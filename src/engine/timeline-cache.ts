import type { NameExcludes, ReplayDataSource, ReplayDensity, ReplayEvent, TimeRange } from '../core/types'

export interface TimelineRequest {
  source: ReplayDataSource
  range: TimeRange
  trackIds: number[]
  density: boolean
  resolution: number
  /** wait / gap 隐藏时下推到 density SQL，保证聚合代表与显示口径一致。 */
  excludes?: NameExcludes
}
interface TimelineData { events: ReplayEvent[]; bins: ReplayDensity[]; dense: boolean }
export interface TimelineSegment { range: TimeRange; data: TimelineData }
export interface TimelineTrackData extends TimelineData { segments?: TimelineSegment[] }
interface TimelineLayers { layers: TimelineSegment[]; data?: TimelineTrackData }
interface TimelineView {
  offset: bigint
  excludes?: NameExcludes
  fallback?: TimelineTrackData
  mixed: TimelineLayers
  density: Map<bigint, TimelineLayers>
}
interface TimelineEntry {
  source: ReplayDataSource
  offset: bigint
  range: TimeRange
  resolution: number
  bucketWidth: bigint
  requestedDensity: boolean
  excludes?: NameExcludes
  tracks: Map<number, TimelineTrackData>
  weight: number
}

const maxEntries = 12
const maxWeight = 150000

export function timelineBucketWidth(resolution: number, span: bigint): bigint {
  let width = BigInt(2 ** Math.floor(Math.log2(Math.max(1, resolution))))
  while (span > width * 4095n) width *= 2n
  return width
}

function bucketWidthFor(request: TimelineRequest): bigint {
  return timelineBucketWidth(request.resolution, request.range.end - request.range.start)
}

function readLayers(group: TimelineLayers, range: TimeRange, requireFull = false): TimelineTrackData | undefined {
  if (group.layers.length === 1) {
    const layer = group.layers[0]!
    if (layer.range.start <= range.start && layer.range.end >= range.end) return layer.data
    if (requireFull) return undefined
  }
  if (!group.data) {
    const layers = group.layers
    const boundaries = [...new Set(layers.flatMap(layer => [layer.range.start, layer.range.end]))].sort((left, right) => left < right ? -1 : left > right ? 1 : 0)
    const segments: TimelineSegment[] = []
    for (let index = 1; index < boundaries.length; index++) {
      const start = boundaries[index - 1]!
      const end = boundaries[index]!
      const layer = layers.find(layer => layer.range.start <= start && layer.range.end >= end)
      if (!layer) continue
      const previous = segments.at(-1)
      if (previous?.data === layer.data && previous.range.end === start) previous.range.end = end
      else segments.push({ range: { start, end }, data: layer.data })
    }
    group.data = { events: [], bins: [], dense: segments.some(segment => segment.data.dense), segments }
  }
  let end = range.start
  for (const segment of group.data.segments!) {
    if (segment.range.end <= range.start) continue
    if (segment.range.start >= range.end) break
    if (segment.range.start <= range.start && segment.range.end >= range.end) return segment.data
    if (!requireFull) return group.data
    if (segment.range.start > end) break
    end = segment.range.end
    if (end >= range.end) return group.data
  }
  return undefined
}

export class TimelineCache {
  private entries: TimelineEntry[] = []
  private generation = 0
  private views = new WeakMap<ReplayDataSource, Map<number, TimelineView>>()
  private pending: { request: TimelineRequest; offset: bigint; generation: number; promise: Promise<void> }[] = []

  clear(): void { this.retain([]) }

  suspend(): void {
    // 后台只保留一份轻量视口，丢弃跨层拼接结果，阻止未完成查询重新填充缓存。
    this.generation++
    this.pending = []
    this.views = new WeakMap()
    const latest = this.entries.at(-1)
    this.entries = latest && latest.weight <= maxWeight / maxEntries ? [latest] : []
  }

  retain(sources: ReplayDataSource[]): void {
    this.generation++
    this.pending = []
    this.views = new WeakMap()
    this.entries = this.entries.filter(entry => sources.includes(entry.source) && entry.offset === entry.source.offset)
  }

  private excludesMatch(left?: NameExcludes, right?: NameExcludes): boolean {
    if (!right?.length) return !left?.length
    return left?.length === right.length && right.every(prefix => left.includes(prefix))
  }

  private coversTrack(request: TimelineRequest, trackId: number, gaps?: TimeRange[]): boolean {
    const ranges: TimeRange[] = []
    const width = request.density ? bucketWidthFor(request) : 0n
    for (let index = this.entries.length - 1; index >= 0; index--) {
      const entry = this.entries[index]!
      if (entry.source !== request.source || entry.offset !== request.source.offset) continue
      if (!this.excludesMatch(entry.excludes, request.excludes)) continue
      const track = entry.tracks.get(trackId)
      if (!track) continue
      if (request.density && entry.bucketWidth !== width) continue
      if (!request.density && track.dense && (entry.requestedDensity || entry.resolution > request.resolution * 1.5)) continue
      if (track.dense && !request.density && (request.range.end - request.range.start) * 2n < entry.range.end - entry.range.start) continue
      if (entry.range.start <= request.range.start && entry.range.end >= request.range.end) return true
      if (entry.range.start < request.range.end && entry.range.end > request.range.start) ranges.push(entry.range)
    }
    ranges.sort((left, right) => left.start < right.start ? -1 : left.start > right.start ? 1 : 0)
    let end = request.range.start
    let covered = true
    for (const range of ranges) {
      if (range.start > end) {
        if (!gaps) return false
        gaps.push({ start: end, end: range.start })
        covered = false
      }
      if (range.end > end) end = range.end
      if (end >= request.range.end) return covered
    }
    gaps?.push({ start: end, end: request.range.end })
    return false
  }

  covers(request: TimelineRequest): boolean { return request.trackIds.every(trackId => this.coversTrack(request, trackId)) }
  read(request: TimelineRequest, trackId: number, fallback?: TimelineTrackData): TimelineTrackData | undefined {
    let views = this.views.get(request.source)
    if (!views) { views = new Map(); this.views.set(request.source, views) }
    let view = views.get(trackId)
    if (!view || view.offset !== request.source.offset || view.fallback !== fallback || !this.excludesMatch(view.excludes, request.excludes)) {
      const entries = this.entries.filter(entry => entry.source === request.source && entry.offset === request.source.offset && entry.tracks.has(trackId) && this.excludesMatch(entry.excludes, request.excludes))
        .reverse().sort((left, right) => Number(left.bucketWidth - right.bucketWidth) || left.resolution - right.resolution)
      const mixed: TimelineLayers = { layers: [] }
      const density = new Map<bigint, TimelineLayers>()
      for (const entry of entries) {
        const layer = { range: entry.range, data: entry.tracks.get(trackId)! }
        mixed.layers.push(layer)
        if (!entry.bucketWidth) continue
        let level = density.get(entry.bucketWidth)
        if (!level) { level = { layers: [] }; density.set(entry.bucketWidth, level) }
        level.layers.push(layer)
      }
      if (fallback) mixed.layers.push({ range: request.source.range, data: fallback })
      view = { offset: request.source.offset, excludes: request.excludes?.slice(), fallback, mixed, density }
      views.set(trackId, view)
    }
    if (request.density) {
      const width = bucketWidthFor(request)
      const preferred = view.density.get(width)
      const ready = preferred && readLayers(preferred, request.range, true)
      if (ready) return ready
      // 目标分辨率取数期间，优先使用可覆盖整个视口的同一层级，避免局部明细盖住全景。
      let closest: TimelineTrackData | undefined
      let distance = Infinity
      for (const [candidate, level] of view.density) {
        if (candidate === width) continue
        const ratio = candidate < width ? Number(width / candidate) : Number(candidate / width)
        if (ratio >= distance) continue
        const covered = readLayers(level, request.range, true)
        if (covered) { closest = covered; distance = ratio }
      }
      if (closest) return closest
    }
    const mixed = readLayers(view.mixed, request.range)
    if (!request.density && mixed?.segments?.some(segment => segment.data.dense && segment.range.start < request.range.end && segment.range.end > request.range.start)) {
      // 明细请求达到上限时，若同一像素尺度的密度结果已经取齐，也用它覆盖整行。
      const level = view.density.get(bucketWidthFor(request))
      if (level) return readLayers(level, request.range, true) ?? mixed
    }
    return mixed
  }

  async load(request: TimelineRequest, onlyMissingTime = false): Promise<void> {
    if (!request.trackIds.length || this.covers(request)) return
    const pending = this.pending.find(item => item.generation === this.generation
      && item.request.source === request.source && item.offset === request.source.offset
      && item.request.density === request.density
      && (request.density ? bucketWidthFor(item.request) === bucketWidthFor(request) : item.request.resolution <= request.resolution * 1.5)
      && this.excludesMatch(item.request.excludes, request.excludes)
      && item.request.range.start <= request.range.start && item.request.range.end >= request.range.end
      && request.trackIds.every(trackId => item.request.trackIds.includes(trackId)))
    if (pending) {
      await pending.promise
      if (pending.generation === this.generation && pending.offset === request.source.offset && !this.covers(request)) await this.load(request, onlyMissingTime)
      return
    }
    const gaps: TimeRange[] | undefined = onlyMissingTime ? [] : undefined
    const trackIds = request.trackIds.filter(trackId => !this.coversTrack(request, trackId, gaps))
    const range = gaps?.length ? { start: request.range.end, end: request.range.start } : { ...request.range }
    // 平移通常只缺一侧。合并各轨道缺失区间的边界，保持每个来源只发一次请求。
    for (const gap of gaps ?? []) {
      if (gap.start < range.start) range.start = gap.start
      if (gap.end > range.end) range.end = gap.end
    }
    const missing = { ...request, range, excludes: request.excludes?.slice(), trackIds }
    const operation = { request: missing, offset: request.source.offset, generation: this.generation, promise: this.fetch(missing) }
    this.pending.push(operation)
    try { await operation.promise }
    finally { this.pending = this.pending.filter(item => item !== operation) }
  }

  private async fetch(request: TimelineRequest): Promise<void> {
    const generation = this.generation
    const offset = request.source.offset
    let range = request.range
    let events: ReplayEvent[] = []
    let bins: ReplayDensity[] = []
    let bucketWidth = 0n
    let dense = request.density
    if (!dense) {
      const page = await request.source.events({ ...range, trackIds: request.trackIds, limit: 50000 })
      if (generation !== this.generation || offset !== request.source.offset) return
      dense = page.truncated
      if (!dense) events = page.events
    }
    if (dense) {
      // 按绝对时间向外对齐，平移和预取时共用同一网格。为跨桶的边界预留一桶。
      bucketWidth = bucketWidthFor(request)
      const start = range.start & -bucketWidth
      const end = (range.end + bucketWidth - 1n) & -bucketWidth
      const buckets = Number((end - start) / bucketWidth)
      bins = await request.source.density({ start, end, trackIds: request.trackIds, buckets, excludes: request.excludes, mipmap: true })
      if (generation !== this.generation || offset !== request.source.offset) return
      // 原始事件截断时仅原查询范围可视为已尝试加载明细。
      if (request.density) range = { start, end }
    }
    const tracks = new Map(request.trackIds.map(trackId => [trackId, { events: [], bins: [], dense } as TimelineTrackData]))
    for (const event of events) tracks.get(event.trackId)?.events.push(event)
    for (const bin of bins) tracks.get(bin.trackId)?.bins.push(bin)
    this.entries.push({ source: request.source, offset, range, tracks, bucketWidth, requestedDensity: request.density, resolution: request.resolution, excludes: request.excludes, weight: events.length + bins.length + tracks.size })
    for (const trackId of tracks.keys()) this.views.get(request.source)?.delete(trackId)
    let weight = this.entries.reduce((total, entry) => total + entry.weight, 0)
    while (this.entries.length > 1 && (this.entries.length > maxEntries || weight > maxWeight)) {
      const removed = this.entries.shift()!
      weight -= removed.weight
      for (const trackId of removed.tracks.keys()) this.views.get(removed.source)?.delete(trackId)
    }
  }
}
