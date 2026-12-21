import { expect, test } from '@playwright/test'

test('bookmarks panel removes all bookmarks and hides the action when empty', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('trace-input').setInputFiles({
    name: 'bookmarks.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ traceEvents: [{ name: 'op', ph: 'X', pid: 1, tid: 1, ts: 0, dur: 1000 }] })),
  })
  await expect(page.locator('.file-entry')).toHaveCount(1)
  await expect(page.locator('.import-progress')).toHaveCount(0)
  const clear = page.getByRole('region', { name: '书签', exact: true }).getByRole('button', { name: '移除全部', exact: true })
  const count = page.locator('.bookmark-heading .count-badge')
  await expect(clear).toHaveCount(0)
  await expect(count).toHaveText('0')
  await page.getByRole('button', { name: '添加时间书签', exact: true }).click()
  await page.getByRole('button', { name: '添加时间书签', exact: true }).click()
  await expect(clear).toBeVisible()
  await expect(count).toHaveText('2')
  await page.getByRole('button', { name: '书签', exact: true }).click()
  await expect(page.locator('.bookmark-list')).toContainText('标记 2')
  await clear.click()
  await expect(page.locator('.bookmark-list > div')).toHaveCount(0)
  await expect(page.locator('.bookmark-list')).toContainText('快捷键')
  await expect(count).toHaveText('0')
  await expect(clear).toHaveCount(0)
})
