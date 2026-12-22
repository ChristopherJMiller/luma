import { isIP } from 'node:net'

export type GuardVerdict =
  | { ok: true }
  | {
      ok: false
      reason: 'scheme' | 'port' | 'ip_literal' | 'single_label' | 'localhost' | 'internal_suffix' | 'anthropic_api' | 'our_domain' | 'userinfo' | 'invalid'
    }

const DEFAULT_PORT: Record<string, string> = { 'https:': '443', 'http:': '80' }
const INTERNAL_SUFFIXES = ['.svc', '.cluster.local', '.local', '.internal']
/** Dotted numbers in any base: what a resolver may read as an IPv4 address. */
const NUMERIC_HOST = /^(0x[0-9a-f]*|[0-9]+)(\.(0x[0-9a-f]*|[0-9]+))*$/

/**
 * Whether a model-chosen WebFetch may go to this URL (Task 18, pure). The
 * checks run in order and the first that fails names the reason. One trailing
 * dot is stripped from the host first (S18). smokescreen still denies by
 * resolved address; this guard owns ports, and keeps fetches off the API
 * host, which smokescreen must allow for the CLI's own domain check (S33).
 */
export function checkFetchUrl(raw: string, denyDomains: readonly string[]): GuardVerdict {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return deny('invalid')
  }
  const defaultPort = DEFAULT_PORT[u.protocol]
  if (defaultPort === undefined) return deny('scheme')
  // The URL parser drops a default port, so any port left is another one;
  // the check is explicit in case that changes.
  if (u.port !== '' && u.port !== defaultPort) return deny('port')
  if (u.username !== '' || u.password !== '') return deny('userinfo')

  let host = u.hostname.toLowerCase()
  if (host.endsWith('.')) host = host.slice(0, -1)
  if (host === '') return deny('invalid')
  // The parser already rewrites integer, hex and octal IPv4 forms as dotted
  // quads; the numeric pattern catches any form it might leave.
  if (host.startsWith('[') || isIP(host) !== 0 || NUMERIC_HOST.test(host)) return deny('ip_literal')
  if (host === 'localhost' || host.endsWith('.localhost')) return deny('localhost')
  if (!host.includes('.')) return deny('single_label')
  if (INTERNAL_SUFFIXES.some((s) => host.endsWith(s))) return deny('internal_suffix')
  if (under(host, 'api.anthropic.com')) return deny('anthropic_api')
  for (const d of denyDomains) {
    const domain = d.toLowerCase().replace(/\.$/, '')
    if (domain !== '' && under(host, domain)) return deny('our_domain')
  }
  return { ok: true }
}

function under(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`)
}

function deny(reason: Extract<GuardVerdict, { ok: false }>['reason']): GuardVerdict {
  return { ok: false, reason }
}
