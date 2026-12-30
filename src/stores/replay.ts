import { computed, inject, markRaw, onScopeDispose, provide, reactive, ref, shallowRef, watch, type InjectionKey } from 'vue'
import { defineStore, storeToRefs, type Pinia } from 'pinia'
import { ComputeModelRegistry } from '../core/registry'
import { WorkerTraceSource } from '../core/worker-source'
import { clampTime, duration, fitRange, formatTime, OVERVIEW_BUCKETS, timeBuckets } from '../core/time'
import { persistProject } from '../core/project'
import { defaultPlaybackSpeed, playbackSpeeds, stepPlaybackSpeed } from '../core/playback-speed'
import { readHistoryFile } from '../core/file-history'
import { isDesktopHost, mayUseNativeEngine, startNativeEngine } from '../core/engine-preference'
import { useFileHistoryStore } from './file-history'
import type { OptimizationReport } from '../ai/optimization-report'
import { workspaceHost } from '../host'
import type { ActivityBin, Bookmark, ComputeModelId, DeviceStageTrack, ImportProgress, NameExcludes, ProjectSnapshot, RangeStatistics, RawTrack, ReplayDataSource, ReplayDensity, ReplayEvent, TimelineRow, TimeRange } from '../core/types'
import { IntervalIndex } from '../engine/interval-index'
import { LatestQuery } from '../engine/latest-query'
import { PlaybackClock } from '../engine/playback-clock'
import { ViewportZoom } from '../engine/viewport-zoom'
import { ViewportPan } from '../engine/viewport-pan'
import { MegakernelModel } from '../models/megakernel'
import { MonokernelModel } from '../models/monokernel'
import { DefaultModel } from '../models/default'
import { trackRows } from '../engine/track-tree'
import { TimelineCache } from '../engine/timeline-cache'

const modes = new ComputeModelRegistry().register(new MegakernelModel()).register(new DefaultModel()).register(new MonokernelModel())
// 文件色标：按来源顺序分配，避开算子语义色（wait/gap）与浅色主题的蓝色强调色；
// 相邻色相跨度保持较大，避免相邻文件颜色接近。
const sourceColorPalette = ['#f06a3a', '#8a6cff', '#e0b23a', '#35b57d', '#f04f86', '#c47a45', '#9fb83a', '#c964d8']
const fallbackSourceColor = '#6b7a91'

const isHipStream = (stage: DeviceStageTrack) => /^HIP stream\b/i.test(stage.name)
function stageOrder({ name }: DeviceStageTrack): number {
  const label = name.trim()
  const launch = /^K(\d+)[\s_-]+launch(?:es)?\b/i.exec(label)
  if (launch) return Number(launch[1]) + 1
  return /^(?:K\d+[\s_-]+)?grid(?:[\s_-]|$)/i.test(label) ? Number.MAX_SAFE_INTEGER : 0
}

