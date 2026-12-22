import { basename, isAbsolute, relative, resolve, sep } from 'node:path'

/**
 * The conductor's (or the evals') fixed settings, read once at start from its
 * own environment (C6). Everything a CLI's environment needs that does not
 * come from the HostSpec.
 */
export interface SiteConfig {
  /** LUMA_GATEWAY_URL: the gateway route, e.g. http://luma-gateway:8080/interactive. */
  gatewayBaseUrl: string
  /** LUMA_GATEWAY_TOKEN: that route's bearer only. */
  gatewayToken: string
  /** The api_workspace this process serves: its gateway route and key class. */
  workspace: 'interactive' | 'ci'
  /** LUMA_EGRESS_PROXY: smokescreen, for WebFetch. */
  httpsProxy: string
  /** The gateway's host, then loopback: the CLI reaches the gateway directly. */
  noProxy: string
  /** LUMA_CLI_PATH: the platform package's native claude (S35). */
  cliPath: string
  /** LUMA_DATA_DIR. */
  dataDir: string
  /** TMPDIR: this process's own, under dataDir; store resumes copy into it (S34). */
  tmpDir: string
  /** LUMA_EXTRA_CA_CERTS (e2e only). */
  extraCaCerts?: string
}

const DEFAULT_EGRESS_PROXY = 'http://luma-egress-web:4750'
const DEFAULT_DATA_DIR = '/var/lib/luma'

/**
 * Reads C6. Throws one error naming every problem (variable names, never
 * values) on an empty LUMA_GATEWAY_TOKEN, an empty LUMA_CLI_PATH or the
 * claude.exe stub, or a TMPDIR that is unset or not under LUMA_DATA_DIR.
 */
export function loadSite(env: NodeJS.ProcessEnv, workspace: 'interactive' | 'ci'): SiteConfig {
  const problems: string[] = []
  const required = (name: string): string => {
    const v = env[name] ?? ''
    if (v.trim() === '') problems.push(`${name} is required`)
    return v
  }

  const gatewayBaseUrl = required('LUMA_GATEWAY_URL')
  let gatewayHost = ''
  if (gatewayBaseUrl !== '') {
    gatewayHost = httpHost(gatewayBaseUrl)
    if (gatewayHost === '') problems.push('LUMA_GATEWAY_URL must be an http(s) URL')
  }
  const gatewayToken = required('LUMA_GATEWAY_TOKEN')

  const httpsProxy = env.LUMA_EGRESS_PROXY || DEFAULT_EGRESS_PROXY
  if (httpHost(httpsProxy) === '') problems.push('LUMA_EGRESS_PROXY must be an http(s) URL')

  const cliPath = required('LUMA_CLI_PATH')
  if (cliPath !== '' && (!isAbsolute(cliPath) || basename(cliPath) === 'claude.exe')) {
    // bin/claude.exe is a stub: pnpm 10 skips the postinstall that replaces it (S35).
    problems.push("LUMA_CLI_PATH must be the absolute path of the platform package's native claude")
  }

  const dataDir = env.LUMA_DATA_DIR || DEFAULT_DATA_DIR
  if (!isAbsolute(dataDir)) problems.push('LUMA_DATA_DIR must be absolute')

  const tmpDir = env.TMPDIR ?? ''
  if (tmpDir === '') {
    problems.push('TMPDIR is required (a directory under LUMA_DATA_DIR)')
  } else if (!isAbsolute(tmpDir) || !isAbsolute(dataDir) || !strictlyUnder(tmpDir, dataDir)) {
    problems.push('TMPDIR must be an absolute directory under LUMA_DATA_DIR')
  }

  if (problems.length > 0) throw new Error(`conductor config: ${problems.join('; ')}`)
  const extraCaCerts = env.LUMA_EXTRA_CA_CERTS
  return {
    gatewayBaseUrl,
    gatewayToken,
    workspace,
    httpsProxy,
    noProxy: `${gatewayHost},127.0.0.1,localhost`,
    cliPath,
    dataDir,
    tmpDir,
    ...(extraCaCerts ? { extraCaCerts } : {}),
  }
}

/** The URL's host name, or '' when it is not an http(s) URL with one. */
function httpHost(raw: string): string {
  try {
    const u = new URL(raw)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.hostname : ''
  } catch {
    return ''
  }
}

/** Whether path, written as given (no ..), names a directory below dir. */
function strictlyUnder(path: string, dir: string): boolean {
  if (resolve(path) !== path.replace(/\/+$/, '')) return false // `..`, `.` or `//`
  const rel = relative(resolve(dir), path)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}
