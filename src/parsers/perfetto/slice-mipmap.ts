import type { DensityBin, DensityQuery, SourceMetadata, SqlRow } from '../../core/types'
import { nameExclusionSql } from './grouped-statistics'

const maxTracksPerQuery = 64

export class SliceMipmap {
  private readonly scopes = new Map<string, { id: number; tracks: Set<number> }>()

  constructor(
    private readonly engine: { query(sql: string): Promise<SqlRow[]> },
    private readonly trace: Pick<SourceMetadata, 'start' | 'end' | 'incompleteCount'>,
  ) {}

  async query(query: DensityQuery): Promise<DensityBin[]> {
    const tracks = [...new Set(query.trackIds)].filter(id => Number.isSafeInteger(id) && id >= 0)
    if (!tracks.length || query.end <= query.start || !Number.isFinite(query.buckets) || query.buckets < 1) return []
    const start = query.start < this.trace.start ? this.trace.start : query.start
    const end = query.end > this.trace.end ? this.trace.end : query.end
    if (end <= start) return []
    const step = (query.end - query.start) / BigInt(Math.trunc(query.buckets)) || 1n
    const origin = this.trace.start
    const excludes = nameExclusionSql(query.excludes)
    let scope = this.scopes.get(excludes)
    if (!scope) {
      scope = { id: this.scopes.size, tracks: new Set() }
      this.scopes.set(excludes, scope)
    }
    const bins: DensityBin[] = []
    for (let index = 0; index < tracks.length; index += maxTracksPerQuery) {
      const batch = tracks.slice(index, index + maxTracksPerQuery)
      const tables = batch.map(trackId => ({ trackId, name: `visualstream_mipmap_${scope.id}_${trackId}` }))
      const create: string[] = []
      for (const table of tables) {
        if (scope.tracks.has(table.trackId)) continue
        create.push(`CREATE VIRTUAL TABLE IF NOT EXISTS ${table.name} USING __intrinsic_slice_mipmap((
          SELECT id, ts - (${origin}) AS ts, dur, depth FROM slice
          WHERE track_id = ${table.trackId} AND dur > 0${excludes}
        ))`)
      }
      if (create.length) await this.engine.query(create.join(';\n'))
      for (const trackId of batch) scope.tracks.add(trackId)

      const samples = tables.map(table => `SELECT id, count FROM ${table.name}(${start - origin}, ${end - origin}, ${step})`).join(' UNION ALL ')
      const incomplete = this.trace.incompleteCount ? `UNION ALL SELECT id, track_id, name, ts, ${this.trace.end} AS end_ns, depth, 1 AS count
        FROM slice WHERE track_id IN (${batch.join(',')}) AND dur < 0 AND ts < ${end}${excludes}` : ''
      const rows = await this.engine.query(`WITH samples AS (${samples})
        SELECT s.id, s.track_id, s.name, s.ts, s.ts + s.dur AS end_ns, s.depth, m.count
        FROM samples m CROSS JOIN slice s USING (id) ${incomplete}`)
      for (const row of rows) {
        const event = { id: Number(row.id), start: BigInt(String(row.ts)), end: BigInt(String(row.end_ns)) }
        bins.push({ trackId: Number(row.track_id), name: String(row.name ?? ''), start: event.start, end: event.end,
          count: Number(row.count), event, depth: Number(row.depth), representativeDuration: event.end - event.start })
      }
    }
    return bins
  }
}
