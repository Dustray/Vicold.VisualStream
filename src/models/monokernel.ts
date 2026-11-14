import type { ComputeModelPlugin, CuResource, DeviceResource, EventQuery, GroupResource, NameExcludes, ParsedTraceSource, RawSpan, RawTrack, ReplayDataSource, ReplayEvent, TimeRange } from '../core/types'

/**
 * Monokernel 计算模式：面向单内核（monolithic kernel）推理记录的 CU 占用解释。
 *
 * 输入为 Perfetto JSON trace（如 inference.mono_only.cu_stages.json.gz），特征是：
 * - 每个数据 rank 有一个「device stages」进程（层级 stage 嵌套区间）；
 * - 每个 rank 另有一个「per-CU occupancy」进程，其下每个线程对应一个 CU
 *   （线程名形如 `SE0.SH0.CU3 (80 blocks)`），事件带 phase（compute / grid_wait）、
 *   kernel、layer、step 等参数。
 *
 * 资源树：Device（rank）→ CU（SE.SH.CU）→ Group（单一 occupancy 组，合并该 CU 的全部轨道）。
 * 分析功能与 Megakernel 相同：CU 矩阵、CU 利用率、分组统计均由现有视图驱动，
 * 本模式只负责把轨道映射为资源层级。
 */
export class MonokernelModel implements ComputeModelPlugin {
  readonly id = 'monokernel'

  async build(source: ParsedTraceSource): Promise<MonokernelDataSource> {
    const tracks = await source.tracks()
    const sourceId = source.metadata.id
    const devices: DeviceResource[] = []
    const trackMap = new Map<number, { cuId: string; groupId: string }>()
    const diagnostics: string[] = []

    // 线程轨道按 pid 分组；Monokernel 的 CU 线程名形如 SE0.SH0.CU3 (80 blocks)。
    const cuPattern = /^(SE\d+)\.(SH\d+)\.(CU\d+)/
    const processes = new Map<number, { name: string; lanes: Map<string, RawTrack[]> }>()
    // 收集所有线程轨道：TrackProcessor 会把线程名写入 track.name、pid 写入 subtitle 之外的字段。
    // 这里按 Perfetto 规范化后的层级处理：线程轨道的父链顶端是进程轨道。
    const byId = new Map(tracks.map(track => [track.id, track]))

    const ancestry = (track: RawTrack): RawTrack[] => {
      const result: RawTrack[] = []
      const visited = new Set<number>()
      let current: RawTrack | undefined = track
      while (current && !visited.has(current.id)) {
        visited.add(current.id)
        result.push(current)
        current = current.parentId === null ? undefined : byId.get(current.parentId)
      }
      return result
    }

    // 线程轨道父链顶端的虚拟进程轨道：id = -upid-1，subtitle = "PID {pid}"，name = 进程名。
    // Monokernel 的 CU 线程名形如 SE0.SH0.CU3 (80 blocks)，按所属进程（rank）分组。
    // Perfetto 会为同一 CU 线程产生多条轨道：thread_execution 主轨道（wait/compute 事件）+
    // thread_overlapping_slice 溢出轨道（JSON X 事件重叠时被移出的 gap 事件）。
    // 同一 CU 的全部轨道合并为一个资源：矩阵一个格子、时间轴一行。
    for (const track of tracks) {
      if (!cuPattern.test(track.name)) continue
      const process = ancestry(track).at(-1)
      if (!process || process.id >= 0) continue
      let entry = processes.get(process.id)
      if (!entry) { entry = { name: process.name, lanes: new Map() }; processes.set(process.id, entry) }
      entry.lanes.set(track.name, [...(entry.lanes.get(track.name) ?? []), track])
    }
    if (!processes.size) throw new Error('文件已解码，但未发现 SE{n}.SH{n}.CU{n} 线程层级，无法使用 Monokernel 计算模式解释。')

    let cuOrder = 0
    for (const [processId, process] of [...processes.entries()].sort((left, right) => {
      // 进程轨道 id = -upid-1；按 upid 升序展示，与 trace 中 rank 顺序一致。
      return right[0] - left[0]
    })) {
      const rankMatch = process.name.match(/rank (\d+)/i) ?? source.metadata.filename.match(/(?:^|_)rank(\d+)/i)
      const rank = rankMatch ? Number(rankMatch[1]) : null
      const device: DeviceResource = { id: `${sourceId}/device/${-processId - 1}`, label: `计算卡 ${rank ?? -processId - 1}`, rank, inferred: true, cus: [] }
      const lanes = [...process.lanes.entries()].sort((left, right) => {
        const l = left[0].match(cuPattern)!
        const r = right[0].match(cuPattern)!
        const se = Number(l[1]!.slice(2)) - Number(r[1]!.slice(2))
        if (se !== 0) return se
        const sh = Number(l[2]!.slice(2)) - Number(r[2]!.slice(2))
        if (sh !== 0) return sh
        return Number(l[3]!.slice(2)) - Number(r[3]!.slice(2))
      })
      // CU 编号在每张计算卡内独立从 0 开始；cuOrder 仅用于生成稳定的资源 id。
      for (const [index, [name, trackList]] of lanes.entries()) {
        const cu: CuResource = { id: `${device.id}/cu/${cuOrder}`, index, deviceId: device.id, groups: [] }
        cuOrder++
        const group: GroupResource = { id: `${cu.id}/group/0`, index: 0, cuId: cu.id, trackIds: trackList.map(track => track.id) }
        cu.groups.push(group)
        device.cus.push(cu)
        for (const track of trackList) trackMap.set(track.id, { cuId: cu.id, groupId: group.id })
      }
      if (!device.cus.length) continue
      devices.push(device)
    }
    if (!devices.length) throw new Error('文件已解码，但未能构建 Monokernel CU 资源层级。')

    if (!source.metadata.counterCount) diagnostics.push('此文件未采集硬件 counter；显示记录任务活动，不代表硬件利用率。')
    if (source.metadata.incompleteCount) diagnostics.push(`${source.metadata.incompleteCount} 个区间未闭合，显示至记录结束并标记不完整。`)
    diagnostics.push('Monokernel 按记录内的 rank 进程与 SE/SH/CU 线程名解释资源；多来源时钟默认按相对起点对齐，尚未验证。')

    return new MonokernelDataSource(source, devices, trackMap, diagnostics)
  }
}

