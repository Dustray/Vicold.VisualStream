<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ChevronsDownUp, ChevronsUpDown, Crosshair, Expand, Focus, LoaderCircle, Minus, Plus } from 'lucide-vue-next'
import { duration, formatTime } from '../core/time'
import { operatorColor as eventColor, operatorOpacity, resolvedTheme, themeColor } from '../core/theme'
import type { ReplayDensity, ReplayEvent, TimelineRow, TimeRange } from '../core/types'
import { useReplayStore } from '../stores/replay'
import type { TimelineRequest, TimelineTrackData } from '../engine/timeline-cache'
import { LatestQuery } from '../engine/latest-query'
import { hoverEventAt, readHoverEvents } from '../engine/timeline-hover'
import { ScrollMotion } from '../engine/scroll-motion'
import { fitTimelineLabel } from '../engine/timeline-label'
import { TimelineGeometryCache } from '../engine/timeline-geometry'
import { TimelineDensityCache } from '../engine/timeline-density'
import { TimelineLayout } from '../engine/timeline-layout'

const store = useReplayStore()
const viewportElement = ref<HTMLDivElement | null>(null)
const background = ref<HTMLCanvasElement | null>(null)
const overlay = ref<HTMLCanvasElement | null>(null)
const overviewCanvas = ref<HTMLCanvasElement | null>(null)
const scroller = ref<HTMLDivElement | null>(null)
const querying = ref(false)
const dense = ref(true)
const panning = ref(false)
const scrollTop = ref(store.ui.timelineScrollTop)
const tooltip = ref<{ position: { left: string; top?: string; bottom?: string }; label: string; description: string; note?: string } | null>(null)
const overviewHover = ref<{ left: number; index: number } | null>(null)
const overviewBusy = computed(() => store.overviewActivity.reduce((total, bin) => total + bin.busyDuration, 0n))
const overviewCapacity = computed(() => duration(store.bounds) * BigInt(store.cus.length))
const overviewSummary = computed(() => {
  if (store.overviewActivityLoading) return '正在统计…'
  if (store.overviewActivityError) return '统计失败，切换后重试'
  if (!store.overviewActivity.length || !overviewCapacity.value) return '暂无数据 · 0–100%'
  return `全程 ${(Number(overviewBusy.value) / Number(overviewCapacity.value) * 100).toFixed(2)}% · 0–100%`
})
const overviewTooltip = computed(() => {
  const bin = overviewHover.value && store.overviewActivity[overviewHover.value.index]
  if (store.overviewMetric !== 'utilization' || !bin || !store.cus.length) return null
  return { left: overviewHover.value!.left, label: `任务利用率 ${(Number(bin.busyDuration) / Number((bin.end - bin.start) * BigInt(store.cus.length)) * 100).toFixed(2)}%`, description: `${formatTime(bin.start)} – ${formatTime(bin.end)} · ${store.cus.length} 个已记录 CU` }
})
const gutter = 170
const ruler = 31
const layout = computed(() => new TimelineLayout(store.rows, !store.supportsCu))
let width = 900
let height = 280
let observer: ResizeObserver | null = null
let drawFrame = 0
let backgroundDirty = true
let overviewBase: HTMLCanvasElement | null = null
let overviewKey: unknown[] = []
let prefetchTimer: ReturnType<typeof setTimeout> | null = null
let queryRunning = false
let queryRequested = false
let disposed = false
let queryVersion = 0
const verticalMotion = new ScrollMotion(
  () => scroller.value?.scrollTop ?? 0,
  () => scroller.value ? scroller.value.scrollHeight - scroller.value.clientHeight : 0,
  position => { if (scroller.value) { scroller.value.scrollTop = position; scroll() } },
)
const labelWidths = new Map<string, number>()
function stopMotion(): void { store.stopPan(); verticalMotion.cancel() }
function drawLabel(canvas: CanvasRenderingContext2D, name: string, left: number, right: number, centerY: number, ink: string): void {
  if (right - left < 17) return
  const label = fitTimelineLabel(name, right - left - 8, text => {
    let width = labelWidths.get(text)
    if (width === undefined) {
      width = canvas.measureText(text).width
      if (labelWidths.size >= 4096) labelWidths.clear()
      labelWidths.set(text, width)
    }
    return width
  })
  if (!label) return
  const alignment = canvas.textAlign
  canvas.fillStyle = ink; canvas.textAlign = 'center'; canvas.fillText(label, (left + right) / 2, centerY); canvas.textAlign = alignment
}
const cache = store.timelineCache
const densityCache = new TimelineDensityCache()
const geometryCache = new TimelineGeometryCache(name => `${eventColor(name)}${operatorOpacity()}`, name => store.supportsCu ? name.replace('TASK_', '') : name)
const overviewTracks = computed(() => {
  const tracks = new Map<string, TimelineTrackData>()
  for (const bin of store.overview) {
    const key = `${bin.sourceId}:${bin.trackId}`
    const track = tracks.get(key)
    if (track) track.bins.push(bin)
    else tracks.set(key, { events: [], bins: [bin], dense: true })
  }
  return tracks
})
const hits: { event?: ReplayEvent; bin?: ReplayDensity; row?: TimelineRow; left: number; right: number; top: number; bottom: number }[] = []
let gesture: { kind: 'pan' | 'scrub' | 'select'; x: number; y: number; origin: bigint; viewport: TimeRange; event: ReplayEvent | null; resume: boolean; moved: boolean } | null = null
let overviewGesture: { kind: 'left' | 'right' | 'move'; x: number; range: TimeRange } | null = null

