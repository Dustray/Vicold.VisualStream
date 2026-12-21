import { expect, test, type Page } from '@playwright/test'
import { openWorkspace } from './workspace'

type EventWindow = { start: bigint; end: bigint; ready: boolean }
type QueryState = { requests: number; delay: number; eventWindows: EventWindow[] }

async function interceptQueries(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const state: QueryState = { requests: 0, delay: 0, eventWindows: [] }
    ;(window as unknown as { timelineQueries: QueryState }).timelineQueries = state
    window.Worker = new Proxy(window.Worker, {
      construct(WorkerClass, args) {
        const worker = Reflect.construct(WorkerClass, args) as Worker
        const queries = new Map<number, EventWindow | undefined>()
        const send = worker.postMessage.bind(worker)
        worker.postMessage = (message: { id: number; method: string; payload?: { trackIds?: number[]; start: bigint; end: bigint } }, options?: StructuredSerializeOptions | Transferable[]) => {
          if (['events', 'density'].includes(message.method) && message.payload?.trackIds) {
            state.requests++
            const range = message.method === 'events' ? { start: message.payload.start, end: message.payload.end, ready: false } : undefined
            if (range) state.eventWindows.push(range)
            queries.set(message.id, range)
          }
          if (Array.isArray(options)) send(message, options)
          else send(message, options)
        }
        worker.addEventListener('message', event => {
          const message = event.data as { id: number; kind: string }
          const range = queries.get(message.id)
          if (!queries.delete(message.id) || message.kind !== 'result') return
          if (state.delay) {
            event.stopImmediatePropagation()
            setTimeout(() => {
              if (range) range.ready = true
              worker.dispatchEvent(new MessageEvent('message', { data: event.data }))
            }, state.delay)
          } else if (range) range.ready = true
        })
        return worker
      },
    })
  })
}

async function prepare(page: Page): Promise<void> {
  await interceptQueries(page)
  await openWorkspace(page)
  await expect(page.locator('.sidebar-info')).toContainText('128,200')
  await expect(page.locator('.import-progress')).toHaveCount(0)
  await expect(page.locator('.timeline-query-loading')).toHaveCount(0)
  await expect(page.locator('.overview-metric-switch')).toHaveAttribute('title', /全程 63\.66%/)
}

async function scrollFrames(page: Page, direction: 'vertical' | 'horizontal', frames: number): Promise<{ queries: number; painted: number[] }> {
  return page.evaluate(async ({ direction, frames }) => {
    const state = (window as unknown as { timelineQueries: QueryState }).timelineQueries
    state.delay = 250
    const initial = state.requests
    const canvas = document.querySelector<HTMLCanvasElement>('.timeline-background')!
    const overlay = document.querySelector<HTMLCanvasElement>('.timeline-overlay')!
    const scroller = document.querySelector<HTMLDivElement>('.timeline-vertical-scroller')!
    const painted: number[] = []
    for (let index = 0; index < frames; index++) {
      if (direction === 'vertical') { scroller.scrollTop += 29; scroller.dispatchEvent(new Event('scroll')) }
      else overlay.dispatchEvent(new WheelEvent('wheel', { deltaX: 45, bubbles: true, cancelable: true }))
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      const ratio = canvas.width / canvas.clientWidth
      const vertical = 31 + (Math.floor((canvas.clientHeight - 31) / 29) - 2) * 29 + 14
      const pixels = canvas.getContext('2d')!.getImageData(Math.round((canvas.clientWidth - 100) * ratio), Math.round(vertical * ratio), Math.round(80 * ratio), 1).data
      let colored = 0
      for (let offset = 0; offset < pixels.length; offset += 4) if (pixels[offset + 2]! > 70 && pixels[offset + 2]! > pixels[offset]! * 1.2) colored++
      painted.push(colored)
    }
    return { queries: state.requests - initial, painted }
  }, { direction, frames })
}

test('vertical scrolling paints adjacent CUs immediately and coalesces slow pending queries', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await prepare(page)
  const adjacent = await scrollFrames(page, 'vertical', 4)
  expect(adjacent.queries).toBe(0)
  expect(adjacent.painted.every(pixels => pixels > 10)).toBe(true)
  const continuing = await scrollFrames(page, 'vertical', 32)
  expect(continuing.queries).toBeLessThanOrEqual(8)
  expect(continuing.painted.every(pixels => pixels > 10)).toBe(true)
  expect(errors).toEqual([])
})

