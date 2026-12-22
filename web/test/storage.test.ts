import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const SRC = join(import.meta.dirname, '..', 'src')

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : /\.(ts|tsx)$/.test(e.name) ? [join(dir, e.name)] : []))
}

/**
 * Browser storage a source may touch: localStorage only through getItem,
 * setItem or removeItem with UI_PREFS_KEY ('luma.ui'); never sessionStorage,
 * IndexedDB, cookies or the Cache API.
 */
export function storageViolations(src: string): string[] {
  const out: string[] = []
  for (const m of src.matchAll(/\b(sessionStorage|indexedDB|document\.cookie|caches\.open)\b/g)) out.push(m[0])
  for (const m of src.matchAll(/\blocalStorage\b(.{0,40})/g)) {
    if (!/^\.(getItem|setItem|removeItem)\((UI_PREFS_KEY|'luma\.ui')[,)]/.test(m[1] ?? '')) out.push(`localStorage${m[1] ?? ''}`)
  }
  return out
}

describe('browser storage', () => {
  it('the scan catches every other use', () => {
    expect(storageViolations("localStorage.setItem(UI_PREFS_KEY, '{}'); localStorage.getItem('luma.ui')")).toEqual([])
    expect(storageViolations("localStorage.setItem('luma.chat', x)")).toHaveLength(1)
    expect(storageViolations('localStorage.clear()')).toHaveLength(1)
    expect(storageViolations("localStorage['luma.ui'] = x")).toHaveLength(1)
    expect(storageViolations('sessionStorage.setItem("a", b); indexedDB.open("x")')).toHaveLength(2)
  })

  it('no code writes to localStorage except luma.ui', () => {
    const found = files(SRC).flatMap((f) => storageViolations(readFileSync(f, 'utf8')).map((v) => `${relative(SRC, f)}: ${v}`))
    expect(found).toEqual([])
    expect(readFileSync(join(SRC, 'app', 'prefs.ts'), 'utf8')).toContain("export const UI_PREFS_KEY = 'luma.ui'")
  })
})
