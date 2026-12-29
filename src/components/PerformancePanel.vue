<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { formatTime } from '../core/time'
import type { ReplayDataSource, TimeRange } from '../core/types'
import { LatestQuery } from '../engine/latest-query'
import { analyze, compare, type Input, type Report } from '../engine/analysis-report'
import { heatColumns, type Ranking } from '../engine/trace-analysis'
import { useReplayStore, type ReplayStore } from '../stores/replay'
import { useSessionsStore } from '../stores/sessions'
import CuHeatmap from './CuHeatmap.vue'

const store = useReplayStore()
const sessions = useSessionsStore()
const tab = ref<'operators' | 'gaps' | 'load' | 'heat' | 'compare'>('operators')
const scope = ref<'full' | 'selection' | 'viewport'>(store.selection ? 'selection' : 'full')
const mergeNumbers = ref(false)
const bubbles = ref(false)
const heatHover = ref('')
const match = ref('')
const limit = ref(80)
const primaryId = ref('')
const secondaryId = ref('')
const sort = ref<'total' | 'count' | 'p95' | 'max' | 'average'>('total')
const selected = computed(() => store.displayedSources.find(s => s.source.metadata.id === primaryId.value) ?? store.displayedSources[0])
const alternatives = computed(() => sessions.sessions.flatMap(session => session.store.displayedSources
  .filter(source => source !== selected.value && source.modelId === store.computeModelId)
  .map(source => ({ session, source }))))
const other = computed(() => alternatives.value.find(item => item.source.source.metadata.id === secondaryId.value) ?? alternatives.value[0])
const sourceDevices = (source: ReplayDataSource, owner: ReplayStore) =>
  (source.devices ?? (source.device ? [source.device] : [])).filter(device => !owner.deviceFilterActive || owner.selectedDeviceIds.has(device.id))
watch(() => store.selection, selection => {
  if (selection) scope.value = 'selection'
  else if (scope.value === 'selection') scope.value = 'full'
})
const range = computed(() => scope.value === 'viewport' ? store.viewport : scope.value === 'selection' && store.selection ? store.selection : store.bounds)
const comparingFull = computed(() => scope.value === 'full' && tab.value === 'compare' && store.displayedSources.length > 1)
const alignment = shallowRef<{ name: string; a: bigint; b: bigint; width: bigint } | null>(null)
watch([scope, selected, other, tab, mergeNumbers, range], () => { alignment.value = null })
function align(first: Ranking, second: Ranking) {
  alignment.value = {
    name: first.name, a: first.peak.start, b: second.peak.start,
    width: 4n * (maximum(first) > maximum(second) ? maximum(first) : maximum(second)),
  }
}
function zoomPair(inward: boolean) {
  const pair = alignment.value
  if (!pair) return
  const width = inward ? pair.width / 2n : pair.width * 2n
  if (width >= 1n && (inward || width <= 4n * (store.bounds.end - store.bounds.start))) alignment.value = { ...pair, width }
}
function analysisRange(source: ReplayDataSource, period: TimeRange): TimeRange {
  const pair = alignment.value
  if (pair) {
    const start = (source === selected.value ? pair.a : pair.b) - pair.width / 4n
    return { start, end: start + pair.width }
  }
  return comparingFull.value ? source.range : period
}
function input(source: ReplayDataSource, owner: ReplayStore, period: TimeRange): Input {
  return { source, devices: sourceDevices(source, owner), range: { ...analysisRange(source, period) }, mergeNumbers: mergeNumbers.value }
}
const inputs = computed(() => store.displayedSources
  .filter(source => !alignment.value || source === selected.value || source === other.value?.source)
  .map(source => input(source, store, range.value)))
