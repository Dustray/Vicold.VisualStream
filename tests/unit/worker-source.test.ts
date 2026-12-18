import { afterEach, expect, it, vi } from 'vitest'
import { WorkerTraceSource } from '../../src/core/worker-source'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke }))

afterEach(() => {
  vi.unstubAllGlobals()
  invoke.mockClear()
})

it('stops each native processor once on close, cancellation or worker startup failure', async () => {
  const file = new File([], 'trace.pftrace')
  const progress = vi.fn()
  const terminate = vi.fn()
  vi.stubGlobal('Worker', class {
    onmessage!: (event: { data: unknown }) => void
    terminate = terminate
    postMessage({ id }: { id: number }) {
      queueMicrotask(() => this.onmessage({ data: { id, result: {} } }))
    }
  })
  const source = await WorkerTraceSource.open(file, progress, undefined, 'perfetto', 9001)
  source.close()
  source.close()
  const controller = new AbortController()
  const opening = WorkerTraceSource.open(file, progress, controller.signal, 'perfetto', 9002)
  controller.abort()
  await expect(opening).rejects.toThrow('取消')
  expect(terminate).toHaveBeenCalledTimes(2)

  vi.stubGlobal('Worker', class { constructor() { throw new Error('startup failed') } })
  await expect(WorkerTraceSource.open(file, progress, undefined, 'perfetto', 9003)).rejects.toThrow('startup failed')
  await vi.dynamicImportSettled()
  expect(invoke.mock.calls).toEqual([9001, 9002, 9003].map(port => ['native_engine_stop', { port }]))
})
