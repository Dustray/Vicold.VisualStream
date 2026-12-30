import type { RawSpan, ReplayDataSource, ReplayEvent, TimeRange } from '../core/types'
import { analyze, type Input, type Report } from '../engine/analysis-report'
import type { Peak, Ranking } from '../engine/trace-analysis'
import type { ReplayStore } from '../stores/replay'
import { collectDecodes } from './decodes'

const decode = { type: 'integer', minimum: 1, description: '本轮单次 decode 编号' }
const source = { type: 'integer', minimum: 1, description: '当前 decode 内的来源编号' }
const device = { type: 'integer', minimum: 1, description: '来源内的计算卡编号，省略则统计全部可见卡' }
const startNs = { type: 'string', description: '重放时间轴起点，十进制纳秒字符串' }
const endNs = { type: 'string', description: '重放时间轴终点，十进制纳秒字符串' }
const limit = { type: 'integer', minimum: 1, maximum: 40, description: '返回条数，默认 12' }
const sort = { type: 'string', enum: ['total', 'count', 'p95', 'max'], description: '降序排列，默认 total' }
const gapSort = { type: 'string', enum: ['max', 'min', 'mean'], description: '默认按最长空泡降序；min 升序，mean 降序' }

function tool(name: string, description: string, properties: object, required = ['decode', 'source']) {
  return {
    type: 'function',
    function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
  }
}

export const traceTools = [
  tool('list_decodes', '按编号列出单次 decode 及其来源、卡和时间窗', { offset: { type: 'integer', minimum: 0 } }, []),
  tool('get_overview', '读取算子和空泡种类数、各卡负载及最忙和最闲的 CU', { decode, source, startNs, endNs }),
  tool('rank_operators', '按原始算子全名统计累计耗时、次数、P95 和最长区间', { decode, source, device, startNs, endNs, sort, limit }),
  tool('rank_gaps', '按单个 CU 和前后算子对统计最长、最短、平均单次空泡', {
    decode, source, device, startNs, endNs, sort: gapSort, limit,
  }),
  tool('profile_operator', '按完整算子名对比各卡的任务量、CU 覆盖率、并发峰值和快慢 CU', {
    name: { type: 'string', description: '从算子排行或事件中读取的完整名称' }, decode, source, startNs, endNs,
  }, ['decode', 'name']),
  tool('read_events', '读取指定轨道在时间窗内的原始事件，包括重叠事件', {
    decode, source, startNs, endNs, limit, trackId: { type: 'integer', description: '统计结果中的轨道编号' },
  }, ['decode', 'source', 'trackId', 'startNs', 'endNs']),
]

function interval(range: TimeRange, selection?: TimeRange) {
  return {
    startNs: String(selection && range.start < selection.start ? selection.start : range.start),
    endNs: String(selection && range.end > selection.end ? selection.end : range.end),
  }
}

function time(value: unknown, fallback: bigint) {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || !/^-?\d{1,20}$/.test(value)) throw new Error('时间须为十进制纳秒字符串')
  return BigInt(value)
}

function queryRange(bounds: TimeRange, args: Record<string, unknown>): TimeRange {
  const range = { start: time(args.startNs, bounds.start), end: time(args.endNs, bounds.end) }
  if (range.start < bounds.start || range.end > bounds.end || range.end <= range.start) {
    throw new Error('时间窗须在当前来源范围内，且起点早于终点')
  }
  return range
}

const length = (peak: Peak) => peak.end - peak.start

function rank(rows: Ranking[], order: unknown, count: number, formatPeak: (peak: Peak) => object) {
  const max = (row: Ranking) => length(row.peak)
  const metric = order === 'count' ? (row: Ranking) => BigInt(row.count)
    : order === 'p95' ? (row: Ranking) => row.p95 : order === 'max' ? max : null
  const sorted = metric ? rows.slice().sort((a, b) => Number(metric(b) - metric(a))) : rows
  return {
    totalRows: rows.length,
    rows: sorted.slice(0, count).map(row => ({
      name: row.name, count: row.count, totalNs: String(row.total), p95Ns: String(row.p95),
      maxNs: String(max(row)), peak: formatPeak(row.peak),
    })),
  }
}

