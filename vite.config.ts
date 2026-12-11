import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: { port: 1420, strictPort: true, watch: { ignored: ['**/src-tauri/**'] } },
  build: {
    target: 'safari16',
    assetsInlineLimit: (path) => /\.(?:woff2?|ttf)$/.test(path) ? false : undefined,
  },
})
