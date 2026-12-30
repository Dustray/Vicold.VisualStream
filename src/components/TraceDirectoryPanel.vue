<script setup lang="ts">
import { inject, ref } from 'vue'
import { ChevronDown, ChevronRight, FolderOpen, FolderSearch, LoaderCircle, X } from 'lucide-vue-next'
import { formatBytes } from '../core/time'
import { useReplayStore } from '../stores/replay'
import { traceDirectoryKey } from '../stores/trace-directory'

const monitor = inject(traceDirectoryKey)!
const store = useReplayStore()
const opening = ref('')
const dateTime = new Intl.DateTimeFormat('sv-SE', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
})

function updatedAt(modifiedMs: number): string {
  const minutes = Math.floor((monitor.now - modifiedMs) / 60_000)
  if (minutes < 0 || minutes >= 24 * 60) return dateTime.format(modifiedMs)
  if (minutes < 60) return `${minutes}分钟前`
  return `${Math.floor(minutes / 60)}小时${minutes % 60}分钟前`
}

async function openFile(path: string) {
  if (opening.value || store.loading || !monitor.directory) return
  opening.value = path
  try {
    const file = await monitor.directory.open(path)
    await store.importFiles([file])
  } catch (error) {
    store.notify(`打开记录失败：${error}`, 'error')
  } finally { opening.value = '' }
}
</script>

<template>
  <section class="sidebar-panel trace-directory" aria-label="监控目录" :class="{ 'is-collapsed': !monitor.expanded, configured: monitor.directory }">
    <div class="sidebar-section-heading">
      <template v-if="monitor.directory">
        <button class="sidebar-section-toggle" :aria-expanded="monitor.expanded" aria-controls="monitored-files" @click="monitor.expanded = !monitor.expanded">
          <ChevronDown v-if="monitor.expanded" :size="12" /><ChevronRight v-else :size="12" />监控目录
        </button>
        <span class="count-badge">{{ monitor.files.length }}</span>
        <button class="icon-button" title="停止监控" aria-label="停止监控" :disabled="monitor.configuring" @click="monitor.configure('clear')"><X :size="13" /></button>
      </template>
      <template v-else>
        <span><FolderSearch :size="14" />监控目录</span>
        <button class="choose-directory" :disabled="monitor.configuring" @click="monitor.configure('choose')">选择目录</button>
      </template>
    </div>
    <div v-show="monitor.expanded" id="monitored-files" class="directory-content">
      <button v-if="monitor.directory" class="directory-path" aria-label="更换监控目录" :title="'更换监控目录 · ' + monitor.directory.path" :disabled="monitor.configuring" @click="monitor.configure('choose')">
        <FolderOpen :size="13" /><span>{{ monitor.directory.path }}</span>
      </button>
      <div v-if="monitor.directory || monitor.error" class="sidebar-panel-body">
        <p v-if="monitor.error" class="directory-error" role="alert">{{ monitor.error }}</p>
        <p v-else-if="!monitor.files.length" class="history-empty">暂无 trace 文件</p>
        <button v-for="file in monitor.files" :key="file.path" class="monitored-file"
          :title="file.name + '\n' + dateTime.format(file.modifiedMs)" :aria-label="'打开监控文件 ' + file.name"
          :disabled="store.loading || !!opening" @click="openFile(file.path)">
          <strong><bdi dir="ltr">{{ file.name }}</bdi></strong>
          <small><span>{{ formatBytes(file.size) }}</span><LoaderCircle v-if="opening === file.path" class="animate-spin" :size="11" />{{ updatedAt(file.modifiedMs) }}</small>
        </button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.trace-directory { max-height: min(32%, 300px); }
.trace-directory.configured:not(.is-collapsed) { min-height: 116px; }
.trace-directory .sidebar-section-heading { gap: 4px; }
.trace-directory .icon-button { width: 20px; height: 22px; }
.choose-directory { color: var(--vs-accent, #9abaff); font-size: 11px; font-weight: 500; }
.choose-directory:hover { text-decoration: underline; }
.directory-content { display: flex; flex-direction: column; min-height: 0; }
.directory-path { display: flex; flex-shrink: 0; align-items: center; gap: 6px; padding: 6px 10px; color: var(--vs-text-secondary, #8fa4c3); font-size: 11px; }
.directory-path:hover { color: var(--vs-accent, #9abaff); }
.directory-path span, .monitored-file strong { direction: rtl; text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.directory-content .sidebar-panel-body { padding: 0 4px 4px; }
.directory-error { padding: 6px; color: var(--vs-danger, #ffb4be); font-size: 11px; overflow-wrap: anywhere; }
.monitored-file { width: 100%; display: block; text-align: left; padding: 6px; border-radius: 4px; }
.monitored-file:hover:not(:disabled), .monitored-file:focus-visible { background: var(--vs-surface-hover, #151e2c); }
.monitored-file strong { display: block; font-size: 12px; font-weight: 500; }
.monitored-file small { display: flex; align-items: center; justify-content: space-between; color: var(--vs-text-secondary, #8097b7); font-size: 11px; margin-top: 3px; font-variant-numeric: tabular-nums; white-space: nowrap; }
</style>
