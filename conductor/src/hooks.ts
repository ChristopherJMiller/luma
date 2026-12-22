import type { HookCallback, HookCallbackMatcher, HookEvent, HookJSONOutput, Options } from '@anthropic-ai/claude-agent-sdk'
import type { HostSpec, LinkEvent } from '@luma/protocol'
import { checkFetchUrl } from './guard'
import type { Metrics } from './metrics'
import { CONTEXT_DELIVERY, MODEL_SWITCH_SIGNAL, SUBAGENT_TOOL } from './spike-results'
import type { TurnState } from './turnstate'

export interface HookContext {
  /** The fenced profile snapshot (HostSpec.profile_context). */
  profileContext: string
  emit: (e: LinkEvent) => void
  metrics: Metrics
}

/** The Spike S branches the hooks follow; tests pass the branches not taken. */
export interface HookBranches {
  contextDelivery: typeof CONTEXT_DELIVERY
  modelSwitchSignal: typeof MODEL_SWITCH_SIGNAL
}

const TAKEN: HookBranches = { contextDelivery: CONTEXT_DELIVERY, modelSwitchSignal: MODEL_SWITCH_SIGNAL }

/** The guard's denial, as the model reads it in the tool result. */
export const FETCH_DENIED = "Luma can't open that address."
const SUBAGENT_DENIED = 'Only the deep-think helper is available.'
const SUBAGENT = 'deep-think'

/**
 * One host's SDK hooks (Task 18). PreToolUse holds the caps and locks:
 * every tool call counts toward max_tool_calls (P13), denied ones included,
 * so a model that keeps retrying a denied call still runs out; WebFetch goes
 * through the URL guard; WebSearch stops at the turn and session caps; the
 * subagent tool launches deep-think only, on its own model. PostToolUse
 * counts searches (Spike S17) and marks the turn untrusted after an
 * untrusted input.
 */
export function makeHooks(ts: TurnState, spec: HostSpec, ctx: HookContext, branches: HookBranches = TAKEN): NonNullable<Options['hooks']> {
  const limits = spec.agent.limits
  const untrustedInputs = new Set(spec.agent.untrusted_inputs)
  const searchLimit = `Web search limit reached for this turn (${limits.web_search_per_turn}) or conversation (${limits.web_search_per_session}). Answer with what you have.`
  const toolLimit = `Tool call limit reached for this turn (${limits.max_tool_calls}). Answer with what you have.`

  const preToolUse: HookCallback = async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return {}
    const calls = ts.toolCallsThisTurn++
    if (calls >= limits.max_tool_calls) return deny(toolLimit)
    const args = record(input.tool_input)
    switch (input.tool_name) {
      case 'WebFetch': {
        const v = checkFetchUrl(typeof args.url === 'string' ? args.url : '', spec.webfetch_deny_domains)
        if (!v.ok) {
          ctx.metrics.webfetchDenied.inc({ reason: v.reason })
          return deny(FETCH_DENIED)
        }
        return {}
      }
      case 'WebSearch': {
        const scope = ts.searches.session >= limits.web_search_per_session ? 'session' : ts.searches.turn >= limits.web_search_per_turn ? 'turn' : null
        if (scope !== null) {
          ctx.metrics.webSearchDenied.inc({ scope })
          return deny(searchLimit)
        }
        return {}
      }
      case SUBAGENT_TOOL:
        if (args.subagent_type !== SUBAGENT || Object.hasOwn(args, 'model')) {
          ctx.metrics.subagentDenied.inc()
          return deny(SUBAGENT_DENIED)
        }
        return {}
      default:
        return {}
    }
  }

  const postToolUse: HookCallback = async (input) => {
    if (input.hook_event_name !== 'PostToolUse') return {}
    if (input.tool_name === 'WebSearch') {
      const n = record(input.tool_response).searchCount
      if (typeof n === 'number' && Number.isInteger(n) && n > 0) ts.addSearches(n)
    }
    if (untrustedInputs.has(input.tool_name)) ts.markUntrusted()
    return {}
  }

  const hooks: Partial<Record<HookEvent, HookCallbackMatcher[]>> = {
    PreToolUse: [{ hooks: [preToolUse] }],
    PostToolUse: [{ hooks: [postToolUse] }],
  }

  if (branches.contextDelivery === 'session-start' && ctx.profileContext !== '') {
    const sessionStart: HookCallback = async (input) => {
      if (input.hook_event_name !== 'SessionStart' || (input.source !== 'startup' && input.source !== 'compact')) return {}
      return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: ctx.profileContext } }
    }
    hooks.SessionStart = [{ matcher: 'startup|compact', hooks: [sessionStart] }]
  }

  if (branches.modelSwitchSignal === 'postModelSwitchHook') {
    const postModelSwitch: HookCallback = async (input) => {
      if (input.hook_event_name === 'PostModelSwitch') ctx.emit({ type: 'model_switched', from: input.from_model, to: input.to_model })
      return {}
    }
    hooks.PostModelSwitch = [{ hooks: [postModelSwitch] }]
  }
  return hooks
}

function deny(reason: string): HookJSONOutput {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
}

function record(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {}
}