class MonokernelDataSource implements ReplayDataSource {
  readonly modelId = 'monokernel'
  offset = 0n
  /** 兼容现有视图：device 字段返回第一个设备；多 rank 时其余设备参与统计与行生成。 */
  readonly devices: DeviceResource[]
  readonly trackMap: ReadonlyMap<number, { cuId: string; groupId: string }>
  readonly diagnostics: string[]
  private readonly deviceOfCu = new Map<string, string>()

  constructor(readonly source: ParsedTraceSource, devices: DeviceResource[], trackMap: ReadonlyMap<number, { cuId: string; groupId: string }>, diagnostics: string[]) {
    this.devices = devices
    this.trackMap = trackMap
    this.diagnostics = diagnostics
    for (const device of devices) for (const cu of device.cus) this.deviceOfCu.set(cu.id, device.id)
  }

  get device(): DeviceResource | null { return this.devices[0] ?? null }

  get range(): TimeRange { return { start: this.offset, end: this.source.metadata.end - this.source.metadata.start + this.offset } }
  private rawQuery(query: EventQuery, shift = this.source.metadata.start - this.offset): EventQuery { return { ...query, start: query.start + shift, end: query.end + shift } }
  private mapEvent(event: RawSpan, shift: bigint): ReplayEvent | null {
    const resource = this.trackMap.get(event.trackId)
    if (!resource) return null
    const device = this.deviceOfCu.get(resource.cuId)
    return { ...event, ...resource, sourceId: this.source.metadata.id, deviceId: device, start: event.start - shift, end: event.end - shift }
  }
  async events(query: EventQuery) {
    const shift = this.source.metadata.start - this.offset
    const page = await this.source.events(this.rawQuery(query, shift))
    return { events: page.events.map(event => this.mapEvent(event, shift)).filter((event): event is ReplayEvent => event !== null), truncated: page.truncated }
  }
  async density(query: EventQuery & { buckets: number }) {
    const shift = this.source.metadata.start - this.offset
    const bins = await this.source.density({ ...this.rawQuery(query, shift), buckets: query.buckets })
    return bins.flatMap(bin => {
      const resource = this.trackMap.get(bin.trackId)
      return resource ? [{ ...bin, ...resource, sourceId: this.source.metadata.id, start: bin.start - shift, end: bin.end - shift, ...(bin.event ? { event: { ...bin.event, start: bin.event.start - shift, end: bin.event.end - shift } } : {}) }] : []
    })
  }
  statistics(query: EventQuery) { return this.source.statistics(this.rawQuery(query)) }
  cuStatistics(range: TimeRange, excludes?: NameExcludes) { return this.source.groupedStatistics(this.rawQuery(range), this.devices.flatMap(device => device.cus.map(cu => ({ id: cu.id, trackIds: [...new Set(cu.groups.flatMap(group => group.trackIds))] }))), excludes) }
  async activity(range: TimeRange, buckets: number, excludes?: NameExcludes) {
    const shift = this.source.metadata.start - this.offset
    const bins = await this.source.activity({ start: range.start + shift, end: range.end + shift }, this.devices.flatMap(device => device.cus.map(cu => ({ id: cu.id, trackIds: [...new Set(cu.groups.flatMap(group => group.trackIds))] }))), buckets, excludes)
    return bins.map(bin => ({ ...bin, start: bin.start - shift, end: bin.end - shift }))
  }
  async search(text: string, limit = 100) {
    const shift = this.source.metadata.start - this.offset
    return (await this.source.search(text, limit)).map(event => this.mapEvent(event, shift)).filter((event): event is ReplayEvent => event !== null)
  }
  async boundary(time: bigint, direction: -1 | 1) {
    const shift = this.source.metadata.start - this.offset
    const value = await this.source.boundary(time + shift, direction)
    return value === null ? null : value - shift
  }
}
