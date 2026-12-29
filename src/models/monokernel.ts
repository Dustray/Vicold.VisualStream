import type { ComputeModelPlugin, CuResource, DensityQuery, DeviceResource, EventQuery, GroupResource, NameExcludes, ParsedTraceSource, RawSpan, RawTrack, ReplayDataSource, ReplayDensity, ReplayEvent, TimeRange } from '../core/types'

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
    // device stage 轨道 → 所属设备 id（事件映射 deviceId 用）。
    const stageTrackMap = new Map<number, string>()
    const diagnostics: string[] = []

    // 线程轨道按 pid 分组；Monokernel 的 CU 线程名形如 SE0.SH0.CU3 (80 blocks)。
    const cuPattern = /^(SE\d+)\.(SH\d+)\.(CU\d+)/
    // device stages 进程（进程名含 "(device stages)"）：线程为 rank 级阶段轨道（stage 嵌套 + grid_stage）。
    const stagePattern = /\(device stages\)|\/ operator stages$/i
    const processes = new Map<number, { name: string; lanes: Map<string, RawTrack[]> }>()
    // 收集所有线程轨道：TrackProcessor 会把线程名写入 track.name、pid 写入 subtitle 之外的字段。
    // 这里按 Perfetto 规范化后的层级处理：线程轨道的父链顶端是进程轨道。
    const byId = new Map(tracks.map(track => [track.id, track]))
    // device stages 进程 id → rank；用于把阶段轨道挂到同 rank 的 occupancy 设备。
    const stageProcessRank = new Map<number, number | null>()
    const stageTracksByProcess = new Map<number, RawTrack[]>()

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
      const process = ancestry(track).at(-1)
      if (!process || process.id >= 0) continue
      // rank 级阶段轨道（decode steps / grid）：按进程名识别，挂到同 rank 的设备。
      if (stagePattern.test(process.name)) {
        const rankMatch = process.name.match(/(?:rank |^TP)(\d+)/i)
        stageProcessRank.set(process.id, rankMatch ? Number(rankMatch[1]) : null)
        // 只收线程轨道（父链长于进程自身），排除进程占位轨道。
        if (track.name && !track.virtual && ancestry(track).length > 1) {
          const list = stageTracksByProcess.get(process.id) ?? []
          list.push(track)
          stageTracksByProcess.set(process.id, list)
        }
        continue
      }
      if (!cuPattern.test(track.name)) continue
      let entry = processes.get(process.id)
      if (!entry) { entry = { name: process.name, lanes: new Map() }; processes.set(process.id, entry) }
      entry.lanes.set(track.name, [...(entry.lanes.get(track.name) ?? []), track])
    }
    if (![...processes.values()].some(process => process.lanes.size)) throw new Error('文件已解码，但未发现 SE{n}.SH{n}.CU{n} 线程层级，无法使用 Monokernel 计算模式解释。')

    let cuOrder = 0
    for (const [processId, process] of [...processes.entries()].sort((left, right) => {
      // 按 upid 升序分配 CU 资源 ID。
      return right[0] - left[0]
    })) {
      const rankMatch = process.name.match(/rank (\d+)/i) ?? source.metadata.filename.match(/(?:^|_)rank(\d+)/i)
      const rank = rankMatch ? Number(rankMatch[1]) : null
      const device: DeviceResource = { id: `${sourceId}/device/${-processId - 1}`, label: `计算卡 ${rank ?? -processId - 1}`, rank, inferred: true, cus: [] }
      // 同 rank 的 device stages 进程轨道挂到该设备（decode steps 嵌套 stage + grid 全 CU 阶段）。
      // 每个进程内沿用源线程编号，同一线程的主轨道和溢出轨道再按轨道 ID 排序。
      const stageTracks = [...stageProcessRank.entries()]
        .filter(([_, stageRank]) => stageRank !== null && stageRank === rank)
        .flatMap(([pid]) => (stageTracksByProcess.get(pid) ?? []).sort((left, right) =>
          (left.threadId ?? Number.MAX_SAFE_INTEGER) - (right.threadId ?? Number.MAX_SAFE_INTEGER) || left.id - right.id))
      if (stageTracks.length) {
        device.stageTracks = stageTracks.map(({ id, name, maxDepth }) => ({ id, name, maxDepth }))
        for (const track of stageTracks) stageTrackMap.set(track.id, device.id)
      }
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
    devices.sort((left, right) => (left.rank ?? Number.MAX_SAFE_INTEGER) - (right.rank ?? Number.MAX_SAFE_INTEGER))

    if (!source.metadata.counterCount) diagnostics.push('此文件未采集硬件 counter；显示记录任务活动，不代表硬件利用率。')
    if (source.metadata.incompleteCount) diagnostics.push(`${source.metadata.incompleteCount} 个区间未闭合，显示至记录结束并标记不完整。`)
    diagnostics.push('Monokernel 按记录内的 rank 进程与 SE/SH/CU 线程名解释资源；多来源时钟默认按相对起点对齐，尚未验证。')

    return new MonokernelDataSource(source, devices, trackMap, stageTrackMap, diagnostics)
  }
}

