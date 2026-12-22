/** `import text from './file?raw'`: the file's text. Vitest does this natively; the build through rolldown.config.ts's `raw` plugin. */
declare module '*?raw' {
  const text: string
  export default text
}
