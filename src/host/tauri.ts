import { open, save } from '@tauri-apps/plugin-dialog'
import { readFile, stat, watch, writeTextFile } from '@tauri-apps/plugin-fs'
import { open as openShell } from '@tauri-apps/plugin-shell'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { projectFileLimit, projectFileLimitMessage, traceFileLimit, traceFileLimitMessage } from '../core/files'
import type { TraceDirectory, TraceFileInfo, WorkspaceHost } from './types'

async function readPickedFile(path: string, limit: number, limitMessage: string): Promise<File> {
  const metadata = await stat(path)
  if (!metadata.isFile) throw new Error('请选择文件，不能打开目录。')
  if (metadata.size > limit) throw new Error(limitMessage)
  const bytes = await readFile(path)
  if (bytes.byteLength > limit) throw new Error(limitMessage)
  const filename = path.split(/[\\/]/).pop() || 'untitled'
  return new File([bytes], filename, { lastModified: metadata.mtime?.getTime() ?? Date.now() })
}

function traceDirectory(directory: string): TraceDirectory {
  return {
    path: directory,
    list: () => invoke<TraceFileInfo[]>('list_trace_files', { directory }),
    watch: changed => watch(directory, changed, { recursive: false, delayMs: 300 }),
    open: path => readPickedFile(path, traceFileLimit, traceFileLimitMessage),
  }
}

export const desktopHost: WorkspaceHost = {
  kind: 'desktop',
  traceDirectory: {
    async choose() {
      const directory = await open({ title: '选择监控目录', directory: true, multiple: false, recursive: false })
      if (!directory) return null
      await invoke('set_trace_directory', { directory })
      return traceDirectory(directory)
    },
    async restore() {
      const directory = await invoke<string | null>('trace_directory')
      return directory ? traceDirectory(directory) : null
    },
    clear: () => invoke('set_trace_directory', { directory: null }),
  },
  windows: navigator.userAgent.includes('Windows') ? {
    instancePolicy: () => invoke('instance_policy'),
    setInstancePolicy: allow => invoke('set_instance_policy', { allow }),
    configureAssociations: () => invoke('configure_associations'),
    async onTraceFiles(importFile, reportError) {
      let reading = false
      async function drain(): Promise<void> {
        if (reading) return
        reading = true
        try {
          while (true) {
            const paths = await invoke<string[]>('take_trace_files')
            if (!paths.length) return
            for (const path of paths) {
              try {
                const file = await readPickedFile(path, traceFileLimit, traceFileLimitMessage)
                await importFile(file)
              } catch (error) { reportError(error) }
            }
          }
        } catch (error) { reportError(error) }
        finally { reading = false }
      }
      const unlisten = await listen('trace-files-pending', drain)
      void drain()
      return unlisten
    },
  } : undefined,
  window: {
    minimize: () => getCurrentWindow().minimize(),
    toggleMaximize: () => getCurrentWindow().toggleMaximize(),
    close: () => getCurrentWindow().close(),
    isMaximized: () => getCurrentWindow().isMaximized(),
    onResized: listener => getCurrentWindow().onResized(listener),
  },
  async openTraceFiles() {
    const paths = await open({ title: '导入推理记录', multiple: true, directory: false, filters: [{ name: 'Perfetto trace', extensions: ['perfetto-trace', 'pftrace', 'trace', 'pb', 'json', 'tar', 'gz'] }] })
    if (!paths) return null
    const files: File[] = []
    for (const path of paths) files.push(await readPickedFile(path, traceFileLimit, traceFileLimitMessage))
    return files
  },
  async openProjectFile() {
    const path = await open({ title: '打开 VisualStream 项目', multiple: false, directory: false, filters: [{ name: 'VisualStream 项目', extensions: ['json'] }] })
    return path ? readPickedFile(path, projectFileLimit, projectFileLimitMessage) : null
  },
  async openExternal(url) { await openShell(url) },
  async saveProjectFile(content, filename) {
    const path = await save({ title: '保存 VisualStream 项目', defaultPath: filename, filters: [{ name: 'VisualStream 项目', extensions: ['json'] }] })
    if (!path) return false
    await writeTextFile(path, content)
    return true
  },
}
