import type { ReplayDensity, ReplayEvent } from '../core/types'
import type { TimelineGeometry, TimelineSpan } from './timeline-geometry'

type EventSpan = TimelineSpan<ReplayEvent>
type DensitySpan = TimelineSpan<ReplayDensity> & { preview?: boolean }
interface DensityRange { start: number; end: number }
interface DensityLevel { bins: DensitySpan[]; range?: DensityRange }

const maxSpansPerRow = 800

function compare(left: DensitySpan, right: DensitySpan): number {
  const duration = (right.end - right.start) - (left.end - left.start)
  if (duration) return duration
  if (left.item.sourceId !== right.item.sourceId) return left.item.sourceId < right.item.sourceId ? -1 : 1
  return left.item.trackId - right.item.trackId || (left.item.depth ?? 0) - (right.item.depth ?? 0) || left.start - right.start || left.end - right.end || (left.label < right.label ? -1 : left.label > right.label ? 1 : 0)
}

function representativeDuration(span: DensitySpan): bigint {
  return span.item.representativeDuration ?? span.item.end - span.item.start
}

function phaseOf(origin: bigint, width: number): number {
  const step = BigInt(width)
  return Number((origin % step + step) % step)
}

function buffered(viewport: DensityRange, width: number): DensityRange {
  const padding = Math.max(width, (viewport.end - viewport.start) / 2)
  return { start: viewport.start - padding, end: viewport.end + padding }
}

export class TimelineDensityCache {
  private readonly levels = new WeakMap<TimelineGeometry, Map<number, DensityLevel>>()
  private readonly mipmaps = new WeakMap<TimelineGeometry, { ordered: DensitySpan[]; visible?: DensityLevel } | null>()
  private readonly samples = new WeakMap<TimelineGeometry, { width: number; range: DensityRange; selected: ReplayEvent | null; events: EventSpan[] }>()

  readEvents(geometry: TimelineGeometry, resolution: number, viewport: DensityRange, selected: ReplayEvent | null): EventSpan[] {
    if (!geometry.events.length) return geometry.events
    // 仅抽稀不足一像素的事件，保留真实区间用于点击。几何数据已按时长降序排列。
    const width = 2 ** Math.floor(Math.log2(Math.max(1, resolution)))
    const cached = this.samples.get(geometry)
    if (cached && cached.width === width && cached.selected === selected && cached.range.start <= viewport.start && cached.range.end >= viewport.end) return cached.events
    const range = buffered(viewport, width)
    const phase = phaseOf(geometry.origin, width)
    const occupied = new Set<number>()
    const events: EventSpan[] = []
    for (const span of geometry.events) {
      if (span.start >= range.end || span.end <= range.start) continue
      if (span.end - span.start < width) {
        const bucket = Math.floor((span.start + phase) / width)
        if (occupied.has(bucket) && !(span.item.id === selected?.id && span.item.sourceId === selected.sourceId)) continue
        occupied.add(bucket)
      }
      events.push(span)
    }
    this.samples.set(geometry, { width, range, selected, events })
    return events
  }

  read(geometry: TimelineGeometry, resolution: number, viewport?: DensityRange, maxSpans = maxSpansPerRow): DensitySpan[] {
    if (!geometry.bins.length) return geometry.bins
    let mipmap = this.mipmaps.get(geometry)
    if (mipmap === undefined) {
      mipmap = geometry.bins.every(span => span.item.event) ? { ordered: [...geometry.bins].sort(compare) } : null
      this.mipmaps.set(geometry, mipmap)
    }
    // 引擎已完成像素采样。缩放期间沿用原有绘制顺序，只在超出缓冲范围时重做裁剪。
    if (mipmap) {
      if (!viewport) return mipmap.ordered
      const visible = mipmap.visible
      if (visible?.range && visible.range.start <= viewport.start && visible.range.end >= viewport.end) return visible.bins
      const range = buffered(viewport, 0)
      const bins = mipmap.ordered.filter(span => span.start < range.end && span.end > range.start)
      mipmap.visible = { range, bins }
      return bins
    }
    // 一次确定最终桶宽，平移或重建几何时仍使用相同的绝对时间边界。
    let extent = viewport ? (viewport.end - viewport.start) * 2 : 0
    if (!viewport && geometry.bins.length > maxSpans) {
      let start = Infinity
      let end = -Infinity
      for (const span of geometry.bins) { start = Math.min(start, span.start); end = Math.max(end, span.end) }
      extent = end - start
    }
    const width = 2 ** Math.ceil(Math.log2(Math.max(1, resolution * 3, extent / Math.max(1, maxSpans))))
    let levels = this.levels.get(geometry)
    if (!levels) { levels = new Map(); this.levels.set(geometry, levels) }
    const cached = levels.get(width)
    if (cached && (!cached.range || viewport && cached.range.start <= viewport.start && cached.range.end >= viewport.end)) return cached.bins
    const range = viewport && buffered(viewport, width)
    const phase = phaseOf(geometry.origin, width)
    // 同一个桶可能横跨密度和明细缓存，合并两侧的完整记录也会填平中间的空白。
    const edges = new Set<number>()
    for (const boundary of geometry.boundaries ?? []) {
      const position = (boundary + phase) / width
      if (!Number.isInteger(position)) edges.add(Math.floor(position))
    }
    const merged = new Map<number, { span: DensitySpan; representative: DensitySpan }>()
    const bins: DensitySpan[] = []
    for (const span of geometry.bins) {
      if (range && (span.start >= range.end + width || span.end <= range.start - width)) continue
      // Mipmap 已按像素采样，并保留了实际任务区间。直接绘制可保留不同深度和相邻轨道的代表任务。
      if (span.item.event) { bins.push(span); continue }
      // 同一桶内各任务起点相差至多一个桶宽，跨度超出这个上界时只显示聚合预览。
      const bin = span.item
      if (bin.count > 1 && Number(bin.end - bin.start - (bin.representativeDuration ?? 0n)) > width) {
        bins.push({ ...span, preview: true })
        continue
      }
      const bucket = Math.floor((span.start + phase) / width)
      if (span.end - span.start >= width || edges.has(bucket) || geometry.boundaries && (span.start !== Number(span.item.start - geometry.origin) || span.end !== Number(span.item.end - geometry.origin))) {
        bins.push(span)
        continue
      }
      const entry = merged.get(bucket)
      if (!entry) { merged.set(bucket, { span, representative: span }); continue }
      const duration = representativeDuration(span)
      const previous = representativeDuration(entry.representative)
      const existing = entry.span
      if (existing === entry.representative) entry.span = { ...existing, item: { ...existing.item, event: undefined } }
      const target = entry.span
      const count = existing.item.count + span.item.count
      const start = existing.item.start < span.item.start ? existing.item.start : span.item.start
      const end = existing.item.end > span.item.end ? existing.item.end : span.item.end
      if (duration > previous || duration === previous && compare(span, entry.representative) < 0) {
        entry.representative = span
        target.item = { ...span.item, event: undefined }
        target.paint = span.paint
        target.label = span.label
      }
      target.start = Math.min(existing.start, span.start)
      target.end = Math.max(existing.end, span.end)
      target.item.count = count
      target.item.start = start
      target.item.end = end
      target.item.representativeDuration = representativeDuration(entry.representative)
    }
    for (const entry of merged.values()) bins.push(entry.span)
    bins.sort(compare)
    levels.set(width, { bins, range })
    if (levels.size > 3) levels.delete(levels.keys().next().value!)
    return bins
  }
}
