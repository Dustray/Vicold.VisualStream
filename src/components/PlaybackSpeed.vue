<script setup lang="ts">
import { computed, toRef, watch } from 'vue'
import { playbackSpeeds as speeds } from '../core/playback-speed'
import { useReplayStore } from '../stores/replay'

const store = useReplayStore()
const lastPreset = toRef(store.ui, 'lastPreset')
const preset = computed(() => speeds.findIndex(value => Math.abs(value - store.speed) < 1e-10))
const position = computed(() => preset.value < 0 ? lastPreset.value : preset.value)
const speedLabel = computed(() => `${store.speed.toLocaleString('en-US', { maximumFractionDigits: 6 })}×`)
watch(preset, index => { if (index >= 0) lastPreset.value = index }, { immediate: true, flush: 'sync' })

function changeSpeed(event: Event): void {
  const index = Number((event.target as HTMLInputElement).value)
  const speed = speeds[index]
  if (speed === undefined) return
  lastPreset.value = index
  store.clock.setSpeed(speed)
}
</script>

<template>
  <div class="playback-speed">
    <label class="speed-slider-label" :title="`重放速度 ${speedLabel} · 拖动切换固定档位 · E 加速 / Q 减速`">
      <span>速度</span>
      <input type="range" min="0" :max="speeds.length - 1" step="1" :value="position" aria-label="重放速度" :aria-valuetext="speedLabel" list="playback-speed-stops" @input="changeSpeed" />
      <datalist id="playback-speed-stops"><option v-for="(speed, index) in speeds" :key="speed" :value="index" :label="`${speed}×`" /></datalist>
      <output class="speed-value">{{ speedLabel }}</output>
    </label>
  </div>
</template>
