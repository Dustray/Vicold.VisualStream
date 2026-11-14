import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'

const workspaceDirectory = resolve('.')
const legacySamples = resolve('public/samples')
const retiredSamples = resolve('.local', `retired-samples-${Date.now()}`)
if (!legacySamples.startsWith(workspaceDirectory + sep) || !retiredSamples.startsWith(workspaceDirectory + sep)) throw new Error('Sample asset paths must stay inside the workspace')
try {
  await stat(legacySamples)
  await mkdir(resolve('.local'), { recursive: true })
  await rename(legacySamples, retiredSamples)
  console.log('Retired legacy sample assets.')
} catch (error) { if (error.code !== 'ENOENT') throw error }

const directory = resolve('public/vendor/perfetto')
await mkdir(directory, { recursive: true })
const manifestPath = resolve(directory, 'manifest.json')
let manifest
try { manifest = JSON.parse(await readFile(manifestPath, 'utf8')) } catch {}
if (!manifest || process.argv.includes('--refresh')) {
  let version = 'v59.1-79997ada9'
  if (process.argv.includes('--refresh')) {
  const response = await fetch('https://ui.perfetto.dev/', { signal: AbortSignal.timeout(30000) })
  if (!response.ok) throw new Error(`Perfetto index: HTTP ${response.status}`)
  const html = await response.text()
  const channels = html.match(/data-perfetto_version='([^']+)'/)?.[1]
  version = channels ? JSON.parse(channels).stable : html.match(/(v\d+(?:\.\d+){1,2}-[a-f0-9]{7,})/g)?.[0]
  if (!version) {
    await writeFile(resolve(directory, 'index-debug.html'), html)
    const references = [...html.matchAll(/(?:src|href)=["']([^"']+)/g)].map(match => match[1])
    throw new Error(`Unable to identify the official Perfetto release directory. Assets: ${references.join(', ')}`)
  }
  }
  const base = `https://ui.perfetto.dev/${version}`
  const files = {}
  for (const name of ['engine_bundle.js', 'trace_processor.wasm']) {
    console.log(`Downloading ${version}/${name}`)
    const asset = await fetch(`${base}/${name}`, { signal: AbortSignal.timeout(120000) })
    if (!asset.ok) throw new Error(`${name}: HTTP ${asset.status}`)
    const bytes = new Uint8Array(await asset.arrayBuffer())
    await writeFile(resolve(directory, name), bytes)
    files[name] = { bytes: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') }
  }
  const revision = version.split('-').at(-1)
  const license = await fetch(`https://raw.githubusercontent.com/google/perfetto/${revision}/LICENSE`)
  if (!license.ok) throw new Error(`Perfetto license: HTTP ${license.status}`)
  await writeFile(resolve(directory, 'LICENSE'), await license.text())
  manifest = { version, base, files, downloadedAt: new Date().toISOString() }
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2))
}
console.log(`Perfetto pinned: ${manifest.version}`)

for (const [name, expected] of Object.entries(manifest.files)) {
  if (name.startsWith('native/')) continue // 原生 sidecar 位于 src-tauri/binaries，由下方独立流程校验
  let valid = false
  try { valid = createHash('sha256').update(await readFile(resolve(directory, name))).digest('hex') === expected.sha256 } catch {}
  if (valid) continue
  console.log(`Restoring ${manifest.version}/${name}`)
  const response = await fetch(`${manifest.base}/${name}`, { signal: AbortSignal.timeout(120000) })
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (createHash('sha256').update(bytes).digest('hex') !== expected.sha256) throw new Error(`${name}: checksum mismatch`)
  await writeFile(resolve(directory, name), bytes)
}

if (!manifest.files['trace_processor_memory64.wasm']) {
  const name = 'trace_processor_memory64.wasm'
  console.log(`Downloading ${manifest.version}/${name}`)
  const response = await fetch(`${manifest.base}/${name}`, { signal: AbortSignal.timeout(120000) })
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  await writeFile(resolve(directory, name), bytes)
  manifest.files[name] = { bytes: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') }
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2))
}

// 原生 Trace Processor sidecar（桌面版可选的原生解析后端）。
// Tauri externalBin 约定：src-tauri/binaries/<name>-<target_triple>[-.exe]。
// 版本与 WASM 引擎同源锁定（v59.1-79997ada9），LUCI 产物带官方 sha256。
const nativeTargets = {
  'win32-x64': { triple: 'x86_64-pc-windows-msvc', arch: 'windows-amd64', name: 'trace_processor_shell.exe' },
  'linux-x64': { triple: 'x86_64-unknown-linux-gnu', arch: 'linux-amd64', name: 'trace_processor_shell' },
  'linux-arm64': { triple: 'aarch64-unknown-linux-gnu', arch: 'linux-arm64', name: 'trace_processor_shell' },
  'darwin-x64': { triple: 'x86_64-apple-darwin', arch: 'mac-amd64', name: 'trace_processor_shell' },
  'darwin-arm64': { triple: 'aarch64-apple-darwin', arch: 'mac-arm64', name: 'trace_processor_shell' },
}
const nativeKey = `native/${process.platform}-${process.arch}`
const target = nativeTargets[`${process.platform}-${process.arch}`]
const binariesDirectory = resolve('src-tauri', 'binaries')
if (!target) {
  console.log(`No native trace_processor sidecar for ${nativeKey}; desktop builds will fall back to WASM.`)
} else {
  await mkdir(binariesDirectory, { recursive: true })
  const sidecarName = `trace_processor_shell-${target.triple}${target.name.endsWith('.exe') ? '.exe' : ''}`
  const sidecarPath = resolve(binariesDirectory, sidecarName)
  // LUCI 产物目录使用短版本号（如 v59.1）；部分网络环境无法直连 commondatastorage.googleapis.com，
  // 追加等效的 storage.googleapis.com 桶域名作为镜像。
  const shortVersion = manifest.version.split('-')[0]
  const urls = [
    `https://commondatastorage.googleapis.com/perfetto-luci-artifacts/${shortVersion}/${target.arch}/${target.name}`,
    `https://storage.googleapis.com/perfetto-luci-artifacts/${shortVersion}/${target.arch}/${target.name}`,
  ]
  let entry = manifest.files[nativeKey]
  let valid = false
  if (entry) {
    try { valid = createHash('sha256').update(await readFile(sidecarPath)).digest('hex') === entry.sha256 } catch {}
  }
  if (!valid) {
    console.log(`Downloading native trace_processor ${manifest.version}/${target.arch}`)
    let bytes = null
    for (const url of urls) {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(300000) })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        bytes = new Uint8Array(await response.arrayBuffer())
        break
      } catch (error) { console.log(`Retry via mirror: ${error instanceof Error ? error.message : String(error)}`) }
    }
    if (!bytes) throw new Error(`${target.name}: download failed`)
    const checksum = createHash('sha256').update(bytes).digest('hex')
    await writeFile(sidecarPath, bytes)
    entry = { bytes: bytes.byteLength, sha256: checksum, url: urls[0], triple: target.triple }
    manifest.files[nativeKey] = entry
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2))
  }
  console.log(`Native trace_processor ready: src-tauri/binaries/${sidecarName}`)
}
