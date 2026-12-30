<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { AlignHorizontalDistributeCenter, Anchor, Bookmark, ChevronDown, ChevronsDownUp, ChevronsUpDown, Copy, Crosshair, Expand, Focus, ListFilter, LoaderCircle, Maximize2, Minimize2, Minus, Pause, Play, Plus, Repeat2, RotateCcw, SkipBack, SkipForward, Sparkles } from 'lucide-vue-next'
import { duration, formatTime, OVERVIEW_BUCKETS } from '../core/time'
import { operatorColor as eventColor, operatorOpacity, resolvedTheme, themeColor } from '../core/theme'
import type { ReplayDensity, ReplayEvent, TimelineRow, TimeRange } from '../core/types'
import { useReplayStore } from '../stores/replay'
import { copyText } from '../lib/clipboard'
import PlaybackSpeed from './PlaybackSpeed.vue'
import { timelineBucketWidth, type TimelineRequest, type TimelineTrackData } from '../engine/timeline-cache'
import { LatestQuery } from '../engine/latest-query'
import { hoverEventAt, readHoverEvents } from '../engine/timeline-hover'
import { ScrollMotion } from '../engine/scroll-motion'
import { fitTimelineLabel } from '../engine/timeline-label'
import { TimelineGeometryCache } from '../engine/timeline-geometry'
import { TimelineDensityCache } from '../engine/timeline-density'
import { TimelineLayout } from '../engine/timeline-layout'

const props = defineProps<{ timelineMaximized: boolean }>()
const emit = defineEmits<{ 'toggle-maximize': []; 'analyze-selection': [range: TimeRange] }>()
const store = useReplayStore()
function playbackBarDoubleClick(event: MouseEvent): void {
  if (event.target instanceof Element && event.target.matches('.playback-bar, .playback-controls, .playback-options')) emit('toggle-maximize')
}
const viewportElement = ref<HTMLDivElement | null>(null)
const background = ref<HTMLCanvasElement | null>(null)
const overlay = ref<HTMLCanvasElement | null>(null)
const overviewCanvas = ref<HTMLCanvasElement | null>(null)
const scroller = ref<HTMLDivElement | null>(null)
const querying = ref(false)
const dense = ref(true)
const panning = ref(false)
const scrollTop = ref(store.ui.timelineScrollTop)
const tooltip = ref<{ position: { left: string; top?: string; bottom?: string }; label: string; description?: string; note?: string } | null>(null)
const overTrackTitles = ref(false)
const overviewHover = ref<{ left: number; index: number } | null>(null)
const contextMenu = ref<{ x: number; y: number; time: bigint; sourceId: string; target: { name?: string; start?: bigint; end?: bigint; trackId?: number; eventDepth?: number; row?: TimelineRow; bin?: ReplayDensity } | null } | null>(null)
const highlightedRanges = ref<TimeRange[]>([])
const menuElement = ref<HTMLDivElement | null>(null)
const rankMenuOpen = ref(false)
const rankFilterTrigger = ref<HTMLButtonElement | null>(null)
const rankMenuElement = ref<HTMLDivElement | null>(null)
const rankFilterStyle = computed(() => {
  if (!rankMenuOpen.value || !rankFilterTrigger.value) return {}
  const rect = rankFilterTrigger.value.getBoundingClientRect()
  const width = Math.min(560, Math.max(380, window.innerWidth - 16))
  const left = Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width))
  const top = Math.min(window.innerHeight - 120, rect.bottom + 6)
  return { left: `${left}px`, top: `${Math.max(8, top)}px`, width: `${width}px` }
})
function toggleRankMenu(): void { rankMenuOpen.value = !rankMenuOpen.value }
function closeRankMenu(): void { rankMenuOpen.value = false }
const contextMenuState = computed(() => {
  const menu = contextMenu.value
  if (!menu) return null
  const anchor = store.anchor
  const anchorBlock = store.anchorBlock
  const source = store.sources.find(item => item.source.metadata.id === menu.sourceId)
  const primary = !anchor && !anchorBlock
  const blockTarget = menu.target?.start !== undefined && menu.target.end !== undefined && menu.target.end > menu.target.start
  const sameAnchorSource = anchor ? menu.sourceId === anchor.sourceId : anchorBlock ? menu.sourceId === anchorBlock.sourceId : false
  const rangeTarget = !!store.selection && menu.time >= store.selection.start && menu.time < store.selection.end
  return {
    filename: source?.source.metadata.filename ?? '来源',
    color: store.sourceColor(menu.sourceId),
    primary,
    canSetPoint: !anchor || sameAnchorSource,
    canAlign: !!anchor && !sameAnchorSource,
    canReset: !!anchor || !!anchorBlock || store.sources.some(item => item.offset !== 0n),
    canSelect: !!menu.target,
    canBookmarkBlock: blockTarget,
    canRange: rangeTarget,
    canRestoreHighlights: highlightedRanges.value.length > 0,
    blockTarget,
    canSetBlock: blockTarget && ((!anchor && !anchorBlock) || sameAnchorSource),
    canAlignBlockToPoint: blockTarget && !!anchor && !sameAnchorSource,
    canAlignPointToBlock: !blockTarget && !!anchorBlock && !sameAnchorSource,
    canAlignBlock: blockTarget && !!anchorBlock && !sameAnchorSource,
  }
})
const contextMenuStyle = computed(() => {
  const menu = contextMenu.value
  if (!menu) return {}
  const viewportWidth = viewportElement.value?.clientWidth ?? width
  const viewportHeight = viewportElement.value?.clientHeight ?? height
  const menuWidth = menuElement.value?.offsetWidth ?? 248
  const menuHeight = menuElement.value?.offsetHeight ?? 300
  const left = Math.max(8, Math.min(viewportWidth - menuWidth - 8, menu.x))
  const top = menu.y + menuHeight > viewportHeight - 8 ? Math.max(8, menu.y - menuHeight) : menu.y
  return { left: `${left}px`, top: `${top}px` }
})
const overviewBusy = computed(() => store.overviewActivity.reduce((total, bin) => total + bin.busyDuration, 0n))
const overviewCapacity = computed(() => duration(store.bounds) * BigInt(store.cus.length))
const overviewSummary = computed(() => {
  if (store.overviewActivityLoading) return '正在统计…'
  if (store.overviewActivityError) return '统计失败，切换后重试'
  if (!store.overviewActivity.length || !overviewCapacity.value) return '暂无数据 · 0–100%'
  return `全程 ${(Number(overviewBusy.value) / Number(overviewCapacity.value) * 100).toFixed(2)}% · 0–100%`
})
const overviewMetricTitle = computed(() => {
  if (store.overviewMetric === 'density') return '按原始轨道统计区间事件数量，独立于当前选区。'
  const description = '任务利用率按每段时间内各 CU 的活动时间并集计算，纵轴固定为 0–100%；统计所有计算卡，独立于当前选区和卡筛选。'
  if (store.overviewActivityError) return `${description} ${store.overviewActivityError}`
  if (store.overviewActivityLoading || !store.overviewActivity.length || !overviewCapacity.value) return description
  return `${description} ${overviewSummary.value}（${overviewBusy.value} / ${overviewCapacity.value} CU·ns）`
})
const overviewTooltip = computed(() => {
  const bin = overviewHover.value && store.overviewActivity[overviewHover.value.index]
  if (store.overviewMetric !== 'utilization' || !bin || !store.cus.length) return null
  return { left: overviewHover.value!.left, label: `任务利用率 ${(Number(bin.busyDuration) / Number((bin.end - bin.start) * BigInt(store.cus.length)) * 100).toFixed(2)}%`, description: `${formatTime(bin.start)} – ${formatTime(bin.end)} · ${store.cus.length} 个已记录 CU` }
})
const gutter = 170
const ruler = 31
const sourceSpans = computed(() => {
  // 文件色标：固定在最左侧，纵向横跨该文件的全部轨道行。
  const sourceRows = new Map<string, { first: number; last: number }>()
  for (const [index, row] of store.rows.entries()) {
    const span = sourceRows.get(row.sourceId)
    if (span) span.last = index
    else sourceRows.set(row.sourceId, { first: index, last: index })
  }
  return sourceRows
})
const layout = computed(() => new TimelineLayout(store.rows, !store.supportsCu))
const cardHeaders = computed(() => store.computeModelId === 'monokernel'
  ? store.rows.flatMap((row, index) => row.kind === 'device' ? [index] : [])
  : [])
