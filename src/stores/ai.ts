import { computed, onScopeDispose, shallowRef, ref } from 'vue'
import { defineStore } from 'pinia'

export interface AiConnection {
  name: string
  endpoint: string
  model: string
  apiKey: string
  timeoutSeconds: number
}

interface AiSettings {
  connections: AiConnection[]
  activeName: string
}

const storageKey = 'visualstream.ai'
export const defaultTimeoutSeconds = 600
export const maxTimeoutSeconds = 3600

function normalizeEndpoint(connection: AiConnection): void {
  const url = new URL(connection.endpoint)
  const path = url.pathname.replace(/\/+$/, '').replace(/\/v1\/chat\/completions$/, '/v1')
  if (path !== url.pathname && path) {
    url.pathname = path
    connection.endpoint = url.href
  }
}

function validConnection(connection: AiConnection): boolean {
  if (!connection || typeof connection.name !== 'string' || !connection.name.trim() ||
      typeof connection.model !== 'string' || !connection.model.trim() ||
      typeof connection.apiKey !== 'string' || typeof connection.endpoint !== 'string' ||
      !Number.isInteger(connection.timeoutSeconds) || connection.timeoutSeconds < 1 ||
      connection.timeoutSeconds > maxTimeoutSeconds) return false
  try {
    const url = new URL(connection.endpoint)
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
  } catch { return false }
}

export const useAiStore = defineStore('ai', () => {
  const settings = shallowRef<AiSettings>({ connections: [], activeName: '' })
  const error = ref('')
  const active = computed(() => settings.value.connections.find(item => item.name === settings.value.activeName))

  function load(): void {
    try {
      const raw = localStorage.getItem(storageKey)
      const saved: AiSettings = raw === null ? { connections: [], activeName: '' } : JSON.parse(raw)
      if (Array.isArray(saved.connections)) {
        for (const item of saved.connections) {
          if (item && item.timeoutSeconds === undefined) item.timeoutSeconds = defaultTimeoutSeconds
        }
      }
      if (!Array.isArray(saved.connections) || !saved.connections.every(validConnection) ||
          new Set(saved.connections.map(item => item.name)).size !== saved.connections.length ||
          (saved.connections.length ? !saved.connections.some(item => item.name === saved.activeName) : saved.activeName !== '')) {
        throw new Error('AI 配置格式错误')
      }
      saved.connections.forEach(normalizeEndpoint)
      settings.value = saved
      error.value = ''
    } catch {
      error.value = '无法读取本地 AI 配置'
    }
  }
  load()
  function onStorage(event: StorageEvent): void {
    if (event.key === storageKey || event.key === null) load()
  }
  window.addEventListener('storage', onStorage)
  onScopeDispose(() => window.removeEventListener('storage', onStorage))

  function persist(next: AiSettings): void {
    try {
      localStorage.setItem(storageKey, JSON.stringify(next))
      settings.value = next
      error.value = ''
    } catch {
      error.value = '无法保存本地 AI 配置'
    }
  }

  function select(name: string): void {
    if (settings.value.connections.some(item => item.name === name)) {
      persist({ ...settings.value, activeName: name })
    }
  }

  function save(connection: AiConnection, originalName: string): string {
    const connections = settings.value.connections.slice()
    const index = connections.findIndex(item => item.name === originalName)
    if (originalName && index < 0) return '此配置已变更，请重新选择'
    if (connections.some((item, i) => i !== index && item.name === connection.name)) {
      return '配置名称已存在'
    }
    if (!validConnection(connection)) {
      return '请检查配置名称、模型名、接口地址和请求超时时间'
    }
    normalizeEndpoint(connection)
    if (index < 0) connections.push(connection)
    else connections[index] = connection
    persist({ connections, activeName: connection.name })
    return error.value
  }

  function remove(name: string): void {
    const connections = settings.value.connections.filter(item => item.name !== name)
    const activeName = name === settings.value.activeName ? connections[0]?.name ?? '' : settings.value.activeName
    persist({ connections, activeName })
  }

  return { settings, active, error, select, save, remove }
})
