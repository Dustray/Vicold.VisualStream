import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import './style.css'
import { initializeTheme } from './core/theme'
import { initializeEnginePreference } from './core/engine-preference'
import { initializeHost } from './host'

await initializeHost()
initializeTheme()
initializeEnginePreference()
createApp(App).use(createPinia()).mount('#app')
