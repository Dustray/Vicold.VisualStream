<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, toRef, watch } from 'vue'
import { FocusScope } from 'reka-ui'
import { Sparkles, Activity, ChartNoAxesColumn, ArrowDownToLine, Bookmark, ChevronsDownUp, ChevronsUpDown, ChevronDown, ChevronRight, Copy, FolderOpen, Gauge, Grid2X2, Info, Layers3, LoaderCircle, Plus, Search, Settings2, Upload, Workflow, X } from 'lucide-vue-next'
import Button from './components/ui/Button.vue'
import CuGrid from './components/CuGrid.vue'
import PerformancePanel from './components/PerformancePanel.vue'
import CuUtilization from './components/CuUtilization.vue'
import Inspector from './components/Inspector.vue'
import Timeline from './components/Timeline.vue'
import SettingsPanel from './components/SettingsPanel.vue'
import AiSettings from './components/AiSettings.vue'
import AiPanel from './components/AiPanel.vue'
import WindowControls from './components/WindowControls.vue'
import SessionFiles from './components/SessionFiles.vue'
import TraceDirectoryPanel from './components/TraceDirectoryPanel.vue'
import ResourceSidebar from './components/ResourceSidebar.vue'
import type { Bookmark as BookmarkEntry, ComputeModelId, TimeRange } from './core/types'
import { enginePreference, isDesktopHost } from './core/engine-preference'
import { duration, formatBytes, formatTime } from './core/time'
import { operatorColor as eventColor } from './core/theme'
import { provideReplayStore } from './stores/replay'
import { useSessionsStore, type ReplaySession } from './stores/sessions'
import SessionTabs from './components/SessionTabs.vue'
import { workspaceHost } from './host'
import { KeyboardNavigation } from './engine/keyboard-navigation'
import { copyText } from './lib/clipboard'

const props = defineProps<{ session: ReplaySession }>()
const store = props.session.store
provideReplayStore(store)
const sessions = useSessionsStore()
const keyboardNavigation = new KeyboardNavigation((key, elapsed, speed) => {
  if (key === 'w' || key === 's') {
    const factor = elapsed === null ? 0.8 : Math.pow(0.9, elapsed * speed / 48)
    store.zoom(key === 'w' ? factor : 1 / factor)
  } else {
    const span = duration(store.viewport)
    const distance = elapsed === null ? span / 10n || 1n : BigInt(Math.round(Number(span) * elapsed * speed / 1000))
    store.pan(key === 'a' ? -distance : distance)
  }
})
const host = workspaceHost()
const pickingFiles = ref(false)
const traceInput = ref<HTMLInputElement | null>(null)
const projectInput = ref<HTMLInputElement | null>(null)
const searchInput = ref<HTMLInputElement | null>(null)
const workspace = ref<HTMLDivElement | null>(null)
const aiPanel = ref<InstanceType<typeof AiPanel> | null>(null)
const modalTitles = { settings: '设置', ai: 'AI 配置', 'ai-prompts': '归纳优化点' }
const modal = ref<keyof typeof modalTitles | null>(null)
const promptIntro = '分析优化以下优化点'
const optimizationPrompts = computed(() => store.ui.aiReport?.items.map(item => item.prompt) ?? [])
const settingsTab = ref<'appearance' | 'session' | 'shortcuts'>('appearance')
const replayInfoExpanded = toRef(store.ui, 'replayInfoExpanded')
const bookmarksExpanded = toRef(store.ui, 'bookmarksExpanded')
const dragDepth = ref(0)
const storedRatio = Number(localStorage.getItem('visualstream.upperRatio') ?? 54)
const upperRatio = ref(store.ui.upperRatio ?? (Number.isFinite(storedRatio) ? Math.max(0, Math.min(72, storedRatio)) : 54))
const storedRestoreRatio = Number(localStorage.getItem('visualstream.upperRatio.restore') ?? 54)
const restoreUpperRatio = ref(store.ui.restoreUpperRatio ?? (upperRatio.value || (Number.isFinite(storedRestoreRatio) && storedRestoreRatio > 0 ? Math.min(72, storedRestoreRatio) : 54)))
watch([upperRatio, restoreUpperRatio], ([upper, restore]) => { store.ui.upperRatio = upper; store.ui.restoreUpperRatio = restore }, { immediate: true, flush: 'sync' })
const timelineMaximized = computed(() => upperRatio.value === 0)
const progressPercent = computed(() => Math.round(store.progress.fraction * 100))
// 引擎标签：优先显示已导入来源记录的真实引擎（原生 / WASM 混用时逐一列出），
// 无来源时按当前设置与宿主给出将要使用的引擎；浏览器版始终使用 WASM。
const isDesktop = ref<boolean | null>(null)
isDesktopHost().then(value => { isDesktop.value = value })
const engineLabel = computed(() => {
  const versions = [...new Set(store.sources.map(source => source.source.metadata.engineVersion))]
  if (versions.length) return versions.join(' + ')
  if (isDesktop.value !== true) return 'Perfetto WASM'
  const preference = enginePreference.value
  return preference === 'native' ? '原生 Trace Processor' : preference === 'auto' ? 'Perfetto（自动）' : 'Perfetto WASM'
})
const sourceForEvent = (sourceId: string) => store.sources.find(source => source.source.metadata.id === sourceId)
const bookmarkContext = (bookmark: BookmarkEntry): string => {
  if (!bookmark.sourceId || bookmark.trackId === undefined) return ''
  return store.trackLabel(bookmark.sourceId, bookmark.trackId)
}
const bookmarkEdge = (label: string): 'begin' | 'end' | undefined => label.match(/ \[(begin|end)\]$/)?.[1] as 'begin' | 'end' | undefined
const bookmarkName = (label: string): string => label.replace(/ \[(begin|end)\]$/, '')
const deviceLabel = (deviceId: string | undefined) => deviceId ? store.devices.find(device => device.id === deviceId)?.label : undefined
const cuIndex = (cuId: string | undefined) => store.cus.find(cu => cu.id === cuId)?.index ?? '—'
const totalBytes = computed(() => store.sources.reduce((total, source) => total + source.source.metadata.bytes, 0))
const allCompact = computed(() => store.displayedDevices.length > 0 && store.displayedDevices.every(device => store.compactDevices.has(device.id)))
let resizing = false
let resizeOriginRatio = upperRatio.value
const copyableSelector = '[data-copyable], .event-title h3, .detail-list dd, .source-footnote, .sidebar-info dd, .time-hero'

