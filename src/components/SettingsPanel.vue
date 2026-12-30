<script setup lang="ts">
import { computed, ref } from 'vue'
import { Cpu, ExternalLink, Info, Keyboard, Palette, Settings2, ShieldCheck, Workflow } from 'lucide-vue-next'
import { TabsContent, TabsList, TabsRoot, TabsTrigger } from 'reka-ui'
import packageInfo from '../../package.json'
import Button from './ui/Button.vue'
import ThemeSelect from './ThemeSelect.vue'
import { parseMilliseconds } from '../core/time'
import { enginePreference, isDesktopHost, setEnginePreference } from '../core/engine-preference'
import { workspaceHost } from '../host'
import { useReplayStore } from '../stores/replay'

defineEmits<{ configureAi: [] }>()
const host = workspaceHost()
const projectUrl = packageInfo.repository.url.replace(/\.git$/, '')
const licenseName = 'MIT + NO CLAUDE License (MITNC-1.0)'
const licenseUrl = 'https://github.com/the-shop/mitnc'
function openLink(url: string): void { void host.openExternal(url) }
withDefaults(defineProps<{ initialTab?: 'appearance' | 'session' | 'shortcuts' | 'about' }>(), { initialTab: 'appearance' })
const store = useReplayStore()
const timeInput = ref('')
const customSpeed = ref('')
const desktop = ref<boolean | null>(null)
isDesktopHost().then(value => { desktop.value = value })
// 探测完成（true）才显示引擎区块；浏览器版（false）与探测中（null）都不显示。
const nativeAvailable = computed(() => desktop.value === true)
const windows = host.windows
const allowMultiple = ref<boolean>()
const savingPolicy = ref(false)
if (windows) {
  windows.instancePolicy().then(value => { allowMultiple.value = value })
    .catch(error => store.notify(`无法读取启动策略：${error}`, 'error'))
}
async function changeInstancePolicy(event: Event): Promise<void> {
  if (!windows) return
  const input = event.target as HTMLInputElement
  savingPolicy.value = true
  try {
    await windows.setInstancePolicy(input.checked)
    allowMultiple.value = input.checked
  } catch (error) {
    input.checked = allowMultiple.value === true
    store.notify(`无法保存启动策略：${error}`, 'error')
  } finally { savingPolicy.value = false }
}
async function configureAssociations(): Promise<void> {
  try { await windows?.configureAssociations() }
  catch (error) { store.notify(`无法设置文件关联：${error}`, 'error') }
}
function onEngineChange(event: Event): void {
  const value = (event.target as HTMLSelectElement).value
  if (value === 'auto' || value === 'wasm' || value === 'native') setEnginePreference(value)
}

function seekInput(): void {
  const value = parseMilliseconds(timeInput.value)
  if (value === null) { store.notify('请输入毫秒时间，最多保留六位小数'); return }
  store.seek(value)
  timeInput.value = ''
}
function applyCustomSpeed(): void {
  try { store.clock.setSpeed(Number(customSpeed.value)); customSpeed.value = '' }
  catch (error) { store.notify(String(error), 'error') }
}
function offsetChanged(sourceId: string, event: Event): void {
  const value = parseMilliseconds((event.target as HTMLInputElement).value)
  if (value === null) store.notify('时钟偏移需要有效的毫秒数', 'error')
  else store.setOffset(sourceId, value)
}
</script>

