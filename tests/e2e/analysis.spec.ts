import { expect, test, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import type { ProjectSnapshot } from '../../src/core/types'
import { selectRankFilter } from './workspace'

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
  await selectRankFilter(page, 1)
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

test('selection context menu starts AI analysis within the selected time range', async ({ page }) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.addInitScript(() => {
    localStorage.setItem('visualstream.ai', JSON.stringify({
      activeName: '测试模型',
      connections: [{ name: '测试模型', endpoint: location.origin + '/v1', model: 'mock', apiKey: '' }],
    }))
  })
  const requests: { messages: { role: string; content: string }[] }[] = []
  await page.route('**/v1/chat/completions', async route => {
    const request = route.request().postDataJSON() as typeof requests[number]
    requests.push(request)
    const results = request.messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content))
    const call = (name: string, args: object) => ({
      id: 'call_' + requests.length, type: 'function', function: { name, arguments: JSON.stringify(args) },
    })
    let toolCall
    if (!results.length) {
      toolCall = call('rank_operators', { decode: 1, source: 1 })
    } else if (results.length === 1) {
      const result = results[0]
      toolCall = call('read_events', { decode: 1, source: 1, trackId: result.rows[0].peak.trackId, startNs: result.startNs, endNs: result.endNs })
    } else {
      toolCall = call('submit_optimizations', {
        analysisSummary: '### 分析依据\n\n- 对比 **选区耗时**\n\n<img src="test.png">',
        items: results[1].events.map((event: { ref: number }, index: number) => ({
          refs: [event.ref], summary: '优化选区内算子', prompt: ['分析算子耗时', '复查任务分配'][index],
          evidence: '选区中的算子事件', hypothesis: '检查执行时间', action: '复查输入', verification: '对比同区间耗时',
        })),
      })
    }
    await route.fulfill({ json: { choices: [{ message: { tool_calls: [toolCall] } }] } })
  })

  await page.goto('/')
  await page.getByRole('combobox', { name: '导入计算模式' }).selectOption('default')
  const traceEvents = [
    { name: 'decode', ts: 0, dur: 1000 }, { name: 'before', ts: 100, dur: 100 },
    { name: 'overlap', ts: 300, dur: 300 }, { name: 'inside', ts: 650, dur: 80 }, { name: 'after', ts: 850, dur: 100 },
  ].map(event => ({ ...event, ph: 'X', pid: 1, tid: 1 }))
  await page.getByTestId('trace-input').setInputFiles({
    name: 'decode.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ traceEvents })),
  })
  await expect(page.locator('.file-entry')).toHaveCount(1)
  await expect(page.locator('.import-progress')).toHaveCount(0)
  await page.getByRole('button', { name: '最大化时间轴面板' }).click()
  const box = (await page.locator('.timeline-overlay').boundingBox())!
  const x = (fraction: number) => box.x + 170 + (box.width - 183) * fraction
  const y = box.y + 60
  const menu = page.getByRole('menu', { name: /时间轴菜单/ })
  const action = menu.getByRole('menuitem', { name: 'AI 分析', exact: true })

  await page.mouse.move(x(0.42), y)
  await page.mouse.down()
  await page.mouse.move(x(0.77), y, { steps: 4 })
  await page.mouse.up()
  await page.mouse.click(x(0.15), y, { button: 'right' })
  await expect(menu).toBeVisible()
  await expect(action).toHaveCount(0)
  await page.mouse.click(x(0.5), y, { button: 'right' })
  await action.click()
  await expect(page.getByRole('table', { name: '算子优化建议' })).toContainText('优化选区内算子')
  const original = page.getByRole('region', { name: '分析原文' })
  await expect(original).toHaveCount(0)
  await page.getByRole('button', { name: '显示原文', exact: true }).click()
  await expect(original.getByRole('heading', { name: '分析依据' })).toBeVisible()
  await expect(original.locator('li strong')).toHaveText('选区耗时')
  await expect(original.locator('img')).toHaveCount(0)
  await page.getByRole('button', { name: '隐藏原文', exact: true }).click()
  await expect(original).toHaveCount(0)

  await page.getByRole('button', { name: '归纳优化点', exact: true }).click()
  const summary = page.getByRole('dialog', { name: '归纳优化点' })
  await expect(summary.getByText('分析优化以下优化点', { exact: true })).toBeVisible()
  await expect(summary.getByRole('listitem')).toHaveText(['分析算子耗时', '复查任务分配'])
  const copy = summary.getByRole('button', { name: '复制', exact: true })
  await expect(copy.locator('..').getByText('现阶段的AI/Agent建议一次优化一个目标并进行测试', { exact: true })).toBeVisible()
  await copy.click()
  await expect(summary).toHaveCount(0)
  await expect.poll(async () => (await page.evaluate(() => navigator.clipboard.readText())).replaceAll('\r\n', '\n'))
    .toBe('分析优化以下优化点\n\n1. 分析算子耗时\n2. 复查任务分配')

  const results = requests.at(-1)!.messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content))
  const [ranking, events] = results
  expect(BigInt(ranking.startNs)).toBeGreaterThan(400000n)
  expect(BigInt(ranking.endNs)).toBeLessThan(800000n)
  expect(ranking.rows.map((row: { name: string }) => row.name)).toEqual(['overlap', 'inside'])
  expect(events.events.map((event: { name: string }) => event.name)).toEqual(['overlap', 'inside'])
  expect(events.events[0].startNs).toBe(ranking.startNs)

  async function snapshot(): Promise<ProjectSnapshot> {
    const downloading = page.waitForEvent('download')
    await page.getByRole('button', { name: '保存项目', exact: true }).click()
    return JSON.parse(await readFile((await (await downloading).path())!, 'utf8')) as ProjectSnapshot
  }
  async function zoomIn(): Promise<void> {
    const visibleRange = page.locator('.timeline-heading-actions').getByText(/可视$/)
    const previous = await visibleRange.innerText()
    await page.getByRole('button', { name: '放大时间轴' }).click()
    await expect(visibleRange).not.toHaveText(previous)
    await expect(page.locator('.timeline-overlay')).toHaveAttribute('aria-busy', 'false')
  }
  const table = page.getByRole('table', { name: '算子优化建议' })
  await zoomIn()
  const visible = (await snapshot()).viewport
  expect(BigInt(visible.start)).toBeLessThan(300000n)
  expect(BigInt(visible.end)).toBeGreaterThan(600000n)
  await table.getByRole('button', { name: /^overlap/ }).click()
  expect(await snapshot()).toMatchObject({ time: '300000', viewport: visible })

  await zoomIn()
  const beforeJump = (await snapshot()).viewport
  expect(BigInt(beforeJump.end)).toBeLessThan(650000n)
  await table.getByRole('button', { name: /^inside/ }).click()
  await expect(page.locator('.inspector .event-title')).toContainText('inside')
  const afterJump = await snapshot()
  expect(afterJump.time).toBe('650000')
  expect(BigInt(afterJump.viewport.end) - BigInt(afterJump.viewport.start)).toBe(BigInt(beforeJump.end) - BigInt(beforeJump.start))
  expect(BigInt(afterJump.viewport.end)).toBeGreaterThan(730000n)
})
