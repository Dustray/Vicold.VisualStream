import type { DeviceResource, RawSpan, ReplayDataSource, TimeRange } from '../core/types'
import type { Input } from '../engine/analysis-report'
import type { ReplayStore } from '../stores/replay'

export interface Decode {
  name: string
  inputs: Input[]
}

const decodeName = /^decode(?:[\s_:-]*step)?(?:[\s_:#=.-]*\d+|\[\d+\])?$/i
const stepName = /^step[\s_:#=.-]*\d+$/i

async function markers(source: ReplayDataSource, devices: DeviceResource[]) {
  const tracks = new Map<number, DeviceResource>()
  for (const device of devices) {
    for (const track of device.stageTracks ?? []) {
      if (/^decode(?:[ _-]+steps?)?$/i.test(track.name.trim())) tracks.set(track.id, device)
    }
  }
  const { start, end } = source.source.metadata
  const page = await source.source.events({ start, end, decodeTracks: [...tracks.keys()], limit: 250000 })
  if (page.truncated) throw new Error('decode 标记过多，无法完整识别分析范围')
  const shift = start - source.offset
  const result: { event: RawSpan; device?: DeviceResource }[] = []
  for (const event of page.events) {
    const device = tracks.get(event.trackId)
    const name = event.name.trim()
    if (event.incomplete || event.end <= event.start || source.trackMap.has(event.trackId)) continue
    if (!decodeName.test(name) && !(device && event.depth === 0 && stepName.test(name))) continue
    if (source.modelId === 'monokernel' && !device) continue
    result.push({ device, event: { ...event, start: event.start - shift, end: event.end - shift } })
  }
  return result
}

export async function collectDecodes(store: ReplayStore, signal: AbortSignal, selection: TimeRange | null): Promise<Decode[]> {
  const groups = new Map<string, Decode>()
  for (const source of store.displayedSources) {
    signal.throwIfAborted()
    const devices = (source.devices ?? (source.device ? [source.device] : []))
      .filter(device => !store.deviceFilterActive || store.selectedDeviceIds.has(device.id))
    const occurrences = new Map<string, number>()
    const previous = new Map<string, TimeRange>()
    for (const { event, device } of await markers(source, devices)) {
      const lane = device?.id ?? ''
      const last = previous.get(lane)
      if (last && event.start < last.end) {
        if (event.end <= last.end) continue
        throw new Error('decode 标记相互重叠，无法确定单次执行边界')
      }
      previous.set(lane, event)
      const label = event.name.trim().toLowerCase()
      const key = lane + '/' + label
      const index = (occurrences.get(key) ?? 0) + 1
      occurrences.set(key, index)
      const range = {
        start: selection && selection.start > event.start ? selection.start : event.start,
        end: selection && selection.end < event.end ? selection.end : event.end,
      }
      if (range.start >= range.end) continue
      const id = label + '/' + index
      const group = groups.get(id) ?? { name: event.name, inputs: [] }
      groups.set(id, group)
      const existing = group.inputs.find(item => item.source === source &&
        item.decode?.start === event.start && item.decode.end === event.end)
      if (existing && device) existing.devices.push(device)
      else group.inputs.push({
        source, devices: device ? [device] : devices, range, decode: event,
        selection: selection ? range : undefined, mergeNumbers: false, evidence: true,
      })
    }
  }
  signal.throwIfAborted()
  if (!groups.size) throw new Error('当前范围内没有可识别的完整 decode 区间')
  return [...groups.values()]
}
