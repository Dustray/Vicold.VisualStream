export type NavigationKey = 'w' | 'a' | 's' | 'd'

const zoomDelay = 50
const isZoomKey = (key: NavigationKey) => key === 'w' || key === 's'

interface FrameScheduler {
  now(): number
  request(callback: (time: number) => void): number
  cancel(frame: number): void
}

export class KeyboardNavigation {
  private readonly held = new Set<NavigationKey>()
  private current: NavigationKey | null = null
  private continuousStart = 0
  private lastWall = 0
  private frame: number | null = null

  constructor(
    private readonly step: (key: NavigationKey, elapsed: number | null, speed: number) => void,
    private readonly scheduler: FrameScheduler = { now: () => performance.now(), request: callback => requestAnimationFrame(callback), cancel: frame => cancelAnimationFrame(frame) },
  ) {}

  get active(): boolean { return this.current !== null }

  press(key: NavigationKey, repeat = false): void {
    if (repeat || this.held.has(key)) return
    this.held.add(key)
    this.current = key
    this.lastWall = this.scheduler.now()
    this.continuousStart = this.lastWall + (isZoomKey(key) ? zoomDelay : 80)
    this.step(key, null, 1)
    this.schedule()
  }

  release(key: NavigationKey): void {
    this.held.delete(key)
    if (this.current !== key) return
    const previous = [...this.held].at(-1)
    if (!previous) { this.cancel(); return }
    this.current = previous
    this.continuousStart = this.lastWall = this.scheduler.now()
  }

  cancel(): void {
    if (this.frame !== null) this.scheduler.cancel(this.frame)
    this.frame = null
    this.current = null
    this.held.clear()
  }

  private schedule(): void {
    if (this.current !== null && this.frame === null) this.frame = this.scheduler.request(wall => this.advance(wall))
  }

  private advance(wall: number): void {
    this.frame = null
    if (this.current === null) return
    const elapsed = Math.min(50, Math.max(0, wall - Math.max(this.lastWall, this.continuousStart)))
    this.lastWall = wall
    if (elapsed > 0) {
      const held = wall - this.continuousStart
      const zoom = isZoomKey(this.current)
      const initial = zoom ? 1.2 : 1
      const maximum = zoom ? 7 : 3
      const rampDuration = zoom ? 1000 - zoomDelay : 1200
      // 按帧间隔积分，缩放从按下起一秒达到满速，平移保留原起步曲线。
      const integral = (time: number): number => {
        const progress = Math.max(0, Math.min(1, time / rampDuration))
        const ramp = rampDuration * (progress ** 3 - progress ** 4 / 2)
        return (zoom ? ramp : ramp / 2) + Math.max(0, time - rampDuration)
      }
      const speed = initial + (maximum - initial) * (integral(held) - integral(held - elapsed)) / elapsed
      this.step(this.current, elapsed, Math.max(initial, Math.min(maximum, speed)))
    }
    this.schedule()
  }
}
