import type { VitePWAOptions } from 'vite-plugin-pwa'

/**
 * Navigations the service worker must never answer with the cached shell
 * (Task 20, failure mode 4): a cached /auth/* is a login loop on the phone,
 * a cached /v1/* a stale API. Workbox tests pathname + search.
 */
export const NAVIGATE_FALLBACK_DENYLIST: RegExp[] = [/^\/auth\//, /^\/v1\//, /^\/internal\//]

/** vite-plugin-pwa: the manifest, icons generated from icon.svg at build, and a shell-only service worker. */
export const pwaOptions: Partial<VitePWAOptions> = {
  registerType: 'autoUpdate',
  // Core's CSP is script-src 'self': no inline registration script. main.tsx
  // registers through virtual:pwa-register, bundled with the app.
  injectRegister: false,
  manifest: {
    name: 'Luma',
    short_name: 'Luma',
    description: 'Luma, powered by Claude',
    display: 'standalone',
    start_url: '/',
    scope: '/',
    theme_color: '#1c1917',
    background_color: '#1c1917',
  },
  pwaAssets: { image: 'public/icon.svg', preset: 'minimal-2023', overrideManifestIcons: true, injectThemeColor: true },
  workbox: {
    // The app shell only: the built files. No API response is ever cached.
    globPatterns: ['**/*.{html,js,css,svg,png,ico,webmanifest}'],
    navigateFallback: '/index.html',
    navigateFallbackDenylist: NAVIGATE_FALLBACK_DENYLIST,
    runtimeCaching: [],
    cleanupOutdatedCaches: true,
  },
}
