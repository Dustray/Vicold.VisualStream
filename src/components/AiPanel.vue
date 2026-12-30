<script setup lang="ts">
import { computed, markRaw, onBeforeUnmount, ref, toRef, watch } from 'vue'
import { ChevronDown, Copy, Crosshair, Sparkles } from 'lucide-vue-next'
import MarkdownIt from 'markdown-it'
import { analyzeTrace } from '../ai/analysis'
import type { ReplayEvent, TimeRange } from '../core/types'
import { formatTime } from '../core/time'
import { copyText } from '../lib/clipboard'
import { useAiStore } from '../stores/ai'
import { useReplayStore } from '../stores/replay'
import Button from './ui/Button.vue'

defineEmits<{ configure: []; summarize: [] }>()
const store = useReplayStore()
const ai = useAiStore()
const result = computed(() => store.ui.aiReport)
const expanded = toRef(store.ui, 'aiExpanded')
const showOriginal = ref(false)
const markdown = new MarkdownIt({ html: false })
markdown.renderer.rules.image = (tokens, index) => markdown.utils.escapeHtml(tokens[index]!.content)
markdown.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
  tokens[index]!.attrSet('target', '_blank')
  tokens[index]!.attrSet('rel', 'noopener noreferrer')
  return renderer.renderToken(tokens, index, options)
}
const originalHtml = computed(() => showOriginal.value ? markdown.render(result.value?.analysisSummary ?? '') : '')
const error = ref('')
const progress = ref('')
let controller: AbortController | undefined

function stop(): void {
  controller?.abort()
  controller = undefined
  progress.value = ''
}
onBeforeUnmount(stop)
watch([() => ai.active, () => store.selection, () => store.selectedDeviceIds,
  () => store.displayedSources.map(source => [source, source.offset])], () => {
  stop()
  error.value = ''
})

function selectAi(event: Event): void {
  const select = event.target as HTMLSelectElement
  ai.select(select.value)
  select.value = ai.settings.activeName
}

function analyzeSelection(range: TimeRange): void {
  stop()
  void run(range)
}
defineExpose({ analyzeSelection })

async function run(selection = store.selection): Promise<void> {
  if (!ai.active || controller || store.loading) return
  controller = new AbortController()
  const { signal } = controller
  error.value = ''
  try {
    const report = await analyzeTrace(store, ai.active, signal, name => { progress.value = name }, selection)
    if (!signal.aborted) {
      store.ui.aiReport = markRaw(report)
      expanded.value = undefined
      showOriginal.value = false
    }
  } catch (reason) {
    if (!signal.aborted) error.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    if (!signal.aborted) stop()
  }
}

function locate(event: ReplayEvent): void {
  if (!store.displayedSources.some(source => source.source.metadata.id === event.sourceId) ||
      (event.deviceId && !store.displayedDevices.some(device => device.id === event.deviceId))) {
    store.notify('请先显示此算子所在的文件和计算卡', 'error')
    return
  }
  store.clock.pause()
  const { start, end } = store.viewport
  if (event.start >= start && event.end <= end) store.seek(event.start)
  else store.locateEvent(event, true)
}

function locationLabel(event: ReplayEvent): string {
  const device = store.devices.find(item => item.id === event.deviceId)
  const cu = device?.cus.find(item => item.id === event.cuId)
  const position = cu ? `${device!.label} · CU ${cu.index}` : `轨道 #${event.trackId}`
  return position + ' · ' + formatTime(event.start)
}

async function copyPrompt(prompt: string): Promise<void> {
  try {
    await copyText(prompt)
    store.notify('已复制优化提示')
  } catch (reason) {
    store.notify('复制失败：' + String(reason), 'error')
  }
}
</script>

