import type { HostSpec } from '@luma/protocol'
import type { SiteConfig } from '../src/site'

// Synthetic inputs for the builder tests: luma on the fast tier, as Core's
// agents.Compile and the session actor would send it, typed by hand.

export const DEEP_THINK_PROMPT = 'Work through the problem carefully.'

export function lumaFast(): HostSpec {
  return {
    session_id: 'ses_01J9ZQ3M5K7N8P2R4T6V8W0XYB',
    root_id: 'ses_01J9ZQ3M5K7N8P2R4T6V8W0XYA',
    person: { ref: 'u_0a1b2c3d4e' },
    agent: {
      id: 'luma',
      version: '1',
      system_prompt: 'You are Luma, a synthetic test assistant.',
      tools: ['Agent', 'WebFetch', 'WebSearch', 'mcp__luma__forget', 'mcp__luma__remember'],
      builtin_tools: ['WebSearch', 'WebFetch'],
      mcp: ['memory.remember', 'memory.forget'],
      untrusted_inputs: ['WebSearch', 'WebFetch'],
      subagents: {
        'deep-think': {
          description: 'Works through a hard problem.',
          prompt: DEEP_THINK_PROMPT,
          model: 'claude-sonnet-5-5',
          effort: 'medium',
          tools: [],
        },
      },
      limits: { max_turns: 30, max_tool_calls: 60, web_search_per_turn: 3, web_search_per_session: 15 },
      memory: 'person',
      tier_binding: {
        model: 'claude-haiku-5-5',
        effort: 'low',
        cache_ttl: '1h',
        auto_compact_window: 100000,
        auto_compact_pct: 85,
        pdf_max_pages: 20,
      },
    },
    tier: 'fast',
    model: 'claude-haiku-5-5',
    helper_model: 'claude-haiku-4-5',
    effort: 'low',
    cache_ttl: '1h',
    workspace: 'interactive',
    source: 'web',
    timezone: 'UTC',
    profile_context: '<luma-context>\n- Likes kites.\n</luma-context>',
    webfetch_deny_domains: ['internal.example'],
    resume: null,
  }
}

export function site(): SiteConfig {
  return {
    gatewayBaseUrl: 'http://luma-gateway:8080/interactive',
    gatewayToken: 'synthetic-gateway-token',
    workspace: 'interactive',
    httpsProxy: 'http://luma-egress-web:4750',
    noProxy: 'luma-gateway,127.0.0.1,localhost',
    cliPath: '/opt/claude-cli/claude',
    dataDir: '/var/lib/luma',
    tmpDir: '/var/lib/luma/tmp',
  }
}

/** The conductor's own environment, as the chart sets it (C6). */
export function siteEnv(): NodeJS.ProcessEnv {
  return {
    LUMA_GATEWAY_URL: 'http://luma-gateway:8080/interactive',
    LUMA_GATEWAY_TOKEN: 'synthetic-gateway-token',
    LUMA_EGRESS_PROXY: 'http://luma-egress-web:4750',
    LUMA_CLI_PATH: '/opt/claude-cli/claude',
    LUMA_DATA_DIR: '/var/lib/luma',
    TMPDIR: '/var/lib/luma/tmp',
  }
}
