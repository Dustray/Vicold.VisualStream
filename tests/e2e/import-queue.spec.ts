import { expect, test } from '@playwright/test'

function trace(name: string, duration: number): Buffer {
  return Buffer.from(JSON.stringify({ traceEvents: [{ name, ph: 'X', pid: 1, tid: 1, ts: 0, dur: duration }] }))
}

test('queues a second file until the first in-flight import finishes', async ({ page }) => {
  let workerRequests = 0
  await page.route('**/trace.worker.ts*', async route => {
    workerRequests++
    if (workerRequests === 1) await new Promise(resolve => setTimeout(resolve, 2000))
    await route.continue()
  })

  await page.goto('/')
  await page.getByTestId('trace-input').setInputFiles({
    name: 'first.json',
    mimeType: 'application/json',
    buffer: trace('first_op', 1000),
  })
  const progress = page.locator('.import-progress')
  await expect(progress).toBeVisible()

  await page.getByTestId('trace-input').setInputFiles({
    name: 'second.json',
    mimeType: 'application/json',
    buffer: trace('second_op', 2000),
  })
  await expect(progress).toContainText('排队 1 个批次')
  await expect(progress).toHaveCount(0, { timeout: 30000 })
  await expect(page.locator('.file-entry')).toHaveCount(2)
  await expect(page.locator('.file-entry').nth(0)).toContainText('first.json')
  await expect(page.locator('.file-entry').nth(1)).toContainText('second.json')
})