<template>
  <div v-if="!ai.active" class="metrics-empty ai-panel">
    <div class="empty-symbol"><Sparkles :size="30" /></div>
    <h3>请先配置 AI 接口</h3>
    <Button @click="$emit('configure')">配置 AI</Button>
    <p v-if="ai.error" role="alert">{{ ai.error }}</p>
  </div>
  <section v-else class="ai-panel">
    <div class="ai-actions">
      <select aria-label="当前 AI" :value="ai.active.name" :disabled="!!progress" @change="selectAi">
        <option v-for="item in ai.settings.connections" :key="item.name" :value="item.name">{{ item.name }} · {{ item.model }}</option>
      </select>
      <Button variant="secondary" @click="$emit('configure')">管理 AI 配置</Button>
      <Button v-if="result" variant="secondary" :aria-expanded="showOriginal" @click="showOriginal = !showOriginal">
        {{ showOriginal ? '隐藏原文' : '显示原文' }}
      </Button>
      <div class="run-actions">
        <Button v-if="result?.items.length" variant="secondary" aria-haspopup="dialog" @click="$emit('summarize')">归纳优化点</Button>
        <Button v-if="progress" @click="stop">停止分析</Button>
        <Button v-else :disabled="store.loading || !store.displayedSources.length" @click="run()"><Sparkles :size="14" />{{ result ? '重新分析' : '开始分析' }}</Button>
      </div>
    </div>
    <p v-if="progress" role="status">{{ progress }}</p>
    <p v-else-if="error || ai.error" role="alert">{{ error || ai.error }}</p>
    <p v-else-if="!store.displayedSources.length">请先导入并勾选记录。</p>
    <p v-else-if="!result">{{ store.selection ? '当前选区' : '完整记录' }} · 仅分析每次 decode 内部 · {{ store.displayedSources.length }} 个来源</p>
    <section v-if="showOriginal && result" class="original" aria-label="分析原文" data-copyable>
      <div v-if="originalHtml" v-html="originalHtml" />
      <p v-else>模型未提供分析说明。</p>
    </section>
    <p v-if="result?.reason">{{ result.reason }}</p>
    <table v-else-if="result" aria-label="算子优化建议">
      <thead>
        <tr><th>序号</th><th>涉及的算子</th><th>优化点</th><th>优化提示</th><th>操作</th></tr>
      </thead>
      <tbody>
        <template v-for="(item, index) in result.items" :key="index">
          <tr class="suggestion" :class="{ expanded: expanded === index }">
            <td class="index">{{ index + 1 }}</td>
            <td>
              <button v-for="event in item.operators" :key="event.sourceId + '/' + event.id"
                class="operator" :title="'定位到 ' + locationLabel(event)"
                @click="locate(event)">
                <span><Crosshair :size="13" />{{ event.name }}</span>
                <small>{{ locationLabel(event) }}</small>
              </button>
            </td>
            <td class="summary" data-copyable><small>Decode {{ item.decode }}</small>{{ item.summary }}</td>
            <td>
              <div class="prompt" data-copyable>{{ item.prompt }}</div>
              <Button variant="ghost" size="sm" @click="copyPrompt(item.prompt)"><Copy :size="13" />复制提示</Button>
            </td>
            <td>
              <Button size="sm" variant="secondary" :aria-expanded="expanded === index" @click="expanded = expanded === index ? undefined : index">
                详情<ChevronDown :size="13" />
              </Button>
            </td>
          </tr>
          <tr v-if="expanded === index" class="details">
            <td colspan="5">
              <dl data-copyable>
                <dt>数据证据</dt><dd>{{ item.evidence }}</dd>
                <dt>可能原因</dt><dd>{{ item.hypothesis }}</dd>
                <dt>优化方案</dt><dd>{{ item.action }}</dd>
                <dt>复测指标</dt><dd>{{ item.verification }}</dd>
              </dl>
            </td>
          </tr>
        </template>
      </tbody>
    </table>
    <p v-else-if="!progress && !error && store.displayedSources.length">分析会向所选接口发送文件名、性能统计和按需读取的事件信息。</p>
  </section>
</template>

