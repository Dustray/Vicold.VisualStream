import type { RawSpan, TimeRange, TrackGroup } from '../core/types'
import { isGapEvent, isWaitEvent } from '../core/time'

export interface AnalysisQuery extends TimeRange {
  groups: (TrackGroup & { deviceId?: string })[] | null
  mergeNumbers: boolean
  evidence?: boolean
  operator?: string
  decode?: TimeRange & { id: number }
  selection?: TimeRange
}
export interface Peak extends TimeRange { trackId: number; events?: RawSpan[] }
export interface Ranking {
  name: string
  count: number
  total: bigint
  peak: Peak
  shortest?: Peak
  p95: bigint
}
export interface Lane {
  id: string
  busy: bigint
  gap: bigint
  activity: Float64Array
  bubbles: Float64Array
  profile?: { count: number; total: bigint; min: bigint; max: bigint; clipped: number; incomplete: number; peak?: RawSpan }
}
export interface Analysis {
  operators: Ranking[]
  gaps: Ranking[]
  lanes: Lane[]
  peakConcurrency?: Map<string, number>
}

export const heatColumns = 128
type Accumulator = Ranking & { durations: bigint[] }
type Cursor = Lane & { end?: bigint; previous: string; previousEvent?: RawSpan; changes?: Map<bigint, number> }

function record(table: Map<string, Accumulator>, name: string, start: bigint, end: bigint, trackId: number, event?: RawSpan, previous?: RawSpan) {
  const length = end - start
  let row = table.get(name)
  if (!row) {
    row = { name, count: 0, total: 0n, peak: { start, end, trackId }, p95: 0n, durations: [] }
    table.set(name, row)
  }
  row.count++
  row.total += length
  row.durations.push(length)
  if (row.count === 1 || length > row.peak.end - row.peak.start) {
    row.peak = { start, end, trackId }
    if (event) row.peak.events = previous ? [previous, event] : [event]
  }
  return row
}

function rank(table: Map<string, Accumulator>): Ranking[] {
  return Array.from(table.values(), ({ durations, ...row }) => {
    durations.sort((a, b) => Number(a - b))
    row.p95 = durations[Math.ceil(row.count * 0.95) - 1]!
    return row
  }).sort((a, b) => Number(b.total - a.total))
}

// 按时间顺序消费 Perfetto 的批次。每个 CU 只保留活动并集的最右端，跨轨道合并。
export class TraceAnalysis {
  private readonly operators = new Map<string, Accumulator>()
  private readonly gaps = new Map<string, Accumulator>()
  private readonly gapsByCu = new Map<string, Map<string, Accumulator>>()
  private readonly tracks = new Map<number, Cursor>()
  private readonly lanes: Cursor[] = []
  private readonly changes = new Map<string, Map<bigint, number>>()
  private readonly scale: number

  constructor(private readonly query: AnalysisQuery) {
    this.scale = heatColumns / Number(query.end - query.start)
    for (const group of query.groups ?? []) {
      const lane: Cursor = { id: group.id, busy: 0n, gap: 0n, activity: new Float64Array(heatColumns), bubbles: new Float64Array(heatColumns), previous: '' }
      if (query.operator !== undefined && group.deviceId) {
        lane.changes = this.changes.get(group.deviceId) ?? new Map()
        this.changes.set(group.deviceId, lane.changes)
      }
      this.lanes.push(lane)
      for (const id of group.trackIds) this.tracks.set(id, lane)
    }
  }

  private paint(bins: Float64Array, start: bigint, end: bigint) {
    const a = Number(start - this.query.start) * this.scale
    const b = Math.min(heatColumns, Number(end - this.query.start) * this.scale)
    for (let i = Math.floor(a); i < b; i++) bins[i] = bins[i]! + Math.min(i + 1, b) - Math.max(i, a)
  }

  add(trackId: number, rawName: string, start: bigint, end: bigint, event?: RawSpan) {
    const range = this.query
    if (range.decode && (start < range.decode.start || end > range.decode.end || event?.id === range.decode.id)) return
    if (range.selection && (end <= range.selection.start || start >= range.selection.end)) return
    const lane = this.tracks.get(trackId)
    if (end <= start || (range.groups && (!lane || isWaitEvent(rawName) || isGapEvent(rawName)))) return
    const name = range.mergeNumbers ? rawName.replace(/\d+/g, '#') : rawName
    const a = start < range.start ? range.start : start
    const b = end > range.end ? range.end : end
    if (b > a && range.operator === undefined) record(this.operators, name, a, b, trackId, event)
    if (!lane) return
    if (range.operator !== undefined) {
      if (b <= a) return
      const length = b - a
      const stats = lane.profile ??= { count: 0, total: 0n, min: length, max: length, clipped: 0, incomplete: 0 }
      stats.count++
      stats.total += length
      if (length < stats.min) stats.min = length
      if (stats.count === 1 || length > stats.max) {
        stats.max = length
        stats.peak = event
      }
      if (a !== start || b !== end) stats.clipped++
      if (event?.incomplete) stats.incomplete++
    }
    const previous = lane.end
    if (previous !== undefined) {
      if (end <= previous) return
      // 先确定空泡两端都有真实任务，再裁剪到选区，保留落在两个任务之间的整个选区。
      const left = previous < range.start ? range.start : previous
      const right = start > range.end ? range.end : start
      if (left < right && range.operator === undefined) {
        let gaps = this.gaps
        if (range.decode) {
          gaps = this.gapsByCu.get(lane.id) ?? new Map()
          this.gapsByCu.set(lane.id, gaps)
        }
        const row = record(gaps, lane.previous + ' → ' + name, left, right, trackId, event, lane.previousEvent)
        if (range.decode && (!row.shortest || right - left < row.shortest.end - row.shortest.start)) {
          row.shortest = { start: left, end: right, trackId }
          if (event && lane.previousEvent) row.shortest.events = [lane.previousEvent, event]
        }
        lane.gap += right - left
        this.paint(lane.bubbles, left, right)
      }
    }
    const from = previous !== undefined && previous > a ? previous : a
    if (from < b) {
      lane.busy += b - from
      if (lane.changes) {
        // 同一 CU 的重叠事件只计一次，起止时刻相同的变化先合并。
        lane.changes.set(from, (lane.changes.get(from) ?? 0) + 1)
        lane.changes.set(b, (lane.changes.get(b) ?? 0) - 1)
      } else this.paint(lane.activity, from, b)
    }
    lane.end = end
    lane.previous = name
    if (event && range.operator === undefined) lane.previousEvent = event
  }

  finish(): Analysis {
    const gaps = this.query.decode ? [...this.gapsByCu.values()].flatMap(rank) : rank(this.gaps)
    const result: Analysis = { operators: rank(this.operators), gaps, lanes: this.lanes }
    if (this.changes.size) {
      result.peakConcurrency = new Map()
      for (const [device, changes] of this.changes) {
        let active = 0
        let peak = 0
        for (const time of [...changes.keys()].sort((a, b) => Number(a - b))) {
          active += changes.get(time)!
          peak = Math.max(peak, active)
        }
        result.peakConcurrency.set(device, peak)
      }
      for (const lane of this.lanes) delete lane.changes
    }
    return result
  }
}
