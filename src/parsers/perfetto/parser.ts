import { TraceAnalysis, type AnalysisQuery } from '../../engine/trace-analysis'
import type { DensityBin, DensityQuery, EventQuery, ImportProgress, NameExcludes, ParsedTraceSource, RawSpan, SourceMetadata, SqlRow, TimeRange, TraceFileParser, TrackGroup } from '../../core/types'
import type { TraceFileParserOpenOptions } from '../../core/types'
import { queryDensity } from './density'
import { SliceMipmap } from './slice-mipmap'
import { PerfettoEngine } from './engine'
import { NativePerfettoEngine } from './native-engine'
import { queryGroupedStatistics } from './grouped-statistics'
import { queryActivity } from './activity'
import { traceFileLimit, traceFileLimitMessage } from '../../core/files'
import { probeTraceFile, streamTraceFile } from './trace-file'
import { buildTrackHierarchy } from './tracks'

const integer = (value: SqlRow[string]): bigint => typeof value === 'bigint' ? value : BigInt(String(value ?? 0))
const number = (value: SqlRow[string]): number => Number(value ?? 0)
const text = (value: SqlRow[string]): string => String(value ?? '')

export type PerfettoOpenOptions = TraceFileParserOpenOptions

export class PerfettoParser implements TraceFileParser {
  readonly id = 'perfetto'
  probe(file: File): Promise<boolean> { return probeTraceFile(file) }
  async open(file: File, progress: (value: ImportProgress) => void, options?: PerfettoOpenOptions): Promise<ParsedTraceSource> {
    if (file.size > traceFileLimit) throw new Error(traceFileLimitMessage)
    const native = options?.nativePort !== undefined ? new NativePerfettoEngine(options.nativePort) : null
    if (native) {
      progress({ stage: '连接原生 Trace Processor', fraction: 0.02 })
      try { await native.initialize() }
      catch (error) { native.close(); throw error }
    }
    else progress({ stage: '启动本地 Perfetto 引擎', fraction: 0.03 })
    const engine: PerfettoEngine | NativePerfettoEngine = native ?? new PerfettoEngine()
    try {
      await engine.initialize()
      const fingerprint = await streamTraceFile(file, async (bytes, loaded) => {
        await engine.append(bytes)
        progress({ stage: '解析轨道与事件', fraction: 0.1 + 0.7 * loaded / file.size })
      })
      progress({ stage: '整理事件与关联关系', fraction: 0.82 })
      await engine.finish()
      progress({ stage: '建立查询与时间索引', fraction: 0.88 })
      const summary = (await engine.query('SELECT MIN(ts) AS start, MAX(ts + MAX(dur, 0)) AS end, COUNT(*) AS count, SUM(CASE WHEN dur < 0 THEN 1 ELSE 0 END) AS incomplete FROM slice'))[0]!
      if (!number(summary.count) || summary.start === null) throw new Error('文件中没有可重放的区间事件。')
      const tracks = (await engine.query('SELECT COUNT(*) AS count FROM track'))[0]!
      const counters = (await engine.query('SELECT COUNT(*) AS count FROM counter'))[0]!
      const manifest = await fetch('/vendor/perfetto/manifest.json').then(response => response.json()) as { version: string }
      const metadata: SourceMetadata = { id: crypto.randomUUID(), filename: file.name, bytes: file.size, fingerprint, parserId: this.id, parserVersion: '1', start: integer(summary.start), end: integer(summary.end), eventCount: number(summary.count), incompleteCount: number(summary.incomplete), trackCount: number(tracks.count), counterCount: number(counters.count), engineVersion: native ? `${manifest.version} · 原生` : manifest.version }
      progress({ stage: '读取轨道元数据', fraction: 0.96 })
      return new PerfettoSource(engine, metadata)
    } catch (error) { engine.close(); throw error }
  }
}

