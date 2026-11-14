import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// node 测试环境没有 localStorage，用内存 Map 模拟。
const backing = new Map<string, string>()
const storage = {
  getItem: (key: string) => backing.get(key) ?? null,
  setItem: (key: string, value: string) => { backing.set(key, String(value)) },
  removeItem: (key: string) => { backing.delete(key) },
}
vi.stubGlobal('localStorage', storage)

vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => false }))

const { enginePreference, initializeEnginePreference, mayUseNativeEngine, nativeEngineThreshold, setEnginePreference, shouldUseNativeEngine } = await import('../../src/core/engine-preference')

describe('解析引擎选择', () => {
  beforeEach(() => { backing.clear() })
  afterEach(() => {
    enginePreference.value = 'auto'
    try { localStorage.removeItem('visualstream.engine') } catch {}
  })

  it('默认为自动，并从本地存储恢复偏好', () => {
    expect(enginePreference.value).toBe('auto')
    localStorage.setItem('visualstream.engine', 'native')
    initializeEnginePreference()
    expect(enginePreference.value).toBe('native')
    localStorage.setItem('visualstream.engine', 'wasm')
    initializeEnginePreference()
    expect(enginePreference.value).toBe('wasm')
    localStorage.setItem('visualstream.engine', 'bogus')
    initializeEnginePreference()
    expect(enginePreference.value).toBe('wasm')
    enginePreference.value = 'auto'
  })

  it('自动模式下按 400 MB 阈值决策，且仅桌面版可用原生', () => {
    enginePreference.value = 'auto'
    expect(mayUseNativeEngine(399 * 1024 * 1024)).toBe(false)
    expect(mayUseNativeEngine(nativeEngineThreshold)).toBe(false)
    expect(mayUseNativeEngine(nativeEngineThreshold + 1)).toBe(true)
    expect(shouldUseNativeEngine(nativeEngineThreshold + 1, true)).toBe(true)
    expect(shouldUseNativeEngine(nativeEngineThreshold + 1, false)).toBe(false)
  })

  it('强制设置覆盖自动阈值', () => {
    enginePreference.value = 'native'
    expect(mayUseNativeEngine(1)).toBe(true)
    expect(shouldUseNativeEngine(1, true)).toBe(true)
    enginePreference.value = 'wasm'
    expect(mayUseNativeEngine(nativeEngineThreshold * 4)).toBe(false)
    expect(shouldUseNativeEngine(nativeEngineThreshold * 4, true)).toBe(false)
  })

  it('setEnginePreference 持久化到本地存储', () => {
    setEnginePreference('native')
    expect(localStorage.getItem('visualstream.engine')).toBe('native')
    expect(enginePreference.value).toBe('native')
  })
})
