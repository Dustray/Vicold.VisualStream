import type { ReplayEvent } from '../core/types'

const text = { type: 'string', minLength: 1 }
const fields = {
  refs: { type: 'array', items: { type: 'integer', minimum: 1 }, minItems: 1, uniqueItems: true,
    description: '涉及的事件引用，按执行顺序填写，空泡必须包含前后两个引用' },
  summary: { ...text, description: '一句话概括优化点' },
  prompt: { ...text, description: '可独立复制给算子优化 AI 的任务说明' },
  evidence: { ...text, description: '具体算子、来源、卡、CU、时间窗及测量值' },
  hypothesis: { ...text, description: '可能原因和需要核实的条件' },
  action: { ...text, description: '具体改动或对照实验' },
  verification: { ...text, description: '复测指标、基线和判定条件' },
}

export const submitReport = {
  type: 'function',
  function: {
    name: 'submit_optimizations',
    description: '提交最终报告并结束分析。仅使用本轮读取过的事件引用，按优先级排列优化点。',
    parameters: {
      type: 'object', required: ['items'], additionalProperties: false,
      properties: {
        items: { type: 'array', items: { type: 'object', properties: fields, required: Object.keys(fields), additionalProperties: false } },
        reason: { ...text, description: '仅当 items 为空时填写，说明证据不足的原因' },
        analysisSummary: { ...text, description: '供用户阅读的 Markdown 分析说明，列出检查过的范围、关键证据及结论依据' },
      },
    },
  },
}

function requiredText(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(field + ' 必须为非空文本')
  return value.trim()
}

export function normalizeReport(value: unknown, events: ReadonlyMap<number, ReplayEvent & { decode: number }>) {
  if (!value || typeof value !== 'object' || !('items' in value) || !Array.isArray(value.items) ||
      Object.keys(value).some(key => key !== 'items' && key !== 'reason' && key !== 'analysisSummary')) throw new Error('请提交 items 数组')
  const analysisSummary = 'analysisSummary' in value ? requiredText(value.analysisSummary, 'analysisSummary') : ''
  if (!value.items.length) {
    return { items: [], reason: requiredText('reason' in value ? value.reason : undefined, 'reason'), analysisSummary }
  }
  const items = value.items.map((item: Record<string, unknown>) => {
    if (!item || Object.keys(item).some(key => !Object.hasOwn(fields, key))) throw new Error('优化点包含无效字段')
    if (!Array.isArray(item.refs) || !item.refs.length) throw new Error('refs 至少包含一个事件引用')
    const operators = new Map<string, ReplayEvent>()
    let decode: number | undefined
    for (const ref of item.refs) {
      const event = events.get(ref)
      if (!event) throw new Error('未知事件引用，请使用读取工具返回的 ref')
      if (decode !== undefined && event.decode !== decode) throw new Error('每个优化点的引用必须来自同一次 decode')
      decode = event.decode
      operators.set(event.sourceId + '/' + event.id, event)
    }
    return {
      decode,
      operators: [...operators.values()],
      summary: requiredText(item.summary, 'summary'),
      prompt: requiredText(item.prompt, 'prompt'),
      evidence: requiredText(item.evidence, 'evidence'),
      hypothesis: requiredText(item.hypothesis, 'hypothesis'),
      action: requiredText(item.action, 'action'),
      verification: requiredText(item.verification, 'verification'),
    }
  })
  return { items, reason: '', analysisSummary }
}

export type OptimizationReport = ReturnType<typeof normalizeReport>
