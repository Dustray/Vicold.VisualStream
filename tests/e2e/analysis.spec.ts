import { expect, test, type Page } from '@playwright/test'

async function load(page: Page, duration: number) {
  const traceEvents = [0, 1].flatMap(rank => {
    const pid = 30 + rank
    const tid = pid
    return [
      { ph: 'M', name: 'process_name', pid, tid: 0, args: { name: 'rank ' + rank + ' (per-CU occupancy)' } },
      { ph: 'M', name: 'thread_name', pid, tid, args: { name: 'SE0.SH0.CU0' } },
      { ph: 'X', pid, tid, ts: 0, dur: rank ? 100 : duration, name: 'op_' + rank },
      { ph: 'X', pid, tid, ts: 800, dur: 200, name: 'tail' },
      { ph: 'M', name: 'process_name', pid: pid + 2, tid: 0, args: { name: 'TP' + rank + ' target verify / operator stages' } },
      { ph: 'M', name: 'thread_name', pid: pid + 2, tid: tid + 2, args: { name: 'decode' } },
      { ph: 'X', pid: pid + 2, tid: tid + 2, ts: 0, dur: 1000, name: 'stage_' + rank },
    ]
  })
  await page.getByRole('combobox', { name: '导入计算模式' }).selectOption('monokernel')
  await page.getByTestId('trace-input').setInputFiles({ name: 'ops-' + duration + '.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ traceEvents })) })
  await expect(page.locator('.file-entry')).toHaveCount(1)
  await page.getByRole('button', { name: '资源矩阵', exact: true }).click()
  await expect(page.locator('.device-section')).toHaveCount(2)
  await page.getByRole('button', { name: '性能分析', exact: true }).click()
  await expect(page.locator('.analysis tbody tr')).toHaveCount(3)
}

test('analysis clips bubbles, follows device filtering and excludes stage lanes', async ({ page }) => {
  await page.goto('/')
  await load(page, 200)
  const panel = page.locator('.analysis')
  await panel.getByText('多卡负载').click()
  await expect(panel.locator('tbody tr')).toHaveCount(2)
  await expect(panel).toContainText('10.00 个百分点')
  await panel.getByText('CU 热力图').click()
  await expect(panel.locator('canvas')).toHaveCount(2)
  await panel.locator('canvas').first().hover()
  await expect(panel.locator('.axis').first()).toContainText('CU 0')
  await panel.getByRole('combobox', { name: '热力图指标' }).selectOption({ index: 1 })
  await expect(panel.locator('canvas').first()).toHaveAttribute('aria-label', '空泡占比热力图')
  await page.getByRole('combobox', { name: '筛选计算卡', exact: true }).selectOption({ index: 2 })
  await expect(panel.locator('canvas')).toHaveCount(1)
  await page.getByRole('textbox', { name: '搜索任务或事件' }).fill('stage_')
  await expect(page.locator('.search-result')).toHaveCount(1)
  await expect(page.locator('.search-result')).toContainText('stage_1')
  await panel.getByText('空泡分析').click()
  await expect(panel.locator('tbody tr')).toHaveCount(1)
  await expect(panel).toContainText('op_1 → tail')
  await expect(panel).toContainText('空泡 70.00%')
  const box = (await page.locator('.timeline-overlay').boundingBox())!
  await page.mouse.move(box.x + box.width * 0.42, box.y + 80)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * 0.57, box.y + 80, { steps: 4 })
  await page.mouse.up()
  await expect(page.getByText('覆盖事件', { exact: true }).locator('..').locator('dd')).toHaveText('1')
  await expect(panel).toContainText('空泡 100.00%')
  await panel.getByRole('button', { name: '算子排行' }).click()
  await expect(panel).toContainText('0 项')
})

test('compares operator costs across sessions and locates the other trace', async ({ page }) => {
  await page.goto('/')
  await load(page, 200)
  await page.getByRole('button', { name: '新建会话' }).click()
  await load(page, 400)
  const panel = page.locator('.analysis')
  await panel.getByText('Trace 对比').click()
  const first = panel.locator('tbody tr').first()
  await expect(first).toContainText('op_0')
  await expect(first).toContainText('-50.00%')
  await first.getByRole('button', { name: 'op_0' }).click()
  await expect(panel.locator('svg')).toHaveCount(2)
  await panel.getByText('同步放大').click()
  await expect(panel.locator('.pair')).toContainText('800.00 μs')
  await panel.getByText('取消对齐').click()
  await expect(first).toContainText('-50.00%')
  await first.getByRole('button').last().click()
  await expect(page.getByRole('tab').first()).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.file-entry').first()).toContainText('ops-200')
})