let pinnedHeader: { index: number; bottom: number } | undefined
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
let scrollingUp = false
let horizontalDirection = 0
const verticalMotion = new ScrollMotion(
  () => scroller.value?.scrollTop ?? 0,
  () => scroller.value ? scroller.value.scrollHeight - scroller.value.clientHeight : 0,
  position => { if (scroller.value) { scroller.value.scrollTop = position; scroll() } },
)
const labelWidths = new Map<string, number>()
function stopMotion(): void { store.stopPan(); verticalMotion.cancel() }
function closeContextMenu(): void { contextMenu.value = null }
function rowAt(y: number): TimelineRow | undefined {
  const position = y - ruler + scrollTop.value
  if (y < ruler || position >= layout.value.totalHeight) return
  if (pinnedHeader && y < pinnedHeader.bottom) return store.rows[pinnedHeader.index]
  return store.rows[layout.value.indexAt(position)]
}
function openContextMenu(x: number, y: number): void {
  if (x < gutter || x >= width - 13 || y < ruler || y >= height) return
  const row = rowAt(y)
  if (!row) return
  const hit = hitAt(x, y)
  const target = hit?.event
    ? { name: hit.event.name, start: hit.event.start, end: hit.event.end, trackId: hit.event.trackId, eventDepth: hit.event.depth, row: hit.row }
    : hit?.bin
      ? { name: hit.bin.name, start: hit.bin.event?.start, end: hit.bin.event?.end, row: hit.row, bin: hit.bin }
      : null
  contextMenu.value = { x, y, time: toTime(x), sourceId: row.sourceId, target }
}
async function resolveBinEvent(row: TimelineRow | undefined, bin: ReplayDensity | undefined, time: bigint): Promise<ReplayEvent | undefined> {
  if (!row || !bin) return undefined
  const source = store.displayedSources.find(item => item.source.metadata.id === row.sourceId)
  if (!source) return undefined
  const page = await readHoverEvents(source, row, bin, time)
  if (page.truncated) return undefined
  return hoverEventAt(page.events, time, row.eventDepth)
}
async function createSelectionFromMenu(): Promise<void> {
  const menu = contextMenu.value
  if (!menu?.target) return
  const target = menu.target
  contextMenu.value = null
  if (target.start !== undefined && target.end !== undefined) {
    clearHover()
    store.setSelection({ start: target.start, end: target.end })
    return
  }
  try {
    const event = await resolveBinEvent(target.row, target.bin, menu.time)
    if (event) { clearHover(); store.setSelection({ start: event.start, end: event.end }) }
  } catch (error) { store.notify(error instanceof Error ? error.message : String(error), 'error') }
}
function createBookmarksFromMenu(): void {
  const menu = contextMenu.value
  const target = menu?.target
  if (!menu || !target || target.start === undefined || target.end === undefined || target.end <= target.start) return
  store.addBlockBookmarks(menu.sourceId, target.start, target.end, target.name ?? '区块', target.trackId ?? target.row?.trackIds[0], target.eventDepth ?? target.row?.eventDepth)
  contextMenu.value = null
}
function createRangeBookmarksFromMenu(): void {
  const range = store.selection
  if (!range) return
  const target = contextMenu.value?.target
  const menu = contextMenu.value
  if (!menu) return
  store.addRangeBookmarks(range.start, range.end, { sourceId: menu.sourceId, ...(target?.trackId === undefined && target?.row?.trackIds[0] === undefined ? {} : { trackId: target.trackId ?? target.row?.trackIds[0] }), ...(target?.eventDepth === undefined && target?.row?.eventDepth === undefined ? {} : { eventDepth: target.eventDepth ?? target.row?.eventDepth }) })
  contextMenu.value = null
}
function highlightRangeFromMenu(): void {
  const range = store.selection
  if (!range) return
  if (!highlightedRanges.value.some(item => item.start === range.start && item.end === range.end)) highlightedRanges.value = [...highlightedRanges.value, { ...range }]
  scheduleBackground()
  contextMenu.value = null
}
function zoomToSelectionFromMenu(): void {
  if (!store.selection) return
  store.zoomToRange(store.selection)
  contextMenu.value = null
}
function analyzeSelectionFromMenu(): void {
  if (!store.selection) return
  contextMenu.value = null
  emit('analyze-selection', { ...store.selection })
}
function zoomToBlockFromMenu(): void {
  const target = contextMenu.value?.target
  if (!target || target.start === undefined || target.end === undefined || target.end <= target.start) return
  store.zoomToRange({ start: target.start, end: target.end })
  contextMenu.value = null
}
function restoreAllHighlights(): void {
  highlightedRanges.value = []
  scheduleBackground()
  contextMenu.value = null
}
async function copyOperatorNameFromMenu(): Promise<void> {
  const menu = contextMenu.value
  if (!menu?.target) return
  const target = menu.target
  contextMenu.value = null
  try {
    const event = target.name ? undefined : await resolveBinEvent(target.row, target.bin, menu.time)
    const name = target.name ?? event?.name
    if (!name) return
    await copyText(name)
    store.notify(`已复制名称：${name}`)
  } catch (error) { store.notify(`复制失败：${error instanceof Error ? error.message : String(error)}`, 'error') }
}
function setAnchorFromMenu(): void {
  const menu = contextMenu.value
  if (!menu) return
  store.setAnchor(menu.sourceId, menu.time)
  contextMenu.value = null
}
function alignFromMenu(): void {
  const menu = contextMenu.value
  if (!menu) return
  store.alignToAnchor(menu.sourceId, menu.time)
  contextMenu.value = null
}
function alignBlockToAnchorPointFromMenu(): void {
  const menu = contextMenu.value
  if (!menu?.target || menu.target.start === undefined) return
  store.alignToAnchor(menu.sourceId, menu.target.start)
  contextMenu.value = null
}
function alignPointToAnchorBlockFromMenu(): void {
  const menu = contextMenu.value
  if (!menu) return
  store.alignToAnchorBlock(menu.sourceId, menu.time)
  contextMenu.value = null
}
function setAnchorBlockFromMenu(): void {
  const menu = contextMenu.value
  if (!menu?.target || menu.target.start === undefined || menu.target.end === undefined) return
  store.setAnchorBlock(menu.sourceId, menu.target.start, menu.target.end)
  contextMenu.value = null
}
function alignToAnchorBlockFromMenu(): void {
  const menu = contextMenu.value
  if (!menu?.target || menu.target.start === undefined) return
  store.alignToAnchorBlock(menu.sourceId, menu.target.start)
  contextMenu.value = null
}
function resetAnchorFromMenu(): void {
  store.resetAlignment()
  contextMenu.value = null
}
function outsidePointerDown(event: PointerEvent): void {
  const target = event.target instanceof Node ? event.target : null
  if (contextMenu.value && !(target && menuElement.value?.contains(target))) contextMenu.value = null
  if (rankMenuOpen.value && !(target && (rankMenuElement.value?.contains(target) || rankFilterTrigger.value?.contains(target)))) rankMenuOpen.value = false
}
function menuKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return
  if (contextMenu.value) { event.preventDefault(); event.stopPropagation(); contextMenu.value = null }
  else if (rankMenuOpen.value) { event.preventDefault(); event.stopPropagation(); rankMenuOpen.value = false }
}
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
function pointerLeave(): void { overTrackTitles.value = false; clearHover(); store.setZoomPointer(null) }
function firstVisibleRow(padding = 0): number { return Math.max(0, layout.value.indexAt(scrollTop.value) - 1 - padding) }
function visibleRows(before = 0, after = before): TimelineRow[] { return store.rows.slice(firstVisibleRow(before), Math.min(store.rows.length, layout.value.indexAt(scrollTop.value + height - ruler) + 3 + after)) }
function scheduleBackground(): void { backgroundDirty = true; scheduleOverlay() }
function scheduleOverlay(): void { if (!drawFrame) drawFrame = requestAnimationFrame(draw) }
function invalidate(): void {
  if (prefetchTimer) { clearTimeout(prefetchTimer); prefetchTimer = null }
  clearHover()
  queryRequested = true
  scheduleBackground()
}

