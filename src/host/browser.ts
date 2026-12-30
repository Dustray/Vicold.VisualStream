import { traceArchivePattern } from '../core/files'
import type { TraceDirectory, TraceFileInfo, WorkspaceHost } from './types'

interface DirectoryWindow {
  showDirectoryPicker(options: { id: string }): Promise<FileSystemDirectoryHandle & {
    values(): AsyncIterable<FileSystemFileHandle | FileSystemDirectoryHandle>
  }>
  FileSystemObserver: new (changed: () => void) => {
    observe(directory: FileSystemDirectoryHandle, options: { recursive: boolean }): Promise<void>
    disconnect(): void
  }
}

async function chooseDirectory(): Promise<TraceDirectory | null> {
  const browser = window as typeof window & DirectoryWindow
  let handle
  try { handle = await browser.showDirectoryPicker({ id: 'visualstream-traces' }) }
  catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return null
    throw error
  }
  return {
    path: handle.name,
    async list() {
      const files: TraceFileInfo[] = []
      for await (const entry of handle.values()) {
        if (entry.kind !== 'file' || !(/\.pftrace$/i.test(entry.name) || traceArchivePattern.test(entry.name))) continue
        try {
          const file = await entry.getFile()
          files.push({ path: file.name, name: file.name, size: file.size, modifiedMs: file.lastModified })
        } catch (error) {
          // 下载软件可能在遍历目录期间重命名文件。
          if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error
        }
      }
      return files.sort((a, b) => b.modifiedMs - a.modifiedMs || a.name.localeCompare(b.name))
    },
    async watch(changed) {
      const observer = new browser.FileSystemObserver(changed)
      await observer.observe(handle, { recursive: false })
      return () => observer.disconnect()
    },
    async open(name) { return (await handle.getFileHandle(name)).getFile() },
  }
}

export const browserHost: WorkspaceHost = {
  kind: 'browser',
  traceDirectory: typeof window !== 'undefined' && 'showDirectoryPicker' in window && 'FileSystemObserver' in window
    ? { choose: chooseDirectory } : undefined,
  async openExternal(url) {
    window.open(url, '_blank', 'noopener,noreferrer')
  },
  async saveProjectFile(content, filename) {
    const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }))
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    return true
  },
}