watch([modal, () => store.loading, () => store.displayedSources.length], () => {
  if (modal.value || store.loading || !store.displayedSources.length) stopKeyboardNavigation()
})

function stopKeyboardNavigation(): void {
  if (!keyboardNavigation.active) return
  keyboardNavigation.cancel()
  store.stopZoom()
}
function focusIn(event: FocusEvent): void { if (isTextTarget(event)) stopKeyboardNavigation() }

function openSettings(tab: 'appearance' | 'session' | 'shortcuts' = 'appearance'): void { settingsTab.value = tab; modal.value = 'settings' }
async function copyOptimizationPrompts(): Promise<void> {
  const prompts = optimizationPrompts.value.map((prompt, index) => `${index + 1}. ${prompt}`)
  try {
    await copyText([promptIntro, '', ...prompts].join('\n'))
    if (modal.value === 'ai-prompts') modal.value = null
    store.notify('已复制全部优化提示')
  } catch (error) {
    store.notify('复制失败：' + String(error), 'error')
  }
}
async function computeModelChanged(event: Event): Promise<void> { const select = event.target as HTMLSelectElement; await store.setComputeModel(select.value as ComputeModelId); select.value = store.computeModelId }
async function filesSelected(event: Event): Promise<void> { const input = event.target as HTMLInputElement; const files = [...input.files ?? []]; input.value = ''; if (files.length) await store.importFiles(files) }
async function projectSelected(event: Event): Promise<void> { const input = event.target as HTMLInputElement; const file = input.files?.[0]; input.value = ''; if (file) await sessions.openProject(file, props.session.id) }
async function chooseTraceFiles(): Promise<void> {
  if (pickingFiles.value || store.loading) return
  if (!host.openTraceFiles) { traceInput.value?.click(); return }
  pickingFiles.value = true
  try {
    const files = await host.openTraceFiles()
    if (files?.length) await store.importFiles(files)
  } catch (error) { store.notify(`打开记录失败：${error instanceof Error ? error.message : String(error)}`, 'error') }
  finally { pickingFiles.value = false }
}
async function chooseProjectFile(): Promise<void> {
  if (pickingFiles.value || store.loading) return
  if (!host.openProjectFile) { projectInput.value?.click(); return }
  pickingFiles.value = true
  try {
    const file = await host.openProjectFile()
    if (file) await sessions.openProject(file, props.session.id)
  } catch (error) { store.notify(`打开项目失败：${error instanceof Error ? error.message : String(error)}`, 'error') }
  finally { pickingFiles.value = false }
}
function isFileDrag(event: DragEvent): boolean { return event.dataTransfer?.types.includes('Files') ?? false }
function dragEnter(event: DragEvent): void { if (isFileDrag(event)) { event.preventDefault(); dragDepth.value++ } }
function dragLeave(event: DragEvent): void { if (isFileDrag(event)) { event.preventDefault(); dragDepth.value = Math.max(0, dragDepth.value - 1) } }
function dragOver(event: DragEvent): void {
  if (isFileDrag(event)) { event.preventDefault(); event.dataTransfer!.dropEffect = 'copy' }
  else if (!isTextTarget(event)) event.preventDefault()
}
function drop(event: DragEvent): void {
  if (!isFileDrag(event)) { if (!isTextTarget(event)) event.preventDefault(); return }
  event.preventDefault()
  dragDepth.value = 0
  const files = [...event.dataTransfer?.files ?? []]
  if (files.length === 1 && files[0]!.name.endsWith('.json')) void sessions.openProject(files[0]!, props.session.id)
  else if (files.length) void store.importFiles(files)
}
function saveWorkspaceLayout(previousRatio: number): void {
  if (upperRatio.value > 0) restoreUpperRatio.value = upperRatio.value
  else if (previousRatio > 0) restoreUpperRatio.value = previousRatio
  localStorage.setItem('visualstream.upperRatio', String(upperRatio.value))
  localStorage.setItem('visualstream.upperRatio.restore', String(restoreUpperRatio.value))
}
function setUpperRatio(ratio: number): void {
  const previousRatio = upperRatio.value
  upperRatio.value = Math.max(0, Math.min(72, ratio))
  saveWorkspaceLayout(previousRatio)
}
function toggleTimelineMaximized(): void { setUpperRatio(timelineMaximized.value ? restoreUpperRatio.value : 0) }
function analyzeSelection(range: TimeRange): void {
  if (timelineMaximized.value) toggleTimelineMaximized()
  store.activeView = 'ai'
  aiPanel.value?.analyzeSelection(range)
}
function resizeStart(event: PointerEvent): void {
  if (event.button !== 0) return
  resizing = true
  resizeOriginRatio = upperRatio.value
  const handle = event.currentTarget as HTMLElement
  handle.setPointerCapture(event.pointerId)
  document.body.style.cursor = 'row-resize'
  event.preventDefault()
}
function resizeMove(event: PointerEvent): void {
  if (!resizing || !workspace.value) return
  const bounds = workspace.value.getBoundingClientRect()
  const offset = event.clientY - bounds.top
  upperRatio.value = offset <= 12 ? 0 : Math.min(72, offset / bounds.height * 100)
}
function resizeEnd(): void {
  if (!resizing) return
  resizing = false
  document.body.style.cursor = ''
  saveWorkspaceLayout(resizeOriginRatio)
}
function eventElement(event: Event): Element | null { return event.target instanceof Element ? event.target : event.target instanceof Node ? event.target.parentElement : null }
function isTextTarget(event: Event): boolean {
  const target = eventElement(event)
  if (!target) return false
  if ((target instanceof HTMLElement && target.isContentEditable) || target.closest('textarea, [role="textbox"], [role="searchbox"]')) return true
  const input = target.closest('input')
  return input instanceof HTMLInputElement && !['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'range', 'color', 'hidden'].includes(input.type)
}
function isCopyableTarget(event: Event): boolean { return !!eventElement(event)?.closest(copyableSelector) }
function preventNativeSelection(event: Event): void { if (!isTextTarget(event) && !isCopyableTarget(event)) event.preventDefault() }
function preventNativeDrag(event: DragEvent): void { if (!isTextTarget(event)) event.preventDefault() }
function preventAutoScroll(event: MouseEvent): void { if (event.button === 1 && !isTextTarget(event)) event.preventDefault() }
function preventPageZoom(event: WheelEvent): void { if (event.ctrlKey || event.metaKey) event.preventDefault() }
function clearTextSelection(event: PointerEvent): void {
  stopKeyboardNavigation()
  const target = eventElement(event)
  const active = document.activeElement
  if (!isTextTarget(event) && !target?.closest('.search-box') && active instanceof HTMLElement && active.matches('input, textarea, [contenteditable="true"], [contenteditable="plaintext-only"]')) active.blur()
  if (!isTextTarget(event) && !isCopyableTarget(event)) window.getSelection()?.removeAllRanges()
}
function selectAll(event: KeyboardEvent): void {
  if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== 'a' || event.isComposing || isTextTarget(event)) return
  event.preventDefault()
  const selection = window.getSelection()
  const anchor = selection?.anchorNode
  const target = eventElement(event)?.closest(copyableSelector)
  const element = target ?? (anchor instanceof Element ? anchor : anchor?.parentElement)?.closest(copyableSelector)
  if (!selection || !element) return
  const range = document.createRange()
  range.selectNodeContents(element)
  selection.removeAllRanges()
  selection.addRange(range)
}
function spaceKeydown(event: KeyboardEvent): void {
  if (event.code !== 'Space' || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || isTextTarget(event)) return
  event.preventDefault()
  event.stopPropagation()
  if (!event.repeat && !store.spaceHeld && store.displayedSources.length && !store.loading) { store.spaceHeld = true; store.spaceUsed = false }
}
function keydown(event: KeyboardEvent): void {
  selectAll(event)
  if (event.key === 'Escape') { stopKeyboardNavigation(); if (modal.value) modal.value = null; else store.setSelection(null); return }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') { stopKeyboardNavigation(); event.preventDefault(); searchInput.value?.focus(); return }
  if (isTextTarget(event) || modal.value || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) { stopKeyboardNavigation(); return }
  if (event.key === '?') { openSettings('shortcuts'); return }
  if (!store.displayedSources.length) return
  const key = event.key.toLowerCase()
  const target = eventElement(event)
  if ((target instanceof HTMLSelectElement || target instanceof HTMLInputElement && target.type === 'range') && ['arrowleft', 'arrowright', 'arrowup', 'arrowdown', 'home', 'end', 'pageup', 'pagedown'].includes(key)) return
  if (['f', 'z', 'arrowleft', 'arrowright', 'home', 'end'].includes(key)) stopKeyboardNavigation()
  if (key === 'w' || key === 's' || key === 'a' || key === 'd') { event.preventDefault(); keyboardNavigation.press(key, event.repeat) }
  else if (key === 'e' || key === 'q') { event.preventDefault(); store.stepSpeed(key === 'e' ? 1 : -1) }
  else if (key === 'f') store.fit()
  else if (key === 'z') store.zoomSelection()
  else if (key === 'b') store.addBookmark()
  else if (key === 'arrowleft') { event.preventDefault(); void store.step(-1) }
  else if (key === 'arrowright') { event.preventDefault(); void store.step(1) }
  else if (key === 'home') { event.preventDefault(); store.seek(store.bounds.start) }
  else if (key === 'end') { event.preventDefault(); store.seek(store.bounds.end) }
  else if (key === 'i') store.setSelection({ start: store.currentTime, end: store.selection && store.selection.end > store.currentTime ? store.selection.end : store.bounds.end })
  else if (key === 'o') store.setSelection({ start: store.selection && store.selection.start < store.currentTime ? store.selection.start : store.bounds.start, end: store.currentTime })
}
function keyup(event: KeyboardEvent): void {
  const key = event.key.toLowerCase()
  if (key === 'w' || key === 's' || key === 'a' || key === 'd') keyboardNavigation.release(key)
  if (event.code !== 'Space' || !store.spaceHeld) return
  event.preventDefault()
  event.stopPropagation()
  const toggle = !store.spaceUsed && !isTextTarget(event) && !!store.displayedSources.length && !store.loading
  store.spaceHeld = false
  store.spaceUsed = false
  if (toggle) store.clock.toggle()
}
function visibility(): void { if (document.hidden) { keyboardNavigation.cancel(); store.clock.pause(); store.stopZoom() } }
function blur(): void { keyboardNavigation.cancel(); store.spaceHeld = false; store.spaceUsed = false; store.stopZoom(); store.setZoomPointer(null); resizeEnd() }
onMounted(() => { document.addEventListener('keydown', spaceKeydown, true); document.addEventListener('keydown', keydown); document.addEventListener('keyup', keyup, true); document.addEventListener('focusin', focusIn); document.addEventListener('visibilitychange', visibility); window.addEventListener('blur', blur); void store.initialize() })
onBeforeUnmount(() => { keyboardNavigation.cancel(); document.removeEventListener('keydown', spaceKeydown, true); document.removeEventListener('keydown', keydown); document.removeEventListener('keyup', keyup, true); document.removeEventListener('focusin', focusIn); document.removeEventListener('visibilitychange', visibility); window.removeEventListener('blur', blur); resizeEnd() })
</script>