function setupReplay() {
  const sources = shallowRef<ReplayDataSource[]>([])
  const computeModelId = ref<ComputeModelId>('default')
  const supportsCu = computed(() => computeModelId.value === 'megakernel' || computeModelId.value === 'monokernel')
  const computeModelLabel = computed(() => computeModelId.value === 'megakernel' ? 'Megakernel' : computeModelId.value === 'monokernel' ? 'Monokernel' : '默认')
  const sourceParserId = ref('perfetto')
  const history = useFileHistoryStore()
  const { files: historyFiles, loading: historyLoading } = storeToRefs(history)
  const ui = reactive({
    replayInfoExpanded: false,
    bookmarksExpanded: false,
    sessionExpanded: true,
    historyExpanded: true,
    fileSplitRatio: null as number | null,
    timelineScrollTop: 0,
    upperRatio: null as number | null,
    restoreUpperRatio: null as number | null,
    aiReport: null as OptimizationReport | null,
    aiExpanded: undefined as number | undefined,
    utilizationScope: 'full' as 'full' | 'selection',
    utilizationSort: 'cu' as 'cu' | 'descending' | 'ascending',
    inspectorTab: 'details' as 'details' | 'range' | 'search',
    lastPreset: playbackSpeeds.indexOf(defaultPlaybackSpeed),
  })
  const selectedSourceIds = ref(new Set<string>())
  // 资源矩阵默认折叠为缩略视图：仅记录用户主动展开的设备，新载入设备天然折叠。
  const expandedDevices = ref(new Set<string>())
  const compactDevices = computed(() => new Set(devices.value.filter(device => !expandedDevices.value.has(device.id)).map(device => device.id)))
  const timelineFocus = shallowRef<{ sourceId: string; trackId?: number; eventDepth?: number } | null>(null)
  const loading = ref(false)
  const progress = ref<ImportProgress>({ stage: '', fraction: 0 })
  const currentTime = ref(0n)
  const playing = ref(false)
  const buffering = ref(false)
  const speed = ref(defaultPlaybackSpeed)
  const viewport = ref<TimeRange>({ start: 0n, end: 1n })
  const zooming = ref(false)
  const panningViewport = ref(false)
  let zoomPointer: number | null = null
  const selection = ref<TimeRange | null>(null)
  const looping = ref(false)
  const following = ref(true)
  const spaceHeld = ref(false)
  const spaceUsed = ref(false)
  const selectedEvent = shallowRef<ReplayEvent | null>(null)
  const selectedCuId = ref<string | null>(null)
  // 计算卡过滤：按设备 id 集合统一驱动上方视图、检索、统计与时间轴；空集合表示所有 Rank。
  const selectedDeviceIds = ref<Set<string>>(new Set())
  const deviceFilterActive = computed(() => selectedDeviceIds.value.size > 0)
  const eventArgs = ref<Record<string, string>>({})
  const activeEvents = shallowRef<ReplayEvent[]>([])
  const overview = shallowRef<ReplayDensity[]>([])
  let initialOverviewPending = false
  const overviewMetric = ref<'density' | 'utilization'>('density')
  const overviewActivity = shallowRef<ActivityBin[]>([])
  const overviewActivityLoading = ref(false)
  const overviewActivityError = ref<string | null>(null)
  const bookmarks = ref<Bookmark[]>([])
  // 多文件对齐锚点：记录在任意文件上选定的时间点，其余文件按该点整体偏移。
  const anchor = ref<{ sourceId: string; time: bigint } | null>(null)
  const anchorBlock = ref<{ sourceId: string; start: bigint; end: bigint } | null>(null)
  const expandedGroups = ref(new Set<string>())
  const collapsedTracks = ref(new Set<string>())
  const searchText = ref('')
  const searchResults = shallowRef<ReplayEvent[]>([])
  const searching = ref(false)
  const selectionStats = shallowRef<RangeStatistics | null>(null)
  const statisticsLoading = ref(false)
  const toast = ref<{ message: string; kind: 'error' | 'info' } | null>(null)
  const activeView = ref<'resources' | 'tasks' | 'utilization' | 'analysis' | 'metrics' | 'ai'>('tasks')
  const pendingProject = shallowRef<ProjectSnapshot | null>(null)
  const trackCache = new Map<string, RawTrack[]>()
  const timelineCache = markRaw(new TimelineCache())
  watch(sources, models => timelineCache.retain(models), { flush: 'sync' })
  const clock = markRaw(new PlaybackClock())
  clock.setSpeed(defaultPlaybackSpeed)
  let disposed = false
  let projectGeneration = 0
  const openingSources = new Set<WorkerTraceSource>()
  let importAbort: AbortController | null = null
  let importActive = false
  const importQueue: Array<{ files: File[]; replace: boolean; resolve: () => void }> = []
  let loadGeneration = 0
  let activeGeneration = 0
  let activeVersion = 0
  let stepVersion = 0
  let eventArgsVersion = 0
  let activeTarget: bigint | null = null
  let activeLoading = false
  let activeCache: { range: TimeRange; index: IntervalIndex<ReplayEvent> } | null = null
  let toastTimer: ReturnType<typeof setTimeout> | null = null
  let searchVersion = 0
  const statisticsQuery = new LatestQuery<RangeStatistics>(result => {
    selectionStats.value = result
    statisticsLoading.value = false
  }, error => {
    notify(String(error), 'error')
    statisticsLoading.value = false
  })
  onScopeDispose(dispose)
  let overviewVersion = 0
  let overviewActivityVersion = 0

  clock.subscribe(value => { currentTime.value = value.time; playing.value = value.playing; buffering.value = value.buffering; speed.value = value.speed })
  const bounds = computed<TimeRange>(() => sources.value.length ? { start: sources.value.reduce((result, source) => source.range.start < result ? source.range.start : result, sources.value[0]!.range.start), end: sources.value.reduce((result, source) => source.range.end > result ? source.range.end : result, sources.value[0]!.range.end) } : { start: 0n, end: 1n })
  const viewportZoom = markRaw(new ViewportZoom(() => viewport.value, () => bounds.value, range => { viewport.value = range }, active => { zooming.value = active }))
  const viewportPan = markRaw(new ViewportPan(() => viewport.value, () => bounds.value, range => { viewport.value = range }, active => { panningViewport.value = active }))
  watch(bounds, stopZoom, { flush: 'sync' })
  const totalEvents = computed(() => sources.value.reduce((result, source) => result + source.source.metadata.eventCount, 0))
  const selectedSources = computed(() => sources.value.filter(source => selectedSourceIds.value.has(source.source.metadata.id)))
  const sourceDevices = (source: ReplayDataSource) => source.devices ?? (source.device ? [source.device] : [])
  const displayedSources = computed(() => selectedSources.value.filter(source => !deviceFilterActive.value || sourceDevices(source).some(device => selectedDeviceIds.value.has(device.id))))
  const devices = computed(() => selectedSources.value.flatMap(sourceDevices))
  const cus = computed(() => devices.value.flatMap(device => device.cus))
  const displayedDevices = computed(() => deviceFilterActive.value ? devices.value.filter(device => selectedDeviceIds.value.has(device.id)) : devices.value)
  const sourceColorMap = computed(() => new Map(sources.value.map((source, index) => [source.source.metadata.id, sourceColorPalette[index % sourceColorPalette.length]!])))
  const sourceColorByFingerprintMap = computed(() => new Map(sources.value.map(source => [source.source.metadata.fingerprint, sourceColorMap.value.get(source.source.metadata.id)!])))
  const deviceColorMap = computed(() => {
    const map = new Map<string, string>()
    for (const source of sources.value) {
      const color = sourceColorMap.value.get(source.source.metadata.id)!
      for (const device of sourceDevices(source)) map.set(device.id, color)
    }
    return map
  })
  function sourceColor(sourceId: string): string { return sourceColorMap.value.get(sourceId) ?? fallbackSourceColor }
  function sourceColorByFingerprint(fingerprint: string): string | undefined { return sourceColorByFingerprintMap.value.get(fingerprint) }
  function deviceColor(deviceId: string): string { return deviceColorMap.value.get(deviceId) ?? fallbackSourceColor }
  // 轨道 ID 仅在各自来源内唯一：逐文件 Rank 组合时必须按来源分别计算轨道过滤集合，
  // 否则把不同文件的轨道 ID 合并后会误放开同 ID 的其他 Rank 轨道。
  const activeTrackIdsBySource = computed<Map<string, number[]> | null>(() => {
    if (!deviceFilterActive.value) return null
    const result = new Map<string, number[]>()
    for (const source of displayedSources.value) {
      const tracks = new Set<number>()
      for (const device of sourceDevices(source)) {
        if (!selectedDeviceIds.value.has(device.id)) continue
        for (const cu of device.cus) for (const group of cu.groups) for (const trackId of group.trackIds) tracks.add(trackId)
        for (const stage of device.stageTracks ?? []) tracks.add(stage.id)
      }
      result.set(source.source.metadata.id, [...tracks])
    }
    return result
  })
  function trackIdsForSource(source: ReplayDataSource): number[] | undefined {
    const groups = activeTrackIdsBySource.value
    if (!groups) return undefined
    return groups.get(source.source.metadata.id) ?? []
  }
  // 资源矩阵设备折叠：单个设备切换；全部折叠 / 展开基于当前显示的设备集合。
  function toggleDeviceCompact(id: string): void {
    const next = new Set(expandedDevices.value)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    expandedDevices.value = next
  }
  function setAllDevicesCompact(compact: boolean): void {
    expandedDevices.value = compact ? new Set() : new Set(displayedDevices.value.map(device => device.id))
  }
  const totalTracks = computed(() => sources.value.reduce((total, source) => total + source.source.metadata.trackCount, 0))
  // 统一 Rank 过滤：默认 null 表示显示全部；选中某个 rank 时跨文件选中所有同 rank 设备。
  const timelineRankOptions = computed(() => {
    const ranks = new Set<number>()
    for (const device of devices.value) if (device.rank !== null) ranks.add(device.rank)
    return [...ranks].sort((left, right) => left - right)
  })
  const unifiedRankFilter = computed<number | null>(() => {
    if (!deviceFilterActive.value) return null
    const selected = devices.value.filter(device => selectedDeviceIds.value.has(device.id))
    if (!selected.length) return null
    const rank = selected[0]!.rank
    if (rank === null || selected.some(device => device.rank !== rank)) return null
    const matching = devices.value.filter(device => device.rank === rank)
    return matching.every(device => selectedDeviceIds.value.has(device.id)) ? rank : null
  })
  const timelineRankFilter = computed<number | null>({
    get: () => unifiedRankFilter.value,
    set: value => { if (value === null) clearRankFilter(); else selectRankFilter(value) },
  })
  // 右侧逐文件 Rank 列表：按已勾选文件分组，不受当前过滤结果影响，便于任意组合对比。
  const rankFilterGroups = computed(() => selectedSources.value.flatMap(source => {
    const list = sourceDevices(source)
    if (!list.length) return []
    return [{
      sourceId: source.source.metadata.id,
      filename: source.source.metadata.filename,
      devices: list.map(device => ({
        id: device.id,
        rank: device.rank,
        label: device.rank === null ? device.label : `Rank ${device.rank}`,
        title: device.rank === null ? device.label : `${device.label} · Rank ${device.rank}`,
      })),
    }]
  }))
  const rankFilterLabel = computed(() => {
    if (!deviceFilterActive.value) return '所有 Rank'
    const unified = unifiedRankFilter.value
    if (unified !== null) return `Rank ${unified}`
    return `自定义 · ${selectedDeviceIds.value.size} 项`
  })
  const rankFilterTitle = computed(() => {
    if (!deviceFilterActive.value) return '当前显示所有文件的全部 Rank；打开后可按统一 Rank 或逐文件选择'
    if (unifiedRankFilter.value !== null) return `当前统一显示 Rank ${unifiedRankFilter.value}（所有包含该 Rank 的文件）`
    const labels = selectedSources.value.flatMap(source => sourceDevices(source)
      .filter(device => selectedDeviceIds.value.has(device.id))
      .map(device => `${source.source.metadata.filename} · ${device.rank === null ? device.label : `Rank ${device.rank}`}`))
    return `自定义 Rank 过滤：${labels.join('，')}`
  })
  function selectRankFilter(rank: number): void {
    const ids = devices.value.filter(device => device.rank === rank).map(device => device.id)
    if (!ids.length) return
    selectedDeviceIds.value = new Set(ids)
  }
  function clearRankFilter(): void { selectedDeviceIds.value = new Set() }
  function selectDeviceFilter(id: string): void {
    selectedDeviceIds.value = devices.value.some(device => device.id === id) ? new Set([id]) : new Set()
  }
  function toggleDeviceFilter(id: string): void {
    if (!devices.value.some(device => device.id === id)) return
    const current = selectedDeviceIds.value
    // 全量显示时点击某个 Rank 直接定位到该设备；已有筛选时切换加入/移除，支持跨文件自由组合。
    if (!current.size) { selectedDeviceIds.value = new Set([id]); return }
    const next = new Set(current)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    selectedDeviceIds.value = next
  }
  const activeTrackCount = computed(() => new Set(activeEvents.value.map(event => `${event.sourceId}:${event.trackId}`)).size)
  const trackLabel = (sourceId: string, trackId: number) => trackCache.get(sourceId)?.find(track => track.id === trackId)?.name || `轨道 ${trackId}`
  const diagnostics = computed(() => [...new Set(sources.value.flatMap(source => source.diagnostics))])
  const activeByCu = computed(() => {
    const result = new Map<string, ReplayEvent[]>()
    for (const event of activeEvents.value) { if (!event.cuId) continue; const items = result.get(event.cuId) ?? []; items.push(event); result.set(event.cuId, items) }
    return result
  })
  const rows = computed<TimelineRow[]>(() => displayedSources.value.flatMap(source => {
    const deviceList = sourceDevices(source)
    if (!deviceList.length) return [{ id: `${source.source.metadata.id}/source`, kind: 'source' as const, label: source.source.metadata.filename, subtitle: 'Perfetto', sourceId: source.source.metadata.id, trackIds: [] }, ...trackRows(source.source.metadata.id, trackCache.get(source.source.metadata.id) ?? [], collapsedTracks.value)]
    const modeLabel = source.modelId === 'monokernel' ? 'Monokernel' : 'Megakernel'
    const result: TimelineRow[] = []
    for (const device of deviceFilterActive.value ? deviceList.filter(device => selectedDeviceIds.value.has(device.id)) : deviceList) {
      result.push({ id: device.id, kind: 'device', label: device.label, subtitle: device.rank === null ? modeLabel : `Rank ${device.rank}`, sourceId: source.source.metadata.id, trackIds: [] })
      if (source.modelId === 'monokernel') {
        const stages = device.stageTracks ?? []
        const streams = stages.filter(isHipStream)
        const streamId = `${device.id}/streams`
        const cuId = `${device.id}/cus`
        const streamsCollapsed = !expandedGroups.value.has(streamId)
        const cusCollapsed = collapsedTracks.value.has(cuId)
        const appendStage = (stage: DeviceStageTrack, treeDepth: number) => {
          const rowId = `${device.id}/stage/${stage.id}`
          const maxDepth = stage.maxDepth ?? 0
          const collapsed = !expandedGroups.value.has(rowId)
          result.push({ id: rowId, kind: 'track', label: stage.name, subtitle: 'stage', sourceId: source.source.metadata.id, trackIds: [stage.id], treeDepth, hasChildren: maxDepth > 0, collapsed, eventDepth: maxDepth > 0 ? 0 : undefined })
          if (!collapsed) {
            // 嵌套 stage 展开：按深度拆行（depth 1..maxDepth），与默认模式轨道深度行一致。
            for (let depth = 1; depth <= maxDepth; depth++) result.push({ id: `${rowId}/depth/${depth}`, kind: 'track', label: `深度 ${depth}`, subtitle: `#${stage.id}`, sourceId: source.source.metadata.id, trackIds: [stage.id], treeDepth: treeDepth + 1, eventDepth: depth })
          }
        }
        const orderedStages = stages.filter(stage => !isHipStream(stage))
          .sort((left, right) => stageOrder(left) - stageOrder(right))
        for (const stage of orderedStages) appendStage(stage, 0)
        if (streams.length) {
          result.push({ id: streamId, kind: 'track', label: 'HIP stream', subtitle: String(streams.length), sourceId: source.source.metadata.id, trackIds: [], treeDepth: 0, hasChildren: true, collapsed: streamsCollapsed })
          if (!streamsCollapsed) for (const stream of streams) appendStage(stream, 1)
        }
        result.push({ id: cuId, kind: 'track', label: 'CU', subtitle: String(device.cus.length), sourceId: source.source.metadata.id, trackIds: [], treeDepth: 0, hasChildren: true, collapsed: cusCollapsed })
        if (cusCollapsed) continue
      }
      for (const cu of device.cus) for (const group of cu.groups) {
        result.push({ id: group.id, kind: 'group', label: `CU ${String(cu.index).padStart(2, '0')}`, subtitle: source.modelId === 'monokernel' ? 'occupancy' : `group_${group.index}`, sourceId: source.source.metadata.id, cuId: cu.id, groupId: group.id, trackIds: group.trackIds })
        if (expandedGroups.value.has(group.id)) for (const trackId of group.trackIds) {
          const track = trackCache.get(source.source.metadata.id)?.find(track => track.id === trackId)
          result.push({ id: `${group.id}/track/${trackId}`, kind: 'track', label: track?.name || `轨道 ${trackId}`, subtitle: `#${trackId}`, sourceId: source.source.metadata.id, cuId: cu.id, groupId: group.id, trackIds: [trackId] })
        }
      }
    }
    return result
  }))

  function notify(message: string, kind: 'error' | 'info' = 'info'): void {
    if (disposed) return
    if (toastTimer) clearTimeout(toastTimer)
    toast.value = { message, kind }
    toastTimer = setTimeout(() => { toast.value = null }, kind === 'error' ? 12000 : 4500)
  }
  function reset(): void {
    initialOverviewPending = false
    stopZoom()
    clock.pause()
    activeGeneration++
    activeTarget = null
    activeCache = null
    for (const source of sources.value) source.source.close()
    sources.value = []
    selectedSourceIds.value = new Set()
    clock.configure({ start: 0n, end: 1n })
    viewport.value = { start: 0n, end: 1n }
    trackCache.clear()
    activeEvents.value = []
    overview.value = []
    overviewActivityVersion++
    overviewActivity.value = []
    overviewActivityLoading.value = false
    overviewActivityError.value = null
    selectedEvent.value = null
    selectedCuId.value = null
    selectedDeviceIds.value = new Set()
    timelineFocus.value = null
    eventArgs.value = {}
    selection.value = null
    ui.aiReport = null
    ui.utilizationScope = 'full'
    bookmarks.value = []
    anchor.value = null
    anchorBlock.value = null
    searchResults.value = []
    searchText.value = ''
    searchVersion++
    statisticsQuery.cancel()
    overviewVersion++
    searching.value = false
    statisticsLoading.value = false
    selectionStats.value = null
    expandedGroups.value = new Set()
    collapsedTracks.value = new Set()
    looping.value = false
    clock.setLoop(null)
    clock.setBuffering(false)
    pendingProject.value = null
    projectGeneration++
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    timelineCache.clear()
    loadGeneration++
    projectGeneration++
    activeGeneration++
    overviewVersion++
    overviewActivityVersion++
    searchVersion++
    activeTarget = null
    importAbort?.abort()
    for (const source of openingSources) source.close()
    openingSources.clear()
    while (importQueue.length) importQueue.shift()!.resolve()
    statisticsQuery.cancel()
    if (toastTimer) clearTimeout(toastTimer)
    stopZoom()
    clock.dispose()
    for (const model of sources.value) model.source.close()
    sources.value = []
    selectedEvent.value = null
    trackCache.clear()
    activeCache = null
  }
  function releaseViewCache(): void {
    timelineCache.suspend()
    activeGeneration++
    activeTarget = null
    activeCache = null
  }

  async function initialize(): Promise<void> {
    if (sources.value.length) {
      if (!activeCache && !activeEvents.value.length) void refreshActive(currentTime.value)
      return
    }
    // 计算模式默认记住上一次的选择；localStorage 不可用时保持 'default'。
    try {
      const saved = localStorage.getItem('visualstream.computeModel')
      if (saved === 'default' || saved === 'megakernel' || saved === 'monokernel') {
        computeModelId.value = saved
        // 恢复上次计算模式时保持与 configureMode 一致的默认视图与总览指标。
        activeView.value = saved === 'default' ? 'tasks' : 'resources'
        overviewMetric.value = saved === 'default' ? 'density' : 'utilization'
      }
    } catch {}
    try { await history.initialize() }
    catch { notify('无法读取本机历史文件，仍可直接导入记录。', 'error') }
  }

  function configureMode(id: ComputeModelId): void {
    computeModelId.value = id
    try { localStorage.setItem('visualstream.computeModel', id) } catch {}
    activeView.value = id === 'default' ? 'tasks' : 'resources'
    overviewMetric.value = id === 'default' ? 'density' : 'utilization'
    expandedGroups.value = new Set()
    collapsedTracks.value = new Set()
    clearRankFilter()
    ui.timelineScrollTop = 0
    pendingProject.value = null
  }
  async function setComputeModel(id: ComputeModelId): Promise<boolean> {
    if (disposed || loading.value) return false
    if (id === computeModelId.value) return true
    const mode = modes.get(id)
    if (!sources.value.length) { configureMode(id); return true }
    const generation = ++loadGeneration
    const previousTime = currentTime.value
    const previousViewport = { ...viewport.value }
    clock.pause()
    stopZoom()
    loading.value = true
    progress.value = { stage: `切换计算模式 · ${id === 'default' ? '默认' : id === 'monokernel' ? 'Monokernel' : 'Megakernel'}`, fraction: 0.4 }
    try {
      const models = await Promise.all(sources.value.map(async previous => {
        const model = await mode.build(previous.source)
        model.offset = previous.offset
        return markRaw(model)
      }))
      if (generation !== loadGeneration) return false
      activeGeneration++
      activeTarget = null
      activeCache = null
      overviewVersion++
      overviewActivityVersion++
      overview.value = []
      overviewActivity.value = []
      overviewActivityLoading.value = false
      overviewActivityError.value = null
      selectedEvent.value = null
      selectedCuId.value = null
      selectedDeviceIds.value = new Set()
      eventArgs.value = {}
      configureMode(id)
      sources.value = models
      clock.configure(bounds.value)
      clock.setLoop(looping.value ? selection.value : null)
      seek(previousTime)
      setViewport(previousViewport)
      await refreshOverview()
      if (generation !== loadGeneration) return false
      notify(`已切换为${computeModelLabel.value}计算模式`)
      return true
    } catch (error) {
      if (generation === loadGeneration) notify(`无法切换计算模式：${error instanceof Error ? error.message : String(error)}`, 'error')
      return false
    } finally {
      if (generation === loadGeneration) { loading.value = false; void refreshActive(currentTime.value, true) }
    }
  }

  // 逐个拖入文件时按先进先出排队，避免后一个文件中断尚未完成的解析。
  function importFiles(files: File[], replace = false): Promise<void> {
    if (disposed || !files.length) return Promise.resolve()
    if (replace) {
      // 替换模式丢弃尚未开始的排队请求，保留当前正在执行的批次不中断。
      while (importQueue.length) importQueue.shift()!.resolve()
    }
    return new Promise<void>(resolve => {
      importQueue.push({ files, replace, resolve })
      if (!importActive) void drainImportQueue()
    })
  }
  async function drainImportQueue(): Promise<void> {
    if (importActive || disposed) return
    importActive = true
    try {
      while (importQueue.length && !disposed) {
        const job = importQueue.shift()!
        try { await runImport(job.files, job.replace) }
        finally { job.resolve() }
      }
    } finally {
      importActive = false
      if (importQueue.length && !disposed) void drainImportQueue()
    }
  }
  async function runImport(files: File[], replace: boolean): Promise<void> {
    if (disposed) return
    for (const source of openingSources) source.close()
    openingSources.clear()
    importAbort = new AbortController()
    const controller = importAbort
    const generation = ++loadGeneration
    const oldTime = currentTime.value
    let added = false
    let configured = false
    const queueSuffix = () => importQueue.length ? ` · 排队 ${importQueue.length} 个批次` : ''
    const configureImported = () => {
      configurePlayback(replace ? bounds.value.start : oldTime)
      viewport.value = { ...bounds.value }
      configured = true
    }
    if (replace) reset()
    clock.pause()
    loading.value = true
    progress.value = { stage: `导入 ${files[0]!.name}${queueSuffix()}`, fraction: 0 }
    // 解析后端按文件大小决定：设置「自动」时大文件走原生 Trace Processor（仅桌面版）；
    // 原生启动失败自动回落 WASM，不影响导入。小文件走 WASM 时不做任何宿主探测，保持原导入路径。
    try {
      for (const [index, file] of files.entries()) {
        let nativePort: number | undefined
        if (mayUseNativeEngine(file.size) && await isDesktopHost()) {
          progress.value = { stage: `导入 ${index + 1}/${files.length} · ${file.name} · 启动原生引擎${queueSuffix()}`, fraction: 0 }
          try { nativePort = await startNativeEngine() }
          catch (error) {
            if (generation === loadGeneration) notify(`原生 Trace Processor 启动失败，已回退浏览器 WASM 引擎：${error instanceof Error ? error.message : String(error)}`, 'error')
          }
        }
        const source = await WorkerTraceSource.open(file, value => {
          if (generation !== loadGeneration) return
          const suffix = queueSuffix()
          progress.value = suffix ? { ...value, stage: `${value.stage}${suffix}` } : value
        }, controller.signal, sourceParserId.value, nativePort)
        if (generation !== loadGeneration) { source.close(); return }
        const existing = sources.value.find(existing => existing.source.metadata.fingerprint === source.metadata.fingerprint)
        if (existing) { source.close(); selectedSourceIds.value.add(existing.source.metadata.id); selectedDeviceIds.value = new Set(); notify(`文件已在当前会话中：${file.name}`); continue }
        openingSources.add(source)
        try {
          const model = await modes.get(computeModelId.value).build(source)
          const tracks = await source.tracks()
          if (generation !== loadGeneration) { source.close(); return }
          openingSources.delete(source)
          trackCache.set(source.metadata.id, tracks)
          sources.value = [...sources.value, markRaw(model)]
          added = true
          selectedSourceIds.value.add(source.metadata.id)
          selectedDeviceIds.value = new Set()
          try {
            await history.remember(file, source.metadata.fingerprint, source.metadata.parserId, computeModelId.value)
          } catch { notify(`文件已导入，但无法保存到历史记录：${file.name}`, 'error') }
        } catch (error) { source.close(); throw error }
        finally { openingSources.delete(source) }
        if (generation !== loadGeneration) return
      }
      if (!sources.value.length) return
      configureImported()
      initialOverviewPending = true
      overviewVersion++
      overview.value = []
      if (pendingProject.value) applyPendingProject()
      else notify(`已载入 ${sources.value.length} 个来源 · ${supportsCu.value ? `${cus.value.length} 个 CU` : `${totalTracks.value} 条原始轨道`} · ${totalEvents.value.toLocaleString()} 个事件`)
    } catch (error) {
      if (generation === loadGeneration && !controller.signal.aborted) {
        if (added && !configured) { configureImported(); void refreshOverview() }
        notify(error instanceof Error ? error.message : String(error), 'error')
      }
    }
    finally {
      if (generation === loadGeneration) {
        importAbort = null
        if (importQueue.length && !disposed) {
          progress.value = { stage: `排队中 · 还有 ${importQueue.length} 个批次`, fraction: 0 }
        } else {
          loading.value = false
          progress.value = { stage: '', fraction: 1 }
          void refreshActive(currentTime.value, true)
        }
      }
    }
  }

  function cancelImport(): void {
    importAbort?.abort()
    for (const source of openingSources) source.close()
    openingSources.clear()
    while (importQueue.length) importQueue.shift()!.resolve()
    loadGeneration++
    projectGeneration++
    pendingProject.value = null
    loading.value = false
    progress.value = { stage: '', fraction: 0 }
    clock.setBuffering(false)
    if (sources.value.length) { configurePlayback(currentTime.value); fit(); void refreshOverview(); void refreshActive(currentTime.value, true) }
    notify('导入已取消')
  }

  function focusSource(id: string): void {
    const source = sources.value.find(source => source.source.metadata.id === id)
    if (!source) return
    if (!selectedSourceIds.value.has(id)) { notify('请先勾选该文件，再定位到时间轴'); return }
    if (!displayedSources.value.includes(source)) clearRankFilter()
    timelineFocus.value = { sourceId: id }
  }
  function toggleSource(id: string): void {
    if (selectedSourceIds.value.has(id)) selectedSourceIds.value.delete(id)
    else selectedSourceIds.value.add(id)
    selectedDeviceIds.value = new Set()
  }
  function selectAllSources(selected: boolean): void {
    selectedSourceIds.value = new Set(selected ? sources.value.map(source => source.source.metadata.id) : [])
    selectedDeviceIds.value = new Set()
  }
  async function openHistory(fingerprint: string): Promise<void> {
    if (disposed || loading.value) return
    const existing = sources.value.find(source => source.source.metadata.fingerprint === fingerprint)
    if (existing) { selectedSourceIds.value.add(existing.source.metadata.id); selectedDeviceIds.value = new Set(); return }
    const history = historyFiles.value.find(file => file.fingerprint === fingerprint)
    if (!history) return
    const generation = ++loadGeneration
    loading.value = true
    progress.value = { stage: `读取历史文件 · ${history.filename}`, fraction: 0 }
    try {
      const file = await readHistoryFile(fingerprint)
      if (disposed || generation !== loadGeneration) return
      if (!file) throw new Error('历史文件已不存在，请重新导入原文件。')
      sourceParserId.value = history.parserId
      // 点击历史文件按上次打开成功的计算模式导入；导入失败时提示由 importFiles 内部处理。
      const modelId = history.computeModelId as ComputeModelId
      if (modelId === 'default' || modelId === 'megakernel' || modelId === 'monokernel') {
        if (modelId !== computeModelId.value) { configureMode(modelId); try { localStorage.setItem('visualstream.computeModel', modelId) } catch {} }
      }
      await importFiles([file])
    } catch (error) { if (generation === loadGeneration) notify(error instanceof Error ? error.message : String(error), 'error') }
    finally { if (generation === loadGeneration) { loading.value = false; progress.value = { stage: '', fraction: 1 } } }
  }
  async function removeHistory(fingerprint: string): Promise<void> {
    try {
      await history.remove(fingerprint)
    } catch (error) { notify(`无法移除历史文件：${error instanceof Error ? error.message : String(error)}`, 'error') }
  }
  async function clearHistory(): Promise<void> {
    try {
      await history.clearAll()
      notify('已移除全部历史文件')
    } catch (error) { notify(`无法移除全部历史文件：${error instanceof Error ? error.message : String(error)}`, 'error') }
  }

  watch([displayedSources, currentTime], ([models, time], [previousModels]) => {
    if (models !== previousModels) {
      activeGeneration++
      activeTarget = null
      activeCache = null
      activeEvents.value = []
      const visible = new Set(models.map(source => source.source.metadata.id))
      if (selectedEvent.value && (!visible.has(selectedEvent.value.sourceId) || (deviceFilterActive.value && (!selectedEvent.value.deviceId || !selectedDeviceIds.value.has(selectedEvent.value.deviceId))))) {
        selectedEvent.value = null
        eventArgs.value = {}
      }
      if (selectedCuId.value && !displayedDevices.value.some(device => device.cus.some(cu => cu.id === selectedCuId.value))) selectedCuId.value = null
      if (!models.length) { clock.pause(); clock.setBuffering(false) }
    }
    void refreshActive(time)
  })
  watch(selectedSources, () => { if (!loading.value) void refreshOverview() })

  async function refreshOverview(): Promise<void> {
    if (initialOverviewPending) return
    const version = ++overviewVersion
    try {
      const bins = (await Promise.all(selectedSources.value.map(source => source.density({ ...source.range, buckets: OVERVIEW_BUCKETS })))).flat()
      if (version === overviewVersion) overview.value = bins
    } catch (error) { if (version === overviewVersion) notify(String(error), 'error') }
  }
  async function refreshOverviewActivity(): Promise<void> {
    if (initialOverviewPending || !supportsCu.value || !selectedSources.value.length || overviewActivityLoading.value || loading.value) return
    const version = ++overviewActivityVersion
    const range = { ...bounds.value }
    const models = [...selectedSources.value]
    overviewActivityLoading.value = true
    overviewActivityError.value = null
    try {
      const results = await Promise.all(models.map(source => source.activity(range, OVERVIEW_BUCKETS)))
      if (version !== overviewActivityVersion) return
      const bins = timeBuckets(range, OVERVIEW_BUCKETS).map(bin => ({ ...bin, busyDuration: 0n }))
      for (const result of results) for (const [index, bin] of result.entries()) bins[index]!.busyDuration += bin.busyDuration
      overviewActivity.value = bins
    } catch (error) { if (version === overviewActivityVersion) overviewActivityError.value = error instanceof Error ? error.message : String(error) }
    finally { if (version === overviewActivityVersion) overviewActivityLoading.value = false }
  }
  function loadInitialOverview(): void {
    if (!initialOverviewPending || loading.value) return
    initialOverviewPending = false
    if (overviewMetric.value === 'utilization') void refreshOverviewActivity()
    else void refreshOverview()
  }

  watch([selectedSources, overviewMetric, loading, supportsCu], ([models, metric], [previousModels, previousMetric]) => {
    if (models !== previousModels) {
      overviewActivityVersion++
      overviewActivity.value = []
      overviewActivityLoading.value = false
      overviewActivityError.value = null
    }
    if (!supportsCu.value && overviewMetric.value !== 'density') overviewMetric.value = 'density'
    if (supportsCu.value && overviewMetric.value === 'utilization') void refreshOverviewActivity()
    if (metric === 'density' && previousMetric === 'utilization' && !loading.value && !overview.value.length) void refreshOverview()
  })
  function removeSource(id: string): void {
    clock.pause()
    const time = currentTime.value
    const model = sources.value.find(source => source.source.metadata.id === id)
    model?.source.close()
    if (ui.aiReport?.items.some(item => item.operators.some(event => event.sourceId === id))) ui.aiReport = null
    if (anchor.value?.sourceId === id) anchor.value = null
    if (anchorBlock.value?.sourceId === id) anchorBlock.value = null
    sources.value = sources.value.filter(source => source.source.metadata.id !== id)
    selectedSourceIds.value.delete(id)
    trackCache.delete(id)
    activeGeneration++
    activeCache = null
    selectedDeviceIds.value = new Set()
    selectedCuId.value = null
    selectedEvent.value = null
    eventArgs.value = {}
    if (sources.value.length) { configurePlayback(time); viewport.value = { ...bounds.value }; void refreshOverview(); void refreshActive(currentTime.value, true) }
    else reset()
  }

  function publishActive(events: ReplayEvent[]): void {
    const previous = activeEvents.value
    if (previous.length !== events.length || events.some((event, index) => event !== previous[index])) activeEvents.value = events
  }
  async function refreshActive(time: bigint, force = false): Promise<void> {
    if (disposed) return
    activeVersion++
    if (!displayedSources.value.length || loading.value) { activeTarget = null; return }
    if (time === bounds.value.end) { activeTarget = null; publishActive([]); clock.setBuffering(false); return }
    if (!force && activeCache && time >= activeCache.range.start && time < activeCache.range.end) { activeTarget = null; publishActive(activeCache.index.at(time)); clock.setBuffering(false); return }
    activeTarget = time
    clock.setBuffering(true)
    if (activeLoading) return
    activeLoading = true
    try {
      while (!disposed && !loading.value && activeTarget !== null && displayedSources.value.length) {
        const target = activeTarget
        activeTarget = null
        const generation = activeGeneration
        const version = activeVersion
        const width = duration(bounds.value) / 30n > 5_000_000n ? 5_000_000n : duration(bounds.value) / 30n || 1000n
        const range = fitRange({ start: target - width / 4n, end: target + width * 3n / 4n }, bounds.value)
        const pages = await Promise.all(displayedSources.value.map(source => source.events({ ...range, trackIds: trackIdsForSource(source), limit: 250000 }))).catch(error => { if (disposed || generation !== activeGeneration || version !== activeVersion) return null; throw error })
        if (!pages) continue
        if (disposed || generation !== activeGeneration || version !== activeVersion || activeTarget !== null) continue
        if (pages.some(page => page.truncated)) throw new Error('活动窗口超过 25 万事件，请使用更小的记录或后续原生解析后端。')
        activeCache = { range, index: markRaw(new IntervalIndex(pages.flatMap(page => page.events))) }
        publishActive(activeCache.index.at(currentTime.value))
      }
    } catch (error) { clock.pause(); notify(error instanceof Error ? error.message : String(error), 'error') }
    finally { activeLoading = false; if (!disposed) { clock.setBuffering(false); if (activeTarget !== null && !loading.value) void refreshActive(activeTarget, true) } }
  }

  watch(currentTime, time => {
    if (playing.value && following.value && !zooming.value && !panningViewport.value && (time < viewport.value.start || time > viewport.value.end - duration(viewport.value) / 10n)) {
      const span = duration(viewport.value)
      setViewport({ start: time - span / 5n, end: time + span * 4n / 5n })
    }
  })
  // 活动事件始终与记录一致发布（wait/gap 显隐功能已移除）。
  function seek(time: bigint): void { stepVersion++; clock.seek(time) }
  function locateEvent(event: ReplayEvent, select = false): void {
    if (select) void selectEvent(event)
    seek(event.start)
    focusEventTrack(event)
    const span = viewport.value.end - viewport.value.start
    const center = event.start + (event.end - event.start) / 2n
    const start = center - span / 2n
    setViewport({ start, end: start + span })
  }
  function jumpToBookmark(bookmark: Bookmark): void {
    const target = clampTime(bookmark.time, bounds.value)
    const visible = target >= viewport.value.start && target <= viewport.value.end
    seek(target)
    if (!visible) {
      const span = duration(viewport.value)
      setViewport({ start: target - span / 2n, end: target + span / 2n })
    }
    if (bookmark.sourceId && sources.value.some(source => source.source.metadata.id === bookmark.sourceId)) {
      if (computeModelId.value === 'monokernel' && bookmark.trackId !== undefined) {
        focusEventTrack({ sourceId: bookmark.sourceId, trackId: bookmark.trackId, depth: bookmark.eventDepth ?? 0 })
        return
      }
      timelineFocus.value = { sourceId: bookmark.sourceId, ...(bookmark.trackId === undefined ? {} : { trackId: bookmark.trackId }), ...(bookmark.eventDepth === undefined ? {} : { eventDepth: bookmark.eventDepth }) }
    }
  }
  function configurePlayback(time: bigint): void {
    clock.configure(bounds.value)
    setSelection(selection.value)
    clock.setLoop(looping.value ? selection.value : null)
    clock.setBuffering(false)
    clock.seek(time)
  }
  function stepSpeed(direction: -1 | 1): void {
    const next = stepPlaybackSpeed(speed.value, direction)
    if (next !== speed.value) clock.setSpeed(next)
  }
  function stopZoom(): void { viewportZoom.cancel(); viewportPan.cancel() }
  function stopPan(): void { viewportPan.cancel() }
  function zoomDestination(): TimeRange | null { return viewportZoom.destination }
  function setZoomPointer(ratio: number | null): void { zoomPointer = ratio }
  function setViewport(range: TimeRange): void {
    stopZoom()
    const next = fitRange(range, bounds.value)
    if (next.start !== viewport.value.start || next.end !== viewport.value.end) viewport.value = next
  }
  function fit(): void { setViewport(bounds.value) }
  function pan(delta: bigint): void {
    viewportZoom.cancel()
    if (playing.value) following.value = false
    viewportPan.pan(delta)
  }
  function zoom(factor: number, anchor?: bigint): void {
    viewportPan.cancel()
    if (playing.value) following.value = false
    const ratio = anchor === undefined ? zoomPointer ?? 0.5 : Number(anchor - viewport.value.start) / Number(duration(viewport.value))
    viewportZoom.zoom(factor, ratio)
  }
  function zoomToRange(range: TimeRange): void {
    const margin = duration(range) / 10n || 100n
    setViewport({ start: range.start - margin, end: range.end + margin })
  }
  function zoomSelection(): void {
    const range = selection.value ?? selectedEvent.value
    if (range) zoomToRange(range)
  }
  async function selectEvent(event: ReplayEvent, focusTrack = true): Promise<void> {
    if (disposed || !displayedSources.value.some(source => source.source.metadata.id === event.sourceId)) return
    const version = ++eventArgsVersion
    selectedEvent.value = event
    selectedCuId.value = event.cuId ?? null
    if (focusTrack && !supportsCu.value) focusEventTrack(event)
    eventArgs.value = {}
    const source = sources.value.find(source => source.source.metadata.id === event.sourceId)
    if (source && event.argSetId) {
      try {
        const args = await source.source.args(event.argSetId)
        if (!disposed && version === eventArgsVersion && selectedEvent.value === event && sources.value.includes(source)) eventArgs.value = args
      } catch (error) { if (!disposed && version === eventArgsVersion && selectedEvent.value === event && sources.value.includes(source)) notify(String(error), 'error') }
    }
  }
  function selectCu(id: string, toggle = false): void {
    if (toggle && selectedCuId.value === id) {
      selectedCuId.value = null
      selectedEvent.value = null
      eventArgs.value = {}
      return
    }
    selectedCuId.value = id
    const event = activeByCu.value.get(id)?.[0]
    if (event) void selectEvent(event)
    else { selectedEvent.value = null; eventArgs.value = {} }
  }
  function locateCu(id: string, toggle = false): void {
    if (toggle && selectedCuId.value === id) { selectCu(id, true); return }
    const event = activeByCu.value.get(id)?.[0]
    if (event) locateEvent(event, true)
    else {
      revealCu(id)
      selectCu(id, toggle)
    }
  }
  function revealCu(id: string): void {
    if (computeModelId.value !== 'monokernel' || !collapsedTracks.value.size) return
    const device = displayedDevices.value.find(device => device.cus.some(cu => cu.id === id))
    if (device) collapsedTracks.value.delete(`${device.id}/cus`)
  }
  function focusEventTrack(event: Pick<ReplayEvent, 'sourceId' | 'trackId' | 'depth' | 'groupId'>): void {
    if (!supportsCu.value) {
      const tracks = trackCache.get(event.sourceId) ?? []
      const byId = new Map(tracks.map(track => [track.id, track]))
      const collapsed = new Set(collapsedTracks.value)
      const visited = new Set<number>()
      let track = byId.get(event.trackId)
      while (track && !visited.has(track.id)) {
        visited.add(track.id)
        collapsed.delete(`${event.sourceId}/track/${track.id}`)
        track = track.parentId === null ? undefined : byId.get(track.parentId)
      }
      collapsedTracks.value = collapsed
    } else if (computeModelId.value === 'monokernel') {
      const source = sources.value.find(source => source.source.metadata.id === event.sourceId)
      const cuId = source?.trackMap.get(event.trackId)?.cuId
      if (cuId) revealCu(cuId)
      else for (const device of source?.devices ?? []) {
        const stage = device.stageTracks?.find(stage => stage.id === event.trackId)
        if (!stage) continue
        if (isHipStream(stage)) expandedGroups.value.add(`${device.id}/streams`)
        if (event.depth > 0) expandedGroups.value.add(`${device.id}/stage/${stage.id}`)
        break
      }
    }
    if (supportsCu.value && event.groupId) {
      const expanded = new Set(expandedGroups.value)
      expanded.add(event.groupId)
      expandedGroups.value = expanded
    }
    timelineFocus.value = { sourceId: event.sourceId, trackId: event.trackId, ...(event.depth > 0 ? { eventDepth: event.depth } : {}) }
  }
  function toggleTrack(id: string): void {
    if (computeModelId.value === 'monokernel') timelineFocus.value = null
    if (supportsCu.value && !id.endsWith('/cus')) return toggleGroup(id)
    const next = new Set(collapsedTracks.value)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    collapsedTracks.value = next
  }
  function setTracksExpanded(expanded: boolean): void {
    if (supportsCu.value) return
    const next = new Set(collapsedTracks.value)
    for (const source of displayedSources.value) {
      const sourceId = source.source.metadata.id
      const tracks = trackCache.get(sourceId) ?? []
      const parents = new Set(tracks.filter(track => track.parentId !== null && track.parentId !== track.id).map(track => track.parentId))
      for (const track of tracks) {
        const id = `${sourceId}/track/${track.id}`
        if (expanded) next.delete(id)
        else if (parents.has(track.id) || track.maxDepth) next.add(id)
      }
    }
    collapsedTracks.value = next
  }
  function toggleGroup(id: string): void { const next = new Set(expandedGroups.value); if (next.has(id)) next.delete(id); else next.add(id); expandedGroups.value = next }
  async function step(direction: -1 | 1): Promise<void> {
    if (disposed || loading.value || !displayedSources.value.length) return
    clock.pause()
    const version = ++stepVersion
    const generation = loadGeneration
    const time = currentTime.value
    const models = displayedSources.value.map(source => ({ source, offset: source.offset, trackIds: trackIdsForSource(source) }))
    const isCurrent = () => !disposed && version === stepVersion && generation === loadGeneration && !loading.value && !playing.value && time === currentTime.value
      && models.length === displayedSources.value.length && models.every(({ source, offset, trackIds }, index) =>
        source === displayedSources.value[index] && source.offset === offset && trackIds === trackIdsForSource(source))
    try {
      const values = (await Promise.all(models.map(({ source, trackIds }) => source.boundary(time, direction, trackIds)))).filter((value): value is bigint => value !== null)
      if (!isCurrent()) return
      const next = values.reduce<bigint | null>((result, value) => result === null || (direction > 0 ? value < result : value > result) ? value : result, null)
      if (next !== null) seek(next)
    } catch (error) { if (isCurrent()) notify(String(error), 'error') }
  }
  function setSelection(range: TimeRange | null): void {
    const clipped = range ? { start: clampTime(range.start, bounds.value), end: clampTime(range.end, bounds.value) } : null
    const next = clipped && clipped.end > clipped.start ? clipped : null
    if (selection.value?.start === next?.start && selection.value?.end === next?.end) return
    selection.value = next
    ui.utilizationScope = next ? 'selection' : 'full'
    if (!selection.value) looping.value = false
    clock.setLoop(looping.value ? selection.value : null)
  }
  function playSelection(): void {
    const range = selection.value
    if (!range || loading.value || !displayedSources.value.length) return
    clock.pause()
    looping.value = true
    clock.setLoop(range)
    seek(range.start)
    clock.play()
  }
  function toggleLoop(): void {
    if (!selection.value && selectedEvent.value) setSelection(selectedEvent.value)
    if (!selection.value) { notify('请先选择算子或框选一个时间区间'); return }
    looping.value = !looping.value
    clock.setLoop(looping.value ? selection.value : null)
  }
  function bookmarkFocus(): Pick<Bookmark, 'sourceId' | 'trackId' | 'eventDepth'> | undefined {
    const event = selectedEvent.value
    if (event) return { sourceId: event.sourceId, trackId: event.trackId, ...(event.depth > 0 ? { eventDepth: event.depth } : {}) }
    return timelineFocus.value ?? undefined
  }
  function addBookmarkAt(time: bigint, label: string, focus = bookmarkFocus()): void {
    const bookmark = { id: crypto.randomUUID(), time: clampTime(time, bounds.value), label, ...(focus ? { sourceId: focus.sourceId, ...(focus.trackId === undefined ? {} : { trackId: focus.trackId }), ...(focus.eventDepth === undefined ? {} : { eventDepth: focus.eventDepth }) } : {}) }
    bookmarks.value = [...bookmarks.value, bookmark]
  }
  function addBookmark(): void {
    addBookmarkAt(currentTime.value, `标记 ${bookmarks.value.length + 1}`)
    notify(`已标记 ${formatTime(currentTime.value)}`)
  }
  function addBlockBookmarks(sourceId: string, start: bigint, end: bigint, name: string, trackId?: number, eventDepth?: number): void {
    if (end <= start) return
    const focus = { sourceId, ...(trackId === undefined ? {} : { trackId }), ...(eventDepth === undefined ? {} : { eventDepth }) }
    addBookmarkAt(start, `${name} [begin]`, focus)
    addBookmarkAt(end, `${name} [end]`, focus)
    notify(`已为 ${name} 标记区块两侧书签`)
  }
  function addRangeBookmarks(start: bigint, end: bigint, focus = bookmarkFocus()): void {
    if (end <= start) return
    addBookmarkAt(start, '选区 [begin]', focus)
    addBookmarkAt(end, '选区 [end]', focus)
    notify('已为当前选区标记两侧书签')
  }
  function removeBookmark(id: string): void { bookmarks.value = bookmarks.value.filter(bookmark => bookmark.id !== id) }
  function clearBookmarks(): void { bookmarks.value = [] }
  function refreshAfterOffsetChange(resetViewport = false): void {
    initialOverviewPending = false
    clock.pause()
    const time = currentTime.value
    sources.value = [...sources.value]
    overview.value = []
    clock.configure(bounds.value)
    clock.seek(clampTime(time, bounds.value))
    looping.value = false
    setSelection(null)
    selectedEvent.value = null
    eventArgs.value = {}
    // 手动偏移沿用适配全览；锚点对齐/重置只移动文件内容，保留当前缩放窗口，越出时间边界时由 setViewport 收敛。
    if (resetViewport) fit()
    else setViewport(viewport.value)
  }
  function setOffset(sourceId: string, value: bigint): void {
    const model = sources.value.find(source => source.source.metadata.id === sourceId)
    if (!model) return
    if (anchor.value?.sourceId === sourceId) anchor.value = { sourceId, time: anchor.value.time + value - model.offset }
    if (anchorBlock.value?.sourceId === sourceId) {
      const delta = value - model.offset
      anchorBlock.value = { sourceId, start: anchorBlock.value.start + delta, end: anchorBlock.value.end + delta }
    }
    model.offset = value
    refreshAfterOffsetChange(true)
    notify('已更新相对时钟偏移；对齐依据仍需人工验证')
  }
  function setAnchor(sourceId: string, time: bigint): boolean {
    const model = sources.value.find(source => source.source.metadata.id === sourceId)
    if (!model) return false
    anchorBlock.value = null
    anchor.value = { sourceId, time }
    notify(`已设为锚定点 · ${model.source.metadata.filename} · ${formatTime(time)}`)
    return true
  }
  function setAnchorBlock(sourceId: string, start: bigint, end: bigint): boolean {
    const model = sources.value.find(source => source.source.metadata.id === sourceId)
    if (!model || end <= start) return false
    anchor.value = null
    anchorBlock.value = { sourceId, start, end }
    notify(`已设为锚定区块 · ${model.source.metadata.filename} · ${formatTime(start)}`)
    return true
  }
  function alignToAnchor(sourceId: string, time: bigint): boolean {
    const target = anchor.value
    if (!target) { notify('请先在任意文件上设置锚定点', 'error'); return false }
    const model = sources.value.find(source => source.source.metadata.id === sourceId)
    if (!model) return false
    if (sourceId === target.sourceId) { notify('当前文件是锚定点所在文件，无需对齐'); return false }
    // 把当前文件中的 time 平移到锚定点：local = time - offset，新 offset = anchor - local。
    const delta = target.time - time
    model.offset += delta
    refreshAfterOffsetChange()
    const sign = delta > 0n ? '+' : delta < 0n ? '−' : ''
    const amount = delta < 0n ? -delta : delta
    notify(`已将 ${model.source.metadata.filename} 对齐到锚定点 · 偏移 ${sign}${formatTime(amount)}`)
    return true
  }
  function alignToAnchorBlock(sourceId: string, start: bigint): boolean {
    const target = anchorBlock.value
    if (!target) { notify('请先在任意文件的区块上设置锚定区块', 'error'); return false }
    const model = sources.value.find(source => source.source.metadata.id === sourceId)
    if (!model) return false
    if (sourceId === target.sourceId) { notify('当前文件是锚定区块所在文件，无需对齐'); return false }
    const delta = target.start - start
    model.offset += delta
    refreshAfterOffsetChange()
    const sign = delta > 0n ? '+' : delta < 0n ? '−' : ''
    const amount = delta < 0n ? -delta : delta
    notify(`已将 ${model.source.metadata.filename} 对齐到锚定区块 · 偏移 ${sign}${formatTime(amount)}`)
    return true
  }
  function resetAlignment(): void {
    if (!anchor.value && !anchorBlock.value && !sources.value.some(source => source.offset !== 0n)) { notify('当前没有锚定点、锚定区块或时间线偏移'); return }
    const hadAnchorBlock = !!anchorBlock.value
    anchor.value = null
    anchorBlock.value = null
    for (const source of sources.value) source.offset = 0n
    refreshAfterOffsetChange()
    notify(hadAnchorBlock ? '已删除锚定区块并重置所有文件时间线' : '已删除锚定点并重置所有文件时间线')
  }

  watch([searchText, displayedSources], ([value]) => {
    const version = ++searchVersion
    if (!value.trim()) { searchResults.value = []; searching.value = false; return }
    searchResults.value = []
    searching.value = true
    setTimeout(async () => {
      if (version !== searchVersion) return
      try {
        const results = (await Promise.all(displayedSources.value.map(source => source.search(value.trim(), 100, trackIdsForSource(source))))).flat().sort((left, right) => left.start < right.start ? -1 : 1)
        if (version === searchVersion) searchResults.value = results.slice(0, 100)
      } catch (error) { if (version === searchVersion) notify(String(error), 'error') }
      finally { if (version === searchVersion) searching.value = false }
    }, 200)
  })
  watch([selection, displayedSources], ([range, sources]) => {
    statisticsQuery.cancel()
    selectionStats.value = null
    if (!range || !sources.length) { statisticsLoading.value = false; return }
    statisticsLoading.value = true
    statisticsQuery.schedule(async () => {
      const results = await Promise.all(sources.map(source => { const trackIds = trackIdsForSource(source); return source.statistics(trackIds ? { ...range, trackIds } : range) }))
      return { count: results.reduce((result, item) => result + item.count, 0), sumDuration: results.reduce((result, item) => result + item.sumDuration, 0n), unionDuration: results.length === 1 ? results[0]!.unionDuration : -1n }
    })
  }, { flush: 'sync' })

  function snapshot(): ProjectSnapshot {
    const anchorModel = anchor.value ? sources.value.find(model => model.source.metadata.id === anchor.value!.sourceId) : undefined
    const anchorBlockModel = anchorBlock.value ? sources.value.find(model => model.source.metadata.id === anchorBlock.value!.sourceId) : undefined
    const bookmarksSnapshot = bookmarks.value.map(bookmark => {
      const source = bookmark.sourceId ? sources.value.find(model => model.source.metadata.id === bookmark.sourceId) : undefined
      return { id: bookmark.id, time: bookmark.time.toString(), label: bookmark.label, ...(source ? { source: { fingerprint: source.source.metadata.fingerprint, ...(bookmark.trackId === undefined ? {} : { trackId: bookmark.trackId }), ...(bookmark.eventDepth === undefined ? {} : { eventDepth: bookmark.eventDepth }) } } : {}) }
    })
    return { version: 1, computeModel: { id: computeModelId.value, version: '1' }, sources: sources.value.map(model => ({ filename: model.source.metadata.filename, fingerprint: model.source.metadata.fingerprint, parser: { id: 'perfetto', version: '1' }, offset: model.offset.toString() })), visibleSources: selectedSources.value.map(source => source.source.metadata.fingerprint), time: currentTime.value.toString(), speed: speed.value, viewport: { start: viewport.value.start.toString(), end: viewport.value.end.toString() }, selection: selection.value ? { start: selection.value.start.toString(), end: selection.value.end.toString() } : null, loop: looping.value, bookmarks: bookmarksSnapshot, ...(anchor.value && anchorModel ? { anchor: { fingerprint: anchorModel.source.metadata.fingerprint, time: anchor.value.time.toString() } } : {}), ...(anchorBlock.value && anchorBlockModel ? { anchorBlock: { fingerprint: anchorBlockModel.source.metadata.fingerprint, start: anchorBlock.value.start.toString(), end: anchorBlock.value.end.toString() } } : {}) }
  }
  async function saveProject(): Promise<void> {
    if (!sources.value.length) return
    try {
      const project = snapshot()
      if (!await workspaceHost().saveProjectFile(JSON.stringify(project, null, 2), 'visualstream.vstream.json')) return
      await persistProject(project).catch(() => {})
      notify('项目已保存，原始 trace 通过指纹关联')
    } catch (error) { notify(`保存项目失败：${error instanceof Error ? error.message : String(error)}`, 'error') }
  }
  async function restoreProject(project: ProjectSnapshot): Promise<void> {
    if (disposed) return
    const generation = ++projectGeneration
    try {
      if (!await setComputeModel(project.computeModel.id) || disposed || generation !== projectGeneration) return
      pendingProject.value = project
      if (project.sources.every(expected => sources.value.some(model => model.source.metadata.fingerprint === expected.fingerprint))) { applyPendingProject(); return }
      const missing = project.sources.filter(expected => !sources.value.some(source => source.source.metadata.fingerprint === expected.fingerprint))
      const load = loadGeneration
      const files = await Promise.all(missing.map(expected => readHistoryFile(expected.fingerprint)))
      if (disposed || generation !== projectGeneration || pendingProject.value !== project || load !== loadGeneration) return
      if (files.every((file): file is File => file !== null)) {
        await importFiles(files)
      } else notify('项目已读取，请重新导入原始 trace 文件以验证指纹并恢复位置。')
    } catch (error) { if (!disposed && generation === projectGeneration) { pendingProject.value = null; notify(error instanceof Error ? error.message : String(error), 'error') } }
  }
  function applyPendingProject(): void {
    const project = pendingProject.value
    if (!project) return
    if (!project.sources.every(expected => sources.value.some(model => model.source.metadata.fingerprint === expected.fingerprint))) { notify('项目仍缺少匹配指纹的源文件，请继续导入。'); return }
    const fingerprints = new Set(project.sources.map(source => source.fingerprint))
    selectedDeviceIds.value = new Set()
    selectedCuId.value = null
    selectedEvent.value = null
    eventArgs.value = {}
    for (const model of sources.value) if (!fingerprints.has(model.source.metadata.fingerprint)) { model.source.close(); trackCache.delete(model.source.metadata.id) }
    sources.value = sources.value.filter(model => fingerprints.has(model.source.metadata.fingerprint))
    selectedSourceIds.value = new Set(sources.value.filter(model => !project.visibleSources || project.visibleSources.includes(model.source.metadata.fingerprint)).map(model => model.source.metadata.id))
    for (const expected of project.sources) sources.value.find(model => model.source.metadata.fingerprint === expected.fingerprint)!.offset = BigInt(expected.offset)
    sources.value = [...sources.value]
    activeGeneration++
    activeCache = null
    clock.configure(bounds.value)
    clock.setSpeed(project.speed)
    setViewport({ start: BigInt(project.viewport.start), end: BigInt(project.viewport.end) })
    setSelection(project.selection ? { start: BigInt(project.selection.start), end: BigInt(project.selection.end) } : null)
    looping.value = project.loop && !!selection.value
    clock.setLoop(looping.value ? selection.value : null)
    bookmarks.value = project.bookmarks.map(bookmark => {
      const source = bookmark.source ? sources.value.find(model => model.source.metadata.fingerprint === bookmark.source!.fingerprint) : undefined
      return { id: bookmark.id, label: bookmark.label, time: BigInt(bookmark.time), ...(source ? { sourceId: source.source.metadata.id, ...(bookmark.source!.trackId === undefined ? {} : { trackId: bookmark.source!.trackId }), ...(bookmark.source!.eventDepth === undefined ? {} : { eventDepth: bookmark.source!.eventDepth }) } : {}) }
    })
    const anchorModel = project.anchor ? sources.value.find(model => model.source.metadata.fingerprint === project.anchor!.fingerprint) : undefined
    anchor.value = project.anchor && anchorModel ? { sourceId: anchorModel.source.metadata.id, time: BigInt(project.anchor.time) } : null
    const anchorBlockModel = project.anchorBlock ? sources.value.find(model => model.source.metadata.fingerprint === project.anchorBlock!.fingerprint) : undefined
    anchorBlock.value = project.anchorBlock && anchorBlockModel ? { sourceId: anchorBlockModel.source.metadata.id, start: BigInt(project.anchorBlock.start), end: BigInt(project.anchorBlock.end) } : null
    seek(BigInt(project.time))
    void refreshOverview()
    void refreshActive(currentTime.value, true)
    pendingProject.value = null
    notify('项目布局、书签、时钟偏移与播放位置已恢复')
  }

  return { timelineCache, loadInitialOverview, releaseViewCache, sourceColor, sourceColorByFingerprint, deviceColor, supportsCu, computeModelLabel, totalTracks, activeTrackCount, trackLabel, setComputeModel, toggleTrack, setTracksExpanded, focusEventTrack, ui, sources, timelineFocus, focusSource, computeModelId, sourceParserId, timelineRankFilter, timelineRankOptions, rankFilterGroups, rankFilterLabel, rankFilterTitle, selectedDeviceIds, deviceFilterActive, selectRankFilter, clearRankFilter, selectDeviceFilter, toggleDeviceFilter, compactDevices, toggleDeviceCompact, setAllDevicesCompact, historyFiles, historyLoading, selectedSourceIds, selectedSources, displayedSources, loading, progress, currentTime, playing, buffering, speed, viewport, zooming, panningViewport, bounds, selection, looping, following, spaceHeld, spaceUsed, selectedEvent, selectedCuId, eventArgs, activeEvents, activeByCu, overview, overviewMetric, overviewActivity, overviewActivityLoading, overviewActivityError, bookmarks, anchor, anchorBlock, expandedGroups, searchText, searchResults, searching, selectionStats, statisticsLoading, toast, activeView, pendingProject, devices, displayedDevices, cus, totalEvents, diagnostics, rows, clock, initialize, toggleSource, selectAllSources, openHistory, removeHistory, clearHistory, importFiles, cancelImport, removeSource, seek, locateEvent, jumpToBookmark, stepSpeed, setViewport, zoomDestination, stopZoom, stopPan, setZoomPointer, fit, pan, zoom, zoomToRange, zoomSelection, selectEvent, selectCu, locateCu, toggleGroup, step, setSelection, playSelection, toggleLoop, addBookmark, addBlockBookmarks, addRangeBookmarks, removeBookmark, clearBookmarks, setOffset, setAnchor, setAnchorBlock, alignToAnchor, alignToAnchorBlock, resetAlignment, notify, saveProject, restoreProject }
}

export function createReplayStore(id: string, pinia?: Pinia) { return defineStore(`replay:${id}`, setupReplay)(pinia) }
export type ReplayStore = ReturnType<typeof createReplayStore>
const replayKey: InjectionKey<ReplayStore> = Symbol('replay-session')
export function provideReplayStore(store: ReplayStore): void { provide(replayKey, store) }
export function useReplayStore(): ReplayStore {
  const store = inject(replayKey)
  if (!store) throw new Error('缺少重放会话')
  return store
}
