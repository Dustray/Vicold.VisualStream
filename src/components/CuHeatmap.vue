<script setup lang="ts">
import { computed, ref, watchPostEffect } from 'vue'
import { formatTime } from '../core/time'
import type { CuResource, TimeRange } from '../core/types'
import { heatColumns, type Lane } from '../engine/trace-analysis'

const props = defineProps<{ lanes: Lane[]; cus: CuResource[]; range: TimeRange; bubbles: boolean }>()
const emit = defineEmits<{ locate: [id: string, range: TimeRange] }>()
const canvas = ref<HTMLCanvasElement>()
const hover = ref('')
const span = computed(() => props.range.end - props.range.start)
watchPostEffect(() => {
  const ctx = canvas.value?.getContext('2d')
  if (!ctx) return
  const pixels = ctx.createImageData(heatColumns, props.lanes.length)
  const color = props.bubbles ? [251, 169, 62] : [42, 206, 180]
  props.lanes.forEach((lane, row) => {
    const values = props.bubbles ? lane.bubbles : lane.activity
    for (let i = 0; i < values.length; i++) {
      const base = (row * heatColumns + i) * 4
      for (let c = 0; c < 3; c++) pixels.data[base + c] = color[c]!
      pixels.data[base + 3] = 10 + 245 * values[i]!
    }
  })
  ctx.putImageData(pixels, 0, 0)
  hover.value = ''
})
function point(event: MouseEvent) {
  const box = canvas.value!.getBoundingClientRect()
  const index = Math.floor((event.clientY - box.top) / box.height * props.lanes.length)
  const col = Math.floor((event.clientX - box.left) / box.width * heatColumns)
  const lane = props.lanes[index]
  if (!lane || col < 0 || col >= heatColumns) return
  const columns = BigInt(heatColumns)
  const start = props.range.start + span.value * BigInt(col) / columns
  const end = props.range.start + (span.value * BigInt(col + 1) + columns - 1n) / columns
  const ratio = (props.bubbles ? lane.bubbles : lane.activity)[col]!
  hover.value = 'CU ' + props.cus[index]!.index + ' · ' + formatTime(start) + ' – ' + formatTime(end) + ' · ' + (100 * ratio).toFixed(2) + '%'
  if (event.type === 'click') emit('locate', lane.id, { start, end })
}
</script>

<template>
  <div class="axis"><span>{{ formatTime(range.start) }}</span><span>{{ hover || '悬停查看占比，点击定位' }}</span><span>{{ formatTime(range.end) }}</span></div>
  <div class="map">
    <div class="ticks"><span v-for="i in Math.ceil(lanes.length / 8)" :key="i">CU {{ cus[(i - 1) * 8]!.index }}</span></div>
    <canvas ref="canvas" :width="heatColumns" :height="lanes.length" :style="{ height: lanes.length * 6 + 'px' }" :aria-label="bubbles ? '空泡占比热力图' : '活动占比热力图'" @mousemove="point" @mouseleave="hover = ''" @click="point" />
  </div>
</template>

<style scoped>
.map { display: flex; overflow: hidden; }
.ticks { width: 50px; flex: none; position: relative; height: 0; }
.ticks span { display: block; height: 48px; font-size: 10px; }
canvas { min-width: 0; flex: 1; image-rendering: pixelated; cursor: crosshair; background: #101d2f; }
.axis { margin: 8px 0 4px 50px; display: flex; justify-content: space-between; font-size: 11px; font-variant-numeric: tabular-nums; }
</style>
