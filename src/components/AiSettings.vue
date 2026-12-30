<script setup lang="ts">
import { ref } from 'vue'
import { Plus } from 'lucide-vue-next'
import { defaultTimeoutSeconds, maxTimeoutSeconds, useAiStore, type AiConnection } from '../stores/ai'
import Button from './ui/Button.vue'

const ai = useAiStore()
const draft = ref<AiConnection>()
const originalName = ref('')
const deleting = ref('')
const formError = ref('')

function edit(connection?: AiConnection): void {
  formError.value = ''
  originalName.value = connection?.name ?? ''
  draft.value = connection ? { ...connection } : { name: '', endpoint: '', model: '', apiKey: '', timeoutSeconds: defaultTimeoutSeconds }
}
if (!ai.settings.connections.length) edit()

function save(): void {
  if (!draft.value) return
  formError.value = ai.save({ ...draft.value }, originalName.value)
  if (!formError.value) draft.value = undefined
}
</script>

<template>
  <div class="settings-tab-content ai-settings">
    <form v-if="draft" autocomplete="off" @submit.prevent="save">
      <h3>{{ originalName ? '编辑 AI 配置' : '添加 AI 配置' }}</h3>
      <div class="settings-input-row">
        <label>配置名称<input v-model.trim="draft.name" required placeholder="例如 本地模型" /></label>
        <label>模型名<input v-model.trim="draft.model" required placeholder="模型 ID" /></label>
      </div>
      <div class="settings-input-row">
        <label>接口地址（OpenAI 兼容接口填到 /v1）<input v-model.trim="draft.endpoint" type="url" required placeholder="https://example.com/v1" /></label>
      </div>
      <div class="settings-input-row">
        <label>API 密钥<input v-model.trim="draft.apiKey" type="password" autocomplete="new-password" placeholder="无需鉴权时留空" /></label>
        <label>单次请求超时（秒）<input v-model.number="draft.timeoutSeconds" type="number" required min="1" :max="maxTimeoutSeconds" step="1" /></label>
      </div>
      <p class="settings-description">配置和密钥以明文保存在本机，所有会话共用。</p>
      <div class="ai-actions">
        <Button variant="secondary" @click="draft = undefined; formError = ''">取消</Button>
        <Button type="submit">保存并启用</Button>
      </div>
    </form>
    <template v-else>
      <div class="settings-appearance-row">
        <h3>AI 接口</h3>
        <Button size="sm" :disabled="!!deleting" @click="edit()"><Plus :size="14" />添加 AI</Button>
      </div>
      <div v-for="item in ai.settings.connections" :key="item.name" class="settings-appearance-row">
        <div class="connection">
          <h3>{{ item.name }}</h3>
          <p>{{ item.model }} · {{ item.endpoint }}</p>
        </div>
        <div v-if="deleting === item.name" class="ai-actions">
          <Button size="sm" variant="secondary" @click="deleting = ''">取消</Button>
          <Button size="sm" @click="ai.remove(item.name); deleting = ''">确认删除</Button>
        </div>
        <div v-else class="ai-actions">
          <Button size="sm" variant="secondary" :disabled="!!deleting || ai.active === item" @click="ai.select(item.name)">
            {{ ai.active === item ? '使用中' : '启用' }}
          </Button>
          <Button size="sm" variant="secondary" :disabled="!!deleting" @click="edit(item)">编辑</Button>
          <Button size="sm" variant="ghost" :disabled="!!deleting" @click="deleting = item.name">删除</Button>
        </div>
      </div>
    </template>
    <p v-if="formError || ai.error" role="alert">{{ formError || ai.error }}</p>
  </div>
</template>

<style scoped>
.ai-settings { font-size: 13px; }
.ai-settings h3 { font-weight: 500; }
.connection { min-width: 0; overflow-wrap: anywhere; }
.ai-settings .settings-input-row label { min-width: 0; }
form .ai-actions { justify-content: flex-end; margin-top: 20px; }
</style>
