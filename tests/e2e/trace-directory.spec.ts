import { expect, test } from '@playwright/test'

type DirectoryWindow = typeof window & {
  updateFile(name: string, minutes: number): void
  isWatching(): boolean
}

test('monitors top-level traces, opens a file and catches up on focus', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-01-03T12:00:00Z'))
  await page.addInitScript(() => {
    const trace = JSON.stringify({ traceEvents: [{ ph: 'X', pid: 1, tid: 1, name: 'op', ts: 0, dur: 100 }] })
    const files = new Map<string, File>()
    const handle = (name: string) => ({ kind: 'file', name, getFile: async () => files.get(name)! })
    const directory = {
      kind: 'directory', name: 'Downloads',
      async *values() {
        yield { kind: 'directory', name: 'nested.pftrace' }
        for (const name of files.keys()) yield handle(name)
      },
      getFileHandle: async (name: string) => handle(name),
    }
    let notify: ((records: object[]) => void) | undefined
    function updateFile(name: string, minutes: number) {
      const type = files.has(name) ? 'modified' : 'appeared'
      files.set(name, new File([trace], name, { lastModified: Date.now() - minutes * 60_000 }))
      notify?.([{ type, root: directory, changedHandle: handle(name), relativePathComponents: [name] }])
    }
    updateFile('older.json.tar.gz', 125)
    updateFile('最新.pftrace', 15)
    updateFile('other.tar.gz', 1)
    updateFile('notes.json', 2)
    files.set('archive.pftrace.tar', new File(['x'], 'archive.pftrace.tar', { lastModified: new Date(2026, 0, 1, 15, 8).getTime() }))
    Object.assign(window, {
      showDirectoryPicker: async () => directory,
      FileSystemObserver: class {
        constructor(private callback: (records: object[]) => void) {}
        async observe(root: unknown, options: { recursive: boolean }) {
          if (root !== directory || options.recursive !== false) throw new Error('Expected a non-recursive directory watch')
          notify = this.callback
        }
        disconnect() { notify = undefined }
      },
      updateFile,
      isWatching: () => !!notify,
    })
  })
  await page.goto('/')
  const panel = page.getByRole('region', { name: '监控目录' })
  const names = panel.getByRole('button', { name: /^打开监控文件 / }).locator('strong')
  const file = (name: string) => panel.getByRole('button', { name: '打开监控文件 ' + name, exact: true })
  const watching = () => page.evaluate(() => (window as DirectoryWindow).isWatching())
  await panel.getByRole('button', { name: '选择目录' }).click()
  await expect(names).toHaveText(['最新.pftrace', 'older.json.tar.gz', 'archive.pftrace.tar'])
  await expect(file('最新.pftrace').locator('small')).toHaveText(/\d+ B.*15分钟前/)
  await expect(file('older.json.tar.gz').locator('small')).toContainText('2小时5分钟前')
  await expect(file('archive.pftrace.tar').locator('small')).toContainText('2026-01-01 15:08')
  await page.setViewportSize({ width: 1040, height: 640 })
  await page.getByRole('button', { name: '重放信息', exact: true }).click()
  await page.getByRole('button', { name: '书签', exact: true }).click()
  expect(await page.locator('.sidebar').evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1)
  for (const selector of ['#history-file-list', '#replay-information', '#time-bookmarks', '#monitored-files .sidebar-panel-body']) {
    expect(await page.locator(selector).evaluate(el => el.clientHeight)).toBeGreaterThan(20)
  }
  await page.getByRole('button', { name: '新建会话', exact: true }).click()
  await expect(names).toHaveCount(3)
  await expect.poll(watching).toBe(true)
  await page.evaluate(() => (window as DirectoryWindow).updateFile('new.json.tar', 5))
  await expect(names.first()).toHaveText('new.json.tar')
  await page.evaluate(() => (window as DirectoryWindow).updateFile('最新.pftrace', 1))
  await expect(names.first()).toHaveText('最新.pftrace')
  await expect(file('最新.pftrace').locator('small')).toContainText('1分钟前')
  await file('最新.pftrace').click()
  await expect(page.getByRole('region', { name: '当前会话' }).locator('.file-entry')).toContainText('最新.pftrace')

  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  await expect.poll(watching).toBe(false)
  await page.evaluate(() => (window as DirectoryWindow).updateFile('background.pftrace.tar.gz', 0))
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect.poll(watching).toBe(true)
  await expect(names.first()).toHaveText('background.pftrace.tar.gz')
  await panel.getByRole('button', { name: '停止监控' }).click()
  await expect.poll(watching).toBe(false)
  await expect(names).toHaveCount(0)
})
