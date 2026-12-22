import type { HostSpec } from '@luma/protocol'
import type { SiteConfig } from './site'
import { INPUT_TRANSFORMATIONS_VISIBLE } from './spike-results'

/** A path segment and header value with nothing to escape: ids Core mints. */
const SAFE_ID = /^[A-Za-z0-9_-]+$/

/**
 * The CLI's whole environment (Task 16). The SDK replaces the subprocess
 * environment with this, so process.env (database password, Kubernetes
 * service variables, the conductor's own settings) never reaches the CLI.
 * Exactly these keys:
 *
 * - CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1 runs deep-think in the foreground
 *   (S30, Spike S11).
 * - No CLAUDE_CODE_SUBPROCESS_ENV_SCRUB (S29): CLI 2.1.303 refuses to start
 *   with it unless bubblewrap is installed, and the phase-1 CLI has no shell or
 *   file tools.
 * - TMPDIR is the conductor's own (S34): the SDK copies a store resume into
 *   its tmpdir, and the CLI must use the same emptyDir.
 */
export function buildEnv(spec: HostSpec, site: SiteConfig): Record<string, string> {
  if (spec.workspace !== site.workspace) {
    throw new Error(`host spec is for the ${spec.workspace} workspace; this process serves ${site.workspace}`)
  }
  const ref = safe(spec.person.ref, 'person ref')
  const root = safe(spec.root_id, 'root id')
  const headers = [
    `x-luma-person: ${ref}`,
    `x-luma-agent: ${safe(spec.agent.id, 'agent id')}`,
    `x-luma-tier: ${safe(spec.tier, 'tier')}`,
    `x-luma-source: ${safe(spec.source, 'source')}`,
  ].join('\n')
  const binding = spec.agent.tier_binding

  const env: Record<string, string> = {
    // Identity and storage
    CLAUDE_CONFIG_DIR: `${site.dataDir}/config/${ref}`,
    CLAUDE_CODE_PROJECT_DIR_NAME: root,
    HOME: `${site.dataDir}/home/${ref}`,
    TMPDIR: site.tmpDir,
    PATH: '/usr/bin:/bin',
    TZ: spec.timezone,
    // Feature switches
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_AGENT_SDK_CLIENT_APP: 'luma',
    CLAUDE_CODE_GATEWAY_HINT_HEADERS: '1',
    CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: '1',
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    // Gateway and models
    ANTHROPIC_BASE_URL: site.gatewayBaseUrl,
    ANTHROPIC_AUTH_TOKEN: site.gatewayToken,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: spec.helper_model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: spec.model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: spec.model,
    ANTHROPIC_CUSTOM_HEADERS: headers,
    // Caching and compaction
    CLAUDE_CODE_PROMPT_CACHE_TTL: spec.cache_ttl,
    CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '5m',
    ...(binding.auto_compact_window !== undefined ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(binding.auto_compact_window) } : {}),
    ...(binding.auto_compact_pct !== undefined ? { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: String(binding.auto_compact_pct) } : {}),
    // Egress
    HTTPS_PROXY: site.httpsProxy,
    HTTP_PROXY: site.httpsProxy,
    NO_PROXY: site.noProxy,
    ...(site.extraCaCerts ? { NODE_EXTRA_CA_CERTS: site.extraCaCerts } : {}),
  }
  // Thinking: Spike S16 found input_transformations visible with this beta,
  // so Task 19a counts dropped thinking.
  if (INPUT_TRANSFORMATIONS_VISIBLE) env.ANTHROPIC_BETAS = 'thinking-binding-controls-2026-08-01'
  return env
}

function safe(v: string, what: string): string {
  if (!SAFE_ID.test(v)) throw new Error(`host spec ${what} is not a plain id`)
  return v
}