const densityResolution = 18000
function requests(timePadding = 0n, visible = visibleRows(), viewport = store.viewport, direction = 0): TimelineRequest[] {
  const start = direction > 0 ? viewport.start : viewport.start - timePadding
  const end = direction < 0 ? viewport.end : viewport.end + timePadding
  const range = { start: start > store.bounds.start ? start : store.bounds.start, end: end < store.bounds.end ? end : store.bounds.end }
  const span = duration(viewport)
  const resolution = Number(span) / plotWidth()
  const density = resolution > densityResolution
  // 视口和两侧预取共享同一时间桶宽，避免扩大预取窗口时改变抽稀层级。
  const bucket = Number(timelineBucketWidth(resolution, density ? span * 2n : 0n))
  return store.displayedSources.map(source => ({ source, range, resolution: bucket, density, trackIds: [...new Set(visible.filter(row => row.sourceId === source.source.metadata.id).flatMap(row => row.trackIds))] })).filter(request => request.trackIds.length)
}

function visibleData(): Map<string, TimelineTrackData> {
  const next = new Map<string, TimelineTrackData>()
  let anyDensity = false
  let missing = false
  for (const request of requests()) {
    missing ||= !cache.covers(request)
    for (const trackId of request.trackIds) {
      const key = `${request.source.source.metadata.id}:${trackId}`
      const track = cache.read(request, trackId)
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
  prefetchTimer = setTimeout(async () => {
    prefetchTimer = null
    if (disposed || store.zooming || store.panningViewport || panning.value || verticalMotion.active || overviewGesture) return
    await query(true)
    if (!disposed && !queryRunning && !queryRequested) store.loadInitialOverview()
  }, 150)
}

async function query(buffered = false): Promise<void> {
  if (queryRunning || disposed) return
  queryRequested = false
  if (store.loading) return
  const destination = buffered ? null : store.zoomDestination()
  const viewport = destination ?? store.viewport
  const span = duration(viewport)
  const visible = visibleRows()
  const pan = !buffered && !destination && Number(span) / plotWidth() <= densityResolution
    && (store.panningViewport || panning.value || overviewGesture?.kind === 'move') ? horizontalDirection : 0
  const rowCount = visible.length
  const nearby = Math.ceil(rowCount / 2)
  const ahead = rowCount * 2
  const desiredRows = destination || pan ? visible : scrollingUp ? visibleRows(ahead, nearby) : visibleRows(nearby, ahead)
  const timePadding = span / (buffered ? 2n : 4n)
  const desired = requests(pan ? span / 2n : buffered ? timePadding : 0n, desiredRows, viewport, pan)
  if (desired.every(request => cache.covers(request))) {
    if (!buffered) prefetch()
    return
  }
  // 在视口抵达缓存边缘之前，提前补滚动方向上的一屏轨道。
  const fetchRows = destination || pan ? visible : scrollingUp ? visibleRows(ahead + rowCount, nearby) : visibleRows(nearby, ahead + rowCount)
  const batch = buffered ? desired : requests(pan ? span : timePadding, fetchRows, viewport, pan)
  const version = queryVersion
  let succeeded = false
  queryRunning = true
  try {
    await Promise.all(batch.map(async request => {
      await cache.load(request, !!pan || buffered && !request.density)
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
  geometryCache.retain(visibleRows(visible.length).map(row => row.id))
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
  const fadedPaint = `${themeColor('canvas-muted', '#8290a6')}66`
  const paintForSpan = (span: { item: ReplayEvent | ReplayDensity; paint: string }): string => {
    const ranges = highlightedRanges.value
    if (!ranges.length) return span.paint
    if ('count' in span.item && !span.item.event) return fadedPaint
    const block = 'count' in span.item ? span.item.event! : span.item
    return ranges.some(range => block.start >= range.start && block.end <= range.end) ? span.paint : fadedPaint
  }
  const drawRow = (row: TimelineRow, index: number, top: number): void => {
    const rowHeight = layout.value.height(index)
    const compact = rowHeight < 29
    const inset = compact ? 0 : 5
    const centerY = top + rowHeight / 2
    if (top < ruler - rowHeight || top > height) return
    canvas.save(); canvas.beginPath(); canvas.rect(0, ruler, width, height - ruler); canvas.clip()
    const selected = row.cuId ? row.cuId === selectedCu : !!selectedEvent && selectedEvent.sourceId === row.sourceId && row.trackIds.includes(selectedEvent.trackId) && (row.eventDepth === undefined || row.eventDepth === selectedEvent.depth)
    const isHeader = row.kind === 'device' || row.kind === 'source'
    if (row.kind === 'device' && store.computeModelId === 'monokernel') {
      canvas.fillStyle = themeColor('surface-selected', '#293b55')
      canvas.fillRect(0, top, width, rowHeight)
    } else if (isHeader) { canvas.fillStyle = themeColor('surface-raised', '#19212e'); canvas.fillRect(0, top, width, rowHeight) }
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
        if ('preview' in span && span.preview) {
          canvas.strokeStyle = themeColor('canvas-muted', '#8290a6')
          canvas.setLineDash([2, 4])
          canvas.beginPath(); canvas.moveTo(left, centerY); canvas.lineTo(right, centerY); canvas.stroke()
          canvas.setLineDash([])
          continue
        }
        if ('count' in span.item) {
          const paint = paintForSpan(span)
          canvas.fillStyle = selected ? `${paint.slice(0, 7)}${selectedOpacity}` : paint
          const barWidth = Math.min(right - left, Math.max(2, right - left - 0.5))
          canvas.fillRect(left, top + inset, barWidth, rowHeight - inset * 2)
          if (span.label) drawLabel(canvas, span.label, left, right - 0.5, centerY, ink)
          hits.push({ bin: span.item, row, left, right: left + barWidth, top: top + inset, bottom: top + rowHeight - inset })
        } else {
          const event = span.item
          const chosen = event.id === selectedEvent?.id && event.sourceId === selectedEvent.sourceId
          const paint = paintForSpan(span)
          canvas.fillStyle = chosen ? `${paint.slice(0, 7)}${selectedOpacity}` : paint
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
  // 下一张卡进入标题区域时，沿标尺上沿推走当前标题。
  const headers = cardHeaders.value
  const current = headers.findLastIndex(index => layout.value.top(index) < scrollTop.value)
  pinnedHeader = undefined
  if (current >= 0) {
    const index = headers[current]!
    const next = headers[current + 1] ?? store.rows.length
    const bottom = ruler + Math.min(layout.value.height(index), layout.value.top(next) - scrollTop.value)
    pinnedHeader = { index, bottom }
  }
  for (const [offset, row] of visible.entries()) {
    const index = firstRow + offset
    if (index !== pinnedHeader?.index) drawRow(row, index, ruler + layout.value.top(index) - scrollTop.value)
  }
  if (pinnedHeader) {
    const { index, bottom } = pinnedHeader
    drawRow(store.rows[index]!, index, bottom - layout.value.height(index))
  }
  for (const [sourceId, span] of sourceSpans.value) {
    const top = Math.max(ruler, ruler + layout.value.top(span.first) - scrollTop.value)
    const bottom = Math.min(height, ruler + layout.value.top(span.last + 1) - scrollTop.value)
    if (bottom <= top) continue
    canvas.fillStyle = store.sourceColor(sourceId)
    canvas.fillRect(0, top, 4, bottom - top)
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
    if (right > gutter && left < width - 13) {
      // 选区时长标签居中显示在选区顶部，样式与锚定点标签一致但使用选区强调色。
      const label = `选区 ${formatTime(store.selection.end - store.selection.start)}`
      canvas.font = '10px "Segoe UI", sans-serif'; canvas.textBaseline = 'middle'
      const textWidth = canvas.measureText(label).width
      const pillWidth = textWidth + 8
      const labelLeft = Math.max(gutter + 2, Math.min(width - 13 - pillWidth, (left + right) / 2 - pillWidth / 2))
      canvas.fillStyle = themeColor('surface-raised', '#1a263a')
      canvas.beginPath(); canvas.roundRect(labelLeft, ruler + 2, pillWidth, 14, 3); canvas.fill()
      canvas.fillStyle = themeColor('accent', '#c0d3ff'); canvas.fillText(label, labelLeft + 4, ruler + 9)
    }
  }
  for (const bookmark of store.bookmarks) {
    const horizontal = toX(bookmark.time)
    const color = themeColor('warning', '#e1b77d')
    // 书签参考线贯穿所有轨道，使用半透明琥珀色以区别于播放头与锚定虚线。
    canvas.strokeStyle = `${color}73`; canvas.lineWidth = 1
    canvas.beginPath(); canvas.moveTo(Math.round(horizontal) + 0.5, ruler); canvas.lineTo(Math.round(horizontal) + 0.5, height); canvas.stroke()
    // 书签标记为上下等宽的箭羽形（底部 V 形缺口），与锚定点图钉、播放头五边形区分。
    canvas.fillStyle = color; canvas.beginPath(); canvas.moveTo(horizontal - 4, 1); canvas.lineTo(horizontal + 4, 1); canvas.lineTo(horizontal + 4, 12); canvas.lineTo(horizontal, 8.5); canvas.lineTo(horizontal - 4, 12); canvas.closePath(); canvas.fill()
  }
  const drawAnchor = (sourceId: string, time: bigint, label: string): void => {
    const anchorRows = sourceSpans.value.get(sourceId)
    if (!anchorRows) return
    const { first, last } = anchorRows
    const horizontal = Math.round(toX(time)) + 0.5
    if (horizontal >= gutter && horizontal <= width - 13) {
      // 锚定点使用青绿色图钉样式，与琥珀色菱形书签区分；标尺标记不随轨道滚动消失。
      const color = themeColor('success', '#7fe0c0')
      const markerX = horizontal - 0.5
      canvas.fillStyle = color
      canvas.beginPath(); canvas.arc(markerX, 5.2, 3.6, 0, Math.PI * 2); canvas.fill()
      canvas.beginPath(); canvas.moveTo(markerX - 2.9, 7.6); canvas.lineTo(markerX + 2.9, 7.6); canvas.lineTo(markerX, 11.8); canvas.closePath(); canvas.fill()
      canvas.fillStyle = themeColor('canvas-panel', '#121925')
      canvas.beginPath(); canvas.arc(markerX, 5.2, 1.3, 0, Math.PI * 2); canvas.fill()
      // 其他文件行范围内也显示灰色锚定虚线，便于对照；锚定点所属文件保持青绿色主色。
      const muted = themeColor('canvas-muted', '#8290a6')
      for (const [rowSourceId, span] of sourceSpans.value) {
        if (rowSourceId === sourceId) continue
        const spanTop = Math.max(ruler, ruler + layout.value.top(span.first) - scrollTop.value)
        const spanBottom = Math.min(height, ruler + layout.value.top(span.last + 1) - scrollTop.value)
        if (spanBottom <= spanTop) continue
        canvas.strokeStyle = muted; canvas.lineWidth = 1.5; canvas.setLineDash([5, 3])
        canvas.beginPath(); canvas.moveTo(horizontal, spanTop); canvas.lineTo(horizontal, spanBottom); canvas.stroke()
        canvas.setLineDash([]); canvas.lineWidth = 1
      }
      // 锚定点所属文件行范围内绘制青绿色锚定线。
      const top = Math.max(ruler, ruler + layout.value.top(first) - scrollTop.value)
      const bottom = Math.min(height, ruler + layout.value.top(last + 1) - scrollTop.value)
      if (bottom > top) {
        canvas.strokeStyle = color; canvas.lineWidth = 1.5; canvas.setLineDash([5, 3])
        canvas.beginPath(); canvas.moveTo(horizontal, top); canvas.lineTo(horizontal, bottom); canvas.stroke()
        canvas.setLineDash([]); canvas.lineWidth = 1
        if (bottom - top >= 16) {
          canvas.font = '10px "Segoe UI", sans-serif'; canvas.textBaseline = 'middle'
          const textWidth = canvas.measureText(label).width
          const labelLeft = Math.min(width - 13 - textWidth - 10, horizontal + 5)
          canvas.fillStyle = themeColor('surface-raised', '#1a263a')
          canvas.beginPath(); canvas.roundRect(labelLeft, top + 2, textWidth + 8, 14, 3); canvas.fill()
          canvas.fillStyle = color; canvas.fillText(label, labelLeft + 4, top + 9)
        }
      }
    }
  }
  if (store.anchor) drawAnchor(store.anchor.sourceId, store.anchor.time, '锚定点')
  if (store.anchorBlock) drawAnchor(store.anchorBlock.sourceId, store.anchorBlock.start, '锚定区块')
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
      const slot = Number(bin.end - bin.start) / full * chartWidth
      // 概览柱宽收细到不超过 3px，并居中于对应时间桶，避免宽屏下柱子过粗。
      const barWidth = Math.max(1, Math.min(3, Math.round(slot * 0.5)))
      canvas.fillStyle = themeColor('success', '#439c86'); canvas.fillRect(left + (slot - barWidth) / 2, 27 - ratio * 20, barWidth, ratio * 20)
    }
  } else {
    const values = new Array<number>(OVERVIEW_BUCKETS).fill(0)
    for (const bin of store.overview) { const index = Math.max(0, Math.min(OVERVIEW_BUCKETS - 1, Math.floor(Number(bin.start - store.bounds.start) / full * OVERVIEW_BUCKETS))); values[index]! += bin.count }
    const maximum = Math.max(1, ...values)
    const slot = chartWidth / values.length
    const barWidth = Math.max(1, Math.min(3, Math.round(slot * 0.5)))
    for (const [index, value] of values.entries()) {
      canvas.fillStyle = themeColor('accent', '#415d88')
      const barHeight = Math.log1p(value) / Math.log1p(maximum) * 20
      canvas.fillRect(gutter + (index + 0.5) * slot - barWidth / 2, 27 - barHeight, barWidth, barHeight)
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
  if (pinnedHeader && y < pinnedHeader.bottom) return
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
  const trackTitle = x < gutter ? rowAt(y)?.label : undefined
  const hit = hitAt(x, y)
  if (!trackTitle && !hit) { clearHover(); return }
  hoverQuery.cancel()
  const left = Math.max(0, Math.min(x + 14, width - 310)) + 'px'
  const position = y < height / 2 ? { left, top: y + 12 + 'px' } : { left, bottom: height - y + 12 + 'px' }
  if (trackTitle) {
    tooltip.value = { position, label: trackTitle }
    return
  }
  if (!hit) return
  const bin = hit.bin
  const event = hit.event ?? bin?.event
  if (event) {
    tooltip.value = { position, label: hit.event?.name ?? bin?.name ?? '未知', description: taskTimes(event),
      ...(bin && bin.count > 1 ? { note: `${bin.count} 条记录中的代表任务` } : {}) }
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
  closeContextMenu()
  stopMotion()
  store.stopZoom()
  const point = position(event)
  rememberPointer(point.x)
  const pan = event.button === 1 || event.button === 2 || store.spaceHeld
  if (point.x < gutter && !pan) {
    const row = rowAt(point.y)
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
  overTrackTitles.value = point.x < gutter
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
    if (previous.event) void store.selectEvent(previous.event, false)
    else store.seek(previous.origin)
  }
  if (event.type !== 'pointercancel' && previous.kind === 'pan' && !previous.moved && event.button === 2) openContextMenu(previous.x, previous.y)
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
  closeContextMenu()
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
  closeContextMenu()
  const top = scroller.value?.scrollTop ?? 0
  if (top === scrollTop.value) return
  clearHover()
  scrollingUp = top < scrollTop.value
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

watch(() => store.viewport, (viewport, previous) => {
  horizontalDirection = duration(viewport) === duration(previous) && viewport.start !== previous.start ? (viewport.start < previous.start ? -1 : 1) : 0
  closeContextMenu()
  invalidate()
}, { flush: 'sync' })
watch(() => [store.rows, store.loading], () => { closeContextMenu(); clearHover(); invalidate() })
watch(() => store.displayedSources, () => { stopMotion(); queryVersion++; geometryCache.clear(); closeContextMenu(); invalidate() })
watch(() => [store.currentTime, store.selection, store.bookmarks, store.anchor, store.anchorBlock], scheduleOverlay, { deep: false })
watch(highlightedRanges, scheduleBackground, { deep: false })
watch(() => [store.selectedEvent, store.selectedCuId], scheduleBackground)
watch([() => store.timelineFocus, () => store.rows], ([target]) => {
  if (!target || !scroller.value) return
  const index = store.rows.findIndex(row => row.sourceId === target.sourceId && (target.trackId === undefined ? row.kind === 'device' || row.kind === 'source' : row.trackIds.includes(target.trackId) && (target.eventDepth === undefined || row.eventDepth === target.eventDepth)))
  if (index < 0) return
  const top = layout.value.top(index)
  verticalMotion.cancel()
  const visibleHeight = Math.max(0, height - ruler)
  const rowHeight = layout.value.height(index)
  scroller.value.scrollTop = Math.max(0, top - Math.max(0, (visibleHeight - rowHeight) / 2))
  scroll()
}, { flush: 'post' })
watch(() => store.computeModelId, () => { verticalMotion.cancel(); if (scroller.value) scroller.value.scrollTop = 0; scroll() }, { flush: 'post' })
watch(resolvedTheme, () => { labelWidths.clear(); geometryCache.clear(); scheduleBackground() })
watch(() => [store.overview, store.overviewMetric, store.overviewActivity], () => { overviewHover.value = null; scheduleBackground() })
watch(() => store.selectedCuId, id => {
  if (!id || !scroller.value) return
  verticalMotion.cancel()
  const index = store.rows.findIndex(row => row.cuId === id)
  if (index < 0) return
  const top = layout.value.top(index)
  const headerHeight = store.computeModelId === 'monokernel' ? layout.value.height(index) : 0
  if (top < scrollTop.value + headerHeight || top > scrollTop.value + height - ruler - layout.value.height(index)) scroller.value.scrollTop = top - headerHeight
})
onMounted(() => {
  window.addEventListener('pointerdown', outsidePointerDown, true)
  window.addEventListener('keydown', menuKeydown, true)
  window.addEventListener('resize', closeRankMenu)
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
  window.removeEventListener('pointerdown', outsidePointerDown, true)
  window.removeEventListener('keydown', menuKeydown, true)
  window.removeEventListener('resize', closeRankMenu)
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
    <div class="playback-bar timeline-toolbar" @dblclick="playbackBarDoubleClick">
      <div class="playback-controls"><button class="icon-button" aria-label="回到起点" title="回到起点 · Home" :disabled="!store.displayedSources.length" @click="store.seek(store.bounds.start)"><RotateCcw :size="15" /></button><button class="icon-button" aria-label="前一个事件" title="前一个事件 · ←" :disabled="!store.displayedSources.length" @click="store.step(-1)"><SkipBack :size="15" /></button><button class="play-button" :aria-label="store.playing ? '暂停重放' : '播放重放'" :disabled="!store.displayedSources.length || store.loading" title="播放 / 暂停 · Space" @click="store.clock.toggle()"><LoaderCircle v-if="store.buffering" :size="17" class="spin" /><Pause v-else-if="store.playing" :size="17" fill="currentColor" /><Play v-else :size="17" fill="currentColor" /></button><button class="icon-button" aria-label="下一个事件" title="下一个事件 · →" :disabled="!store.displayedSources.length" @click="store.step(1)"><SkipForward :size="15" /></button><span class="toolbar-divider" /><div class="playback-time" data-testid="playback-time"><strong>{{ formatTime(store.currentTime) }}</strong><span>/ {{ store.displayedSources.length ? formatTime(duration(store.bounds)) : '—' }}</span></div></div>
      <div class="playback-options"><PlaybackSpeed /><button class="icon-button" :class="{ selected: store.looping }" aria-label="循环选区" :aria-pressed="store.looping" title="循环选区" @click="store.toggleLoop()"><Repeat2 :size="16" /></button><span class="toolbar-divider" /><span class="play-state"><span class="tiny-dot" :class="{ green: store.playing, blue: store.buffering }" />{{ store.buffering ? '缓冲中' : store.playing ? '正在重放' : '已暂停' }}</span></div>
      <div class="timeline-heading timeline-heading-actions">
        <button v-if="store.supportsCu && store.rankFilterGroups.length" ref="rankFilterTrigger" type="button" class="timeline-rank-trigger" :class="{ active: store.deviceFilterActive }" aria-label="筛选计算卡" aria-haspopup="dialog" :aria-expanded="rankMenuOpen" :title="store.rankFilterTitle" @click="toggleRankMenu"><ListFilter :size="13" /><span>{{ store.rankFilterLabel }}</span><ChevronDown :size="12" /></button>
        <span>{{ formatTime(store.viewport.end - store.viewport.start) }} 可视</span>
        <button class="icon-button" aria-label="缩小时间轴" :disabled="!store.displayedSources.length" title="缩小 · S" @click="store.zoom(2)"><Minus :size="14" /></button>
        <button class="icon-button" aria-label="放大时间轴" :disabled="!store.displayedSources.length" title="放大 · W" @click="store.zoom(0.5)"><Plus :size="14" /></button>
        <span class="toolbar-divider" />
        <button class="icon-button" aria-label="适配全部时间" :disabled="!store.displayedSources.length" title="适配全部时间 · F" @click="store.fit()"><Expand :size="14" /></button>
        <button class="icon-button" aria-label="缩放到选区" :disabled="!store.displayedSources.length || !store.selection" title="缩放到选区 · Z" @click="store.zoomSelection()"><Focus :size="14" /></button>
        <button class="icon-button" :class="{ selected: store.following }" aria-label="跟随播放头" :disabled="!store.displayedSources.length" :aria-pressed="store.following" title="跟随播放头" @click="store.following = !store.following"><Crosshair :size="14" /></button>
        <span class="toolbar-divider" />
        <button class="icon-button" aria-label="添加时间书签" title="添加书签 · B" :disabled="!store.displayedSources.length" @click="store.addBookmark()"><Bookmark :size="15" /></button>
      </div>
      <button class="icon-button maximize-timeline-button" :class="{ selected: props.timelineMaximized }" :title="props.timelineMaximized ? '还原时间轴面板' : '最大化时间轴面板'" :aria-label="props.timelineMaximized ? '还原时间轴面板' : '最大化时间轴面板'" :aria-pressed="props.timelineMaximized" aria-controls="replay-upper-panel" @click="emit('toggle-maximize')"><Minimize2 v-if="props.timelineMaximized" :size="16" /><Maximize2 v-else :size="16" /></button>
    </div>
    <div class="timeline-overview-strip">
      <canvas ref="overviewCanvas" class="timeline-overview" height="34" role="img" :aria-label="`${store.overviewMetric === 'density' ? '全局任务密度' : '全局任务利用率'}与可视窗口，可拖动边缘缩放`" :aria-busy="store.overviewActivityLoading" @pointerdown="overviewDown" @pointermove="overviewMove" @pointerup="overviewUp" @pointercancel="overviewUp" @pointerleave="overviewHover = null" />
      <div class="timeline-overview-controls">
        <div v-if="store.supportsCu" class="overview-metric-switch" role="group" aria-label="概览指标" :title="overviewMetricTitle">
          <span class="overview-metric-thumb" :class="{ right: store.overviewMetric === 'density' }" aria-hidden="true" />
          <button type="button" class="overview-metric-option" :class="{ active: store.overviewMetric === 'utilization' }" :aria-pressed="store.overviewMetric === 'utilization'" @click="store.overviewMetric = 'utilization'">任务利用率</button>
          <button type="button" class="overview-metric-option" :class="{ active: store.overviewMetric === 'density' }" :aria-pressed="store.overviewMetric === 'density'" @click="store.overviewMetric = 'density'">任务密度</button>
        </div>
        <span v-else class="overview-metric-single" :title="overviewMetricTitle">任务密度</span>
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
      <canvas ref="overlay" class="timeline-overlay" :class="{ panning, 'over-track-titles': overTrackTitles && !panning }" :aria-busy="store.zooming || store.panningViewport" role="img" aria-label="轨道与任务时间轴。左键拖动框选，右键拖动平移，W 在鼠标处放大，S 在鼠标处缩小，A 向左平移，D 向右平移。点击事件定位到鼠标对应时间。" @pointerdown="pointerDown" @pointermove="pointerMove" @pointerup="pointerUp" @pointercancel="pointerUp" @pointerleave="pointerLeave" @dblclick="doubleClick" @wheel.prevent="wheel" @contextmenu.prevent />
      <div ref="scroller" class="timeline-vertical-scroller" @scroll="scroll" @wheel.prevent="wheel" @pointerdown="stopMotion"><div :style="{ height: `${layout.totalHeight}px` }" /></div>
      <div v-if="contextMenu && contextMenuState" ref="menuElement" class="timeline-context-menu" role="menu" :aria-label="`${contextMenuState.filename} 时间轴菜单`" :style="contextMenuStyle" @contextmenu.prevent @pointerdown.stop>
        <div class="timeline-context-menu-caption"><strong :title="contextMenuState.filename" :style="{ borderLeftColor: contextMenuState.color }">{{ contextMenuState.filename }}</strong><span>{{ formatTime(contextMenu.time, 2) }}</span></div>
        <template v-if="contextMenuState.canRange">
          <div class="timeline-context-menu-section"><span>选区</span></div>
          <button v-if="contextMenuState.canRange" type="button" role="menuitem" class="timeline-context-menu-item range-action" @click="createRangeBookmarksFromMenu"><Bookmark :size="14" /><span>在当前选区两侧标记书签</span></button>
          <button v-if="contextMenuState.canRange" type="button" role="menuitem" class="timeline-context-menu-item range-action" @click="highlightRangeFromMenu"><Focus :size="14" /><span>高亮选区内区块</span></button>
          <button v-if="contextMenuState.canRange" type="button" role="menuitem" class="timeline-context-menu-item range-action" @click="zoomToSelectionFromMenu"><Expand :size="14" /><span>缩放到选区</span></button>
          <button type="button" role="menuitem" class="timeline-context-menu-item range-action" @click="analyzeSelectionFromMenu"><Sparkles :size="14" /><span>AI 分析</span></button>
        </template>
        <div v-if="contextMenuState.canSelect" class="timeline-context-menu-section"><span>区块</span></div>
        <button v-if="contextMenuState.canSelect" type="button" role="menuitem" class="timeline-context-menu-item block-action" @click="createSelectionFromMenu"><Focus :size="14" /><span>以当前区块创建选区</span></button>
        <button v-if="contextMenuState.canBookmarkBlock" type="button" role="menuitem" class="timeline-context-menu-item block-action" @click="createBookmarksFromMenu"><Bookmark :size="14" /><span>在当前区块两侧标记书签</span></button>
        <button v-if="contextMenuState.canBookmarkBlock" type="button" role="menuitem" class="timeline-context-menu-item block-action" @click="zoomToBlockFromMenu"><Expand :size="14" /><span>缩放到区块</span></button>
        <button v-if="contextMenuState.canSelect" type="button" role="menuitem" class="timeline-context-menu-item block-action" @click="copyOperatorNameFromMenu"><Copy :size="14" /><span>复制名称</span></button>
        <div class="timeline-context-menu-section"><span>对齐</span></div>
        <button v-if="contextMenuState.canSetPoint" type="button" role="menuitem" class="timeline-context-menu-item align-action" @click="setAnchorFromMenu"><Anchor :size="14" /><span>设为锚定点</span></button>
        <button v-if="contextMenuState.canAlign" type="button" role="menuitem" class="timeline-context-menu-item align-action" title="把当前时间点对齐到锚定点" @click="alignFromMenu"><AlignHorizontalDistributeCenter :size="14" /><span>对齐锚定点</span><kbd v-if="store.anchor">{{ formatTime(store.anchor.time, 2) }}</kbd></button>
        <button v-if="contextMenuState.canAlignBlockToPoint" type="button" role="menuitem" class="timeline-context-menu-item align-action" title="把当前区块的开始位置对齐到锚定点" @click="alignBlockToAnchorPointFromMenu"><AlignHorizontalDistributeCenter :size="14" /><span>当前区块对齐到锚定点</span><kbd v-if="store.anchor">{{ formatTime(store.anchor.time, 2) }}</kbd></button>
        <button v-if="contextMenuState.canAlignPointToBlock" type="button" role="menuitem" class="timeline-context-menu-item align-action" title="把当前时间点对齐到锚定区块的开始位置" @click="alignPointToAnchorBlockFromMenu"><AlignHorizontalDistributeCenter :size="14" /><span>对齐到锚定区块</span><kbd v-if="store.anchorBlock">{{ formatTime(store.anchorBlock.start, 2) }}</kbd></button>
        <button v-if="contextMenuState.canSetBlock" type="button" role="menuitem" class="timeline-context-menu-item align-action" @click="setAnchorBlockFromMenu"><Anchor :size="14" /><span>设为锚定区块</span></button>
        <button v-if="contextMenuState.canAlignBlock" type="button" role="menuitem" class="timeline-context-menu-item align-action" title="把当前区块的开始位置对齐到锚定区块" @click="alignToAnchorBlockFromMenu"><AlignHorizontalDistributeCenter :size="14" /><span>当前区块对齐到锚定区块</span><kbd v-if="store.anchorBlock">{{ formatTime(store.anchorBlock.start, 2) }}</kbd></button>
        <button type="button" role="menuitem" class="timeline-context-menu-item align-action" :disabled="!contextMenuState.canReset" @click="resetAnchorFromMenu"><RotateCcw :size="14" /><span>{{ store.anchorBlock ? '删除锚定区块并重置所有文件时间线' : '删除锚定点并重置所有文件时间线' }}</span></button>
        <div v-if="contextMenuState.canRestoreHighlights" class="timeline-context-menu-divider" />
        <button v-if="contextMenuState.canRestoreHighlights" type="button" role="menuitem" class="timeline-context-menu-item" @click="restoreAllHighlights"><RotateCcw :size="14" /><span>恢复所有区块高亮</span></button>
      </div>
      <div v-if="querying" class="timeline-query-loading"><LoaderCircle :size="12" class="spin" />更新窗口</div>
      <div v-if="tooltip && !gesture" class="canvas-tooltip timeline-tooltip" :style="tooltip.position">
        <strong>{{ tooltip.label }}</strong><span v-if="tooltip.description">{{ tooltip.description }}</span><small v-if="tooltip.note">{{ tooltip.note }}</small>
      </div>
      <div v-if="!store.displayedSources.length && !store.loading" class="timeline-empty"><Focus :size="27" /><span>{{ store.sources.length ? '在左侧勾选要显示的文件' : '导入 trace，开始探索推理过程' }}</span></div>
    </div>
    <div class="timeline-footer"><span><span class="tiny-dot" />{{ store.rows.length }} 条展示轨道<span class="footer-dot">·</span><span class="timeline-mode">{{ dense ? '密度聚合' : '原始区间' }}</span></span><span>W / S 缩放<span class="footer-dot">·</span>A / D 平移<span class="footer-dot">·</span>右键 拖动<span class="footer-dot">·</span>左键 框选</span></div>
    <Teleport to="body">
      <div v-if="rankMenuOpen" ref="rankMenuElement" class="rank-filter-panel" role="dialog" aria-label="计算卡 Rank 过滤" :style="rankFilterStyle" @contextmenu.prevent @pointerdown.stop>
        <div class="rank-filter-column rank-filter-files">
          <div class="rank-filter-heading"><span>各文件 Rank</span></div>
          <div class="rank-filter-file-list" role="group" aria-label="按文件选择 Rank">
            <div v-for="group in store.rankFilterGroups" :key="group.sourceId" class="rank-filter-file">
              <span class="rank-filter-filename" :title="group.filename" :style="{ borderLeftColor: store.sourceColor(group.sourceId) }">{{ group.filename }}</span>
              <div class="rank-filter-chips">
                <button v-for="device in group.devices" :key="device.id" type="button" class="rank-filter-chip" :class="{ active: !store.deviceFilterActive || store.selectedDeviceIds.has(device.id) }" :aria-pressed="!store.deviceFilterActive || store.selectedDeviceIds.has(device.id)" :aria-label="`${group.filename} ${device.label}`" :title="device.title" @click="store.toggleDeviceFilter(device.id)">{{ device.label }}</button>
              </div>
            </div>
          </div>
        </div>
        <div class="rank-filter-column">
          <div class="rank-filter-heading"><span>统一 Rank</span></div>
          <div class="rank-filter-options" role="group" aria-label="统一 Rank">
            <button type="button" class="rank-filter-option" :class="{ active: !store.deviceFilterActive }" :aria-pressed="!store.deviceFilterActive" @click="store.clearRankFilter()">所有 Rank</button>
            <button v-for="rank in store.timelineRankOptions" :key="rank" type="button" class="rank-filter-option" :class="{ active: store.timelineRankFilter === rank }" :aria-pressed="store.timelineRankFilter === rank" @click="store.selectRankFilter(rank)">Rank {{ rank }}</button>
          </div>
        </div>
      </div>
    </Teleport>
  </section>
</template>
