import type { ProjectSnapshot } from './types'
import { openWorkspaceDatabase } from './database'

export function parseProject(text: string): ProjectSnapshot {
  const value = JSON.parse(text) as ProjectSnapshot
  if (value.version !== 1 || !['megakernel', 'default'].includes(value.computeModel?.id) || value.computeModel.version !== '1') throw new Error('不支持的项目版本或计算模式')
  if (!Array.isArray(value.sources) || value.sources.length > 16 || !value.sources.length) throw new Error('项目来源列表无效')
  const timestamp = (time: unknown): time is string => typeof time === 'string' && /^-?\d{1,19}$/.test(time) && BigInt(time) >= -(1n << 63n) && BigInt(time) < (1n << 63n)
  if (!timestamp(value.time) || !timestamp(value.viewport?.start) || !timestamp(value.viewport?.end) || BigInt(value.viewport.end) <= BigInt(value.viewport.start)) throw new Error('项目时间范围无效')
  if (!Number.isFinite(value.speed) || value.speed < 0.000001 || value.speed > 1000) throw new Error('项目播放速度无效')
  for (const source of value.sources) if (source.parser?.id !== 'perfetto' || source.parser.version !== '1' || !/^[a-f0-9]{64}$/.test(source.fingerprint) || typeof source.filename !== 'string' || !timestamp(source.offset)) throw new Error('项目文件引用或解析器配置无效')
  if (value.selection && (!timestamp(value.selection.start) || !timestamp(value.selection.end) || BigInt(value.selection.end) <= BigInt(value.selection.start))) throw new Error('项目选区无效')
  if (!Array.isArray(value.bookmarks) || value.bookmarks.length > 1000 || value.bookmarks.some(bookmark => typeof bookmark.id !== 'string' || typeof bookmark.label !== 'string' || !timestamp(bookmark.time) || (bookmark.source !== undefined && (typeof bookmark.source.fingerprint !== 'string' || !value.sources.some(source => source.fingerprint === bookmark.source!.fingerprint) || (bookmark.source.trackId !== undefined && !Number.isInteger(bookmark.source.trackId)) || (bookmark.source.eventDepth !== undefined && (!Number.isInteger(bookmark.source.eventDepth) || bookmark.source.eventDepth < 0)))))) throw new Error('项目书签无效')
  if (typeof value.loop !== 'boolean') throw new Error('项目循环配置无效')
  if (value.visibleSources !== undefined && (!Array.isArray(value.visibleSources) || value.visibleSources.some(fingerprint => !value.sources.some(source => source.fingerprint === fingerprint)))) throw new Error('项目文件显示配置无效')
  if (value.anchor !== undefined && (!value.anchor || typeof value.anchor.fingerprint !== 'string' || !value.sources.some(source => source.fingerprint === value.anchor!.fingerprint) || !timestamp(value.anchor.time))) throw new Error('项目对齐锚点无效')
  if (value.anchorBlock !== undefined && (!value.anchorBlock || typeof value.anchorBlock.fingerprint !== 'string' || !value.sources.some(source => source.fingerprint === value.anchorBlock!.fingerprint) || !timestamp(value.anchorBlock.start) || !timestamp(value.anchorBlock.end) || BigInt(value.anchorBlock.end) <= BigInt(value.anchorBlock.start))) throw new Error('项目锚定区块无效')
  if (value.anchor !== undefined && value.anchorBlock !== undefined) throw new Error('项目不能同时包含锚定点和锚定区块')
  return value
}

export async function persistProject(snapshot: ProjectSnapshot): Promise<void> {
  const database = await openWorkspaceDatabase()
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction('projects', 'readwrite')
    transaction.objectStore('projects').put(snapshot, 'last')
    transaction.oncomplete = () => { database.close(); resolve() }
    transaction.onerror = () => { database.close(); reject(transaction.error) }
  })
}

export async function readLastProject(): Promise<ProjectSnapshot | null> {
  const database = await openWorkspaceDatabase().catch(() => null)
  if (!database) return null
  return new Promise(resolve => {
    const transaction = database.transaction('projects', 'readonly')
    const record = transaction.objectStore('projects').get('last')
    record.onsuccess = () => { const result = record.result as ProjectSnapshot | undefined; database.close(); resolve(result ?? null) }
    record.onerror = () => { database.close(); resolve(null) }
  })
}