<template>
  <TabsRoot :default-value="initialTab" class="settings-panel">
    <TabsList class="settings-tabs" aria-label="设置分类">
      <TabsTrigger value="appearance"><Palette :size="15" />基础设置</TabsTrigger>
      <TabsTrigger value="session"><Settings2 :size="15" />会话设置</TabsTrigger>
      <TabsTrigger value="shortcuts"><Keyboard :size="15" />快捷键</TabsTrigger>
      <TabsTrigger value="about"><Info :size="15" />关于</TabsTrigger>
    </TabsList>
    <TabsContent value="appearance" class="settings-tab-content">
      <div class="settings-appearance-row">
        <div><h3>主题</h3></div>
        <ThemeSelect />
      </div>
      <div class="settings-appearance-row">
        <h3>AI 分析</h3>
        <Button variant="secondary" size="sm" @click="$emit('configureAi')">配置 AI</Button>
      </div>
      <template v-if="windows">
        <div class="settings-appearance-row">
          <div><h3>允许启动多个客户端</h3><p>重启客户端后生效。关闭时，新打开的文件会导入已有窗口。</p></div>
          <input type="checkbox" aria-label="允许启动多个客户端" :checked="allowMultiple" :disabled="savingPolicy || allowMultiple === undefined" @change="changeInstancePolicy" />
        </div>
        <div class="settings-appearance-row">
          <div><h3>文件关联</h3><p>.pftrace、.pftrace.tar.gz、.pftrace.tar、.json.tar.gz、.json.tar</p></div>
          <Button variant="secondary" size="sm" @click="configureAssociations">设置关联</Button>
        </div>
        <p class="settings-description">在 Windows 默认应用中选择 VisualStream。更改 .tar 或 .gz 的默认应用会影响该扩展名的所有文件。</p>
      </template>
    </TabsContent>
    <TabsContent value="session" class="settings-tab-content">
      <template v-if="nativeAvailable">
        <div class="settings-appearance-row">
          <div><h3>解析引擎</h3><p>导入新文件时生效</p></div>
          <label class="theme-select" title="选择解析引擎，自动记住选择">
            <Cpu :size="14" />
            <select :value="enginePreference" aria-label="解析引擎" @change="onEngineChange">
              <option value="auto">自动</option>
              <option value="wasm">浏览器 WASM</option>
              <option value="native">原生 Trace Processor</option>
            </select>
          </label>
        </div>
        <p class="settings-description" title="自动模式下，超过 400 MB 的文件自动使用原生引擎解析，其余文件使用浏览器 WASM 引擎。也可强制固定其中一种；原生引擎使用独立本地进程，不受浏览器约 2 GB 内存上限约束，每个导入来源对应一个本地进程，关闭来源后自动回收。">自动模式下，超过 400 MB 的文件使用原生引擎，其余使用 WASM。</p>
      </template>
      <div class="settings-grid">
        <label>计算模式<span>{{ store.computeModelLabel }} v1</span></label>
        <label>源文件解析器<span>Perfetto v1</span></label>
        <label>{{ store.supportsCu ? '计算资源解释' : '轨道解释' }}<span>{{ store.supportsCu ? '多卡 → CU → Group' : '文件 → 原始轨道' }}</span></label>
        <label>渲染方式<span>Canvas 2D · 分级细节</span></label>
      </div>
      <div class="section-label">精确跳转与速度</div>
      <div class="settings-input-row"><label>时间位置（ms）<input v-model="timeInput" inputmode="decimal" placeholder="例如 50.125" @keydown.enter="seekInput" /></label><Button variant="secondary" size="sm" @click="seekInput">跳转</Button></div>
      <div class="settings-input-row"><label>自定义速度（×）<input v-model="customSpeed" inputmode="decimal" placeholder="0.001 — 1000" @keydown.enter="applyCustomSpeed" /></label><Button variant="secondary" size="sm" @click="applyCustomSpeed">应用</Button></div>
      <div class="section-label">来源与时钟偏移</div>
      <div v-for="source in store.sources" :key="source.source.metadata.id" class="source-offset"><span :title="source.source.metadata.filename">{{ source.device ? `${source.device.label}${source.device.rank === null ? '' : ` · Rank ${source.device.rank}`}` : source.source.metadata.filename }}</span><label><input :value="Number(source.offset) / 1e6" type="number" step="0.001" :aria-label="`${source.device?.label ?? source.source.metadata.filename} 的时钟偏移`" @change="offsetChanged(source.source.metadata.id, $event)" /><span>ms</span></label></div>
      <p v-if="!store.sources.length" class="settings-description">暂无来源。</p>
      <div class="notice"><ShieldCheck :size="15" />不同来源默认相对起点对齐。填写偏移不等于已经验证物理时钟同步；{{ store.supportsCu ? '设备与 rank 标签来自文件名提示。' : '默认模式按文件保留原始轨道。' }}</div>
      <div class="section-label">导入诊断</div>
      <p v-for="message in store.diagnostics" :key="message" class="diagnostic-item">{{ message }}</p>
      <p v-if="!store.diagnostics.length" class="settings-description">暂无导入诊断。</p>
    </TabsContent>
    <TabsContent value="shortcuts" class="settings-tab-content">
      <section class="shortcuts-panel" aria-label="快捷键与操作">
        <p class="muted-description">载入 trace 后，用统一播放头联动资源矩阵、当前任务与时间轴。所有显示均来自记录，未采集的指标保持未知。</p>
        <table class="shortcut-table"><tbody><tr><td>全局播放 / 暂停（文本框编辑时除外）</td><td><kbd>Space</kbd></td></tr><tr><td>以指针为中心平滑缩放</td><td><kbd>Ctrl / ⌘</kbd> + 滚轮</td></tr><tr><td>平移时间窗口</td><td>右键 / 中键拖动</td></tr><tr><td>创建统计选区</td><td>在轨道区按住左键拖动</td></tr><tr><td>以指针为中心小幅放大 / 缩小</td><td><kbd>W</kbd> / <kbd>S</kbd></td></tr><tr><td>调快 / 调慢重放速度</td><td><kbd>E</kbd> / <kbd>Q</kbd></td></tr><tr><td>向左 / 向右平移</td><td><kbd>A</kbd> / <kbd>D</kbd></td></tr><tr><td>精确定位时间</td><td>点击事件中的任意位置</td></tr><tr><td>前后事件边界</td><td><kbd>←</kbd> <kbd>→</kbd></td></tr><tr><td>适配全部 / 缩放选区</td><td><kbd>F</kbd> / <kbd>Z</kbd></td></tr><tr><td>设置循环入点 / 出点</td><td><kbd>I</kbd> / <kbd>O</kbd></td></tr><tr><td>添加时间书签</td><td><kbd>B</kbd></td></tr><tr><td>搜索任务</td><td><kbd>Ctrl / ⌘</kbd> + <kbd>F</kbd></td></tr></tbody></table>
        <div class="notice"><ShieldCheck :size="15" />文件在本地浏览器内解析；重放显示采集时的活动，不是当前硬件监控。</div>
      </section>
    </TabsContent>
    <TabsContent value="about" class="settings-tab-content">
      <section class="about-panel" aria-label="程序信息">
        <div class="about-brand">
          <span class="about-mark"><Workflow :size="24" /></span>
          <div><h3>VisualStream</h3><p>推理重放与性能分析工作台</p></div>
        </div>
        <dl class="about-list">
          <div><dt>版本</dt><dd>{{ packageInfo.version }}</dd></div>
          <div><dt>作者</dt><dd>{{ packageInfo.author }}</dd></div>
          <div><dt>项目地址</dt><dd><a :href="projectUrl" target="_blank" rel="noreferrer noopener" @click.prevent="openLink(projectUrl)">{{ projectUrl }}<ExternalLink :size="12" /></a></dd></div>
          <div><dt>开源授权</dt><dd><a :href="licenseUrl" target="_blank" rel="noreferrer noopener" @click.prevent="openLink(licenseUrl)">{{ licenseName }}<ExternalLink :size="12" /></a></dd></div>
        </dl>
      </section>
    </TabsContent>
  </TabsRoot>
</template>
