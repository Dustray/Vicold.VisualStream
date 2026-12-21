import { expect, test, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import type { ProjectSnapshot } from '../../src/core/types'

function trace(name: string, ts: number, dur: number) {
  return {
    name,
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ traceEvents: [{ name, ph: 'X', pid: 1, tid: 1, ts, dur }] })),
  }
}

async function project(page: Page): Promise<ProjectSnapshot> {
  const downloading = page.waitForEvent('download')
  await page.getByRole('button', { name: '保存项目', exact: true }).click()
  const path = await (await downloading).path()
  if (!path) throw new Error('Missing project')
  return JSON.parse(await readFile(path, 'utf8')) as ProjectSnapshot
}

test('timeline context menu sets an anchor, aligns another file and resets all timelines', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('trace-input').setInputFiles([trace('first.json', 0, 50000), trace('second.json', 0, 80000)])
  await expect(page.locator('.file-entry')).toHaveCount(2)
  await expect(page.locator('.import-progress')).toHaveCount(0)
  await expect(page.locator('.timeline-query-loading')).toHaveCount(0)

  const overlay = page.locator('.timeline-overlay')
  const box = (await overlay.boundingBox())!
  const timeAt = (fraction: number, initial: ProjectSnapshot): bigint => {
    const start = BigInt(initial.viewport.start)
    const span = BigInt(initial.viewport.end) - start
    return start + BigInt(Math.round(fraction * Number(span)))
  }
  const xAt = (fraction: number): number => box.x + 170 + (box.width - 183) * fraction
  // 默认模式下每个文件占 3 行（来源行 + 轨道行），每行 29px，标尺高 31px。
  const firstFileY = box.y + 31 + 14
  const secondFileY = box.y + 31 + 3 * 29 + 14
  const full = await project(page)
  const zoomIn = page.getByRole('button', { name: '放大时间轴', exact: true })
  await zoomIn.click()
  await zoomIn.click()
  const span = (snapshot: ProjectSnapshot) => Number(BigInt(snapshot.viewport.end) - BigInt(snapshot.viewport.start))
  await expect.poll(async () => span(await project(page))).toBeLessThan(span(full))
  await expect(overlay).toHaveAttribute('aria-busy', 'false')
  const initial = await project(page)
  const anchorTime = timeAt(0.25, initial)
  const alignTime = timeAt(0.6, initial)

  await page.mouse.click(xAt(0.6), box.y + 31 + 6 * 29 + 14, { button: 'right' })
  await expect(page.getByRole('menu', { name: /时间轴菜单/ })).toHaveCount(0)

  // 未设置锚点时，任意文件（包括非第一个文件）都可以直接设为锚定点。
  await page.mouse.click(xAt(0.6), secondFileY, { button: 'right' })
  const anyMenu = page.getByRole('menu', { name: 'second.json 时间轴菜单' })
  await expect(anyMenu).toBeVisible()
  await expect(anyMenu.getByRole('menuitem', { name: '设为锚定点' })).toBeEnabled()
  await expect(anyMenu.getByRole('menuitem', { name: '对齐锚定点' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(anyMenu).toHaveCount(0)

  await page.mouse.click(xAt(0.25), firstFileY, { button: 'right' })
  const menu = page.getByRole('menu', { name: 'first.json 时间轴菜单' })
  await expect(menu).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: '设为锚定点' })).toBeEnabled()
  await expect(menu.getByRole('menuitem', { name: '删除锚定点并重置所有文件时间线' })).toBeDisabled()
  await menu.getByRole('menuitem', { name: '设为锚定点' }).click()
  await expect(menu).toHaveCount(0)
  await expect(page.locator('.toast')).toContainText('已设为锚定点')

  // 锚定线在锚定点文件为青绿色，其他文件为灰色虚线。
  const lineCounts = await overlay.evaluate((canvas, args) => {
    const element = canvas as HTMLCanvasElement
    const ratio = element.width / element.getBoundingClientRect().width
    const context = element.getContext('2d')!
    const column = Math.round(args.x * ratio)
    const isMint = (data: Uint8ClampedArray, index: number) => data[index]! < 180 && data[index + 1]! > 170 && data[index + 2]! > 140
    const count = (top: number, bottom: number) => {
      const data = context.getImageData(column - 1, Math.round(top * ratio), 3, Math.round((bottom - top) * ratio)).data
      let mint = 0
      let painted = 0
      for (let index = 0; index < data.length; index += 4) {
        if (data[index + 3]! > 100) painted++
        if (isMint(data, index)) mint++
      }
      return { mint, painted }
    }
    // 标尺上锚定图钉（向上圆点 + 向下尖角）即使不在行范围内也应显示。
    const ruler = context.getImageData(Math.round((args.x - 4) * ratio), Math.round(1 * ratio), Math.round(9 * ratio), Math.round(11 * ratio)).data
    let rulerMint = 0
    for (let index = 0; index < ruler.length; index += 4) if (isMint(ruler, index)) rulerMint++
    return { first: count(31, 31 + 3 * 29), second: count(31 + 3 * 29 + 4, 31 + 6 * 29), rulerMint }
  }, { x: xAt(0.25) - box.x })
  expect(lineCounts.first.mint).toBeGreaterThan(0)
  expect(lineCounts.second.mint).toBe(0)
  expect(lineCounts.second.painted).toBeGreaterThan(0)
  expect(lineCounts.rulerMint).toBeGreaterThan(0)

  await page.mouse.click(xAt(0.6), secondFileY, { button: 'right' })
  const secondMenu = page.getByRole('menu', { name: 'second.json 时间轴菜单' })
  await expect(secondMenu).toBeVisible()
  await expect(secondMenu.getByRole('menuitem', { name: '对齐锚定点' })).toBeEnabled()
  await expect(secondMenu.getByRole('menuitem', { name: '删除锚定点并重置所有文件时间线' })).toBeEnabled()
  await secondMenu.getByRole('menuitem', { name: '对齐锚定点' }).click()
  await expect(page.locator('.toast')).toContainText('对齐到锚定点')

  const aligned = await project(page)
  expect(aligned.sources[0]!.offset).toBe('0')
  // 对齐只平移文件内容，保持用户当前的缩放窗口。
  expect(aligned.viewport).toEqual(initial.viewport)
  // 鼠标坐标取整会带来几纳秒的取点误差，按同一像素取整后的时间验证对齐结果。
  expect(Number(BigInt(aligned.sources[1]!.offset) - (anchorTime - alignTime))).toBeGreaterThanOrEqual(-100)
  expect(Number(BigInt(aligned.sources[1]!.offset) - (anchorTime - alignTime))).toBeLessThanOrEqual(100)
  expect(aligned.anchor?.fingerprint).toBe(aligned.sources[0]!.fingerprint)
  expect(Number(BigInt(aligned.anchor!.time) - anchorTime)).toBeGreaterThanOrEqual(-100)
  expect(Number(BigInt(aligned.anchor!.time) - anchorTime)).toBeLessThanOrEqual(100)

  await page.mouse.click(xAt(0.6), secondFileY, { button: 'right' })
  const resetMenu = page.getByRole('menu', { name: 'second.json 时间轴菜单' })
  await resetMenu.getByRole('menuitem', { name: '删除锚定点并重置所有文件时间线' }).click()
  await expect(page.locator('.toast')).toContainText('已删除锚定点并重置所有文件时间线')
  const reset = await project(page)
  expect(reset.sources.map(source => source.offset)).toEqual(['0', '0'])
  expect(reset.anchor).toBeUndefined()
  expect(reset.viewport).toEqual(initial.viewport)

  // 重置后也可以把第二个文件设为锚点，再让第一个文件对齐过去。
  await page.mouse.click(xAt(0.75), secondFileY, { button: 'right' })
  const reverseAnchor = page.getByRole('menu', { name: 'second.json 时间轴菜单' })
  await reverseAnchor.getByRole('menuitem', { name: '设为锚定点' }).click()
  await page.mouse.click(xAt(0.4), firstFileY, { button: 'right' })
  const reverseAlign = page.getByRole('menu', { name: 'first.json 时间轴菜单' })
  await expect(reverseAlign.getByRole('menuitem', { name: '对齐锚定点' })).toBeEnabled()
  await reverseAlign.getByRole('menuitem', { name: '对齐锚定点' }).click()
  await expect(page.locator('.toast')).toContainText('对齐到锚定点')
  const reversed = await project(page)
  expect(reversed.sources[1]!.offset).toBe('0')
  expect(reversed.sources[0]!.offset).not.toBe('0')
  expect(reversed.anchor?.fingerprint).toBe(reversed.sources[1]!.fingerprint)
})