function context(canvas: HTMLCanvasElement, canvasWidth: number, canvasHeight: number): CanvasRenderingContext2D {
  const ratio = Math.min(devicePixelRatio || 1, 2)
  const targetWidth = Math.max(1, Math.round(canvasWidth * ratio))
  const targetHeight = Math.max(1, Math.round(canvasHeight * ratio))
  if (canvas.width !== targetWidth || canvas.height !== targetHeight) { canvas.width = targetWidth; canvas.height = targetHeight }
  const result = canvas.getContext('2d')!
  result.setTransform(ratio, 0, 0, ratio, 0, 0)
  result.clearRect(0, 0, canvasWidth, canvasHeight)
  return result
}
function plotWidth(): number { return Math.max(1, width - gutter - 13) }
function toX(time: bigint): number { return gutter + Number(time - store.viewport.start) / Number(duration(store.viewport)) * plotWidth() }
function toTime(horizontal: number): bigint { return store.viewport.start + BigInt(Math.round((horizontal - gutter) / plotWidth() * Number(duration(store.viewport)))) }
function position(event: PointerEvent | WheelEvent): { x: number; y: number } { const bounds = overlay.value!.getBoundingClientRect(); return { x: event.clientX - bounds.left, y: event.clientY - bounds.top } }
function rememberPointer(horizontal: number): void { store.setZoomPointer(horizontal < gutter || horizontal > width - 13 ? null : (horizontal - gutter) / plotWidth()) }
function pointerLeave(): void { clearHover(); store.setZoomPointer(null) }
function firstVisibleRow(padding = 0): number { return Math.max(0, layout.value.indexAt(scrollTop.value) - 1 - padding) }
function visibleRows(padding = 0): TimelineRow[] { return store.rows.slice(firstVisibleRow(padding), Math.min(store.rows.length, layout.value.indexAt(scrollTop.value + height - ruler) + 3 + padding)) }
function scheduleBackground(): void { backgroundDirty = true; scheduleOverlay() }
function scheduleOverlay(): void { if (!drawFrame) drawFrame = requestAnimationFrame(draw) }
function invalidate(): void {
  if (prefetchTimer) { clearTimeout(prefetchTimer); prefetchTimer = null }
  clearHover()
  queryRequested = true
  scheduleBackground()
}

function requests(timePadding = 0n, rowPadding = 0, viewport = store.viewport): TimelineRequest[] {
  const visible = visibleRows(rowPadding).filter(row => row.trackIds.length)
  const range = { start: viewport.start - timePadding > store.bounds.start ? viewport.start - timePadding : store.bounds.start, end: viewport.end + timePadding < store.bounds.end ? viewport.end + timePadding : store.bounds.end }
  const resolution = Number(duration(viewport)) / plotWidth()
  return store.displayedSources.map(source => ({ source, range, resolution, density: resolution > 18000, trackIds: [...new Set(visible.filter(row => row.sourceId === source.source.metadata.id).flatMap(row => row.trackIds))] })).filter(request => request.trackIds.length)
}

function visibleData(): Map<string, TimelineTrackData> {
  const next = new Map<string, TimelineTrackData>()
  const overview = overviewTracks.value
  let anyDensity = false
  let missing = false
  for (const request of requests()) {
    missing ||= !cache.covers(request)
    for (const trackId of request.trackIds) {
      const key = `${request.source.source.metadata.id}:${trackId}`
      const track = cache.read(request, trackId, overview.get(key))
      if (!track) { anyDensity = true; continue }
      next.set(key, track)
      anyDensity ||= track.segments
        ? track.segments.some(segment => segment.data.dense && segment.range.start < request.range.end && segment.range.end > request.range.start)
        : track.dense
    }
  }
  dense.value = anyDensity
  querying.value = missing && !store.loading
  return next
}

function prefetch(): void {
  if (prefetchTimer) clearTimeout(prefetchTimer)
  prefetchTimer = setTimeout(() => {
    prefetchTimer = null
    if (!disposed && !store.zooming && !store.panningViewport && !panning.value && !verticalMotion.active && !overviewGesture) void query(true)
  }, 150)
}

async function query(buffered = false): Promise<void> {
  if (queryRunning || disposed) return
  queryRequested = false
  if (store.loading) return
  const destination = store.zoomDestination()
  const viewport = !buffered && destination && duration(destination) < duration(store.viewport) ? destination : store.viewport
  const timePadding = duration(viewport) / (buffered ? 2n : 8n)
  const pending = requests(timePadding, buffered ? Math.ceil(visibleRows().length / 2) : 0, viewport).filter(request => !cache.covers(request))
  if (!pending.length) {
    if (!buffered) prefetch()
    return
  }
  // 密度缺页时一起取相邻行，避免快速滚动抢在空闲预取之前。明细查询仍优先当前行，防止超限。
  const batch = !buffered && pending[0]!.density ? requests(timePadding, Math.ceil(visibleRows().length / 2), viewport) : pending
  const version = queryVersion
  let succeeded = false
  queryRunning = true
  try {
    await Promise.all(batch.map(async request => {
      await cache.load(request)
      if (version === queryVersion && !disposed && (!buffered || querying.value)) scheduleBackground()
    }))
    succeeded = true
  } catch (error) { if (version === queryVersion && !disposed) { querying.value = false; store.notify(error instanceof Error ? error.message : String(error), 'error') } }
  finally {
    queryRunning = false
    if (!disposed) {
      if (queryRequested) void query()
      else if (!buffered && succeeded) prefetch()
    }
  }
}

