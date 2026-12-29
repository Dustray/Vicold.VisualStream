<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue'
import { workspaceHost } from './host'
import ReplayWorkspace from './ReplayWorkspace.vue'
import { useSessionsStore } from './stores/sessions'

const sessions = useSessionsStore()
const windows = workspaceHost().windows
let unlisten: (() => void) | undefined
function reportError(error: unknown): void {
  sessions.activeSession?.store.notify(`无法打开文件：${String(error)}`, 'error')
}
onMounted(async () => {
  if (!windows) return
  try {
    unlisten = await windows.onTraceFiles(async file => {
      await sessions.activeSession?.store.importFiles([file])
    }, reportError)
  } catch (error) { reportError(error) }
})
onBeforeUnmount(() => {
  unlisten?.()
  sessions.dispose()
})
</script>

<template>
  <ReplayWorkspace v-if="sessions.activeSession" :key="sessions.activeId" :session="sessions.activeSession" />
</template>
