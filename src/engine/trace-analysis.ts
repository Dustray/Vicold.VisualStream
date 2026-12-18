import type { TimeRange, TrackGroup } from '../core/types'
import { isGapEvent, isWaitEvent } from '../core/time'

export interface AnalysisQuery extends TimeRange {
  groups: TrackGroup[] | null
  mergeNumbers: boolean
}
export interface Peak extends TimeRange { trackId: number }
export interface Ranking {
  name: string
  count: number
  total: bigint
  peak: Peak
  p95: bigint
}
export interface Lane {
  id: string
  busy: bigint
  gap: bigint
  activity: Float64Array
  bubbles: Float64Array
}
export interface Analysis {
  operators: Ranking[]
  gaps: Ranking[]
  lanes: Lane[]
}

export const heatColumns = 128
type Accumulator = Ranking & { durations: bigint[] }
type Cursor = Lane & { end?: bigint; previous: string }

function record(table: Map<string, Accumulator>, name: string, start: bigint, end: bigint, trackId: number) {
  const length = end - start
  let row = table.get(name)
  if (!row) {
    row = { name, count: 0, total: 0n, peak: { start, end, trackId }, p95: 0n, durations: [] }
    table.set(name, row)
  }
  row.count++
  row.total += length
  row.durations.push(length)
  if (length > row.peak.end - row.peak.start) row.peak = { start, end, trackId }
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
  private readonly tracks = new Map<number, Cursor>()
  private readonly lanes: Cursor[] = []
  private readonly scale: number

  constructor(private readonly query: AnalysisQuery) {
    this.scale = heatColumns / Number(query.end - query.start)
    for (const group of query.groups ?? []) {
      const lane: Cursor = { id: group.id, busy: 0n, gap: 0n, activity: new Float64Array(heatColumns), bubbles: new Float64Array(heatColumns), previous: '' }
      this.lanes.push(lane)
      for (const id of group.trackIds) this.tracks.set(id, lane)
    }
  }

  private paint(bins: Float64Array, start: bigint, end: bigint) {
    const a = Number(start - this.query.start) * this.scale
    const b = Math.min(heatColumns, Number(end - this.query.start) * this.scale)
    for (let i = Math.floor(a); i < b; i++) bins[i] = bins[i]! + Math.min(i + 1, b) - Math.max(i, a)
  }

  add(trackId: number, rawName: string, start: bigint, end: bigint) {
    const range = this.query
    const lane = this.tracks.get(trackId)
    if (end <= start || (range.groups && (!lane || isWaitEvent(rawName) || isGapEvent(rawName)))) return
    const name = range.mergeNumbers ? rawName.replace(/\d+/g, '#') : rawName
    const a = start < range.start ? range.start : start
    const b = end > range.end ? range.end : end
    if (b > a) record(this.operators, name, a, b, trackId)
    if (!lane) return
    const previous = lane.end
    if (previous !== undefined) {
      if (end <= previous) return
      // 先确定空泡两端都有真实任务，再裁剪到选区，保留落在两个任务之间的整个选区。
      const left = previous < range.start ? range.start : previous
      const right = start > range.end ? range.end : start
      if (left < right) {
        record(this.gaps, lane.previous + ' → ' + name, left, right, trackId)
        lane.gap += right - left
        this.paint(lane.bubbles, left, right)
      }
    }
    const from = previous !== undefined && previous > a ? previous : a
    if (from < b) {
      lane.busy += b - from
      this.paint(lane.activity, from, b)
    }
    lane.end = end
    lane.previous = name
  }

  finish(): Analysis {
    return { operators: rank(this.operators), gaps: rank(this.gaps), lanes: this.lanes }
  }
}