test('aligning an anchor repaints the timeline immediately without changing the viewport', async ({ page }) => {
  const discrete = (name: string) => ({
    name,
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ traceEvents: [
      { name: `${name}_a`, ph: 'X', pid: 1, tid: 1, ts: 0, dur: 20000000 },
      { name: `${name}_b`, ph: 'X', pid: 1, tid: 1, ts: 60000000, dur: 20000000 },
    ] })),
  })
  await page.goto('/')
  await page.getByTestId('trace-input').setInputFiles([discrete('first.json'), discrete('second.json')])
  await expect(page.locator('.file-entry')).toHaveCount(2)
  await expect(page.locator('.import-progress')).toHaveCount(0)
  await expect(page.locator('.timeline-query-loading')).toHaveCount(0)
  const overlay = page.locator('.timeline-overlay')
  const box = (await overlay.boundingBox())!
  const pixel = (row: number, fraction: number) => page.locator('canvas.timeline-background').evaluate((canvas, args) => {
    const element = canvas as HTMLCanvasElement
    const rect = element.getBoundingClientRect()
    const ratio = element.width / rect.width
    const context = element.getContext('2d')!
    const x = Math.round((170 + (rect.width - 183) * args.fraction) * ratio)
    const y = Math.round((31 + args.row * 29 + 14) * ratio)
    const data = context.getImageData(x, y, 1, 1).data
    return `${data[0]},${data[1]},${data[2]}`
  }, { row, fraction })
  const empty = await pixel(5, 0.5)
  await expect.poll(() => pixel(5, 0.875)).not.toBe(empty)
  const initial = await project(page)
  const firstFileY = box.y + 31 + 14
  const secondFileY = box.y + 31 + 3 * 29 + 14
  const xAt = (fraction: number): number => box.x + 170 + (box.width - 183) * fraction
  await page.mouse.click(xAt(0.25), firstFileY, { button: 'right' })
  await page.getByRole('menu', { name: 'first.json 时间轴菜单' }).getByRole('menuitem', { name: '设为锚定点' }).click()
  await page.mouse.click(xAt(0.75), secondFileY, { button: 'right' })
  await page.getByRole('menu', { name: 'second.json 时间轴菜单' }).getByRole('menuitem', { name: '对齐锚定点' }).click()
  await expect(page.locator('.toast')).toContainText('对齐到锚定点')
  // 对齐后第二个文件的事件从 60–80ms 移到 20–40ms，70ms 处应立即变为空白，无需任何视口操作。
  await expect.poll(() => pixel(5, 0.875)).toBe(empty)
  expect((await project(page)).viewport).toEqual(initial.viewport)
})