<template>
  <div class="app-shell" spellcheck="false" @dragenter="dragEnter" @dragleave="dragLeave" @dragover="dragOver" @drop="drop" @dragstart="preventNativeDrag" @selectstart="preventNativeSelection" @contextmenu="preventNativeSelection" @mousedown="preventAutoScroll" @pointerdown="clearTextSelection" @wheel="preventPageZoom">
    <input ref="traceInput" class="sr-only" type="file" multiple accept=".perfetto-trace,.pftrace,.trace,.pb,.json,.json.gz,.gz" data-testid="trace-input" @change="filesSelected" />
    <input ref="projectInput" class="sr-only" type="file" accept=".json" data-testid="project-input" @change="projectSelected" />
    <header class="app-header" :class="{ 'desktop-header': !!host.window }" :data-tauri-drag-region="host.window ? '' : undefined">
      <div class="brand"><span class="brand-symbol"><Workflow :size="17" /></span><span>VisualStream</span></div>
      <div class="header-section"><span class="header-separator" aria-hidden="true">|</span><span class="mode-tag"><Layers3 :size="12" />{{ store.computeModelLabel }}</span></div>
      <SessionTabs />
      <label class="search-box"><Search :size="14" /><input ref="searchInput" v-model="store.searchText" autocomplete="off" autocorrect="off" autocapitalize="off" placeholder="搜索任务或事件…" aria-label="搜索任务或事件" @keydown.enter.prevent.stop="searchInput?.blur()" @keydown.esc.prevent.stop="searchInput?.blur()" /><button v-if="store.searchText" class="icon-button" aria-label="清除搜索" @click="store.searchText = ''"><X :size="12" /></button><kbd v-else>Ctrl F</kbd></label>
      <div class="header-actions">
        <div class="header-action-group" role="group" aria-label="项目操作">
          <button class="icon-button" title="打开项目" aria-label="打开项目" :disabled="pickingFiles || store.loading" @click="chooseProjectFile()"><FolderOpen :size="16" /></button>
          <button class="icon-button" title="保存项目" aria-label="保存项目" :disabled="!store.sources.length" @click="store.saveProject()"><ArrowDownToLine :size="16" /></button>
        </div>
        <span class="header-divider" aria-hidden="true" />
        <div class="header-action-group" role="group" aria-label="应用选项">
          <button class="icon-button" title="设置" aria-label="设置" :aria-expanded="modal === 'settings'" aria-haspopup="dialog" @click="openSettings()"><Settings2 :size="16" /></button>
        </div>
      </div>
      <WindowControls v-if="host.window" :controls="host.window" @error="store.notify($event, 'error')" />
    </header>

    <div class="app-body">
      <ResourceSidebar>
        <div class="sidebar-import">
          <div class="sidebar-title"><span>资源管理器</span><Button class="import-button" variant="outline" :disabled="store.loading || pickingFiles" @click="chooseTraceFiles()"><Plus :size="13" />导入 trace 文件</Button></div>
          <div class="import-configuration"><label>计算模式<select :value="store.computeModelId" aria-label="导入计算模式" :disabled="store.loading" @change="computeModelChanged"><option value="default">默认</option><option value="megakernel">Megakernel</option><option value="monokernel">Monokernel</option></select></label><label>文件解析<select v-model="store.sourceParserId" aria-label="导入文件解析器" :disabled="store.loading"><option value="perfetto">Perfetto</option><option value="auto">自动识别</option></select></label></div>
        </div>
        <div class="sidebar-files"><SessionFiles /></div>
        <TraceDirectoryPanel v-if="host.traceDirectory" />
        <div class="sidebar-utilities">
          <section aria-label="重放信息" class="sidebar-panel" :class="{ 'is-collapsed': !replayInfoExpanded }">
            <button class="sidebar-section-heading sidebar-section-toggle" :aria-expanded="replayInfoExpanded" aria-controls="replay-information" @click="replayInfoExpanded = !replayInfoExpanded"><span><ChevronDown v-if="replayInfoExpanded" :size="12" /><ChevronRight v-else :size="12" />重放信息</span><Activity :size="12" /></button>
            <div v-show="replayInfoExpanded" id="replay-information" class="sidebar-panel-body">
              <dl class="sidebar-info"><div><dt>计算模式</dt><dd>{{ store.computeModelLabel }}</dd></div><div><dt>源解析器</dt><dd>Perfetto</dd></div><div><dt>{{ store.supportsCu ? '资源层级' : '轨道层级' }}</dt><dd>{{ store.supportsCu ? '卡 / CU / Group' : '文件 / 原始轨道' }}</dd></div><div><dt>记录时长</dt><dd>{{ store.sources.length ? formatTime(duration(store.bounds)) : '—' }}</dd></div><div><dt>区间事件</dt><dd>{{ store.totalEvents.toLocaleString() }}</dd></div><div><dt>源文件大小</dt><dd>{{ formatBytes(totalBytes) }}</dd></div></dl>
              <div v-if="store.sources.length > 1" class="alignment-note"><Info :size="14" /><span>相对起点对齐<br /><small>{{ store.supportsCu ? '跨卡时钟尚未验证' : '来源时钟尚未验证' }}</small></span><button class="icon-button" aria-label="配置时钟对齐" @click="openSettings('session')"><Settings2 :size="12" /></button></div>
            </div>
          </section>
          <section aria-label="书签" class="sidebar-panel" :class="{ 'is-collapsed': !bookmarksExpanded }">
            <div class="sidebar-section-heading bookmark-heading"><button class="sidebar-section-toggle" :aria-expanded="bookmarksExpanded" aria-controls="time-bookmarks" @click="bookmarksExpanded = !bookmarksExpanded"><span><ChevronDown v-if="bookmarksExpanded" :size="12" /><ChevronRight v-else :size="12" />书签</span></button><button class="icon-button" title="添加书签 · B" aria-label="添加书签" :disabled="!store.sources.length" @click="store.addBookmark()"><Plus :size="13" /></button><span class="count-badge">{{ store.bookmarks.length }}</span><button v-if="store.bookmarks.length" type="button" class="bookmark-clear-all" title="移除全部书签" @click="store.clearBookmarks()">移除全部</button></div>
            <div v-show="bookmarksExpanded" id="time-bookmarks" class="sidebar-panel-body bookmark-list"><div v-for="bookmark in store.bookmarks" :key="bookmark.id"><button @click="store.jumpToBookmark(bookmark)"><span v-if="bookmark.sourceId" class="bookmark-source-dot" :style="{ background: store.sourceColor(bookmark.sourceId) }" aria-hidden="true" /><Bookmark :size="12" /><span class="bookmark-label" :title="bookmark.label"><template v-if="bookmarkEdge(bookmark.label)"><span class="bookmark-label-name">{{ bookmarkName(bookmark.label) }}</span><span class="bookmark-edge-tag">{{ bookmarkEdge(bookmark.label) }}</span></template><template v-else>{{ bookmark.label }}</template></span><span v-if="bookmarkContext(bookmark)" class="bookmark-context">{{ bookmarkContext(bookmark) }}</span><small>{{ formatTime(bookmark.time, 2) }}</small></button><button class="bookmark-remove" aria-label="删除书签" @click="store.removeBookmark(bookmark.id)"><X :size="11" /></button></div><p v-if="!store.bookmarks.length">快捷键 <kbd>B</kbd> 添加标记</p></div>
          </section>
        </div>
      </ResourceSidebar>

      <main class="workspace">
        <div id="replay-session-panel" ref="workspace" class="workspace-content" role="tabpanel" :aria-labelledby="`session-tab-${props.session.id}`">
          <div v-show="!timelineMaximized" id="replay-upper-panel" class="upper-workspace" :style="{ flexBasis: `${upperRatio}%` }">
            <section class="hardware-panel">
              <div class="view-toolbar"><div class="view-tabs"><button v-if="store.supportsCu" :class="{ active: store.activeView === 'resources' }" :aria-pressed="store.activeView === 'resources'" @click="store.activeView = 'resources'"><Grid2X2 :size="14" />资源矩阵</button><button :class="{ active: store.activeView === 'tasks' }" :aria-pressed="store.activeView === 'tasks'" @click="store.activeView = 'tasks'"><Layers3 :size="14" />当前任务</button><button v-if="store.supportsCu" :class="{ active: store.activeView === 'utilization' }" :aria-pressed="store.activeView === 'utilization'" @click="store.activeView = 'utilization'"><Activity :size="14" />CU 利用率</button><button :class="{ active: store.activeView === 'analysis' }" :aria-pressed="store.activeView === 'analysis'" @click="store.activeView = 'analysis'"><ChartNoAxesColumn :size="14" />性能分析</button><button :class="{ active: store.activeView === 'metrics' }" :aria-pressed="store.activeView === 'metrics'" @click="store.activeView = 'metrics'"><Gauge :size="14" />硬件指标</button><button :class="{ active: store.activeView === 'ai' }" :aria-pressed="store.activeView === 'ai'" @click="store.activeView = 'ai'"><Sparkles :size="14" />AI 分析</button></div></div>
              <div v-if="store.supportsCu && store.activeView === 'resources'" class="hardware-scroll">
                <div v-if="store.displayedDevices.length" class="matrix-tools"><div v-if="store.displayedSources.length" class="grid-legend"><span><i class="legend-square active" />有记录任务</span><span><i class="legend-square" />无记录任务</span><span><i class="legend-square selected" />已选中</span><span class="legend-right" title="颜色对应算子类型（忽略编号）">颜色对应算子类型</span></div><button class="filter-toggle" :title="allCompact ? '展开全部计算卡的 CU 详情' : '全部折叠为缩略方格'" :aria-pressed="allCompact" @click="store.setAllDevicesCompact(!allCompact)"><ChevronsDownUp v-if="!allCompact" :size="13" /><ChevronsUpDown v-else :size="13" />{{ allCompact ? '全部展开' : '全部折叠' }}</button></div>
                <div v-for="device in store.displayedDevices" :key="device.id" class="device-section" :class="{ 'is-compact': store.compactDevices.has(device.id) }"><div class="device-heading"><span class="device-source-bar" :style="{ background: store.deviceColor(device.id) }" aria-hidden="true" /><button class="icon-button device-collapse" :title="store.compactDevices.has(device.id) ? '展开此计算卡的 CU 详情' : '折叠为缩略方格'" :aria-label="store.compactDevices.has(device.id) ? '展开此计算卡的 CU 详情' : '折叠为缩略方格'" :aria-pressed="store.compactDevices.has(device.id)" @click="store.toggleDeviceCompact(device.id)"><ChevronDown v-if="!store.compactDevices.has(device.id)" :size="15" /><ChevronRight v-else :size="15" /></button><div class="device-text"><div class="device-summary"><h2>{{ device.label }}<span v-if="device.rank !== null">Rank {{ device.rank }}</span><span class="device-cu-count">{{ device.cus.length }} CU</span></h2></div><div class="device-activity"><span class="tiny-dot green" /><strong>{{ device.cus.filter(cu => store.activeByCu.has(cu.id)).length }}</strong><span>/ {{ device.cus.length }} 有任务</span></div></div></div><CuGrid :device="device" :compact="store.compactDevices.has(device.id)" /></div>
                <div v-if="!store.displayedSources.length" class="hardware-empty"><div class="empty-symbol"><Workflow :size="32" /></div><h2>{{ store.sources.length ? '请选择要显示的文件' : '让推理过程清晰可见' }}</h2><p>{{ store.sources.length ? '在左侧当前会话中勾选一个或多个文件。' : `导入${store.computeModelLabel === '默认' ? ' Megakernel / Monokernel' : ` ${store.computeModelLabel}`} 的 Perfetto trace，开始重放与分析。` }}</p><Button v-if="!store.sources.length" :disabled="store.loading || pickingFiles" @click="chooseTraceFiles()"><Upload :size="15" />选择 trace 文件</Button></div>              </div>
              <div v-else-if="store.activeView === 'tasks'" class="tasks-view"><div class="table-caption"><span>当前位置的记录任务</span><strong>{{ store.activeEvents.length }} 个活动区间</strong></div><table><thead><tr><th>任务名称</th><th>{{ store.supportsCu ? '计算卡' : '来源文件' }}</th><th>{{ store.supportsCu ? 'CU' : '原始轨道' }}</th><th>开始</th><th>持续时间</th></tr></thead><tbody><tr v-for="event in store.activeEvents.slice(0, 100)" :key="`${event.sourceId}-${event.id}`" @click="store.locateEvent(event, true)"><td :style="{ borderLeftColor: store.sourceColor(event.sourceId) }"><span class="event-dot" :style="{ background: eventColor(event.name) }" />{{ event.name }}</td><td>{{ store.supportsCu ? (deviceLabel(event.deviceId) ?? sourceForEvent(event.sourceId)?.device?.label) : sourceForEvent(event.sourceId)?.source.metadata.filename }}</td><td>{{ store.supportsCu ? cuIndex(event.cuId) : `${store.trackLabel(event.sourceId, event.trackId)} · #${event.trackId}` }}</td><td>{{ formatTime(event.start) }}</td><td>{{ formatTime(event.end - event.start) }}</td></tr></tbody></table><p v-if="!store.activeEvents.length" class="muted-description table-empty">当前位置没有记录任务。</p></div>
              <PerformancePanel v-else-if="store.activeView === 'analysis'" />
              <CuUtilization v-else-if="store.supportsCu && store.activeView === 'utilization'" /><div v-else-if="store.activeView === 'metrics'" class="metrics-empty"><div class="empty-symbol"><Gauge :size="30" /></div><h3>当前记录未提供硬件指标</h3><p>{{ store.supportsCu ? 'CU 任务活动' : '区间事件' }}由 trace 区间重放。<br />计算利用率、显存、拷贝与通信带宽需要对应的采集数据。</p></div>
              <AiPanel v-show="store.activeView === 'ai'" ref="aiPanel" @configure="modal = 'ai'" @summarize="modal = 'ai-prompts'" />
            </section>
            <Inspector />
          </div>
          <div class="workspace-resizer" role="separator" aria-label="调整视图与时间轴高度" aria-orientation="horizontal" aria-controls="replay-upper-panel" :aria-valuenow="upperRatio" :aria-valuetext="timelineMaximized ? '时间轴已最大化' : `上方视图高度 ${Math.round(upperRatio)}%`" :aria-valuemin="0" :aria-valuemax="72" tabindex="0" @pointerdown="resizeStart" @pointermove="resizeMove" @pointerup="resizeEnd" @pointercancel="resizeEnd" @lostpointercapture="resizeEnd" @keydown.up.prevent.stop="setUpperRatio(upperRatio - 3)" @keydown.down.prevent.stop="setUpperRatio(upperRatio + 3)" @keydown.home.prevent.stop="setUpperRatio(0)" @keydown.end.prevent.stop="setUpperRatio(72)" @keydown.enter.prevent.stop="toggleTimelineMaximized"></div>
          <Timeline :timeline-maximized="timelineMaximized" @toggle-maximize="toggleTimelineMaximized" @analyze-selection="analyzeSelection" />
        </div>
      </main>
    </div>
    <footer class="app-footer"><div><span class="connection-dot" />本地会话<span class="footer-dot">·</span>{{ store.sources.length }} 个来源<span class="footer-dot">·</span>{{ store.supportsCu ? `${store.cus.length} CU` : `${store.totalTracks} 条原始轨道` }}</div><div><span>MODE</span>{{ store.computeModelLabel }}<span class="footer-dot">·</span><span>ENGINE</span>{{ engineLabel }}</div></footer>

    <div v-if="store.loading" class="import-progress" role="progressbar" :aria-valuenow="progressPercent" aria-valuemin="0" aria-valuemax="100"><div><LoaderCircle :size="16" class="spin" /><strong>{{ store.progress.stage }}</strong><span>{{ progressPercent }}%</span><button class="icon-button" aria-label="取消导入" @click="store.cancelImport()"><X :size="14" /></button></div><div class="progress-track"><span :style="{ width: `${progressPercent}%` }" /></div></div>
    <div v-if="store.toast" class="toast" :class="store.toast.kind" :role="store.toast.kind === 'error' ? 'alert' : 'status'"><Activity :size="16" /><span>{{ store.toast.message }}</span><button class="icon-button" aria-label="关闭提示" @click="store.toast = null"><X :size="14" /></button></div>
    <div v-if="dragDepth > 0" class="drop-overlay"><div><Upload :size="38" /><h2>释放以导入 trace</h2><p>{{ store.computeModelLabel === '默认' ? 'Megakernel / Monokernel + Perfetto' : `${store.computeModelLabel} + Perfetto` }} · 支持多个计算卡来源</p></div></div>

    <div v-if="modal" class="modal-backdrop" @pointerdown.self="modal = null">
      <FocusScope as-child loop trapped>
        <section class="modal" :class="modal === 'ai-prompts' ? 'ai-prompts-modal' : 'settings-modal'" role="dialog" aria-modal="true" :aria-label="modalTitles[modal]">
          <header>
            <div><span class="eyebrow">VISUALSTREAM</span><h2>{{ modalTitles[modal] }}</h2></div>
            <button class="icon-button" aria-label="关闭对话框" @click="modal = null"><X :size="18" /></button>
          </header>
          <div class="modal-body">
            <AiSettings v-if="modal === 'ai'" />
            <template v-else-if="modal === 'ai-prompts'">
              <div class="optimization-prompts" data-copyable>
                <p>{{ promptIntro }}</p>
                <ol><li v-for="(prompt, index) in optimizationPrompts" :key="index">{{ prompt }}</li></ol>
              </div>
              <div class="optimization-prompt-actions">
                <p class="optimization-prompt-note">现阶段的AI/Agent建议一次优化一个目标并进行测试</p>
                <Button :disabled="!optimizationPrompts.length" @click="copyOptimizationPrompts"><Copy :size="14" />复制</Button>
              </div>
            </template>
            <SettingsPanel v-else :initial-tab="settingsTab" @configure-ai="modal = 'ai'" />
          </div>
        </section>
      </FocusScope>
    </div>
  </div>
</template>

<style scoped>
.modal.ai-prompts-modal { width: min(680px, calc(100vw - 48px)); }
.ai-prompts-modal > header { flex-shrink: 0; }
.ai-prompts-modal .modal-body { display: flex; flex-direction: column; gap: 12px; min-height: 0; overflow: hidden; }
.optimization-prompts { min-height: 0; overflow: auto; padding: 12px 14px; border: 1px solid var(--vs-border, #2a3548); border-radius: 6px; line-height: 1.7; }
.optimization-prompts p { font-weight: 500; }
.optimization-prompts ol { margin-top: 8px; padding-inline-start: 24px; list-style: decimal; }
.optimization-prompts li { white-space: pre-wrap; overflow-wrap: anywhere; }
.optimization-prompts li + li { margin-top: 6px; }
.optimization-prompt-actions { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.optimization-prompt-actions > button { flex-shrink: 0; }
.optimization-prompt-note { font-size: 12px; color: var(--vs-text-secondary, #9eb1ce); }
</style>