const comparison = computed(() => {
  if (tab.value !== 'compare' || !other.value || !selected.value) return []
  const { session, source } = other.value
  if (session.id === sessions.activeId) return []
  const owner = session.store
  const period = scope.value === 'selection' ? owner.selection : scope.value === 'viewport' ? owner.viewport : source.range
  return period ? [input(source, owner, period)] : []
})
function reportsFor(requests: () => Input[]) {
  const reports = shallowRef<Report[]>([])
  const loading = ref(false)
  const error = ref('')
  const query = new LatestQuery<Report[]>(result => {
    reports.value = result
    loading.value = false
  }, reason => {
    error.value = String(reason)
    loading.value = false
  })
  watch(requests, items => {
    query.cancel()
    reports.value = []
    error.value = ''
    loading.value = !!items.length
    if (items.length) query.schedule(() => Promise.all(items.map(analyze)), 180)
  }, { immediate: true })
  onBeforeUnmount(() => query.cancel())
  return { reports, loading, error }
}
const { reports, loading, error } = reportsFor(() => inputs.value)
const secondary = reportsFor(() => comparison.value)
const primary = computed(() => reports.value.find(r => r.source === selected.value))
const target = computed(() => [...reports.value, ...secondary.reports.value].find(r => r.source === other.value?.source))
const devices = computed(() => reports.value.flatMap(report => report.devices.map(load => ({ ...load, report }))))
const spread = computed(() => {
  const values = devices.value.map(d => d.ratio)
  return ((Math.max(...values) - Math.min(...values)) * 100).toFixed(2)
})
const maximum = (row: Ranking) => row.peak.end - row.peak.start
const average = (row: Ranking) => row.total / BigInt(row.count)
const percentage = (value: bigint, total: bigint) => total ? (100 * Number(value) / Number(total)).toFixed(2) + '%' : '—'
const matches = (row: { name: string }) => row.name.toLowerCase().includes(match.value.trim().toLowerCase())
const ranking = computed(() => {
  const values = primary.value?.[tab.value === 'gaps' ? 'gaps' : 'operators'] ?? []
  const key = sort.value
  const metric = (row: Ranking) => key === 'max' ? maximum(row) : key === 'average' ? average(row) : row[key]
  const rows = values.filter(matches)
  if (key !== 'total') rows.sort((a, b) => Number(metric(b)) - Number(metric(a)))
  return { rows, total: values.reduce((sum, item) => sum + item.total, 0n) }
})
const difference = computed(() => compare(primary.value?.operators ?? [], target.value?.operators ?? []).filter(matches))
const pairGraphs = computed(() => [primary.value, target.value].map(report => {
  if (!report?.lanes.length) return ''
  const sums = new Float64Array(heatColumns)
  for (const lane of report.lanes) lane.activity.forEach((value, index) => { sums[index]! += value })
  return 'M0 100 ' + Array.from(sums, (sum, i) => 'L' + i + ' ' + (100 - sum * 100 / report.lanes.length) + ' H' + (i + 1)).join(' ') + ' V100 Z'
}))
function summary(report: Report) {
  const total = report.devices.reduce((sum, device) => sum + device.capacity, 0n)
  const busy = report.devices.reduce((sum, device) => sum + device.busy, 0n)
  const gap = report.devices.reduce((sum, device) => sum + device.gap, 0n)
  return formatTime(report.range.end - report.range.start) + (total ? ' · 活动 ' + percentage(busy, total) + ' · 空泡 ' + percentage(gap, total) : '')
}
watch([tab, match, primaryId, secondaryId], () => { limit.value = 80 })
async function locate(report: Report, period: TimeRange, cuId?: string, trackId?: number) {
  const session = sessions.sessions.find(item => item.store.sources.includes(report.source))
  if (!session) return
  const owner = session.store
  if (session.id !== sessions.activeId) {
    sessions.activate(session.id)
    await nextTick()
  }
  owner.clock.pause()
  owner.seek(period.start)
  owner.zoomToRange(period)
  owner.selectedEvent = null
  owner.eventArgs = {}
  if (cuId) {
    const cu = owner.cus.find(item => item.id === cuId)
    owner.selectedCuId = cuId
    trackId ??= cu?.groups[0]?.trackIds[0]
  }
  if (trackId === undefined) return
  const sourceId = report.source.source.metadata.id
  if (owner.computeModelId === 'megakernel') owner.timelineFocus = { sourceId, trackId }
  else owner.focusEventTrack({ sourceId, trackId, depth: 0 })
}
function jump(report: Report, row: Ranking) {
  locate(report, row.peak, report.source.trackMap.get(row.peak.trackId)?.cuId, row.peak.trackId)
}
</script>