class PerfettoSource implements ParsedTraceSource {
  private trackMetadata: Promise<ReturnType<typeof buildTrackHierarchy>> | null = null
  private readonly mipmap: SliceMipmap
  constructor(private readonly engine: PerfettoEngine | NativePerfettoEngine, readonly metadata: SourceMetadata) {
    this.mipmap = new SliceMipmap(engine, metadata)
  }
  tracks() { return this.trackMetadata ??= this.readTracks() }
  private async readTracks() {
    const rows = await this.engine.query(`SELECT track.id, track.name, track.type, track.parent_id,
      EXTRACT_ARG(track.source_arg_set_id, 'trace_id') AS uuid,
      EXTRACT_ARG(track.dimension_arg_set_id, 'parent_track_uuid') AS parent_uuid,
      thread.tid, thread.name AS thread_name, process.upid, process.pid, process.name AS process_name,
      COALESCE(depths.max_depth, 0) AS max_depth
      FROM track
      LEFT JOIN thread_track ON thread_track.id = track.id
      LEFT JOIN thread ON thread.utid = thread_track.utid
      LEFT JOIN process_track ON process_track.id = track.id
      LEFT JOIN process ON process.upid = COALESCE(thread.upid, process_track.upid)
      LEFT JOIN (SELECT track_id, MAX(depth) AS max_depth FROM slice GROUP BY track_id) depths ON depths.track_id = track.id
      ORDER BY track.id`)
    return buildTrackHierarchy(rows)
  }
  private endExpression(): string { return `(CASE WHEN dur < 0 THEN ${this.metadata.end} ELSE ts + dur END)` }
  private trackFilter(trackIds?: number[]): string {
    return trackIds ? ` AND track_id IN (${trackIds.length ? trackIds.map(value => Math.trunc(value)).join(',') : '-1'})` : ''
  }
  private where(query: EventQuery): string {
    const tracks = this.trackFilter(query.trackIds)
    return `ts < ${query.end} AND ${this.endExpression()} > ${query.start}${tracks}`
  }
  private span(row: SqlRow): RawSpan {
    const start = integer(row.ts)
    const length = integer(row.dur)
    return { id: number(row.id), trackId: number(row.track_id), name: text(row.name), depth: number(row.depth), argSetId: number(row.arg_set_id), start, end: length < 0n ? this.metadata.end : start + length, incomplete: length < 0n }
  }
  async analyze(query: AnalysisQuery) {
    const analysis = new TraceAnalysis(query)
    const tracks = query.groups?.flatMap(group => group.trackIds)
    const filter = this.trackFilter(tracks)
    const full = query.start <= this.metadata.start && query.end >= this.metadata.end
    const evidence = query.evidence ? ', id, depth, arg_set_id, dur' : ''
    const operator = query.operator === undefined ? '' : ` AND name = '${query.operator.replaceAll("'", "''")}'`
    const pieces = [`SELECT track_id, name, ts, ${this.endExpression()} AS stop${evidence} FROM slice
      WHERE dur != 0${filter}${operator}${full ? '' : ' AND ' + this.where(query)}`]
    // SQLite 的单个 MAX/MIN 聚合同时返回极值所在行的名称和另一端时间。
    // 排除旧版人工标注，避免它们遮住真正的相邻任务。
    if (tracks && !full && query.operator === undefined) {
      const tasks = `dur != 0${filter} AND NOT (name GLOB '[Ww][Aa][Ii][Tt][ :_]*' OR name GLOB '[Gg][Aa][Pp][ :_]*')`
      if (query.start > this.metadata.start) pieces.push(`SELECT track_id, name, ts, MAX(ts + dur) AS stop${evidence} FROM slice
        WHERE ts < ${query.start} AND dur > 0 AND ts + dur <= ${query.start} AND ${tasks} GROUP BY track_id`)
      if (query.end < this.metadata.end) pieces.push(`SELECT track_id, name, MIN(ts) AS ts, ${this.endExpression()} AS stop${evidence} FROM slice
        WHERE ts >= ${query.end} AND ${tasks} GROUP BY track_id`)
    }
    await this.engine.query(pieces.join(' UNION ALL ') + ' ORDER BY ts', cells => {
      const trackId = Number(cells[0])
      const name = String(cells[1] ?? '')
      const start = cells[2] as bigint
      const end = cells[3] as bigint
      const event = query.evidence ? {
        trackId, name, start, end, id: Number(cells[4]), depth: Number(cells[5]),
        argSetId: Number(cells[6]), incomplete: (cells[7] as bigint) < 0n,
      } : undefined
      analysis.add(trackId, name, start, end, event)
    })
    return analysis.finish()
  }
  async events(query: EventQuery) {
    const limit = Math.min(250000, Math.max(1, query.limit ?? 50000))
    const markers = query.decodeTracks ? ` AND dur > 0 AND (LOWER(name) LIKE 'decode%' OR (depth = 0${this.trackFilter(query.decodeTracks)}))` : ''
    const rows = await this.engine.query(`SELECT id, track_id, name, ts, dur, depth, arg_set_id FROM slice WHERE ${this.where(query)}${markers} ORDER BY ts, id LIMIT ${limit + 1}`)
    return { events: rows.slice(0, limit).map(row => this.span(row)), truncated: rows.length > limit }
  }
  async density(query: DensityQuery): Promise<DensityBin[]> {
    if (query.mipmap) return this.mipmap.query(query)
    return queryDensity(this.engine, query, this.metadata.end)
  }
  async statistics(query: EventQuery) {
    const rows = await this.engine.query(`WITH clipped AS (SELECT MAX(ts, ${query.start}) AS begin_ns, MIN(${this.endExpression()}, ${query.end}) AS end_ns FROM slice WHERE ${this.where(query)}), ordered AS (SELECT *, MAX(end_ns) OVER (ORDER BY begin_ns, end_ns ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS previous_end FROM clipped), grouped AS (SELECT *, SUM(CASE WHEN previous_end IS NULL OR begin_ns > previous_end THEN 1 ELSE 0 END) OVER (ORDER BY begin_ns, end_ns ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS group_id FROM ordered), merged AS (SELECT MIN(begin_ns) AS begin_ns, MAX(end_ns) AS end_ns FROM grouped GROUP BY group_id) SELECT (SELECT COUNT(*) FROM clipped) AS count, (SELECT COALESCE(SUM(end_ns - begin_ns), 0) FROM clipped) AS sum_duration, (SELECT COALESCE(SUM(end_ns - begin_ns), 0) FROM merged) AS union_duration`)
    const row = rows[0]!
    return { count: number(row.count), sumDuration: integer(row.sum_duration), unionDuration: integer(row.union_duration) }
  }
  groupedStatistics(range: TimeRange, groups: TrackGroup[], excludes?: NameExcludes) { return queryGroupedStatistics(this.engine, range, groups, this.metadata.end, excludes) }
  activity(range: TimeRange, groups: TrackGroup[], buckets: number, excludes?: NameExcludes) { return queryActivity(this.engine, range, groups, buckets, this.metadata.end, excludes) }
  async search(value: string, limit = 100, trackIds?: number[]) {
    const literal = value.replaceAll("'", "''")
    return (await this.engine.query(`SELECT id, track_id, name, ts, dur, depth, arg_set_id FROM slice WHERE INSTR(LOWER(name), LOWER('${literal}')) > 0 ${this.trackFilter(trackIds)} ORDER BY ts, id LIMIT ${Math.min(200, Math.max(1, Math.trunc(limit)))}`)).map(row => this.span(row))
  }
  async args(argSetId: number) {
    const rows = await this.engine.query(`SELECT key, display_value FROM args WHERE arg_set_id = ${Math.trunc(argSetId)}`)
    return Object.fromEntries(rows.map(row => [text(row.key), text(row.display_value)]))
  }
  async boundary(time: bigint, direction: -1 | 1, trackIds?: number[]) {
    const aggregate = direction > 0 ? 'MIN' : 'MAX'
    const comparison = direction > 0 ? '>' : '<'
    const tracks = this.trackFilter(trackIds)
    const row = (await this.engine.query(`SELECT ${aggregate}(value) AS value FROM (
      SELECT ${aggregate}(ts) AS value FROM slice WHERE ts ${comparison} ${time}${tracks}
      UNION ALL SELECT ${aggregate}(${this.endExpression()}) AS value FROM slice WHERE ${this.endExpression()} ${comparison} ${time}${tracks})`))[0]!
    return row.value === null ? null : integer(row.value)
  }
  close(): void { this.engine.close() }
}
