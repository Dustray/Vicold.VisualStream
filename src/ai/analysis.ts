import type { TimeRange } from '../core/types'
import type { AiConnection } from '../stores/ai'
import type { ReplayStore } from '../stores/replay'
import { workspaceHost } from '../host'
import { createTraceReader, traceTools } from './trace-tools'
import { normalizeReport, submitReport } from './optimization-report'
import skill from './trace-optimization/SKILL.md?raw'

const tools = [...traceTools, submitReport]

interface ToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

interface Completion {
  choices?: { message?: { content?: string | null; tool_calls?: ToolCall[] }; finish_reason?: string }[]
}

async function complete(connection: AiConnection, body: object, signal: AbortSignal, round: number): Promise<Completion> {
  const url = new URL(connection.endpoint)
  url.pathname = url.pathname.replace(/\/+$/, '') + '/chat/completions'
  const endpoint = url.href
  const key = connection.apiKey
  const { timeoutSeconds } = connection
  if (workspaceHost().kind === 'desktop') {
    const { invoke } = await import('@tauri-apps/api/core')
    signal.throwIfAborted()
    const id = crypto.randomUUID()
    const cancel = () => { void invoke('cancel_ai_completion', { id }).catch(error => console.error('取消 AI 请求失败', error)) }
    signal.addEventListener('abort', cancel)
    try {
      return await invoke<Completion>('ai_completion', { id, endpoint, key, body, timeoutSeconds, round })
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (key) headers.Authorization = 'Bearer ' + key
  const timeout = AbortSignal.timeout(timeoutSeconds * 1000)
  let stage = '等待响应'
  try {
    const response = await fetch(endpoint, {
      method: 'POST', headers, body: JSON.stringify(body), redirect: 'error',
      signal: AbortSignal.any([signal, timeout]),
    })
    if (!response.ok) throw new Error('AI 接口返回 HTTP ' + response.status)
    stage = '读取响应'
    return await response.json()
  } catch (error) {
    if (timeout.aborted) throw new Error(`AI 第 ${round} 轮${stage}超时（${timeoutSeconds} 秒）`)
    if (error instanceof TypeError) throw new Error('无法连接 AI 接口，请检查地址和跨域访问设置')
    throw error
  }
}

export async function analyzeTrace(store: ReplayStore, connection: AiConnection, signal: AbortSignal, progress: (name: string) => void, selection: TimeRange | null) {
  progress('正在识别各次 decode 的边界')
  const reader = await createTraceReader(store, signal, selection)
  const messages: object[] = [
    { role: 'system', content: skill },
    { role: 'user', content: '请逐次分析 decode 内部的优化机会。分析范围：' + JSON.stringify(reader.context) },
  ]
  const reads = new Map<string, string>()
  let previousBatch = ''
  let submitOnly = false
  for (let round = 1; ; round++) {
    signal.throwIfAborted()
    progress(`正在等待 AI 第 ${round} 轮响应`)
    const response = await complete(connection, {
      model: connection.model, messages, tools: submitOnly ? [submitReport] : tools, stream: false,
    }, signal, round)
    signal.throwIfAborted()
    const choice = response.choices?.[0]
    const message = choice?.message
    if (!message || choice?.finish_reason === 'length') throw new Error('AI 未返回完整的分析结果')
    if (message.tool_calls != null && !Array.isArray(message.tool_calls)) throw new Error('AI 工具调用格式错误')
    if (!message.tool_calls?.length) {
      if (!reads.size) throw new Error('AI 未读取记录，请使用支持工具调用的模型')
      throw new Error('AI 未调用 submit_optimizations 提交结构化报告')
    }
    messages.push({ role: 'assistant', content: message.content ?? null, tool_calls: message.tool_calls })
    const batch: string[] = []
    for (const call of message.tool_calls) {
      signal.throwIfAborted()
      if (call?.type !== 'function' || typeof call.id !== 'string' || !call.id ||
          typeof call.function?.name !== 'string' || typeof call.function.arguments !== 'string') throw new Error('AI 工具调用格式错误')
      if (submitOnly && call.function.name !== submitReport.function.name) throw new Error('AI 重复读取相同数据，未提交分析报告')
      const tool = tools.find(item => item.function.name === call.function.name)
      progress(tool?.function.description ?? '检查工具调用')
      let content: string
      let key = JSON.stringify([call.function.name, call.function.arguments])
      try {
        const args = JSON.parse(call.function.arguments)
        key = JSON.stringify([call.function.name, Object.entries(args).sort()])
        if (call.function.name === submitReport.function.name) {
          if (!reads.size || message.tool_calls.length !== 1) throw new Error('先读取数据，再单独调用 submit_optimizations')
          return normalizeReport(args, reader.events)
        }
        const cached = reads.get(key)
        if (cached !== undefined) content = cached
        else {
          content = JSON.stringify(await reader.read(call.function.name, args))
          reads.set(key, content)
        }
      } catch (error) {
        content = JSON.stringify({ error: String(error) })
      }
      batch.push(key)
      messages.push({ role: 'tool', tool_call_id: call.id, content })
    }
    const signature = JSON.stringify(batch.sort())
    if (signature === previousBatch) {
      if (!reads.size || submitOnly || batch.some(key => !reads.has(key))) {
        throw new Error('AI 重复提交相同的无效工具参数，请检查模型的工具调用支持')
      }
      submitOnly = true
      messages.push({ role: 'user', content: '本轮数据已读取，请使用已有证据调用 submit_optimizations 提交报告。' })
    }
    previousBatch = signature
  }
}