function draw(): void {
  drawFrame = 0
  if (!background.value || !viewportElement.value) return
  if (!backgroundDirty) { drawOverlay(); return }
  backgroundDirty = false
  const viewport = store.viewport
  const data = visibleData()
  if (queryRequested) void query()
  const canvas = context(background.value, width, height)
  canvas.fillStyle = themeColor('canvas-background', '#0e131c')
  canvas.fillRect(0, 0, width, height)
  canvas.fillStyle = themeColor('canvas-panel', '#121925')
  canvas.fillRect(0, 0, gutter, height)
  canvas.fillRect(0, 0, width, ruler)
  canvas.font = '11px "Segoe UI", sans-serif'
  canvas.textBaseline = 'middle'
  const ideal = Number(duration(store.viewport)) / Math.max(2, plotWidth() / 130)
  const power = 10 ** Math.floor(Math.log10(Math.max(1, ideal)))
  const unit = ideal <= 2 * power ? 1 : ideal <= 5 * power ? 2.5 : 5
  const step = BigInt(Math.max(1, Math.ceil(Math.ceil(ideal / power / unit) * unit * power)))
  let tick = store.viewport.start / step * step
  if (tick < store.viewport.start) tick += step
  canvas.save()
  canvas.beginPath(); canvas.rect(gutter, 0, plotWidth(), height); canvas.clip()
  for (; tick <= store.viewport.end; tick += step) {
    const horizontal = Math.round(toX(tick)) + 0.5
    canvas.strokeStyle = themeColor('canvas-grid', '#222b3b')
    canvas.setLineDash([2, 4]); canvas.beginPath(); canvas.moveTo(horizontal, ruler); canvas.lineTo(horizontal, height); canvas.stroke(); canvas.setLineDash([])
    canvas.fillStyle = themeColor('canvas-muted', '#8290a6'); canvas.fillText(formatTime(tick, 1), horizontal + 6, 15)
    canvas.strokeStyle = themeColor('border-strong', '#354055'); canvas.beginPath(); canvas.moveTo(horizontal, ruler - 5); canvas.lineTo(horizontal, ruler); canvas.stroke()
  }
  canvas.restore()
  if (store.supportsCu) { canvas.fillStyle = themeColor('canvas-muted', '#77869e'); canvas.fillText('资源 / 原始轨道', 15, 15) }
  hits.length = 0
  const visible = visibleRows()
  geometryCache.retain(visible.map(row => row.id))
  // 按可见行数分配密度桶预算，长区间和被裁剪的片段单独保留。
  const rowBudget = Math.max(80, Math.round(24000 / Math.max(1, visible.length)))
  const firstRow = firstVisibleRow()
  const resolution = Number(duration(viewport)) / plotWidth()
  const scale = 1 / resolution
  const selectedCu = store.selectedCuId
  const selectedEvent = store.selectedEvent
  const selectedOpacity = operatorOpacity(true)
  const ink = themeColor('operator-ink', '#111824')
  const highlight = themeColor('accent', '#eff5ff')
  for (const [offset, row] of visible.entries()) {
    const index = firstRow + offset
    const rowHeight = layout.value.height(index)
    const compact = rowHeight < 29
    const inset = compact ? 0 : 5
    const top = ruler + layout.value.top(index) - scrollTop.value
    const centerY = top + rowHeight / 2
    if (top < ruler - rowHeight || top > height) continue
    canvas.save(); canvas.beginPath(); canvas.rect(0, ruler, width, height - ruler); canvas.clip()
    const selected = row.cuId ? row.cuId === selectedCu : !!selectedEvent && selectedEvent.sourceId === row.sourceId && row.trackIds.includes(selectedEvent.trackId) && (row.eventDepth === undefined || row.eventDepth === selectedEvent.depth)
    const isHeader = row.kind === 'device' || row.kind === 'source'
    if (isHeader) { canvas.fillStyle = themeColor('surface-raised', '#19212e'); canvas.fillRect(0, top, width, rowHeight) }
    else if (selected) { canvas.fillStyle = themeColor('selection-fill', '#8cafff0d'); canvas.fillRect(0, top, width, rowHeight) }
    canvas.strokeStyle = themeColor('canvas-grid', '#202735'); canvas.beginPath(); canvas.moveTo(0, top + rowHeight - 0.5); canvas.lineTo(width, top + rowHeight - 0.5); canvas.stroke()
    canvas.fillStyle = selected ? themeColor('accent', '#c0d2ff') : isHeader ? themeColor('canvas-label', '#b5c1d3') : themeColor('canvas-label', '#9caac0')
    canvas.font = `${isHeader ? '600 ' : ''}11px "Segoe UI", sans-serif`
    canvas.save(); canvas.beginPath(); canvas.rect(0, top, gutter - 4, rowHeight); canvas.clip()
    if (row.kind === 'group') { canvas.fillStyle = themeColor('canvas-muted', '#64738b'); canvas.fillText(store.expandedGroups.has(row.id) ? '▾' : '▸', 12, centerY); canvas.fillStyle = selected ? themeColor('accent', '#c0d2ff') : themeColor('canvas-label', '#a1afc3') }
    const labelLeft = row.treeDepth !== undefined ? 26 + Math.min(row.treeDepth, 6) * 12 : row.kind === 'track' ? 29 : isHeader ? 13 : 26
    if (row.hasChildren) { canvas.fillStyle = themeColor('canvas-muted', '#64738b'); canvas.fillText(row.collapsed ? '▸' : '▾', labelLeft - 14, centerY); canvas.fillStyle = themeColor('canvas-label', '#a1afc3') }
    const label = row.treeDepth !== undefined || row.kind === 'source' ? fitTimelineLabel(row.label, Math.max(10, gutter - 57 - labelLeft), text => canvas.measureText(text).width) : row.label
    canvas.fillText(label, labelLeft, centerY)
    canvas.fillStyle = themeColor('canvas-muted', '#596b86'); canvas.font = '11px "Segoe UI", sans-serif'; canvas.textAlign = 'right'; canvas.fillText(row.subtitle, gutter - 13, centerY); canvas.textAlign = 'left'
    canvas.restore()
    if (row.trackIds.length) {
      canvas.save(); canvas.beginPath(); canvas.rect(gutter, top + (compact ? 0 : 2), plotWidth(), rowHeight - (compact ? 0 : 4)); canvas.clip()
      const tracks = row.trackIds.map(trackId => data.get(`${row.sourceId}:${trackId}`)).filter((track): track is TimelineTrackData => track !== undefined)
      const geometry = geometryCache.read(row.id, tracks, viewport.start, row.eventDepth)
      const start = Number(viewport.start - geometry.origin)
      const end = Number(viewport.end - geometry.origin)
      const range = { start, end }
      const events = densityCache.readEvents(geometry, resolution, range, selectedEvent)
      const bins = densityCache.read(geometry, resolution, range, rowBudget)
      let eventIndex = 0
      let binIndex = 0
      while (eventIndex < events.length || binIndex < bins.length) {
        const eventSpan = events[eventIndex]
        const binSpan = bins[binIndex]
        const span = eventSpan && (!binSpan || eventSpan.end - eventSpan.start >= binSpan.end - binSpan.start) ? events[eventIndex++]! : bins[binIndex++]!
        if (span.start >= end || span.end <= start) continue
        const left = Math.max(gutter, gutter + (span.start - start) * scale)
        const right = Math.min(width - 13, gutter + (span.end - start) * scale)
        if (right <= left) continue
        if ('count' in span.item) {
          canvas.fillStyle = selected ? `${span.paint.slice(0, 7)}${selectedOpacity}` : span.paint
          const barWidth = Math.min(right - left, Math.max(2, right - left - 0.5))
          canvas.fillRect(left, top + inset, barWidth, rowHeight - inset * 2)
          if (span.label) drawLabel(canvas, span.label, left, right - 0.5, centerY, ink)
          hits.push({ bin: span.item, row, left, right: left + barWidth, top: top + inset, bottom: top + rowHeight - inset })
        } else {
          const event = span.item
          const chosen = event.id === selectedEvent?.id && event.sourceId === selectedEvent.sourceId
          canvas.fillStyle = chosen ? `${span.paint.slice(0, 7)}${selectedOpacity}` : span.paint
          const barWidth = Math.max(1, right - left - 1)
          if (!chosen && (compact || barWidth === 1)) canvas.fillRect(left, top + inset, barWidth, rowHeight - inset * 2)
          else { canvas.beginPath(); canvas.roundRect(left, top + inset, barWidth, rowHeight - inset * 2, compact ? 0 : 2); canvas.fill() }
          if (chosen) { canvas.strokeStyle = highlight; canvas.stroke() }
          drawLabel(canvas, span.label, left, right - 1, centerY, ink)
          hits.push({ event, left, right: left + barWidth, top: top + inset, bottom: top + rowHeight - inset })
        }
      }
      canvas.restore()
    }
    canvas.restore()
  }
  canvas.strokeStyle = themeColor('border-strong', '#303b50'); canvas.beginPath(); canvas.moveTo(gutter - 0.5, 0); canvas.lineTo(gutter - 0.5, height); canvas.stroke()
  canvas.strokeStyle = themeColor('border', '#2a3446'); canvas.beginPath(); canvas.moveTo(0, ruler - 0.5); canvas.lineTo(width, ruler - 0.5); canvas.stroke()
  drawOverlay()
}

