import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { defineConfig, type Plugin } from 'rolldown'

const RAW = '?raw'

/** `import text from './file?raw'` inlines the file's text, as vitest does (src/raw.d.ts). */
const raw: Plugin = {
  name: 'luma-raw',
  resolveId(source, importer) {
    if (!source.endsWith(RAW) || importer === undefined) return null
    return resolve(dirname(importer), source.slice(0, -RAW.length)) + RAW
  },
  load(id) {
    if (!id.endsWith(RAW)) return null
    return `export default ${JSON.stringify(readFileSync(id.slice(0, -RAW.length), 'utf8'))}`
  },
}

/** A bare specifier other than the workspace's own `@luma/*`: an npm package or a node builtin. */
const isPackage = (id: string) => !id.startsWith('.') && !id.startsWith('/') && !id.startsWith('@luma/') && !id.startsWith('\0')

/**
 * The conductor's two entrypoints (Task 25): `dist/main.js` and
 * `dist/evals/main.js`. Only the workspace's own code is bundled (the
 * conductor and @luma/protocol, which ships as TypeScript); npm packages stay
 * in node_modules, installed by `pnpm deploy --prod`. Each entry reads
 * package.json at a path relative to itself, so entries keep these names.
 */
export default defineConfig({
  input: { main: 'src/main.ts', 'evals/main': 'src/evals/main.ts' },
  platform: 'node',
  external: isPackage,
  plugins: [raw],
  output: { dir: 'dist', format: 'esm', entryFileNames: '[name].js', chunkFileNames: 'chunks/[name]-[hash].js' },
})
