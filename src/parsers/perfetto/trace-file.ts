import { sha256 } from '@noble/hashes/sha2.js'
import { createTarDecoder } from 'modern-tar'
import { traceFileLimit, traceFileLimitMessage } from '../../core/files'

const archivePattern = /\.(?:pftrace|json)\.tar(?:\.gz)?$/i

async function* archiveTrace(file: File, stream: ReadableStream<Uint8Array<ArrayBuffer>>) {
  const compressed = file.name.toLowerCase().endsWith('.gz')
  const tar = compressed ? stream.pipeThrough(new DecompressionStream('gzip')) : stream
  const entries = tar.pipeThrough(createTarDecoder({ strict: true }))
  const pattern = /\.json\.tar(?:\.gz)?$/i.test(file.name) ? /\.json$/i : /\.(?:pftrace|perfetto-trace)$/i
  let found = false
  for await (const { header, body } of entries) {
    if (header.type !== 'file' || !pattern.test(header.name)) {
      await body.cancel()
      continue
    }
    if (found) throw new Error('归档包含多个推理记录，请分别导入。')
    if (header.size > traceFileLimit) throw new Error(traceFileLimitMessage)
    found = true
    for await (const bytes of body) yield bytes
  }
  if (!found) throw new Error('归档中没有匹配的推理记录。')
}

export async function probeTraceFile(file: File): Promise<boolean> {
  const prefix = new Uint8Array(await file.slice(0, 65536).arrayBuffer())
  const recognizable = (bytes: Uint8Array) => {
    if (bytes[0] === 10) return true
    const text = new TextDecoder().decode(bytes).trimStart()
    return text.startsWith('{') && /"traceEvents"\s*:\s*\[/.test(text) || text.startsWith('[') && /"ph"\s*:/.test(text)
  }
  const archive = archivePattern.test(file.name)
  if (!archive && (prefix[0] !== 31 || prefix[1] !== 139)) return recognizable(prefix)
  const chunks = archive ? archiveTrace(file, file.stream()) : file.stream().pipeThrough(new DecompressionStream('gzip'))
  try {
    const bytes = new Uint8Array(65536)
    let length = 0
    for await (const chunk of chunks) {
      const part = chunk.subarray(0, bytes.length - length)
      bytes.set(part, length)
      length += part.length
      if (length === bytes.length) break
    }
    return recognizable(bytes.subarray(0, length))
  } catch { return false }
}

export async function streamTraceFile(file: File, append: (bytes: Uint8Array, loaded: number) => Promise<void>): Promise<string> {
  const hash = sha256.create()
  const chunkSize = 1024 * 1024
  try {
    if (archivePattern.test(file.name)) {
      let loaded = 0
      const stream = file.stream().pipeThrough(new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
        transform(bytes, controller) {
          hash.update(bytes)
          loaded += bytes.length
          controller.enqueue(bytes)
        },
      }))
      for await (const bytes of archiveTrace(file, stream)) await append(bytes, loaded)
      return [...hash.digest()].map(byte => byte.toString(16).padStart(2, '0')).join('')
    }
    for (let offset = 0; offset < file.size; offset += chunkSize) {
      const bytes = new Uint8Array(await file.slice(offset, offset + chunkSize).arrayBuffer())
      hash.update(bytes)
      await append(bytes, Math.min(file.size, offset + bytes.length))
    }
    return [...hash.digest()].map(byte => byte.toString(16).padStart(2, '0')).join('')
  } finally { hash.destroy() }
}
