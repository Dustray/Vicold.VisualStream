<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { DeviceResource } from '../core/types'
import { operatorColor as eventColor, resolvedTheme, themeColor } from '../core/theme'
import { fitTimelineLabel } from '../engine/timeline-label'
import { isGapEvent, isWaitEvent } from '../core/time'
import { useReplayStore } from '../stores/replay'

const props = defineProps<{ device: DeviceResource; compact?: boolean }>()
const store = useReplayStore()
const canvas = ref<HTMLCanvasElement | null>(null)
const wrapper = ref<HTMLDivElement | null>(null)
const height = ref(260)
const hovered = ref<{ index: number; text: string; left: number; top: number } | null>(null)
let observer: ResizeObserver | null = null
let frame = 0
let columns = 12
let cellWidth = 65
let cellHeight = 43
let gap = 6
const padding = 2
const paintedCells = new Map<string, { name: string | undefined; count: number; selected: boolean }>()
const labelWidths = new Map<string, number>()
let paintedWidth = 0
let paintedHeight = 0
let paintedRatio = 0
let paintedTheme = resolvedTheme.value
let paintedDevice: DeviceResource | null = null
let paintedCompact = false

function cuState(events: { name: string }[]): 'busy' | 'wait' | 'gap' | 'idle' {
  if (!events.length) return 'idle'
  const name = events[0]!.name
  if (isWaitEvent(name)) return 'wait'
  if (isGapEvent(name)) return 'gap'
  return 'busy'
}

