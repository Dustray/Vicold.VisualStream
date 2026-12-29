export interface WorkspaceWindow {
  minimize(): Promise<void>
  toggleMaximize(): Promise<void>
  close(): Promise<void>
  isMaximized(): Promise<boolean>
  onResized(listener: () => void): Promise<() => void>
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
  openTraceFiles?: () => Promise<File[] | null>
  openProjectFile?: () => Promise<File | null>
  openExternal(url: string): Promise<void>
  saveProjectFile(content: string, filename: string): Promise<boolean>
}