function drawOverlay(): void {
  if (!overlay.value) return
  const canvas = context(overlay.value, width, height)
  canvas.save(); canvas.beginPath(); canvas.rect(gutter, 0, plotWidth(), height); canvas.clip()
  if (store.selection) {
    const left = toX(store.selection.start)
    const right = toX(store.selection.end)
    canvas.fillStyle = themeColor('selection-fill', '#93b5ff18'); canvas.fillRect(left, ruler, right - left, height - ruler)
    canvas.strokeStyle = themeColor('selection-stroke', '#9abafa8a'); canvas.setLineDash([4, 3]); canvas.strokeRect(left + 0.5, ruler, right - left, height - ruler); canvas.setLineDash([])
  }
  for (const bookmark of store.bookmarks) {
    const horizontal = toX(bookmark.time)
    canvas.fillStyle = themeColor('warning', '#e1b77d'); canvas.beginPath(); canvas.moveTo(horizontal, 2); canvas.lineTo(horizontal + 4, 6); canvas.lineTo(horizontal, 10); canvas.lineTo(horizontal - 4, 6); canvas.closePath(); canvas.fill()
  }
  const playhead = Math.round(toX(store.currentTime)) + 0.5
  canvas.strokeStyle = themeColor('accent', '#c0d3ff'); canvas.lineWidth = 1; canvas.beginPath(); canvas.moveTo(playhead, 8); canvas.lineTo(playhead, height); canvas.stroke()
  canvas.fillStyle = themeColor('accent', '#c0d3ff'); canvas.beginPath(); canvas.moveTo(playhead - 5, 0); canvas.lineTo(playhead + 5, 0); canvas.lineTo(playhead + 5, 5); canvas.lineTo(playhead, 10); canvas.lineTo(playhead - 5, 5); canvas.closePath(); canvas.fill()
  canvas.restore()
  drawOverview()
}