<template>
  <section class="analysis" aria-label="性能分析">
    <div class="tools">
      <button :aria-pressed="tab === 'operators'" @click="tab = 'operators'">算子排行</button>
      <template v-if="store.supportsCu">
        <button :aria-pressed="tab === 'gaps'" @click="tab = 'gaps'">空泡分析</button>
        <button :aria-pressed="tab === 'load'" @click="tab = 'load'">多卡负载</button>
        <button :aria-pressed="tab === 'heat'" @click="tab = 'heat'">CU 热力图</button>
      </template>
      <button :aria-pressed="tab === 'compare'" @click="tab = 'compare'">Trace 对比</button>
      <select v-model="scope" aria-label="分析范围">
        <option value="full">全程</option><option value="selection" :disabled="!store.selection">选区</option><option value="viewport">当前视口</option>
      </select>
      <select v-if="tab === 'heat'" v-model="bubbles" aria-label="热力图指标"><option :value="false">活动占比</option><option :value="true">空泡占比</option></select>
    </div>
    <div v-if="tab !== 'heat' && tab !== 'load'" class="tools">
      <select v-if="store.displayedSources.length > 1" :value="selected?.source.metadata.id" aria-label="分析文件" @change="primaryId = ($event.target as HTMLSelectElement).value">
        <option v-for="s in store.displayedSources" :key="s.source.metadata.id" :value="s.source.metadata.id">{{ s.source.metadata.filename }}</option>
      </select>
      <select v-if="tab === 'compare' && alternatives.length" :value="other?.source.source.metadata.id" aria-label="对比文件" @change="secondaryId = ($event.target as HTMLSelectElement).value">
        <option v-for="item in alternatives" :key="item.source.source.metadata.id" :value="item.source.source.metadata.id">{{ item.session.name }} · {{ item.source.source.metadata.filename }}</option>
      </select>
      <input v-model="match" type="search" placeholder="筛选名称" aria-label="筛选分析结果" />
      <label><input v-model="mergeNumbers" type="checkbox" /> 合并数字编号</label>
      <select v-if="tab !== 'compare'" v-model="sort" aria-label="排行依据">
        <option value="total">累计耗时 ↓</option><option value="count">次数 ↓</option><option value="average">平均耗时 ↓</option><option value="p95">P95 ↓</option><option value="max">最大耗时 ↓</option>
      </select>
    </div>
    <p v-if="error || secondary.error.value" role="alert">{{ error || secondary.error.value }}</p>
    <p v-else-if="loading || secondary.loading.value" role="status">正在统计任务区间…</p>
    <p v-else-if="!primary">请选择要分析的文件。</p>
    <template v-else-if="tab === 'load'">
      <p title="同一 CU 重叠只计一次，首尾未覆盖时间单列。">各卡活动率极差 {{ spread }} 个百分点</p>
      <table><thead><tr><th>计算卡</th><th>CU</th><th>活动率</th><th>空泡率</th><th>未覆盖</th><th>累计空泡</th></tr></thead>
        <tbody><tr v-for="d in devices" :key="d.device.id">
          <td :title="d.report.source.source.metadata.filename" :style="{ borderLeftColor: store.sourceColor(d.report.source.source.metadata.id) }"><button @click="store.selectDeviceFilter(d.device.id)">{{ d.device.label }}</button></td>
          <td>{{ d.rows.length }}</td><td><meter min="0" max="1" :value="d.ratio" /> {{ percentage(d.busy, d.capacity) }}</td>
          <td>{{ percentage(d.gap, d.capacity) }}</td><td>{{ percentage(d.capacity - d.busy - d.gap, d.capacity) }}</td><td>{{ formatTime(d.gap) }}</td>
        </tr></tbody>
      </table>
    </template>
    <template v-else-if="tab === 'heat'">
      <p title="每行一个 CU，颜色越亮占比越高。">{{ bubbles ? '橙色表示相邻任务之间的空泡。' : '青色表示任务活动。' }}</p>
      <div v-if="devices.length" class="axis">
        <span>{{ formatTime(primary.range.start) }}</span><span>{{ heatHover }}</span><span>{{ formatTime(primary.range.end) }}</span>
      </div>
      <div v-for="d in devices" :key="d.device.id" class="heat" :style="{ borderLeftColor: store.sourceColor(d.report.source.source.metadata.id) }">
        <strong>{{ d.device.label }} · {{ d.report.source.source.metadata.filename }}</strong>
        <CuHeatmap :lanes="d.rows" :cus="d.device.cus" :range="d.report.range" :bubbles="bubbles" @hover="heatHover = $event" @locate="(id, period) => locate(d.report, period, id)" />
      </div>
    </template>
    <template v-else-if="tab === 'compare'">
      <p v-if="!other">请在本会话或另一个会话勾选第二份相同计算模式的 Trace。</p>
      <p v-else-if="!target">请在对比会话也框选时间段，或切换到全程。</p>
      <template v-else>
        <div v-if="alignment" class="tools">
          <span>对齐 {{ alignment.name }} 最长区间起点</span>
          <button @click="zoomPair(true)">同步放大</button><button @click="zoomPair(false)">同步缩小</button>
          <button @click="alignment = null">取消对齐</button>
        </div>
        <div class="pair">
          <div v-for="(report, i) in [primary, target]" :key="report.source.source.metadata.id" :style="{ borderLeftColor: store.sourceColor(report.source.source.metadata.id) }">
            <strong :title="report.source.source.metadata.filename">{{ i ? 'B' : 'A' }} · {{ report.source.source.metadata.filename }}</strong>
            <p>{{ summary(report) }}</p>
            <svg v-if="pairGraphs[i]" viewBox="0 0 128 100" preserveAspectRatio="none" aria-label="CU 平均活动率">
              <path :d="pairGraphs[i]" :fill="i ? '#35b9a2' : '#6993eb'" />
              <path v-if="alignment" d="M32 0 V100" stroke="currentColor" vector-effect="non-scaling-stroke" />
            </svg>
            <small>{{ formatTime(report.range.start) }} – {{ formatTime(report.range.end) }}</small>
          </div>
        </div>
        <p :title="`按累计耗时变化绝对值排序，点击耗时定位。${alignment ? '两侧窗口等宽，超出记录范围的时段无活动。' : '点击算子名按两侧最长区间起点对齐。'}`">按累计耗时变化绝对值排序</p>
        <table><thead><tr><th>算子</th><th>A 累计</th><th>B 累计</th><th>B − A</th><th>变化</th></tr></thead>
          <tbody><tr v-for="row in difference.slice(0, limit)" :key="row.name">
            <td :title="row.name"><button v-if="row.first && row.second" title="按最长区间起点对齐" @click="align(row.first, row.second)">{{ row.name }}</button><span v-else>{{ row.name }}</span></td>
            <td><button v-if="row.first" @click="jump(primary, row.first)">{{ formatTime(row.first.total) }}</button><span v-else>—</span></td>
            <td><button v-if="row.second" @click="jump(target, row.second)">{{ formatTime(row.second.total) }}</button><span v-else>—</span></td>
            <td :class="{ increase: row.delta > 0n, decrease: row.delta < 0n }">{{ row.delta > 0n ? '+' : '' }}{{ formatTime(row.delta) }}</td>
            <td>{{ !row.first ? '新增' : !row.second ? '移除' : percentage(row.delta, row.first.total) }}</td>
          </tr></tbody>
        </table>
        <button v-if="difference.length > limit" @click="limit += 80">显示更多</button>
      </template>
    </template>
    <template v-else>
      <p :title="tab === 'gaps' ? '同一 CU 合并重叠任务后，取相邻算子之间的空档。首尾不推断，无法区分同步等待与其他空闲。占比按全部累计耗时计算，点击最大值定位。' : `${store.supportsCu ? '仅统计 CU 任务，排除阶段轨道。' : '按原始区间统计。'}累计时长包含并发和嵌套。占比按全部累计耗时计算，点击最大值定位。`">{{ summary(primary) }} · {{ ranking.rows.length }} 项</p>
      <table v-if="ranking.rows.length">
        <thead><tr><th>{{ tab === 'gaps' ? '前序 → 后继' : '算子' }}</th><th>次数</th><th>累计</th><th>平均</th><th>P95</th><th>最大</th><th>占比</th></tr></thead>
        <tbody><tr v-for="row in ranking.rows.slice(0, limit)" :key="row.name">
          <td :title="row.name">{{ row.name }}</td><td>{{ row.count.toLocaleString() }}</td><td>{{ formatTime(row.total) }}</td>
          <td>{{ formatTime(average(row)) }}</td><td>{{ formatTime(row.p95) }}</td>
          <td><button title="定位最长区间" @click="jump(primary, row)">{{ formatTime(maximum(row)) }}</button></td>
          <td>{{ percentage(row.total, ranking.total) }}</td>
        </tr></tbody>
      </table>
      <button v-if="ranking.rows.length > limit" @click="limit += 80">显示更多</button>
    </template>
  </section>
