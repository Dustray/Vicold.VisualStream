import type { Analysis, AnalysisQuery } from '../engine/trace-analysis'
import type { ActivityBin, DensityBin, DensityQuery, EventPage, EventQuery, GroupStatistics, ImportProgress, NameExcludes, ParsedTraceSource, RangeStatistics, RawSpan, RawTrack, SourceMetadata, TimeRange, TrackGroup } from './types'

// Worker 终止时无法再处理队列中的 close。由持有端口的主线程释放原生进程。
function stopNative(port?: number): void {
  if (port === undefined) return
  void import('@tauri-apps/api/core').then(({ invoke }) => invoke('native_engine_stop', { port }))
    .catch(error => console.error('关闭原生 Trace Processor 失败', error))
}

export class WorkerTraceSource implements ParsedTraceSource {
  metadata!: SourceMetadata
  private sequence = 0
  private closed = false
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  private readonly worker = new Worker(new URL('../workers/trace.worker.ts', import.meta.url), { type: 'module' })

  private constructor(onProgress: (value: ImportProgress) => void, private readonly nativePort?: number) {
    this.worker.onmessage = event => {
      if (this.closed) return
      const message = event.data
      if (message.kind === 'progress') { onProgress(message.progress as ImportProgress); return }
      const pending = this.pending.get(message.id as number)
      if (!pending) return
      this.pending.delete(message.id as number)
      if (message.kind === 'error') pending.reject(new Error(String(message.error)))
      else pending.resolve(message.result)
    }
    this.worker.onerror = event => this.fail(new Error(event.message || '解析 Worker 意外退出'))
    this.worker.onmessageerror = () => this.fail(new Error('解析线程返回的数据无法读取'))
  }

  static async open(file: File, onProgress: (value: ImportProgress) => void, signal?: AbortSignal, parserId = 'auto', nativePort?: number): Promise<WorkerTraceSource> {
    let source: WorkerTraceSource
    try { source = new WorkerTraceSource(onProgress, nativePort) }
    catch (error) { stopNative(nativePort); throw error }
    const abort = () => source.close()
    signal?.addEventListener('abort', abort, { once: true })
    try {
      if (signal?.aborted) throw new Error('导入已取消')
      source.metadata = await source.call<SourceMetadata>('open', { file, parserId, nativePort })
      return source
    } catch (error) { source.close(); throw error }
    finally { signal?.removeEventListener('abort', abort) }
  }

  analyze(query: AnalysisQuery) { return this.call<Analysis>('analyze', query) }
  tracks() { return this.call<RawTrack[]>('tracks', null) }
  events(query: EventQuery) { return this.call<EventPage>('events', query) }
  density(query: DensityQuery) { return this.call<DensityBin[]>('density', query) }
  statistics(query: EventQuery) { return this.call<RangeStatistics>('statistics', query) }
  groupedStatistics(range: TimeRange, groups: TrackGroup[], excludes?: NameExcludes) { return this.call<GroupStatistics[]>('groupedStatistics', { range, groups, excludes }) }
  async activity(range: TimeRange, groups: TrackGroup[], buckets: number, excludes?: NameExcludes): Promise<ActivityBin[]> {
    // 按整组累计，保留组内区间并集。大文件逐批提交，已排队的时间轴请求可在批次间执行。
    const batchSize = Math.max(1, Math.floor(groups.length * 100000 / Math.max(1, this.metadata.eventCount)))
    const load = (batch: TrackGroup[]) => this.call<ActivityBin[]>('activity', { range, groups: batch, buckets, excludes })
    if (groups.length <= batchSize) return load(groups)
    const totals = await load(groups.slice(0, batchSize))
    for (let index = batchSize; index < groups.length; index += batchSize) {
      const part = await load(groups.slice(index, index + batchSize))
      for (const [bucket, bin] of part.entries()) totals[bucket]!.busyDuration += bin.busyDuration
    }
    return totals
  }
  search(text: string, limit?: number, trackIds?: number[]) { return this.call<RawSpan[]>('search', { text, limit, trackIds }) }
  args(argSetId: number) { return this.call<Record<string, string>>('args', argSetId) }
  boundary(time: bigint, direction: -1 | 1, trackIds?: number[]) { return this.call<bigint | null>('boundary', { time, direction, trackIds }) }
  close(): void {
    if (this.closed) return
    this.fail(new Error('来源已关闭或导入已取消'))
  }
  private fail(error: Error): void {
    if (this.closed) return
    this.closed = true
    this.worker.terminate()
    stopNative(this.nativePort)
    for (const pending of this.pending.values()) pending.reject(error)
    this.pending.clear()
  }
  private call<Result>(method: string, payload: unknown): Promise<Result> {
    if (this.closed) return Promise.reject(new Error('来源已关闭'))
    return new Promise<Result>((resolve, reject) => {
      const id = this.sequence++
      this.pending.set(id, { resolve: value => resolve(value as Result), reject })
      try { this.worker.postMessage({ id, method, payload }) }
      catch (error) { this.pending.delete(id); reject(error) }
    })
  }
}