test('fast vertical scrolling never paints overview buckets as long tasks while details load', async ({ page }) => {
  await interceptQueries(page)
  await page.goto('/')
  // At the center of a one-second trace, each overview bucket spans 16 short tasks.
  const traceEvents = [
    { ph: 'X', pid: 1, tid: 1, name: 'start', ts: 0, dur: 1 },
    ...Array.from({ length: 96 * 32 }, (_, index) => ({
      ph: 'X', pid: 1, tid: 1 + Math.floor(index / 32), name: 'short_task', ts: 496000 + index % 32 * 250, dur: 100,
    })),
    { ph: 'X', pid: 1, tid: 1, name: 'end', ts: 999999, dur: 1 },
  ]
  await page.getByTestId('trace-input').setInputFiles({ name: 'scroll.perfetto.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ traceEvents })) })
  await expect(page.locator('.file-entry')).toHaveCount(1)
  await expect(page.locator('.import-progress')).toHaveCount(0)
  const overlay = page.locator('.timeline-overlay')
  await overlay.evaluate(element => {
    const box = element.getBoundingClientRect()
    for (let i = 0; i < 4; i++) element.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: -500, clientX: box.x + 170 + (box.width - 183) / 2, clientY: box.y + 15, cancelable: true }))
  })
  await expect(overlay).toHaveAttribute('aria-busy', 'false')
  await expect(page.locator('.timeline-mode')).toHaveText('原始区间')

  const paints = await page.evaluateHandle(async () => {
    const state = (window as unknown as { timelineQueries: QueryState }).timelineQueries
    state.delay = 250
    const canvas = document.querySelector<HTMLCanvasElement>('.timeline-background')!
    const context = canvas.getContext('2d')!
    const stats = { pending: false, wide: 0, labels: 0, details: 0 }
    const fillRect = context.fillRect.bind(context)
    context.fillRect = (x, y, w, h) => {
      if (x >= 170 && h === 19 && w > (canvas.clientWidth - 183) / 10) stats.wide++
      fillRect(x, y, w, h)
    }
    const fillText = context.fillText.bind(context)
    context.fillText = (text, ...args) => {
      if (text === 'short_task') stats.labels++
      fillText(text, ...args)
    }
    const roundRect = context.roundRect.bind(context)
    context.roundRect = (...args) => { stats.details++; roundRect(...args) }
    const scroller = document.querySelector<HTMLDivElement>('.timeline-vertical-scroller')!
    scroller.scrollTop = scroller.scrollHeight
    scroller.dispatchEvent(new Event('scroll'))
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    stats.pending = !!document.querySelector('.timeline-query-loading')
    return stats
  })
  await expect(page.locator('.timeline-query-loading')).toHaveCount(0)
  await expect(page.locator('.timeline-mode')).toHaveText('原始区间')
  const stats = await paints.jsonValue()
  await paints.dispose()
  expect(stats).toMatchObject({ pending: true, wide: 0, labels: 0 })
  expect(stats.details).toBeGreaterThan(32)
})

test('horizontal scrolling paints buffered time immediately while new queries are delayed', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await prepare(page)
  for (let index = 0; index < 2; index++) {
    await page.getByRole('button', { name: '放大时间轴', exact: true }).click()
    await expect(page.locator('.timeline-overlay')).toHaveAttribute('aria-busy', 'false')
    await expect(page.locator('.timeline-query-loading')).toHaveCount(0)
  }
  const adjacent = await scrollFrames(page, 'horizontal', 8)
  expect(adjacent.queries).toBe(0)
  expect(adjacent.painted.every(pixels => pixels > 10)).toBe(true)
  const continuing = await scrollFrames(page, 'horizontal', 20)
  expect(continuing.queries).toBeLessThanOrEqual(4)
  expect(continuing.painted.every(pixels => pixels > 10)).toBe(true)
  expect(errors).toEqual([])
})

test('panning on a zoomed timeline fetches the new edge before entering it', async ({ page }) => {
  await interceptQueries(page)
  await page.goto('/')
  const traceEvents = Array.from({ length: 8 * 2000 }, (_, index) => ({
    ph: 'X', pid: 1, tid: 1 + Math.floor(index / 2000), name: 'work', ts: index % 2000 * 80, dur: 60,
  }))
  await page.getByTestId('trace-input').setInputFiles({ name: 'pan-exact.perfetto.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ traceEvents })) })
  await expect(page.locator('.file-entry')).toHaveCount(1)
  await expect(page.locator('.import-progress')).toHaveCount(0)
  const overlay = page.locator('.timeline-overlay')
  await overlay.evaluate(element => {
    const box = element.getBoundingClientRect()
    for (let index = 0; index < 4; index++) element.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: -500, clientX: box.x + 170 + (box.width - 183) / 2, clientY: box.y + 15, cancelable: true }))
  })
  await expect(overlay).toHaveAttribute('aria-busy', 'false')
  await expect(page.locator('.timeline-mode')).toHaveText('原始区间')
  const rangeLabel = await page.locator('.timeline-heading-actions').getByText(/可视$/).innerText()
  const span = Number(rangeLabel.split(' ')[0]) * 1e6
  await page.waitForFunction(span => {
    const state = (window as unknown as { timelineQueries: QueryState }).timelineQueries
    return state.eventWindows.some(range => range.ready && Number(range.end - range.start) >= span * 1.95)
  }, span)

  const result = await overlay.evaluate(async element => {
    const state = (window as unknown as { timelineQueries: QueryState }).timelineQueries
    const loadedEnd = state.eventWindows.reduce((end, window) => window.ready && window.end > end ? window.end : end, 0n)
    const initial = state.eventWindows.length
    state.delay = 70
    let pendingFrames = 0
    for (let index = 0; index < 86; index++) {
      if (index < 60 && index % 4 === 0) element.dispatchEvent(new WheelEvent('wheel', { deltaX: 150, cancelable: true }))
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      if (document.querySelector('.timeline-query-loading')) pendingFrames++
    }
    const first = state.eventWindows[initial]
    return { pendingFrames, hasQuery: !!first, repeatedTime: first ? Number(loadedEnd - first.start) : 0 }
  })
  expect(result).toEqual({ pendingFrames: 0, hasQuery: true, repeatedTime: 0 })
})
