import type { Analysis, Lane, Ranking } from './trace-analysis'
import type { DeviceResource, ReplayDataSource, TimeRange } from '../core/types'

export interface Input {
  source: ReplayDataSource
  devices: DeviceResource[]
  range: TimeRange
  mergeNumbers: boolean
}

export async function analyze({ source, devices, range, mergeNumbers }: Input) {
  const { metadata } = source.source
  const shift = metadata.start - source.offset
  const groups = source.modelId === 'default' ? null : devices.flatMap(device => device.cus.map(cu => ({
    id: cu.id, trackIds: cu.groups.flatMap(group => group.trackIds),
  })))
  if (!source.source.analyze) throw new Error('当前解析器不支持性能分析')
  const data = await source.source.analyze({ start: range.start + shift, end: range.end + shift, groups, mergeNumbers })
  for (const rows of [data.operators, data.gaps]) for (const row of rows) {
    row.peak.start -= shift
    row.peak.end -= shift
  }
  return { ...data, source, range, devices: deviceLoads(devices, data, range) }
}

export type Report = Awaited<ReturnType<typeof analyze>>

export function deviceLoads(devices: DeviceResource[], data: Analysis, range: TimeRange) {
  const lanes = new Map(data.lanes.map(lane => [lane.id, lane]))
  return devices.map(device => {
    const rows: Lane[] = device.cus.map(cu => lanes.get(cu.id)!)
    const capacity = (range.end - range.start) * BigInt(rows.length)
    const busy = rows.reduce((sum, row) => sum + row.busy, 0n)
    const gap = rows.reduce((sum, row) => sum + row.gap, 0n)
    return { device, rows, busy, gap, capacity, ratio: capacity ? Number(busy) / Number(capacity) : 0 }
  })
}

export function compare(a: Ranking[], b: Ranking[]) {
  const left = new Map(a.map(row => [row.name, row]))
  const right = new Map(b.map(row => [row.name, row]))
  return [...new Set([...left.keys(), ...right.keys()])].map(name => {
    const first = left.get(name)
    const second = right.get(name)
    return { name, first, second, delta: (second?.total ?? 0n) - (first?.total ?? 0n) }
  }).sort((x, y) => Math.abs(Number(y.delta)) - Math.abs(Number(x.delta)))
}
