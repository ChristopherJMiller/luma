import type { AgentDefinition, EffortLevel, Options, SessionStore } from '@anthropic-ai/claude-agent-sdk'
import type { HostSpec } from '@luma/protocol'
import { buildEnv } from './env'
import type { SiteConfig } from './site'
import { FORK_STRATEGY, PRECOMPUTE_SETTING_EXISTS } from './spike-results'

export interface QueryDeps {
  sessionStore: SessionStore
  hooks: NonNullable<Options['hooks']>
  /** The conductor's memory MCP server for this host, or null for none. */
  mcp: { url: string; token: string } | null
  abortController: AbortController
  /** CLI stderr is counted (bytes), never forwarded or logged. */
  onStderr: (bytes: number) => void
}

const EFFORTS: ReadonlySet<string> = new Set<EffortLevel>(['low', 'medium', 'high', 'xhigh', 'max'])

/**
 * The query() options of one conversation host (Task 16). It never sets
 * persistSession, continue, enableFileCheckpointing or extraArgs: settings
 * go inline, and the store is the only transcript Luma keeps.
 */
export function buildQueryOptions(spec: HostSpec, site: SiteConfig, deps: QueryDeps): Options {
  const agent = spec.agent
  if (agent.mcp.length > 0 && deps.mcp === null) {
    throw new Error(`agent ${agent.id} uses mcp tools, and no mcp server was given`)
  }
  if (FORK_STRATEGY !== 'resumeSessionAt') throw new Error(`fork strategy ${FORK_STRATEGY} is not implemented`)

  const subagents = Object.entries(agent.subagents)
  const options: Options = {
    systemPrompt: agent.system_prompt,
    model: spec.model,
    effort: effort(spec.effort, 'host spec'),
    maxTurns: agent.limits.max_turns,
    tools: [...agent.tools],
    allowedTools: [...agent.tools],
    permissionMode: 'default',
    settingSources: [],
    strictMcpConfig: true,
    settings: {
      switchModelsOnFlag: true,
      idleCompaction: false,
      ...(PRECOMPUTE_SETTING_EXISTS ? { precomputeCompactionEnabled: false } : {}),
    },
    env: buildEnv(spec, site),
    cwd: `${site.dataDir}/conv/${spec.root_id}`,
    pathToClaudeCodeExecutable: site.cliPath,
    stderr: (d) => deps.onStderr(Buffer.byteLength(d, 'utf8')),
    includePartialMessages: true,
    sessionStore: deps.sessionStore,
    hooks: deps.hooks,
    abortController: deps.abortController,
  }
  if (deps.mcp !== null && agent.mcp.length > 0) {
    options.mcpServers = {
      luma: { type: 'http', url: deps.mcp.url, headers: { Authorization: `Bearer ${deps.mcp.token}` } },
    }
  }
  if (subagents.length > 0) {
    // A subagent's tools are its spec's, verbatim: deep-think's [] means no
    // tools, which Spike S11 checks against the real CLI.
    options.agents = Object.fromEntries(
      subagents.map(([id, s]): [string, AgentDefinition] => [
        id,
        { description: s.description, prompt: s.prompt, tools: [...s.tools], model: s.model, effort: effort(s.effort, `subagent ${id}`) },
      ]),
    )
  }
  if (spec.resume !== null) {
    options.resume = spec.resume.sdk_session_id
    if (spec.resume.fork) {
      options.forkSession = true
      options.resumeSessionAt = spec.resume.fork.at_sdk_uuid
    }
  }
  return options
}

function effort(v: string, where: string): EffortLevel {
  if (!EFFORTS.has(v)) throw new Error(`${where}: effort ${JSON.stringify(v)} is not an SDK effort level`)
  return v as EffortLevel
}
