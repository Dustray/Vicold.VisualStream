import { expect, test } from '@playwright/test'
import { openRankFilter } from './workspace'

function monoFile(tag: string, duration: number) {
  const traceEvents = [0, 1].flatMap(rank => {
    const pid = 100 + rank
    const stage = 200 + rank
    return [
      { ph: 'M', name: 'process_name', pid, tid: 0, args: { name: `rank ${rank} per-CU occupancy` } },
      { ph: 'M', name: 'thread_name', pid, tid: pid, args: { name: 'SE0.SH0.CU0 (80 blocks)' } },
      { ph: 'X', pid, tid: pid, name: `task_${tag}_${rank}`, ts: 0, dur: duration },
      { ph: 'M', name: 'process_name', pid: stage, tid: 0, args: { name: `rank ${rank} (device stages)` } },
      { ph: 'M', name: 'thread_name', pid: stage, tid: stage, args: { name: 'decode steps' } },
      { ph: 'X', pid: stage, tid: stage, name: `stage_${tag}_${rank}`, ts: 0, dur: duration },
      ...(rank === 1 ? [{ ph: 'X', pid: stage, tid: stage, name: 'inner_stage', ts: duration / 4, dur: duration / 2 }] : []),
    ]
  })
  return { name: `${tag}.mono.json`, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ traceEvents })) }
}

test('unified rank and per-file rank filter sync timeline with upper views', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto('/')
  await page.getByRole('combobox', { name: '导入计算模式' }).selectOption('monokernel')
  await page.getByTestId('trace-input').setInputFiles([monoFile('a', 1000), monoFile('b', 1200)])
  await expect(page.locator('.file-entry')).toHaveCount(2)
  await expect(page.locator('.import-progress')).toHaveCount(0)
  const cards = page.locator('.device-section')
  await expect(cards).toHaveCount(4)

  // 文件色标：资源管理器、时间轴、资源矩阵、Rank 过滤面板使用同一套来源颜色。
  const fileColors = await page.locator('.file-entry .file-source-bar').evaluateAll(elements => elements.map(element => getComputedStyle(element).backgroundColor))
  expect(fileColors).toHaveLength(2)
  expect(fileColors[0]).not.toBe(fileColors[1])
  const cardColors = await page.locator('.device-section .device-source-bar').evaluateAll(elements => elements.map(element => getComputedStyle(element).backgroundColor))
  expect(cardColors).toEqual([fileColors[0], fileColors[0], fileColors[1], fileColors[1]])
  const rgb = (value: string) => value.match(/\d+/g)!.slice(0, 3).join(',')
  await expect.poll(() => page.locator('canvas.timeline-background').evaluate(canvas => {
    const element = canvas as HTMLCanvasElement
    const context = element.getContext('2d')!
    const ratio = element.width / element.clientWidth
    const pixel = context.getImageData(Math.round(2 * ratio), Math.round(40 * ratio), 1, 1).data
    return `${pixel[0]},${pixel[1]},${pixel[2]}`
  })).toBe(rgb(fileColors[0]!))

  const trigger = page.getByRole('button', { name: '筛选计算卡', exact: true })
  await expect(trigger).toContainText('所有 Rank')

  const panel = await openRankFilter(page)
  await expect(panel).not.toContainText('跨文件')
  await expect(panel).not.toContainText('可任意组合对比')
  const unified = panel.getByRole('group', { name: '统一 Rank' })
  await expect(unified.getByRole('button')).toHaveText(['所有 Rank', 'Rank 0', 'Rank 1'])
  const perFile = panel.getByRole('group', { name: '按文件选择 Rank' })
  await expect(perFile.locator('.rank-filter-file')).toHaveCount(2)
  await expect(perFile.locator('.rank-filter-filename')).toHaveText(['a.mono.json', 'b.mono.json'])
  const fileLabelColors = await perFile.locator('.rank-filter-filename').evaluateAll(elements => elements.map(element => getComputedStyle(element).borderLeftColor))
  expect(fileLabelColors).toEqual(fileColors)

  // 右侧统一 Rank 0：两个文件各自的 Rank 0 同时显示，上方视图与时间轴同步。
  await unified.getByRole('button', { name: 'Rank 0', exact: true }).click()
  await expect(cards).toHaveCount(2)
  await expect(cards.nth(0)).toContainText('Rank 0')
  await expect(cards.nth(1)).toContainText('Rank 0')
  await expect(trigger).toContainText('Rank 0')
  await page.keyboard.press('Escape')
  await expect(panel).toHaveCount(0)
  // 隐藏的 Rank 1 在两个文件中都有更近的起止边界。
  const time = page.getByTestId('playback-time').locator('strong')
  await page.getByRole('button', { name: '下一个事件', exact: true }).click()
  await expect(time).toHaveText('1.000 ms')
  await page.getByRole('button', { name: '前一个事件', exact: true }).click()
  await expect(time).toHaveText('0 ns')
  await page.getByRole('button', { name: '当前任务', exact: true }).click()
  const tasks = page.locator('.tasks-view tbody')
  await expect(tasks.locator('tr')).toHaveCount(4)
  const taskColors = await tasks.locator('tr td:first-child').evaluateAll(elements => elements.map(element => getComputedStyle(element).borderLeftColor))
  expect(taskColors).toHaveLength(4)
  for (const color of taskColors) expect(fileColors).toContain(color)
  await expect(tasks).toContainText('task_a_0')
  await expect(tasks).toContainText('task_b_0')
  await expect(tasks).not.toContainText('task_a_1')
  await expect(tasks).not.toContainText('task_b_1')

  // 左侧逐文件选择：文件 A 的 Rank 0 + 文件 B 的 Rank 1，自由组合对比。
  await page.getByRole('button', { name: '资源矩阵', exact: true }).click()
  const customPanel = await openRankFilter(page)
  await customPanel.getByRole('group', { name: '统一 Rank' }).getByRole('button', { name: '所有 Rank', exact: true }).click()
  await customPanel.getByRole('button', { name: 'a.mono.json Rank 0', exact: true }).click()
  await customPanel.getByRole('button', { name: 'b.mono.json Rank 1', exact: true }).click()
  await expect(trigger).toContainText('自定义 · 2 项')
  await page.keyboard.press('Escape')
  await expect(cards).toHaveCount(2)
  await expect(cards.nth(0)).toContainText('Rank 0')
  await expect(cards.nth(1)).toContainText('Rank 1')
  await page.getByRole('button', { name: '当前任务', exact: true }).click()
  await expect(tasks.locator('tr')).toHaveCount(4)
  await expect(tasks).toContainText('task_a_0')
  await expect(tasks).toContainText('stage_a_0')
  await expect(tasks).toContainText('task_b_1')
  await expect(tasks).toContainText('stage_b_1')
  await expect(tasks).not.toContainText('task_a_1')
  await expect(tasks).not.toContainText('task_b_0')

  // 一键“所有 Rank”恢复全部文件和全部 Rank。
  const resetPanel = await openRankFilter(page)
  await resetPanel.getByRole('group', { name: '统一 Rank' }).getByRole('button', { name: '所有 Rank', exact: true }).click()
  await page.keyboard.press('Escape')
  await expect(trigger).toContainText('所有 Rank')
  await page.getByRole('button', { name: '资源矩阵', exact: true }).click()
  await expect(cards).toHaveCount(4)
  expect(errors).toEqual([])
})
