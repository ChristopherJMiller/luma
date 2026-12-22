import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

// Unit tests only, in node: the build's plugins (PWA, Tailwind) stay out.
export default defineConfig({
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  test: { include: ['test/**/*.test.{ts,tsx}'], environment: 'node' },
})
