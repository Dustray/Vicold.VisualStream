import { ref } from 'vue'

export type EnginePreference = 'auto' | 'wasm' | 'native'

export const enginePreference = ref<EnginePreference>('auto')

/** 「自动」模式下超过该大小的文件走原生 Trace Processor（桌面版）。 */
export const nativeEngineThreshold = 400 * 1024 * 1024

const STORAGE_KEY = 'visualstream.engine'

export function setEnginePreference(value: EnginePreference): void {
  enginePreference.value = value
  try { localStorage.setItem(STORAGE_KEY, value) } catch {}
}

export function initializeEnginePreference(): void {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (stored === 'auto' || stored === 'wasm' || stored === 'native') enginePreference.value = stored
  } catch {}
}

/** 当前宿主是否为 Tauri 桌面版（原生 Trace Processor 仅在桌面版可用）。 */
export async function isDesktopHost(): Promise<boolean> {
  try {
    const { isTauri } = await import('@tauri-apps/api/core')
    return isTauri()
  } catch { return false }
}

/**
 * 启动原生 Trace Processor sidecar，返回 WebSocket 端口。
 * 仅桌面版可用；启动失败会抛出可读错误，调用方应回落 WASM。
 */
export async function startNativeEngine(): Promise<number> {
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<number>('native_engine_start')
}

/** 判断给定文件在当前设置与宿主下是否应使用原生引擎。 */
export function shouldUseNativeEngine(fileSize: number, desktop: boolean): boolean {
  if (!desktop) return false
  const preference = enginePreference.value
  return preference === 'native' || (preference === 'auto' && fileSize > nativeEngineThreshold)
}

/**
 * 当前设置与文件大小是否**可能**触发原生引擎（不含宿主判断）。
 * 为 false 时调用方完全不必探测宿主，保持导入路径零额外异步等待。
 */
export function mayUseNativeEngine(fileSize: number): boolean {
  const preference = enginePreference.value
  return preference === 'native' || (preference === 'auto' && fileSize > nativeEngineThreshold)
}
