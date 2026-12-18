import type { ReplayDataSource, ReplayDensity, ReplayEvent, TimelineRow } from '../core/types'
import { duration } from '../core/time'

const hoverLimit = 256

export async function readHoverEvents(source: ReplayDataSource, row: TimelineRow, bin: ReplayDensity, time: bigint) {
  const { trackIds } = row
  // 小区间一次取齐，移动时在本地命中。大区间和跨轨道溢出时只查询指针所在时刻。
  if (bin.count <= hoverLimit) {
    const page = await source.events({ start: bin.start, end: bin.end, trackIds, limit: hoverLimit })
    if (!page.truncated) return { bin, start: bin.start, end: bin.end, ...page }
  }
  const end = time + 1n
  const page = await source.events({ start: time, end, trackIds, limit: hoverLimit })
  return { bin, start: time, end, ...page }
}

export function hoverEventAt(events: ReplayEvent[], time: bigint, depth?: number): ReplayEvent | undefined {
  // 与画布叠放顺序一致：较短的任务在上层，同长时后画的记录优先。
  let hit: ReplayEvent | undefined
  for (const event of events) {
    if (time < event.start || time >= event.end || (depth !== undefined && event.depth !== depth)) continue
    if (!hit || duration(event) < duration(hit) ||
      (duration(event) === duration(hit) && (event.start > hit.start || (event.start === hit.start && event.id > hit.id)))) hit = event
  }
  return hit
}