function rankGaps(rows: Ranking[], order: unknown, count: number, formatPeak: (peak: Peak) => object) {
  const gaps = rows.flatMap(row => row.shortest ? [{
    row, shortest: row.shortest, max: length(row.peak), min: length(row.shortest), mean: row.total / BigInt(row.count),
  }] : [])
  gaps.sort((a, b) => Number(order === 'min' ? a.min - b.min : order === 'mean' ? b.mean - a.mean : b.max - a.max))
  return {
    totalRows: gaps.length,
    rows: gaps.slice(0, count).map(({ row, shortest, max, min, mean }) => ({
      name: row.name, count: row.count, maxNs: String(max), minNs: String(min), meanNs: String(mean),
      peak: formatPeak(row.peak), shortest: formatPeak(shortest),
    })),
  }
}

function profile(report: Report, reference: (event: RawSpan) => number, selection?: TimeRange) {
  return report.devices.map(({ device, rows }, i) => {
    const active = rows.flatMap((row, index) => {
      const stats = row.profile
      if (!stats) return []
      return [{
        cu: device.cus[index]!.index, count: stats.count, totalNs: String(stats.total),
        meanNs: String(stats.total / BigInt(stats.count)), minNs: String(stats.min), maxNs: String(stats.max),
        clipped: stats.clipped, incomplete: stats.incomplete, event: stats.peak,
      }]
    })
    active.sort((a, b) => Number(BigInt(a.meanNs) - BigInt(b.meanNs)))
    const sample = (item: typeof active[number] | undefined) => {
      if (!item) return undefined
      const { event, ...stats } = item
      return { ...stats, peak: event && { ...interval(event, selection), trackId: event.trackId }, ref: event && reference(event) }
    }
    return {
      device: i + 1, rank: device.rank, cuCount: rows.length, activeCuCount: active.length,
      peakConcurrentCu: report.peakConcurrency?.get(device.id),
      count: active.reduce((sum, item) => sum + item.count, 0),
      totalNs: String(active.reduce((sum, item) => sum + BigInt(item.totalNs), 0n)),
      clipped: active.reduce((sum, item) => sum + item.clipped, 0),
      incomplete: active.reduce((sum, item) => sum + item.incomplete, 0),
      fastest: sample(active[0]), slowest: sample(active.at(-1)),
    }
  })
}

