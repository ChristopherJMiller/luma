import { describe, expect, it } from 'vitest'
import { pwaOptions } from '../src/app/pwa'

const workbox = pwaOptions.workbox ?? {}
// Workbox tests a navigation's pathname + search against the denylist.
const denied = (url: string) => (workbox.navigateFallbackDenylist ?? []).some((r) => r.test(url))

describe('service worker', () => {
  it('sw config denies auth and api navigation', () => {
    for (const u of ['/auth/login?return_to=%2F', '/auth/callback?code=c&state=s', '/auth/logout', '/v1/me', '/v1/sessions/ses_x/events', '/internal/v1/agents/luma/spec?tier=fast']) {
      expect(denied(u), u).toBe(true)
    }
    for (const u of ['/', '/c/ses_01J9ZQ3M5K7N8P2R4T6V8W0XYA', '/profile', '/index.html', '/authors']) expect(denied(u), u).toBe(false)
    expect(workbox.navigateFallback).toBe('/index.html')
  })

  it('caches the app shell only, and registers without an inline script (CSP)', () => {
    expect(workbox.runtimeCaching).toEqual([])
    expect(workbox.globPatterns).toEqual(['**/*.{html,js,css,svg,png,ico,webmanifest}'])
    expect(pwaOptions.injectRegister).toBe(false)
  })

  it('the manifest is Luma, standalone at /, with icons made from icon.svg', () => {
    expect(pwaOptions.manifest).toMatchObject({
      name: 'Luma',
      short_name: 'Luma',
      description: 'Luma, powered by Claude',
      display: 'standalone',
      start_url: '/',
      scope: '/',
    })
    expect(pwaOptions.pwaAssets).toMatchObject({ image: 'public/icon.svg', overrideManifestIcons: true })
  })
})
