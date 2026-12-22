import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { mapError } from '../src/errors'

const BINDING = readFileSync(resolve(import.meta.dirname, '../../protocol/fixtures/binding-error.txt'), 'utf8').trim()

describe('mapError', () => {
  it('maps Spike S11: 429, 529, the workspace limit and the binding text', () => {
    expect(mapError({ status: 429, sdkError: 'rate_limit', message: 'API Error: Request rejected (429) · Rate limit exceeded' })).toEqual({
      code: 'rate_limited',
      retryable: true,
    })
    expect(mapError({ status: 529, sdkError: 'server_error', message: 'API Error: 529 Overloaded. This is a server-side issue, usually temporary' })).toEqual({
      code: 'overloaded',
      retryable: true,
    })
    expect(
      mapError({
        status: 400,
        sdkError: 'unknown',
        message: 'API Error: 400 You have reached your specified workspace API usage limits. You will regain access on 2026-11-01 at 00:00 UTC.',
      }),
    ).toEqual({ code: 'budget_exhausted', retryable: false })
    expect(mapError({ status: 400, message: `API Error: 400 messages.1.content.0: thinking block is ${BINDING} (synthetic)` })).toEqual({
      code: 'upstream_error',
      retryable: true,
      detail: 'thinking_binding',
    })
  })

  it('a message without the binding text has no detail', () => {
    expect(mapError({ status: 400, message: 'API Error: 400 messages.1: invalid content' })).toEqual({ code: 'upstream_error', retryable: true })
    expect(mapError({})).toEqual({ code: 'upstream_error', retryable: true })
  })

  it('the SDK error alone is enough without a status', () => {
    expect(mapError({ sdkError: 'rate_limit' })).toEqual({ code: 'rate_limited', retryable: true })
    expect(mapError({ sdkError: 'overloaded' })).toEqual({ code: 'overloaded', retryable: true })
  })

  it('a result that ran out of turns is an upstream error, not retryable', () => {
    expect(mapError({ resultSubtype: 'error_max_turns' })).toEqual({ code: 'upstream_error', retryable: false })
  })
})
