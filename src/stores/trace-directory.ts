import { onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch, type InjectionKey } from 'vue'
import type { TraceDirectory, TraceFileInfo, WorkspaceHost } from '../host/types'

export const traceDirectoryKey: InjectionKey<ReturnType<typeof useTraceDirectory>> = Symbol('trace-directory')

// 目录属于窗口，切换会话时保留同一份列表和监听。
export function useTraceDirectory(host: NonNullable<WorkspaceHost['traceDirectory']>) {
  const directory = shallowRef<TraceDirectory | null>(null)
  const files = shallowRef<TraceFileInfo[]>([])
  const expanded = ref(true)
  const foreground = ref(document.hasFocus() && !document.hidden)
  const configuring = ref(false)
  const error = ref('')
  const now = ref(Date.now())

  function focus() { foreground.value = !document.hidden }
  function blur() { foreground.value = false }
  function visibility() { foreground.value = !document.hidden && document.hasFocus() }

  async function configure(action: 'restore' | 'choose' | 'clear') {
    if (configuring.value) return
    configuring.value = true
    try {
      const next = await host[action]?.()
      if (action === 'choose' && !next) return
      directory.value = next ?? null
      files.value = []
      error.value = ''
      expanded.value = true
    } catch (cause) {
      error.value = `无法设置监控目录：${cause}`
    } finally { configuring.value = false }
  }

  watch([directory, foreground], async ([current, active], _, onCleanup) => {
    if (!current || !active) return
    let stopped = false
    let unwatch: (() => void) | undefined
    let reading = false
    let pending = false
    now.value = Date.now()
    const timer = window.setInterval(() => { now.value = Date.now() }, 60_000)
    onCleanup(() => {
      stopped = true
      unwatch?.()
      window.clearInterval(timer)
    })

    // 扫描期间收到的变化合并到下一次读取，旧目录的结果不能覆盖新目录。
    const refresh = async () => {
      if (stopped) return
      if (reading) { pending = true; return }
      reading = true
      try {
        const entries = await current.list()
        if (stopped) return
        files.value = entries
        now.value = Date.now()
        error.value = ''
      } catch (cause) {
        if (!stopped) {
          files.value = []
          error.value = `无法读取监控目录：${cause}`
        }
      } finally {
        reading = false
        if (pending) { pending = false; void refresh() }
      }
    }

    try {
      unwatch = await current.watch(refresh)
      if (stopped) unwatch()
      else await refresh()
    } catch (cause) {
      if (!stopped) {
        files.value = []
        error.value = `无法监听目录：${cause}`
      }
    }
  })

  onMounted(() => {
    window.addEventListener('focus', focus)
    window.addEventListener('blur', blur)
    document.addEventListener('visibilitychange', visibility)
    if (host.restore) void configure('restore')
  })
  onBeforeUnmount(() => {
    window.removeEventListener('focus', focus)
    window.removeEventListener('blur', blur)
    document.removeEventListener('visibilitychange', visibility)
  })
  return reactive({ directory, files, expanded, configuring, configure, error, now })
}
