import type { Analysis, AnalysisQuery } from '../engine/trace-analysis'
export type Nanoseconds = bigint
export type ComputeModelId = 'default' | 'megakernel' | 'monokernel'
export type SqlValue = bigint | number | string | Uint8Array | null
export type SqlRow = Record<string, SqlValue>

export interface TimeRange { start: Nanoseconds; end: Nanoseconds }
export interface RawTrack { id: number; parentId: number | null; name: string; threadId?: number; subtitle?: string; maxDepth?: number; virtual?: boolean }
export interface RawSpan extends TimeRange {
  id: number
  trackId: number
  name: string
  depth: number
  argSetId: number
  incomplete: boolean
}
export interface EventPage { events: RawSpan[]; truncated: boolean }
export interface DensityBin extends TimeRange { trackId: number; count: number; name?: string; representativeDuration?: bigint; representativeFullDuration?: bigint; depth?: number; event?: TimeRange & { id: number } }
export interface ActivityBin extends TimeRange { busyDuration: bigint }
export interface RangeStatistics { count: number; sumDuration: bigint; unionDuration: bigint }
export interface TrackGroup { id: string; trackIds: number[] }
/** 统计时排除的名称前缀（如 wait / gap 语义事件被隐藏时不纳入利用率与活动统计）。 */
export type NameExcludes = string[]
export interface GroupStatistics extends RangeStatistics { groupId: string }
export interface SourceMetadata extends TimeRange {
  id: string
  filename: string
  bytes: number
  fingerprint: string
  parserId: string
  parserVersion: string
  eventCount: number
  trackCount: number
  counterCount: number
  incompleteCount: number
  engineVersion: string
}
export interface EventQuery extends TimeRange { trackIds?: number[]; limit?: number; decodeTracks?: number[] }
export interface DensityQuery extends EventQuery { buckets: number; byDepth?: boolean; excludes?: NameExcludes; mipmap?: boolean }
export interface ParsedTraceSource {
  readonly metadata: SourceMetadata
  analyze?(query: AnalysisQuery): Promise<Analysis>
  tracks(): Promise<RawTrack[]>
  events(query: EventQuery): Promise<EventPage>
  density(query: DensityQuery): Promise<DensityBin[]>
  statistics(query: EventQuery): Promise<RangeStatistics>
  groupedStatistics(range: TimeRange, groups: TrackGroup[], excludes?: NameExcludes): Promise<GroupStatistics[]>
  activity(range: TimeRange, groups: TrackGroup[], buckets: number, excludes?: NameExcludes): Promise<ActivityBin[]>
  search(text: string, limit?: number, trackIds?: number[]): Promise<RawSpan[]>
  boundary(time: bigint, direction: -1 | 1, trackIds?: number[]): Promise<bigint | null>
  args(argSetId: number): Promise<Record<string, string>>
  close(): void
}
export interface ImportProgress { stage: string; fraction: number }
export interface TraceFileParserOpenOptions { nativePort?: number }
export interface TraceFileParser {
  readonly id: string
  probe(file: File): Promise<boolean>
  open(file: File, progress: (value: ImportProgress) => void, options?: TraceFileParserOpenOptions): Promise<ParsedTraceSource>
}
export interface GroupResource { id: string; index: number; cuId: string; trackIds: number[] }
export interface CuResource { id: string; index: number; deviceId: string; groups: GroupResource[] }
export interface DeviceStageTrack { id: number; name: string; maxDepth?: number }
export interface DeviceResource { id: string; label: string; rank: number | null; inferred: boolean; cus: CuResource[]; stageTracks?: DeviceStageTrack[] }
export interface ReplayEvent extends RawSpan { sourceId: string; cuId?: string; groupId?: string; deviceId?: string }
export interface ReplayDensity extends DensityBin { sourceId: string; cuId?: string; groupId?: string; deviceId?: string }
export interface TimelineRow {
  id: string
  kind: 'source' | 'device' | 'group' | 'track'
  label: string
  subtitle: string
  sourceId: string
  cuId?: string
  groupId?: string
  treeDepth?: number
  hasChildren?: boolean
  collapsed?: boolean
  eventDepth?: number
  trackIds: number[]
}
export interface ReplayDataSource {
  readonly modelId: ComputeModelId
  readonly source: ParsedTraceSource
  readonly device: DeviceResource | null
  /** 一个来源包含的全部设备；Megakernel 单设备（device），Monokernel 可能多 rank。 */
  readonly devices?: DeviceResource[]
  readonly diagnostics: string[]
  readonly trackMap: ReadonlyMap<number, { cuId: string; groupId: string }>
  offset: bigint
  readonly range: TimeRange
  events(query: EventQuery): Promise<{ events: ReplayEvent[]; truncated: boolean }>
  density(query: DensityQuery): Promise<ReplayDensity[]>
  statistics(query: EventQuery): Promise<RangeStatistics>
  cuStatistics(range: TimeRange, excludes?: NameExcludes): Promise<GroupStatistics[]>
  activity(range: TimeRange, buckets: number, excludes?: NameExcludes): Promise<ActivityBin[]>
  search(text: string, limit?: number, trackIds?: number[]): Promise<ReplayEvent[]>
  boundary(time: bigint, direction: -1 | 1, trackIds?: number[]): Promise<bigint | null>
}
export interface ComputeModelPlugin {
  readonly id: ComputeModelId
  build(source: ParsedTraceSource): Promise<ReplayDataSource>
}
export interface Bookmark { id: string; time: bigint; label: string; sourceId?: string; trackId?: number; eventDepth?: number }
export interface ProjectSnapshot {
  version: 1
  computeModel: { id: ComputeModelId; version: '1' }
  sources: { filename: string; fingerprint: string; parser: { id: 'perfetto'; version: '1' }; offset: string }[]
  visibleSources?: string[]
  time: string
  speed: number
  viewport: { start: string; end: string }
  selection: { start: string; end: string } | null
  loop: boolean
  bookmarks: { id: string; time: string; label: string; source?: { fingerprint: string; trackId?: number; eventDepth?: number } }[]
  anchor?: { fingerprint: string; time: string }
  anchorBlock?: { fingerprint: string; start: string; end: string }
}
