/**
 * UI preferences: the only thing the PWA keeps in browser storage (Task 20).
 * Conversations, memory and anything from Core never go into browser storage.
 */
export const UI_PREFS_KEY = 'luma.ui'

export interface UiPrefs {
  theme?: 'light' | 'dark'
}

export function readPrefs(): UiPrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(UI_PREFS_KEY) ?? '{}') as unknown
    if (!raw || typeof raw !== 'object') return {}
    const theme = (raw as { theme?: unknown }).theme
    return theme === 'light' || theme === 'dark' ? { theme } : {}
  } catch {
    return {}
  }
}

export function writePrefs(p: UiPrefs): void {
  try {
    localStorage.setItem(UI_PREFS_KEY, JSON.stringify(p))
  } catch {
    // Private mode or a full quota: preferences are not worth an error.
  }
}