function draw(): void {
  frame = 0
  const element = canvas.value
  if (!element || !wrapper.value) return
  const width = wrapper.value.clientWidth
  if (width <= 0) return
  // 折叠缩略模式：正方形小方格（14×14）密集排布，只以颜色表达状态；展开模式保持原尺寸。
  // 列数按正方形边长计算，行数向上取整——每格恒为正方形，行末空位留白。
  const compact = props.compact === true
  if (compact) { cellHeight = 14; cellWidth = 14; gap = 3 } else { cellHeight = 43; gap = 6 }
  const edge = compact ? 0 : padding
  columns = compact
    ? Math.max(8, Math.floor((width - edge * 2 + gap) / (14 + gap)))
    : Math.max(4, Math.min(16, Math.floor((width + gap) / 80)))
  if (!compact) cellWidth = (width - padding * 2 - gap * (columns - 1)) / columns
  const nextHeight = Math.ceil(props.device.cus.length / columns) * (cellHeight + gap) - gap + edge * 2
  height.value = nextHeight
  const ratio = Math.min(window.devicePixelRatio || 1, 2)
  const targetWidth = Math.round(width * ratio)
  const targetHeight = Math.round(nextHeight * ratio)
  const repaint = paintedWidth !== width || paintedHeight !== nextHeight || paintedRatio !== ratio || paintedTheme !== resolvedTheme.value || paintedDevice !== props.device || paintedCompact !== compact
  if (element.width !== targetWidth || element.height !== targetHeight) { element.width = targetWidth; element.height = targetHeight }
  const context = element.getContext('2d')!
  context.setTransform(ratio, 0, 0, ratio, 0, 0)
  if (repaint) { context.clearRect(0, 0, width, nextHeight); paintedCells.clear() }
  paintedWidth = width
  paintedHeight = nextHeight
  paintedRatio = ratio
  paintedTheme = resolvedTheme.value
  paintedDevice = props.device
  paintedCompact = compact
  for (const [index, cu] of props.device.cus.entries()) {
    const left = edge + (index % columns) * (cellWidth + gap)
    const top = edge + Math.floor(index / columns) * (cellHeight + gap)
    const events = store.activeByCu.get(cu.id) ?? []
    const selected = store.selectedCuId === cu.id
    const name = events[0]?.name
    const previous = paintedCells.get(cu.id)
    if (previous && previous.name === name && previous.count === events.length && previous.selected === selected) continue
    paintedCells.set(cu.id, { name, count: events.length, selected })
    if (!repaint) {
      const clearLeft = Math.floor((left - 2) * ratio)
      const clearTop = Math.floor((top - 2) * ratio)
      const clearRight = Math.ceil((left + cellWidth + 2) * ratio)
      const clearBottom = Math.ceil((top + cellHeight + 2) * ratio)
      context.clearRect(clearLeft / ratio, clearTop / ratio, (clearRight - clearLeft) / ratio, (clearBottom - clearTop) / ratio)
    }
    const color = events.length ? eventColor(events[0]!.name) : themeColor('canvas-muted', '#465268')
    const waiting = events.length > 0 && isWaitEvent(events[0]!.name)
    const gapped = events.length > 0 && isGapEvent(events[0]!.name)
    if (compact) {
      // 缩略方格：纯色块表达状态——忙碌=算子色、wait=琥珀、gap=灰、空闲=浅底色；选中描边。
      context.fillStyle = events.length ? color : themeColor('surface-raised', '#1a2230')
      context.strokeStyle = selected ? themeColor('accent', '#b0c6ff') : events.length ? `${color}55` : themeColor('border', '#252d3b')
      context.lineWidth = selected ? 1.4 : 0.5
      context.beginPath()
      context.roundRect(left, top, cellWidth, cellHeight, 3)
      context.fill()
      context.stroke()
      continue
    }
    context.fillStyle = events.length ? `${color}16` : themeColor('surface-raised', '#1a2230')
    context.strokeStyle = selected ? themeColor('accent', '#b0c6ff') : events.length ? `${color}55` : themeColor('border', '#252d3b')
    context.lineWidth = selected ? 1.6 : 1
    context.beginPath()
    context.roundRect(left, top, cellWidth, cellHeight, 5)
    context.fill()
    context.stroke()
    if (events.length) { context.fillStyle = color; context.fillRect(left + 7, top + 9, 3, 3) }
    context.fillStyle = events.length ? themeColor('text-primary', '#dce5f4') : themeColor('text-muted', '#657187')
    context.font = '11px "Segoe UI", sans-serif'
    context.fillText(`CU ${String(cu.index).padStart(2, '0')}`, left + (events.length ? 14 : 8), top + 13)
    context.font = '11px "Segoe UI", sans-serif'
    context.fillStyle = events.length ? color : themeColor('canvas-muted', '#465268')
    // wait = kernel 内 barrier 等待（结构性占用），gap = 跨 launch 空泡：前缀标识避免与计算算子混淆。
    const label = events.length ? (gapped ? '◌ ' : waiting ? '⏳ ' : '') + events[0]!.name.replace('TASK_', '') : '—'
    context.save()
    context.beginPath()
    context.rect(left + 7, top + 20, cellWidth - 13, 16)
    context.clip()
    context.fillText(fitTimelineLabel(label, cellWidth - 15, text => {
      let measured = labelWidths.get(text)
      if (measured === undefined) {
        measured = context.measureText(text).width
        if (labelWidths.size >= 4096) labelWidths.clear()
        labelWidths.set(text, measured)
      }
      return measured
    }), left + 8, top + 32)
    context.restore()
    if (events.length > 1) { context.fillStyle = themeColor('surface-panel', '#10151f'); context.fillRect(left + cellWidth - 20, top + 4, 16, 12); context.fillStyle = themeColor('text-secondary', '#9daec8'); context.fillText(`+${events.length - 1}`, left + cellWidth - 18, top + 13) }
  }
}
function schedule(): void { if (!frame) frame = requestAnimationFrame(draw) }
function hit(event: PointerEvent): number {
  const bounds = canvas.value!.getBoundingClientRect()
  const edge = props.compact === true ? 0 : padding
  const horizontal = event.clientX - bounds.left - edge
  const vertical = event.clientY - bounds.top - edge
  const column = Math.floor(horizontal / (cellWidth + gap))
  const row = Math.floor(vertical / (cellHeight + gap))
  if (column < 0 || column >= columns || horizontal % (cellWidth + gap) > cellWidth || vertical % (cellHeight + gap) > cellHeight) return -1
  const index = row * columns + column
  return index < props.device.cus.length ? index : -1
}
function move(event: PointerEvent): void {
  const index = hit(event)
  if (index < 0) { hovered.value = null; return }
  const cu = props.device.cus[index]!
  const events = store.activeByCu.get(cu.id) ?? []
  const state = cuState(events)
  const stateLabel = state === 'busy' ? '计算中' : state === 'wait' ? 'barrier 等待' : state === 'gap' ? 'launch 空档' : '空闲'
  const taskText = events.length ? events.slice(0, 4).map(event => event.name).join(' · ') : '当前位置无记录任务'
  hovered.value = { index, text: props.compact ? `${stateLabel} · ${taskText}` : taskText, left: event.offsetX, top: event.offsetY }
}
function select(event: PointerEvent): void { const index = hit(event); if (index >= 0) store.selectCu(props.device.cus[index]!.id, true) }
function keyboard(event: KeyboardEvent): void {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Enter'].includes(event.key)) return
  event.preventDefault()
  event.stopPropagation()
  const current = Math.max(0, props.device.cus.findIndex(cu => cu.id === store.selectedCuId))
  const delta = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowDown' ? columns : event.key === 'ArrowUp' ? -columns : 0
  store.selectCu(props.device.cus[Math.max(0, Math.min(props.device.cus.length - 1, current + delta))]!.id, event.key === 'Enter')
}
const ariaLabel = computed(() => `${props.device.label}，${props.device.cus.length} 个 CU 的实时记录任务${props.compact ? '（缩略视图）' : ''}`)
watch(() => [store.activeEvents, store.selectedCuId, props.device, props.compact], schedule)
watch(resolvedTheme, schedule)
onMounted(() => { observer = new ResizeObserver(schedule); if (wrapper.value) observer.observe(wrapper.value); schedule() })
onBeforeUnmount(() => { observer?.disconnect(); if (frame) cancelAnimationFrame(frame) })
</script>

<template>
  <div ref="wrapper" class="cu-grid-wrapper" :style="{ minHeight: `${height}px` }">
    <canvas ref="canvas" class="cu-grid-canvas" :style="{ height: `${height}px` }" tabindex="0" role="img" :aria-label="ariaLabel" @pointermove="move" @pointerleave="hovered = null" @pointerdown="select" @keydown="keyboard" />
    <div v-if="hovered" class="canvas-tooltip" :style="{ left: `${Math.min(hovered.left + 12, Math.max(0, (wrapper?.clientWidth ?? 300) - 260))}px`, top: `${hovered.top + 18}px` }"><strong>CU {{ device.cus[hovered.index]?.index }} · group_0</strong><span>{{ hovered.text }}</span></div>
  </div>
</template>