function drawOverviewBase(canvas: CanvasRenderingContext2D, canvasWidth: number): void {
  canvas.fillStyle = themeColor('canvas-background', '#101620'); canvas.fillRect(0, 0, canvasWidth, 34)
  const chartWidth = Math.max(1, canvasWidth - gutter - 13)
  const full = Number(duration(store.bounds))
  if (store.overviewMetric === 'utilization') {
    canvas.strokeStyle = themeColor('canvas-grid', '#36544a66'); canvas.beginPath(); canvas.moveTo(gutter, 7); canvas.lineTo(gutter + chartWidth, 7); canvas.moveTo(gutter, 17); canvas.lineTo(gutter + chartWidth, 17); canvas.stroke()
    for (const bin of store.overviewActivity) {
      const capacity = (bin.end - bin.start) * BigInt(store.cus.length)
      const ratio = capacity > 0n ? Math.max(0, Math.min(1, Number(bin.busyDuration) / Number(capacity))) : 0
      const left = gutter + Number(bin.start - store.bounds.start) / full * chartWidth
      const barWidth = Number(bin.end - bin.start) / full * chartWidth
      canvas.fillStyle = themeColor('success', '#439c86'); canvas.fillRect(left, 27 - ratio * 20, Math.max(1, barWidth - 1), ratio * 20)
    }
  } else {
    const values = new Array<number>(180).fill(0)
    for (const bin of store.overview) { const index = Math.max(0, Math.min(179, Math.floor(Number(bin.start - store.bounds.start) / full * 180))); values[index]! += bin.count }
    const maximum = Math.max(1, ...values)
    for (const [index, value] of values.entries()) {
      canvas.fillStyle = themeColor('accent', '#415d88')
      const barHeight = Math.log1p(value) / Math.log1p(maximum) * 20
      canvas.fillRect(gutter + index * chartWidth / values.length, 27 - barHeight, Math.max(1, chartWidth / values.length - 1), barHeight)
    }
  }
}

function drawOverview(): void {
  if (!overviewCanvas.value) return
  const canvasWidth = overviewCanvas.value.clientWidth
  if (canvasWidth <= 0) return
  const nextKey = [canvasWidth, Math.min(devicePixelRatio || 1, 2), resolvedTheme.value, store.overviewMetric, store.overview, store.overviewActivity, store.bounds.start, store.bounds.end, store.cus.length]
  if (!overviewBase || nextKey.some((value, index) => value !== overviewKey[index])) {
    overviewBase ??= document.createElement('canvas')
    drawOverviewBase(context(overviewBase, canvasWidth, 34), canvasWidth)
    overviewKey = nextKey
  }
  const canvas = context(overviewCanvas.value, canvasWidth, 34)
  canvas.drawImage(overviewBase, 0, 0, canvasWidth, 34)
  const chartWidth = Math.max(1, canvasWidth - gutter - 13)
  const full = Number(duration(store.bounds))
  const left = gutter + Number(store.viewport.start - store.bounds.start) / full * chartWidth
  const right = gutter + Number(store.viewport.end - store.bounds.start) / full * chartWidth
  canvas.fillStyle = themeColor('selection-fill', '#9bbdff0d'); canvas.fillRect(left, 3, right - left, 27)
  canvas.strokeStyle = themeColor('selection-stroke', '#9bbdff70'); canvas.strokeRect(left + 0.5, 3.5, Math.max(1, right - left - 1), 26)
  canvas.fillStyle = themeColor('accent', '#a7c0ed'); canvas.fillRect(left, 10, 2, 12); canvas.fillRect(right - 2, 10, 2, 12)
  const playhead = gutter + Number(store.currentTime - store.bounds.start) / full * chartWidth
  canvas.fillStyle = themeColor('accent', '#c0d3ff'); canvas.fillRect(playhead, 3, 1, 27)
}

function hitAt(x: number, y: number) {
  if (x < gutter || x >= width - 13 || y < ruler || y >= height) return
  return hits.findLast(hit => x >= hit.left && x < hit.right && y >= hit.top && y < hit.bottom)
}
type HoverPage = Awaited<ReturnType<typeof readHoverEvents>>
let hoverPage: HoverPage | null = null
const hoverQuery = new LatestQuery<{ page: HoverPage; time: bigint; depth?: number }>(({ page, time, depth }) => {
  hoverPage = page
  showHoverDetail(page, time, depth)
}, error => {
  if (tooltip.value) tooltip.value.note = '任务查询失败 · ' + String(error)
})