<style scoped>
section.ai-panel { flex: 1; padding: 14px 16px; font-size: 13px; }
.ai-actions { flex-wrap: wrap; }
.ai-actions > :last-child { margin-left: auto; }
.run-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
p { margin-top: 12px; color: var(--vs-text-secondary, #9eb1ce); }
p[role="alert"] { color: var(--vs-text-primary, #d6e0ef); }
.original {
  margin-top: 14px; padding: 12px 16px; max-height: 35vh; overflow: auto; overscroll-behavior: contain;
  border: 1px solid var(--vs-border, #2b3b52); border-radius: 8px;
  background: var(--vs-surface-raised, #1b283b); line-height: 1.7; overflow-wrap: anywhere;
}
.original :deep(h1), .original :deep(h2), .original :deep(h3) { margin-block: 0.6em 0.3em; font-size: 14px; font-weight: 600; }
.original :deep(p), .original :deep(ul), .original :deep(ol), .original :deep(pre) { margin-block: 0.45em; }
.original :deep(ul), .original :deep(ol) { padding-inline-start: 1.5em; }
.original :deep(ul) { list-style: disc; }
.original :deep(ol) { list-style: decimal; }
.original :deep(pre) { overflow: auto; padding: 8px; background: var(--vs-surface-panel, #101722); border-radius: 4px; }
.original :deep(a) { color: var(--vs-accent, #9dbbfa); text-decoration: underline; }
table {
  width: 100%; min-width: 470px; table-layout: fixed; margin-top: 14px;
  border-spacing: 0; border-collapse: separate; font-size: 12px; line-height: 1.65;
  border: 1px solid var(--vs-border, #2b3b52); border-radius: 9px;
}
th, td { padding: 12px 10px; text-align: left; vertical-align: top; overflow-wrap: anywhere; border-bottom: 1px solid var(--vs-border, #2b3b52); }
th {
  position: sticky; top: 0; z-index: 1; padding-block: 9px; white-space: nowrap;
  background: var(--vs-surface-raised, #1b283b); color: var(--vs-text-secondary, #9eb1ce); font-weight: 500;
}
th:first-child { width: 42px; padding-inline: 4px; border-top-left-radius: 8px; }
th:nth-child(2) { width: 24%; }
th:nth-child(3) { width: 23%; }
th:last-child { width: 76px; border-top-right-radius: 8px; }
th:first-child, th:last-child, .index, .suggestion td:last-child { text-align: center; }
tbody tr:last-child td { border-bottom: 0; }
tbody tr:last-child td:first-child { border-bottom-left-radius: 8px; }
tbody tr:last-child td:last-child { border-bottom-right-radius: 8px; }
.suggestion:hover, .expanded { background: color-mix(in srgb, var(--vs-accent, #9dbbfa) 5%, transparent); }
.index { font-variant-numeric: tabular-nums; color: var(--vs-text-muted, #8da2bf); }
.operator { display: block; text-align: left; color: var(--vs-accent, #9dbbfa); overflow-wrap: anywhere; font-weight: 500; }
.operator span { display: flex; gap: 5px; align-items: baseline; }
.operator svg { align-self: flex-start; margin-top: 3px; }
.operator + .operator { margin-top: 10px; }
small { display: block; font-size: 11px; font-weight: 400; color: var(--vs-text-muted, #8da2bf); }
.operator small { padding-left: 18px; margin-top: 2px; font-variant-numeric: tabular-nums; }
.operator:hover span { text-decoration: underline; }
.summary { color: var(--vs-text-primary, #d6e0ef); font-weight: 500; }
.summary small { margin-bottom: 4px; color: var(--vs-text-secondary, #9eb1ce); font-variant-numeric: tabular-nums; }
.prompt { color: var(--vs-text-secondary, #9eb1ce); white-space: pre-wrap; }
td .ui-button-ghost { margin: 5px 0 0 -8px; color: var(--vs-accent, #9dbbfa); }
td .ui-button-secondary { padding-inline: 6px; gap: 3px; }
.expanded td:last-child svg { transform: rotate(180deg); }
.details td { padding: 0; background: var(--vs-surface-raised, #1b283b); }
dl { display: grid; grid-template-columns: auto 1fr; gap: 9px 18px; padding: 14px 20px; margin: 0; }
dt { font-weight: 500; color: var(--vs-text-secondary, #9eb1ce); }
dd { margin: 0; white-space: pre-wrap; }
@media (max-width: 1150px) {
  th, td { padding-inline: 6px; }
  th:last-child { width: 68px; }
  .operator small { padding-left: 0; }
}
</style>
