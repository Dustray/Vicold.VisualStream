import { expect, test } from '@playwright/test'

type HoverWindow = typeof window & { hoverQueries: number; holdHover?: boolean; releaseHover?: () => void }

test('density hover shows exact spans and ignores late results after leaving the timeline', async ({ page }) => {
  await page.addInitScript(() => {
    const state = window as HoverWindow
    state.hoverQueries = 0
    window.Worker = new Proxy(window.Worker, {
      construct(WorkerClass, args) {
        const worker = Reflect.construct(WorkerClass, args) as Worker
        worker.postMessage = new Proxy(worker.postMessage, {
          apply(post, target, args) {
            if (args[0].method === 'events' && args[0].payload.limit === 256) state.hoverQueries++
            return Reflect.apply(post, target, args)
          },
        })
        worker.addEventListener('message', event => {
          if (!state.holdHover || !event.data.result?.events?.some((span: { name: string }) => span.name === 'short_task')) return
          event.stopImmediatePropagation()
          state.holdHover = false
          state.releaseHover = () => worker.dispatchEvent(new MessageEvent('message', { data: event.data }))
        })
        return worker
      },
    })
  })
  await page.goto('/')
  // Both starts fall in the same 131.072 μs bucket, with an idle gap between the two spans.
  const traceEvents = [
    { name: 'isolated', ts: 0, dur: 20000 },
    { name: 'short_task', ts: 32768, dur: 64 },
    { name: 'representative', ts: 32896, dur: 232 },
    { name: 'tail', ts: 64536, dur: 1000 },
  ].map(event => ({ ...event, ph: 'X', pid: 1, tid: 1 }))
  await page.getByTestId('trace-input').setInputFiles({ name: 'hover.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ traceEvents })) })
  await expect(page.locator('.file-entry')).toHaveCount(1)
  await expect(page.locator('.import-progress')).toHaveCount(0)
  await expect(page.locator('.timeline-mode')).toHaveText('密度聚合')
  await expect(page.locator('.timeline-query-loading')).toHaveCount(0)
  const overlay = page.locator('.timeline-overlay')
  const tooltip = page.locator('.timeline-tooltip')
  const hover = (timeUs: number) => overlay.evaluate((canvas, time) => {
    const box = canvas.getBoundingClientRect()
    const clientX = box.x + 170 + (box.width - 183) * time / 65536
    canvas.dispatchEvent(new PointerEvent('pointermove', { clientX, clientY: box.y + 31 + 2 * 29 + 14 }))
  }, timeUs)

  await page.evaluate(() => { (window as HoverWindow).holdHover = true })
  await hover(10000)
  await expect(tooltip).toContainText('isolated')
  await expect(tooltip).toContainText('20.000 ms')

  await hover(32800)
  await page.waitForFunction(() => !!(window as HoverWindow).releaseHover)
  await expect(tooltip).toContainText('聚合区间')
  await expect(tooltip).toContainText('代表算子')
  await expect(tooltip).toContainText('representative')
  await expect(tooltip).toContainText('232.00 μs')
  await overlay.dispatchEvent('pointerleave')
  await page.evaluate(async () => {
    ;(window as HoverWindow).releaseHover!()
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
  })
  await expect(tooltip).toHaveCount(0)

  await hover(32800)
  await expect(tooltip).toContainText('short_task')
  await expect(tooltip).toContainText('64.00 μs')
  await hover(32864)
  await expect(tooltip).toContainText('聚合区间')
  await expect(tooltip).not.toContainText('short_task')
  await expect(tooltip).toContainText('当前位置无活动任务')
  await hover(33000)
  await expect(tooltip.locator('strong')).toHaveText('representative')
  expect(await page.evaluate(() => (window as HoverWindow).hoverQueries)).toBe(2)
})
