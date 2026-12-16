import { createRequire } from 'node:module'
import react from '@vitejs/plugin-react'
import { defaultClientConditions, defineConfig } from 'vite'

export default defineConfig(({ command }) => ({
  plugins: [react()],
  clearScreen: false,
  server: { port: 1420, strictPort: true, watch: { ignored: ['**/src-tauri/**'] } },
  // Vite serves the window and worker from the same dependency graph in development.
  resolve: command === 'serve' ? { conditions: [...defaultClientConditions, 'worker'] } : undefined,
  worker: {
    plugins: () => [{
      name: 'worker-safe-markdown-entities',
      enforce: 'pre',
      resolveId(source, importer) {
        // The package's browser entry accesses document while the worker is starting.
        if (source === 'decode-named-character-reference' && importer) {
          return createRequire(importer).resolve(source)
        }
      },
    }],
  },
  build: {
    target: 'safari16',
    assetsInlineLimit: (path) => /\.(?:woff2?|ttf)$/.test(path) ? false : undefined,
  },
}))
