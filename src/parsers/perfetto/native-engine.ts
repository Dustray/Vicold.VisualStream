import type { SqlRow } from '../../core/types'
import { type RowConsumer, encodeRequest, QueryRows, RpcFrames } from './protocol'

interface PendingRequest { method: number; query: QueryRows; resolve: (rows: SqlRow[]) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }

/**
 * 原生 Trace Processor 引擎适配器。
 *
 * 桌面版通过 Tauri sidecar 启动 trace_processor_shell（server http 模式），
 * 在 ws://127.0.0.1:<port>/websocket 上使用与 WASM 桥完全相同的
 * TraceProcessorRpc 字节管道协议（tag + varint 长度前缀），因此可以复用
 * protocol.ts 的编解码实现。与 PerfettoEngine 的接口保持一致，
 * 解析器可以无缝切换两种后端。
 */
export class NativePerfettoEngine {
  private socket: WebSocket | null = null
  private readonly frames = new RpcFrames()
  private pending: PendingRequest | null = null
  /** 已超时放弃、响应尚未到齐的请求的排水状态（见 PerfettoEngine.drain 注释）。 */
  private drain: { method: number; query: QueryRows } | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private failure: Error | null = null
  private initialization: Promise<void> | null = null

  constructor(private readonly port: number) {}

  get endpoint(): string { return `ws://127.0.0.1:${this.port}/websocket` }

  initialize(): Promise<void> {
    return this.initialization ??= this.start().catch(error => { this.fail(error instanceof Error ? error : new Error(String(error))); throw error })
  }
  private ensureOpen(): void { if (this.failure) throw this.failure }
  private start(): Promise<void> {
    this.ensureOpen()
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { this.fail(new Error('连接原生 Trace Processor 超时。')) ; reject(this.failure) }, 10000)
      let socket: WebSocket
      try { socket = new WebSocket(this.endpoint) }
      catch (error) { clearTimeout(timer); this.fail(error instanceof Error ? error : new Error(String(error))); reject(this.failure); return }
      socket.binaryType = 'arraybuffer'
      socket.onopen = () => {
        clearTimeout(timer)
        if (this.failure) { socket.close(); reject(this.failure); return }
        this.socket = socket
        resolve()
      }
      socket.onerror = () => {
        clearTimeout(timer)
        if (this.failure) return
        this.fail(new Error('无法连接原生 Trace Processor，请确认桌面端 sidecar 已启动。'))
        reject(this.failure)
      }
      socket.onclose = () => {
        if (this.failure) return
        this.fail(new Error('原生 Trace Processor 连接已断开。'))
      }
      socket.onmessage = event => {
        const data = event.data
        if (!(data instanceof ArrayBuffer)) return
        this.receive(new Uint8Array(data))
      }
    })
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
      // 引擎与 sidecar 进程本身仍健康；只有整理（finish）超时才视为不可恢复。
      const timer = setTimeout(() => {
        if (method === 2) { this.fail(new Error('Perfetto 整理事件超时，请重新导入或减少同时打开的大文件。')); return }
        this.rejectPending(new Error('Perfetto 查询超时，请稍后重试或减少同时打开的大文件。'))
      }, timeout)
      this.pending = { method, query: new QueryRows(consume), resolve, reject, timer }
      try { this.socket?.send(encodeRequest(this.sequence++, method, payload) as unknown as ArrayBuffer) }
      catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))) }
    })
  }
  private sequence = 0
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
    try { this.socket?.close() } catch {}
    this.socket = null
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