test('timeline context menu creates a selection matching the right-clicked operator', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('trace-input').setInputFiles([trace('operator.json', 25000, 30000)])
  await expect(page.locator('.file-entry')).toHaveCount(1)
  await expect(page.locator('.import-progress')).toHaveCount(0)
  await expect(page.locator('.timeline-query-loading')).toHaveCount(0)
  const overlay = page.locator('.timeline-overlay')
  const box = (await overlay.boundingBox())!
  // 默认模式第三行为原始轨道行（来源行 + 进程分组行 + 轨道行），算子绘制在轨道行。
  await page.mouse.click(box.x + 170 + (box.width - 183) * 0.5, box.y + 31 + 2 * 29 + 14, { button: 'right' })
  const menu = page.getByRole('menu', { name: 'operator.json 时间轴菜单' })
  await expect(menu).toBeVisible()
  await menu.getByRole('menuitem', { name: '以当前算子创建选区' }).click()
  await expect(menu).toHaveCount(0)
  expect((await project(page)).selection).toEqual({ start: '0', end: '30000000' })
})

test('timeline context menu copies the right-clicked operator name', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => { (window as unknown as { copiedText: string }).copiedText = text } },
    })
  })
  await page.goto('/')
  await page.getByTestId('trace-input').setInputFiles([trace('copy-op.json', 25000, 30000)])
  await expect(page.locator('.file-entry')).toHaveCount(1)
  await expect(page.locator('.import-progress')).toHaveCount(0)
  await expect(page.locator('.timeline-query-loading')).toHaveCount(0)
  const box = (await page.locator('.timeline-overlay').boundingBox())!
  await page.mouse.click(box.x + 170 + (box.width - 183) * 0.5, box.y + 31 + 2 * 29 + 14, { button: 'right' })
  const menu = page.getByRole('menu', { name: 'copy-op.json 时间轴菜单' })
  await expect(menu).toBeVisible()
  await menu.getByRole('menuitem', { name: '复制名称' }).click()
  await expect(menu).toHaveCount(0)
  await expect(page.locator('.toast')).toContainText('已复制名称：copy-op.json')
  expect(await page.evaluate(() => (window as unknown as { copiedText: string }).copiedText)).toBe('copy-op.json')
})