</template>

<style scoped>
.analysis { flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain; padding: 10px 16px; font-size: 12px; color: var(--vs-text-secondary, #b6c8e2); font-variant-numeric: tabular-nums; }
.tools { display: flex; flex-wrap: wrap; gap: 6px 10px; align-items: center; margin-bottom: 8px; }
.tools button, select, input[type=search] { padding: 5px 8px; border-radius: 5px; color: inherit; border: 1px solid var(--vs-border, #263952); background: var(--vs-surface-panel, #121e31); }
.tools button[aria-pressed=true], button:hover { border-color: var(--vs-accent, #86b1fd); color: var(--vs-accent, #86b1fd); }
select { max-width: 235px; }
input[type=search] { width: 130px; }
label { display: flex; gap: 5px; align-items: center; }
p { margin: 6px 0; color: var(--vs-text-muted, #8ea6c6); line-height: 1.5; }
table { width: 100%; }
th, td { text-align: right; white-space: nowrap; }
th { position: sticky; top: -10px; background: var(--vs-surface-panel, #101928); }
th:first-child, td:first-child { max-width: 260px; overflow: hidden; text-overflow: ellipsis; text-align: left; border-left: 3px solid transparent; padding-left: 9px; }
tbody tr:hover { background: var(--vs-surface-hover, #172840); }
button { color: var(--vs-accent, #86b1fd); }
meter { width: 72px; vertical-align: middle; }
.pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
.pair strong { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pair svg { width: 100%; height: 42px; background: var(--vs-surface-hover, #172840); }
.heat { margin: 14px 0; border-left: 3px solid transparent; padding-left: 10px; }
.axis { position: sticky; top: -10px; z-index: 1; display: flex; justify-content: space-between; padding: 6px 0 6px 63px; font-size: 11px; background: var(--vs-surface-panel, #101928); }
.pair > div { border-left: 3px solid transparent; padding-left: 10px; }
.increase { color: #dc8042; }
.decrease { color: #21ae91; }
</style>
