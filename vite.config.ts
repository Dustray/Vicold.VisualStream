import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath, URL } from 'node:url'

export default defineConfig({
  plugins: [vue(), tailwindcss()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  optimizeDeps: {
    entries: ['index.html'],
    // 解析 Worker 在首次导入时才启动，提前打包其依赖，避免 Vite 此时整页重载。
    include: ['@noble/hashes/sha2.js', 'protobufjs'],
  },
  server: {
    port: 5173,
    strictPort: true,
    watch: { ignored: ['**/src-tauri/**', '**/.local/**', '**/test-results/**'] },
    warmup: { clientFiles: ['./src/main.ts', './src/host/tauri.ts'] },
  },
  worker: { format: 'es' },
  build: { target: 'es2022', chunkSizeWarningLimit: 750 },
  test: { include: ['tests/unit/**/*.test.ts'], environment: 'node' },
})