function clearHover(): void {
  if (!tooltip.value) return
  hoverQuery.cancel()
  hoverPage = null
  tooltip.value = null
}
function taskTimes(event: TimeRange): string {
  return `${formatTime(event.start)} → ${formatTime(event.end)} · ${formatTime(duration(event))}`
}
function showHoverDetail(page: HoverPage, time: bigint, depth?: number): void {
  const tip = tooltip.value
  if (!tip) return
  if (page.truncated) { tip.note = '当前位置重叠任务过多，仅显示聚合信息'; return }
  const event = hoverEventAt(page.events, time, depth)
  if (!event) { tip.note = '当前位置无活动任务'; return }
  tip.note = `${tip.label} · ${tip.description}`
  tip.label = event.name
  tip.description = taskTimes(event)
}
function showHover(x: number, y: number): void {
  const hit = hitAt(x, y)
  if (!hit) { clearHover(); return }
  hoverQuery.cancel()
  const left = Math.max(0, Math.min(x + 14, width - 310)) + 'px'
  const position = y < height / 2 ? { left, top: y + 12 + 'px' } : { left, bottom: height - y + 12 + 'px' }
  const bin = hit.bin
  const event = hit.event ?? bin?.event
  if (event) {
    tooltip.value = { position, label: hit.event?.name ?? bin?.name ?? '未知', description: taskTimes(event) }
    return
  }
  if (!bin || !hit.row) return
  const elapsed = bin.representativeFullDuration ?? bin.representativeDuration
  tooltip.value = {
    position, label: `聚合区间 · ${bin.count} 条记录`,
    description: `代表算子：${bin.name ?? '未知'}${elapsed === undefined ? '' : ' · ' + formatTime(elapsed)}`,
  }
  const time = toTime(x)
  const row = hit.row
  if (hoverPage?.bin === bin && hoverPage.start <= time && time < hoverPage.end) {
    showHoverDetail(hoverPage, time, row.eventDepth)
    return
  }
  const source = store.displayedSources.find(item => item.source.metadata.id === row.sourceId)
  if (!source || store.loading || store.zooming || store.panningViewport || verticalMotion.active) return
  hoverQuery.schedule(async () => ({
    page: await readHoverEvents(source, row, bin, time), time, depth: row.eventDepth,
  }))
}
function pointerDown(event: PointerEvent): void {
  if (!store.displayedSources.length || ![0, 1, 2].includes(event.button)) return
  stopMotion()
  store.stopZoom()
  const point = position(event)
  rememberPointer(point.x)
  const pan = event.button === 1 || event.button === 2 || store.spaceHeld
  if (point.x < gutter && !pan) {
    if (point.y < ruler || point.y - ruler + scrollTop.value >= layout.value.totalHeight) return
    const row = store.rows[layout.value.indexAt(point.y - ruler + scrollTop.value)]
    if (row?.kind === 'group') { store.toggleGroup(row.id); if (row.cuId) store.selectCu(row.cuId, true) }
    else if (row?.hasChildren) store.toggleTrack(row.id)
    return
  }
  const hit = hitAt(point.x, point.y)
  if (store.spaceHeld) store.spaceUsed = true
  gesture = { kind: pan ? 'pan' : point.y <= ruler ? 'scrub' : 'select', x: point.x, y: point.y, origin: toTime(point.x), viewport: { ...store.viewport }, event: hit?.event ?? null, resume: store.playing, moved: false }
  panning.value = pan
  if (!pan) store.clock.pause()
  if (gesture.kind === 'scrub') store.seek(gesture.origin)
  overlay.value?.setPointerCapture(event.pointerId)
  clearHover()
  event.preventDefault()
}
function pointerMove(event: PointerEvent): void {
  const point = position(event)
  rememberPointer(point.x)
  if (gesture) {
    gesture.moved ||= Math.abs(point.x - gesture.x) > 3 || Math.abs(point.y - gesture.y) > 3
    if (gesture.kind === 'pan') {
      const delta = BigInt(Math.round((point.x - gesture.x) / plotWidth() * Number(duration(gesture.viewport))))
      store.setViewport({ start: gesture.viewport.start - delta, end: gesture.viewport.end - delta })
    } else if (gesture.kind === 'scrub') store.seek(toTime(Math.max(gutter, Math.min(width - 13, point.x))))
    else if (gesture.moved) {
      const current = toTime(Math.max(gutter, Math.min(width - 13, point.x)))
      store.setSelection(current > gesture.origin ? { start: gesture.origin, end: current } : { start: current, end: gesture.origin })
    }
    return
  }
  showHover(point.x, point.y)
}
function pointerUp(event: PointerEvent): void {
  if (!gesture) return
  const previous = gesture
  gesture = null
  panning.value = false
  if (overlay.value?.hasPointerCapture(event.pointerId)) overlay.value.releasePointerCapture(event.pointerId)
  if (event.type !== 'pointercancel' && previous.kind === 'select' && !previous.moved) {
    if (previous.event) void store.selectEvent(previous.event)
    store.seek(previous.origin)
  }
  if (previous.kind === 'scrub' && previous.resume) store.clock.play()
}
function doubleClick(event: MouseEvent): void {
  const bounds = overlay.value!.getBoundingClientRect()
  const horizontal = event.clientX - bounds.left
  const vertical = event.clientY - bounds.top
  if (horizontal < gutter || horizontal >= width - 13) return
  const hit = hitAt(horizontal, vertical)
  if (hit?.event) { void store.selectEvent(hit.event); const margin = (hit.event.end - hit.event.start) / 5n || 100n; store.setViewport({ start: hit.event.start - margin, end: hit.event.end + margin }) }
  else store.zoom(0.25, toTime(horizontal))
}
function wheel(event: WheelEvent): void {
  rememberPointer(Math.max(gutter, Math.min(width - 13, position(event).x)))
  clearHover()
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? height : 1
  if (event.ctrlKey || event.metaKey) {
    stopMotion()
    const delta = event.deltaY * unit
    store.zoom(Math.exp(Math.max(-1, Math.min(1, delta * 0.002))))
  }
  else {
    const horizontal = (event.shiftKey ? event.deltaX || event.deltaY : event.deltaX) * unit
    if (horizontal) store.pan(BigInt(Math.round(horizontal / plotWidth() * Number(duration(store.viewport)))))
    if (!event.shiftKey) verticalMotion.move(event.deltaY * unit)
  }
}
function scroll(): void {
  const top = scroller.value?.scrollTop ?? 0
  if (top === scrollTop.value) return
  scrollTop.value = top
  store.ui.timelineScrollTop = top
  invalidate()
}
function overviewDown(event: PointerEvent): void {
  if (!store.displayedSources.length) return
  stopMotion()
  overviewHover.value = null
  store.stopZoom()
  const bounds = overviewCanvas.value!.getBoundingClientRect()
  const horizontal = event.clientX - bounds.left
  if (horizontal < gutter) return
  const chartWidth = Math.max(1, overviewCanvas.value!.clientWidth - gutter - 13)
  const left = gutter + Number(store.viewport.start - store.bounds.start) / Number(duration(store.bounds)) * chartWidth
  const right = gutter + Number(store.viewport.end - store.bounds.start) / Number(duration(store.bounds)) * chartWidth
  const toLeft = Math.abs(horizontal - left)
  const toRight = Math.abs(horizontal - right)
  const kind = Math.min(toLeft, toRight) >= 8 ? 'move' : toLeft <= toRight ? 'left' : 'right'
  if (kind === 'move' && (horizontal < left || horizontal > right)) {
    const center = store.bounds.start + BigInt(Math.round((horizontal - gutter) / chartWidth * Number(duration(store.bounds))))
    const span = duration(store.viewport)
    const start = center - span / 2n
    store.setViewport({ start, end: start + span })
  }
  overviewGesture = { kind, x: horizontal, range: { ...store.viewport } }
  overviewCanvas.value?.setPointerCapture(event.pointerId)
}
function overviewMove(event: PointerEvent): void {
  const bounds = overviewCanvas.value!.getBoundingClientRect()
  const chartWidth = Math.max(1, overviewCanvas.value!.clientWidth - gutter - 13)
  if (!overviewGesture) {
    const horizontal = event.clientX - bounds.left
    const index = Math.floor((horizontal - gutter) / chartWidth * store.overviewActivity.length)
    overviewHover.value = index >= 0 && index < store.overviewActivity.length ? { left: Math.max(gutter, Math.min(bounds.width - 270, horizontal + 12)), index } : null
    return
  }
  const delta = BigInt(Math.round((event.clientX - bounds.left - overviewGesture.x) / chartWidth * Number(duration(store.bounds))))
  const range = overviewGesture.range
  if (overviewGesture.kind === 'left') {
    const start = range.start + delta < store.bounds.start ? store.bounds.start : range.start + delta
    store.setViewport({ start: start < range.end - 100n ? start : range.end - 100n, end: range.end })
  } else if (overviewGesture.kind === 'right') {
    const end = range.end + delta > store.bounds.end ? store.bounds.end : range.end + delta
    store.setViewport({ start: range.start, end: end > range.start + 100n ? end : range.start + 100n })
  } else store.setViewport({ start: range.start + delta, end: range.end + delta })
}
function overviewUp(event: PointerEvent): void { overviewGesture = null; if (overviewCanvas.value?.hasPointerCapture(event.pointerId)) overviewCanvas.value.releasePointerCapture(event.pointerId) }