export async function createTraceReader(store: ReplayStore, signal: AbortSignal, selection = store.selection) {
  const decodes = await collectDecodes(store, signal, selection)
  function list(offset: number) {
    return decodes.slice(offset, offset + 12).map(({ name, inputs }, index) => ({
      decode: offset + index + 1, name,
      sources: inputs.map(({ source, devices, range }, i) => ({
        source: i + 1, filename: source.source.metadata.filename, model: source.modelId,
        ...interval(range), devices: devices.map((item, j) => ({ device: j + 1, label: item.label, rank: item.rank, cuCount: item.cus.length })),
      })),
    }))
  }
  const context = { scope: selection ? 'selection' : 'full', totalDecodes: decodes.length, decodes: list(0) }
  let last: { key: string; report: Report } | undefined
  const events = new Map<number, ReplayEvent & { decode: number }>()
  function location(input: Input, trackId: number) {
    const resource = input.source.trackMap.get(trackId)
    if (!resource) return {}
    const device = input.devices.findIndex(item => item.cus.some(cu => cu.id === resource.cuId))
    const cu = input.devices[device]?.cus.find(cu => cu.id === resource.cuId)
    return { device: device + 1, cu: cu?.index }
  }
  function reference(decode: number, input: Input, event: RawSpan): number {
    const sourceId = input.source.source.metadata.id
    const resource = input.source.trackMap.get(event.trackId)
    const deviceId = resource ? input.devices.find(item => item.cus.some(cu => cu.id === resource.cuId))?.id : undefined
    const ref = events.size + 1
    events.set(ref, { ...event, ...resource, sourceId, deviceId, decode })
    return ref
  }

  async function read(name: string, args: Record<string, unknown>) {
    const schema = traceTools.find(item => item.function.name === name)?.function.parameters
    if (!schema || !args || Object.keys(args).some(key => !Object.hasOwn(schema.properties, key)) ||
        schema.required.some(key => !Object.hasOwn(args, key))) throw new Error('工具名或参数不正确')
    if (name === 'list_decodes') {
      const offset = args.offset ?? 0
      if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) throw new Error('offset 须为非负整数')
      return { totalDecodes: decodes.length, decodes: list(offset) }
    }
    const decode = args.decode
    if (typeof decode !== 'number' || !decodes[decode - 1]) throw new Error('请指定有效的单次 decode 编号')
    const { inputs } = decodes[decode - 1]!
    if (name === 'profile_operator') {
      if (typeof args.name !== 'string' || !args.name.trim()) throw new Error('请提供完整算子名')
      if (args.source !== undefined && (typeof args.source !== 'number' || !inputs[args.source - 1])) throw new Error('来源编号无效')
      const sources = []
      for (const [i, input] of inputs.entries()) {
        if (args.source !== undefined && args.source !== i + 1) continue
        if (!input.devices.length) throw new Error('默认模式没有 CU 统计')
        const range = queryRange(input.range, args)
        const report = await analyze({ ...input, range, operator: args.name })
        sources.push({ source: i + 1, ...interval(range), devices: profile(report, event => reference(decode, input, event), input.selection) })
      }
      return { decode, name: args.name, sources }
    }
    const input = typeof args.source === 'number' ? inputs[args.source - 1] : undefined
    if (!input) throw new Error('来源编号超出分析范围')
    const range = queryRange(input.range, args)
    const count = args.limit === undefined ? 12 : args.limit
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 40) throw new Error('limit 须为 1 至 40 的整数')
    const orders = name === 'rank_gaps' ? gapSort.enum : sort.enum
    if (args.sort !== undefined && (typeof args.sort !== 'string' || !orders.includes(args.sort))) throw new Error('排序字段无效')
    const { source, devices } = input
    const scope = { decode, source: args.source, ...interval(range) }
    if (name === 'read_events') {
      const trackId = args.trackId
      if (typeof trackId !== 'number' || !Number.isSafeInteger(trackId) || (source.modelId !== 'default' &&
          !devices.some(item => item.cus.some(cu => cu.groups.some(group => group.trackIds.includes(trackId))) ||
            item.stageTracks?.some(track => track.id === trackId)))) throw new Error('轨道不在分析范围内')
      const page = await source.events({ ...range, trackIds: [trackId], limit: count })
      const boundary = input.decode!
      const rows = page.events.filter(event => event.id !== boundary.id && event.start >= boundary.start && event.end <= boundary.end)
      return {
        ...scope, trackId, ...location(input, trackId), track: store.trackLabel(source.source.metadata.id, trackId), truncated: page.truncated,
        events: rows.map(event => ({
          ref: reference(decode, input, event), name: event.name, ...interval(event, input.selection), depth: event.depth, incomplete: event.incomplete,
        })),
      }
    }
    if (source.modelId === 'default' && name === 'rank_gaps') throw new Error('默认模式没有 CU 空泡统计')
    const selected = typeof args.device === 'number' ? devices[args.device - 1] : undefined
    if (args.device !== undefined && !selected) throw new Error('计算卡编号无效')
    const key = [decode, args.source, args.device, range.start, range.end].join('/')
    if (last?.key !== key) {
      last = { key, report: await analyze({ ...input, range, devices: selected ? [selected] : devices }) }
    }
    const { report } = last
    if (name === 'get_overview') {
      return {
        ...scope, operatorKinds: report.operators.length, gapKinds: new Set(report.gaps.map(row => row.name)).size,
        devices: report.devices.map(({ device, capacity, busy, rows }, i) => {
          const sorted = rows.slice().sort((a, b) => Number(a.busy - b.busy))
          const cu = (row: typeof rows[number] | undefined) => row && ({
            index: device.cus[rows.indexOf(row)]!.index, busyNs: String(row.busy),
          })
          return { device: i + 1, capacityNs: String(capacity), busyNs: String(busy),
            leastBusy: cu(sorted[0]), mostBusy: cu(sorted.at(-1)) }
        }),
      }
    }
    const formatPeak = (peak: Peak) => ({
      ...interval(peak), trackId: peak.trackId, ...location(input, peak.trackId),
      refs: peak.events?.map(event => reference(decode, input, event)),
    })
    const ranking = name === 'rank_gaps'
      ? rankGaps(report.gaps, args.sort, count, formatPeak)
      : rank(report.operators, args.sort, count, formatPeak)
    return { ...scope, device: args.device, ...ranking }
  }
  return { context, read, events }
}
