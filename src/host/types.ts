export interface WorkspaceWindow {
  minimize(): Promise<void>
  toggleMaximize(): Promise<void>
  close(): Promise<void>
  isMaximized(): Promise<boolean>
  onResized(listener: () => void): Promise<() => void>
}

export interface TraceFileInfo {
  path: string
  name: string
  size: number
  modifiedMs: number
}

export interface TraceDirectory {
  path: string
  list(): Promise<TraceFileInfo[]>
  watch(changed: () => void): Promise<() => void>
  open(path: string): Promise<File>
}

export interface WorkspaceHost {
  readonly kind: 'browser' | 'desktop' | 'vscode'
  readonly window?: WorkspaceWindow
  readonly windows?: {
    instancePolicy(): Promise<boolean>
    setInstancePolicy(allow: boolean): Promise<void>
    configureAssociations(): Promise<void>
    onTraceFiles(importFile: (file: File) => Promise<void>, reportError: (error: unknown) => void): Promise<() => void>
  }
  readonly traceDirectory?: {
    choose(): Promise<TraceDirectory | null>
    restore?(): Promise<TraceDirectory | null>
    clear?(): Promise<void>
  }
  openTraceFiles?: () => Promise<File[] | null>
  openProjectFile?: () => Promise<File | null>
  openExternal(url: string): Promise<void>
  saveProjectFile(content: string, filename: string): Promise<boolean>
}