watch(() => store.viewport, invalidate, { flush: 'sync' })
watch(() => [store.rows, store.loading], invalidate)
watch(() => store.displayedSources, () => { stopMotion(); queryVersion++; geometryCache.clear(); invalidate() })
watch(() => [store.currentTime, store.selection, store.bookmarks], scheduleOverlay, { deep: false })
watch(() => [store.selectedEvent, store.selectedCuId], scheduleBackground)
watch(() => store.timelineFocus, target => {
  if (!target || !scroller.value) return
  const index = store.rows.findIndex(row => row.sourceId === target.sourceId && (target.trackId === undefined ? row.kind === 'device' || row.kind === 'source' : row.trackIds.includes(target.trackId) && (target.eventDepth === undefined || row.eventDepth === target.eventDepth)))
  if (index < 0) return
  const top = layout.value.top(index)
  if (target.trackId !== undefined && top >= scrollTop.value && top + layout.value.height(index) <= scrollTop.value + height - ruler) return
  verticalMotion.cancel()
  scroller.value.scrollTop = top
  scroll()
}, { flush: 'post' })
watch(() => store.computeModelId, () => { verticalMotion.cancel(); if (scroller.value) scroller.value.scrollTop = 0; scroll() }, { flush: 'post' })
watch(resolvedTheme, () => { labelWidths.clear(); geometryCache.clear(); scheduleBackground() })
watch(() => [store.overview, store.overviewMetric, store.overviewActivity], () => { overviewHover.value = null; scheduleBackground() })
watch(() => store.selectedCuId, id => {
  if (!id || !scroller.value) return
  verticalMotion.cancel()
  const index = store.rows.findIndex(row => row.cuId === id)
  const top = layout.value.top(index)
  if (top < scrollTop.value || top > scrollTop.value + height - ruler - layout.value.height(index)) scroller.value.scrollTop = top
})
onMounted(() => {
  if (scroller.value) scroller.value.scrollTop = store.ui.timelineScrollTop
  observer = new ResizeObserver(() => {
    if (!viewportElement.value || disposed) return
    width = viewportElement.value.clientWidth
    height = viewportElement.value.clientHeight
    invalidate()
  })
  if (viewportElement.value) observer.observe(viewportElement.value)
})
onBeforeUnmount(() => {
  disposed = true
  clearHover()
  stopMotion()
  store.stopZoom()
  store.setZoomPointer(null)
  observer?.disconnect()
  if (prefetchTimer) clearTimeout(prefetchTimer)
  if (drawFrame) cancelAnimationFrame(drawFrame)
  geometryCache.clear()
  labelWidths.clear()
  hits.length = 0
  for (const canvas of [background.value, overlay.value, overviewCanvas.value, overviewBase]) {
    if (canvas) canvas.width = 0
  }
  overviewBase = null
  overviewKey = []
})
</script>