class MonokernelDataSource implements ReplayDataSource {
  readonly modelId = 'monokernel'
  offset = 0n
  /** 兼容现有视图：device 字段返回第一个设备；多 rank 时其余设备参与统计与行生成。 */
  readonly devices: DeviceResource[]
  readonly trackMap: ReadonlyMap<number, { cuId: string; groupId: string }>
  readonly stageTrackMap: ReadonlyMap<number, string>
  readonly diagnostics: string[]
  private readonly deviceOfCu = new Map<string, string>()

  constructor(readonly source: ParsedTraceSource, devices: DeviceResource[], trackMap: ReadonlyMap<number, { cuId: string; groupId: string }>, stageTrackMap: ReadonlyMap<number, string>, diagnostics: string[]) {
    this.devices = devices
    this.trackMap = trackMap
    this.stageTrackMap = stageTrackMap
    this.diagnostics = diagnostics
    for (const device of devices) for (const cu of device.cus) this.deviceOfCu.set(cu.id, device.id)
  }

  get device(): DeviceResource | null { return this.devices[0] ?? null }

  get range(): TimeRange { return { start: this.offset, end: this.source.metadata.end - this.source.metadata.start + this.offset } }
  private rawQuery(query: EventQuery, shift = this.source.metadata.start - this.offset): EventQuery { return { ...query, start: query.start + shift, end: query.end + shift } }
  private mapEvent(event: RawSpan, shift: bigint): ReplayEvent | null {
    const resource = this.trackMap.get(event.trackId)
    if (resource) {
      const device = this.deviceOfCu.get(resource.cuId)
      return { ...event, ...resource, sourceId: this.source.metadata.id, deviceId: device, start: event.start - shift, end: event.end - shift }
    }
    // device stage 轨道（decode steps / grid）：无 CU 归属，仅标记设备便于过滤与联动。
    const stageDevice = this.stageTrackMap.get(event.trackId)
    return stageDevice ? { ...event, sourceId: this.source.metadata.id, deviceId: stageDevice, start: event.start - shift, end: event.end - shift } : null
  }
  async events(query: EventQuery) {
    const shift = this.source.metadata.start - this.offset
    const page = await this.source.events(this.rawQuery(query, shift))
    return { events: page.events.map(event => this.mapEvent(event, shift)).filter((event): event is ReplayEvent => event !== null), truncated: page.truncated }
  }
  async density(query: DensityQuery): Promise<ReplayDensity[]> {
    const shift = this.source.metadata.start - this.offset
    // byDepth：stage 轨道深度分明的长区间（depth 0/2/3 嵌套）在缩-out 密度视图按深度分桶，
    // 避免跨桶长区间被浅层小事件稀释成碎段、且深度行过滤失效。
    const bins = await this.source.density({ ...this.rawQuery(query, shift), buckets: query.buckets, byDepth: true })
    const result: ReplayDensity[] = []
    for (const bin of bins) {
      const resource = this.trackMap.get(bin.trackId)
      const stageDevice = this.stageTrackMap.get(bin.trackId)
      if (!resource && !stageDevice) continue
      const mapped: ReplayDensity = {
        ...bin,
        ...(resource ?? {}),
        sourceId: this.source.metadata.id,
        ...(stageDevice ? { deviceId: stageDevice } : {}),
        start: bin.start - shift,
        end: bin.end - shift,
        ...(bin.event ? { event: { ...bin.event, start: bin.event.start - shift, end: bin.event.end - shift } } : {}),
      }
      result.push(mapped)
    }
    return result
  }
  statistics(query: EventQuery) { return this.source.statistics(this.rawQuery(query)) }
  cuStatistics(range: TimeRange, excludes?: NameExcludes) { return this.source.groupedStatistics(this.rawQuery(range), this.devices.flatMap(device => device.cus.map(cu => ({ id: cu.id, trackIds: [...new Set(cu.groups.flatMap(group => group.trackIds))] }))), excludes) }
  async activity(range: TimeRange, buckets: number, excludes?: NameExcludes) {
    const shift = this.source.metadata.start - this.offset
    const bins = await this.source.activity({ start: range.start + shift, end: range.end + shift }, this.devices.flatMap(device => device.cus.map(cu => ({ id: cu.id, trackIds: [...new Set(cu.groups.flatMap(group => group.trackIds))] }))), buckets, excludes)
    return bins.map(bin => ({ ...bin, start: bin.start - shift, end: bin.end - shift }))
  }
  async search(text: string, limit = 100, trackIds?: number[]) {
    const shift = this.source.metadata.start - this.offset
    return (await this.source.search(text, limit, trackIds)).map(event => this.mapEvent(event, shift)).filter((event): event is ReplayEvent => event !== null)
  }
  async boundary(time: bigint, direction: -1 | 1, trackIds?: number[]) {
    const shift = this.source.metadata.start - this.offset
    const value = await this.source.boundary(time + shift, direction, trackIds)
    return value === null ? null : value - shift
  }
}
