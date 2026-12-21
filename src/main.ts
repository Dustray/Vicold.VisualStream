import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import './style.css'
import { initializeTheme } from './core/theme'
import { initializeEnginePreference } from './core/engine-preference'
import { initializeHost, workspaceHost } from './host'

await initializeHost()
initializeTheme()
initializeEnginePreference()
createApp(App).use(createPinia()).mount('#app')

async function finishDesktopStartup(): Promise<void> {
  if (workspaceHost().kind !== 'desktop') return
  const { invoke } = await import('@tauri-apps/api/core')
  try {
    await invoke('app_ready')
    await Promise.race([
      new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      new Promise<void>(resolve => setTimeout(resolve, 250)),
    ])
  } finally {
    await invoke('startup_complete').catch(() => undefined)
  }
}
void finishDesktopStartup().catch(() => undefined)
