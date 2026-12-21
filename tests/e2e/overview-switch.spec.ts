import { expect, test } from '@playwright/test'

test('overview metric switches between utilization and density via a sliding toggle', async ({ page }) => {
  await page.goto('/')
  await expect(page.locator('.overview-metric-single')).toHaveText('任务密度')
  await expect(page.getByRole('group', { name: '概览指标', exact: true })).toHaveCount(0)

  await page.getByRole('combobox', { name: '导入计算模式', exact: true }).selectOption('monokernel')
  const traceEvents = [0, 1].flatMap(rank => {
    const pid = 30 + rank
    const tid = pid
    return [
      { ph: 'M', name: 'process_name', pid, tid: 0, args: { name: 'rank ' + rank + ' (per-CU occupancy)' } },
      { ph: 'M', name: 'thread_name', pid, tid, args: { name: 'SE0.SH0.CU0' } },
      { ph: 'X', pid, tid, ts: 0, dur: rank ? 100 : 200, name: 'op_' + rank },
    ]
  })
  await page.getByTestId('trace-input').setInputFiles({ name: 'overview-switch.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ traceEvents })) })
  await expect(page.locator('.file-entry')).toHaveCount(1)
  await expect(page.locator('.import-progress')).toHaveCount(0)
  await expect(page.locator('.timeline-query-loading')).toHaveCount(0)

  const utilization = page.getByRole('button', { name: '任务利用率', exact: true })
  const density = page.getByRole('button', { name: '任务密度', exact: true })
  const thumb = page.locator('.overview-metric-thumb')
  const controls = page.locator('.timeline-overview-controls')
  await expect(utilization).toHaveAttribute('aria-pressed', 'true')
  await expect(density).toHaveAttribute('aria-pressed', 'false')
  await expect(thumb).not.toHaveClass(/right/)
  await expect(page.locator('.timeline-overview')).toHaveAttribute('aria-label', /全局任务利用率/)
  await expect(page.locator('.timeline-overview-summary')).toHaveCount(0)
  await expect(controls).not.toContainText('全程')
  await expect(controls).not.toContainText('事件数量')

  await density.click()
  await expect(density).toHaveAttribute('aria-pressed', 'true')
  await expect(utilization).toHaveAttribute('aria-pressed', 'false')
  await expect(thumb).toHaveClass(/right/)
  await expect(page.locator('.timeline-overview')).toHaveAttribute('aria-label', /全局任务密度/)

  await utilization.click()
  await expect(utilization).toHaveAttribute('aria-pressed', 'true')
  await expect(thumb).not.toHaveClass(/right/)
  await expect(page.locator('.timeline-overview')).toHaveAttribute('aria-label', /全局任务利用率/)
})
