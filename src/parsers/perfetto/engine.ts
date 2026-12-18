import type { SqlRow } from '../../core/types'
import { type RowConsumer, encodeRequest, QueryRows, RpcFrames } from './protocol'

interface PendingRequest { method: number; query: QueryRows; resolve: (rows: SqlRow[]) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }

export class PerfettoEngine {
  private worker!: Worker
  private workerUrl: string | null = null
  private port!: MessagePort
  private sequence = 0
  private readonly frames = new RpcFrames()
  private pending: PendingRequest | null = null
  /**
   * 已超时放弃、但响应尚未到齐的请求的排水状态。
   * 排队保证请求按序处理：放弃的请求其响应仍会先于后续请求的响应到达，
   * 用丢弃型 QueryRows 消费到 isLastBatch（或单条 append/finish 响应），
   * 才能安全地把后续消息匹配给新的 pending，避免迟到响应错配。
   */
  private drain: { method: number; query: QueryRows } | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private failure: Error | null = null
  private initialization: Promise<void> | null = null

  initialize(): Promise<void> {
    return this.initialization ??= this.start().catch(error => { this.fail(error instanceof Error ? error : new Error(String(error))); throw error })
  }
  private ensureOpen(): void { if (this.failure) throw this.failure }
  private async start(): Promise<void> {
    this.ensureOpen()
    const bundle = await fetch('/vendor/perfetto/engine_bundle.js')
    this.ensureOpen()
    if (!bundle.ok) throw new Error('Perfetto 运行文件缺失，请先执行 npm run setup:assets。')
    const script = await bundle.text()
    this.ensureOpen()
    this.workerUrl = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }))
    this.worker = new Worker(this.workerUrl)
    this.worker.onerror = event => this.fail(new Error(event.message || 'Perfetto 原生引擎异常'))
    const channel = new MessageChannel()
    this.port = channel.port2
    this.port.onmessage = event => this.receive(event.data as Uint8Array)
    const memory64 = WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 5, 3, 1, 4, 0]))
    const response = await fetch(`/vendor/perfetto/${memory64 ? 'trace_processor_memory64.wasm' : 'trace_processor.wasm'}`)
    this.ensureOpen()
    if (!response.ok) throw new Error('Perfetto 运行文件缺失，请先执行 npm run setup:assets。')
    const wasmModule = await WebAssembly.compile(await response.arrayBuffer())
    this.ensureOpen()
    this.worker.postMessage({ port: channel.port1, wasmModule }, [channel.port1])
  }

  append(bytes: Uint8Array): Promise<void> { return this.enqueue(async () => { await this.request(1, { appendTraceData: bytes }) }) }
  finish(): Promise<void> { return this.enqueue(async () => { await this.request(2, {}, 300000) }) }
  query(sql: string, consume?: RowConsumer): Promise<SqlRow[]> { return this.enqueue(() => this.request(3, { queryArgs: { sqlQuery: sql } }, 600000, consume)) }
  close(): void { this.fail(new Error('Perfetto 引擎已关闭')) }

  private enqueue<Result>(operation: () => Promise<Result>): Promise<Result> {
    const result = this.queue.then(() => { this.ensureOpen(); return operation() })
    this.queue = result.catch(() => {})
    return result
  }
  private request(method: number, payload: Record<string, unknown>, timeout = 60000, consume?: RowConsumer): Promise<SqlRow[]> {
    return new Promise((resolve, reject) => {
      // 查询超时只放弃当前请求，不判死引擎：大 trace 的首批聚合查询可能远超 60 秒，
      // 引擎本身仍健康；只有整理（finish）超时才视为不可恢复。
      const timer = setTimeout(() => {
        if (method === 2) { this.fail(new Error('Perfetto 整理事件超时，请重新导入或减少同时打开的大文件。')); return }
        this.rejectPending(new Error('Perfetto 查询超时，请稍后重试或减少同时打开的大文件。'))
      }, timeout)
      this.pending = { method, query: new QueryRows(consume), resolve, reject, timer }
      try { this.port.postMessage(encodeRequest(this.sequence++, method, payload)) }
      catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))) }
    })
  }
  private receive(bytes: Uint8Array): void {
    if (this.failure) return
    try {
      for (const message of this.frames.push(bytes)) {
        if (message.fatalError) throw new Error(message.fatalError)
        // 排水：消费被放弃请求的迟到响应，直到该响应序列结束。
        if (this.drain) {
          const draining = this.drain
          if (message.response === draining.method) {
            const done = draining.method !== 3 || (message.queryResult && draining.query.append(message.queryResult))
            if (done) this.drain = null
            continue
          }
          // 不同 method 的迟到消息不应出现；防御性停止排水。
          this.drain = null
        }
        const pending = this.pending
        if (!pending || message.response !== pending.method) continue
        if (message.queryResult?.error) { this.rejectPending(new Error(message.queryResult.error)); continue }
        if (message.appendResult?.error) throw new Error(message.appendResult.error)
        const complete = pending.method !== 3 || (message.queryResult && pending.query.append(message.queryResult))
        if (complete) {
          clearTimeout(pending.timer)
          this.pending = null
          pending.resolve(pending.query.rows)
        }
      }
    } catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))) }
  }
  private fail(error: Error): void {
    if (this.failure) return
    this.failure = error
    this.worker?.terminate()
    if (this.workerUrl) { URL.revokeObjectURL(this.workerUrl); this.workerUrl = null }
    this.port?.close()
    this.rejectPending(error)
  }
  private rejectPending(error: Error): void {
    if (!this.pending) return
    clearTimeout(this.pending.timer)
    // 查询被放弃时其响应仍会到达：进入排水模式，丢弃该响应序列。
    if (this.pending.method === 3) this.drain = { method: 3, query: new QueryRows() }
    this.pending.reject(error)
    this.pending = null
  }
}