<template>
  <section class="timeline" aria-label="推理重放时间轴">
    <div class="timeline-heading"><div class="section-label"><span class="tiny-dot blue" />时间轴<span class="timeline-mode">{{ dense ? '密度聚合' : '原始区间' }}</span></div><div class="timeline-heading-actions"><select v-if="store.supportsCu && store.timelineRankOptions.length > 1" v-model="store.timelineRankFilter" class="timeline-rank-select" aria-label="按计算卡（rank）过滤时间轴轨道" title="只显示选中 rank 的 per-CU 与阶段轨道（跨文件合并）"><option :value="null">所有计算卡</option><option v-for="rank in store.timelineRankOptions" :key="rank" :value="rank">Rank {{ rank }}</option></select><span>{{ formatTime(store.viewport.end - store.viewport.start) }} 可视范围</span><button class="icon-button" aria-label="缩小时间轴" :disabled="!store.displayedSources.length" title="缩小 · S" @click="store.zoom(2)"><Minus :size="14" /></button><button class="icon-button" aria-label="放大时间轴" :disabled="!store.displayedSources.length" title="放大 · W" @click="store.zoom(0.5)"><Plus :size="14" /></button><span class="toolbar-divider" /><button class="icon-button" aria-label="适配全部时间" :disabled="!store.displayedSources.length" title="适配全部时间 · F" @click="store.fit()"><Expand :size="14" /></button><button class="icon-button" aria-label="缩放到选区" :disabled="!store.displayedSources.length || !store.selection" title="缩放到选区 · Z" @click="store.zoomSelection()"><Focus :size="14" /></button><button class="icon-button" :class="{ selected: store.following }" aria-label="跟随播放头" :disabled="!store.displayedSources.length" :aria-pressed="store.following" title="跟随播放头" @click="store.following = !store.following"><Crosshair :size="14" /></button></div></div>
    <div class="timeline-overview-strip">
      <canvas ref="overviewCanvas" class="timeline-overview" height="34" role="img" :aria-label="`${store.overviewMetric === 'density' ? '全局任务密度' : '全局任务利用率'}与可视窗口，可拖动边缘缩放`" :aria-busy="store.overviewActivityLoading" @pointerdown="overviewDown" @pointermove="overviewMove" @pointerup="overviewUp" @pointercancel="overviewUp" @pointerleave="overviewHover = null" />
      <div class="timeline-overview-controls">
        <select v-model="store.overviewMetric" aria-label="全局概览指标" :title="store.supportsCu ? '任务利用率按每段时间内各 CU 的活动时间并集计算，纵轴固定为 0–100%；统计所有计算卡，独立于当前选区和卡筛选。' : '按原始轨道统计区间事件数量，独立于当前选区。'">
          <option value="density">全局任务密度</option>
          <option v-if="store.supportsCu" value="utilization">全局任务利用率</option>
        </select>
        <span v-if="store.overviewMetric === 'utilization'" class="timeline-overview-summary" :title="store.overviewActivityError ?? `${overviewBusy} / ${overviewCapacity} CU·ns`">{{ overviewSummary }}</span>
        <span v-else>事件数量 · 对数刻度</span>
      </div>
      <div v-if="overviewTooltip" class="canvas-tooltip overview-tooltip" :style="{ left: `${overviewTooltip.left}px` }"><strong>{{ overviewTooltip.label }}</strong><span>{{ overviewTooltip.description }}</span></div>
    </div>
    <div ref="viewportElement" class="timeline-viewport">
      <canvas ref="background" class="timeline-background" aria-hidden="true" />
      <div v-if="!store.supportsCu" class="timeline-track-heading">
        <span>原始轨道</span>
        <div role="group" aria-label="轨道展开与收起">
          <button class="icon-button" aria-label="全部展开轨道" title="全部展开轨道" :disabled="!store.displayedSources.length" @click="store.setTracksExpanded(true)"><ChevronsUpDown :size="14" /></button>
          <button class="icon-button" aria-label="全部收起轨道" title="全部收起轨道，汇总显示子轨道事件" :disabled="!store.displayedSources.length" @click="store.setTracksExpanded(false)"><ChevronsDownUp :size="14" /></button>
        </div>
      </div>
      <canvas ref="overlay" class="timeline-overlay" :class="{ panning }" :aria-busy="store.zooming || store.panningViewport" role="img" aria-label="轨道与任务时间轴。左键拖动框选，右键拖动平移，W 在鼠标处放大，S 在鼠标处缩小，A 向左平移，D 向右平移。点击事件定位到鼠标对应时间。" @pointerdown="pointerDown" @pointermove="pointerMove" @pointerup="pointerUp" @pointercancel="pointerUp" @pointerleave="pointerLeave" @dblclick="doubleClick" @wheel.prevent="wheel" @contextmenu.prevent />
      <div ref="scroller" class="timeline-vertical-scroller" @scroll="scroll" @wheel.prevent="wheel" @pointerdown="stopMotion"><div :style="{ height: `${layout.totalHeight}px` }" /></div>
      <div v-if="querying" class="timeline-query-loading"><LoaderCircle :size="12" class="spin" />更新窗口</div>
      <div v-if="tooltip && !gesture" class="canvas-tooltip timeline-tooltip" :style="tooltip.position">
        <strong>{{ tooltip.label }}</strong><span>{{ tooltip.description }}</span><small v-if="tooltip.note">{{ tooltip.note }}</small>
      </div>
      <div v-if="!store.displayedSources.length && !store.loading" class="timeline-empty"><Focus :size="27" /><span>{{ store.sources.length ? '在左侧勾选要显示的文件' : '导入 trace，开始探索推理过程' }}</span></div>
    </div>
    <div class="timeline-footer"><span><span class="tiny-dot" />{{ store.rows.length }} 条展示轨道 · {{ dense ? '悬停查看任务耗时' : '点击事件查看详情' }}</span><span>W / S 缩放<span class="footer-dot">·</span>A / D 平移<span class="footer-dot">·</span>右键 拖动<span class="footer-dot">·</span>左键 框选</span></div>
  </section>
</template>
