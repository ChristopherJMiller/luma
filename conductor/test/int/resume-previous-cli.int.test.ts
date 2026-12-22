import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it } from 'vitest'
import { FIXTURE_DIR, FIXTURE_ROOT, intSuite, newId, specFor } from './support'

const suite = intSuite()
// Every CLI transcript fixture (make transcript-fixture): the previous CLIs' and the pinned one's.
const fixtures = readdirSync(FIXTURE_DIR).filter((f) => /^cli-.+\.jsonl$/.test(f))

describe('resume-previous-cli', { timeout: 120_000 }, () => {
  it('there is a fixture', () => {
    expect(fixtures.length).toBeGreaterThan(0)
  })

  it.each(fixtures)('resumes %s from the store, and a turn succeeds', async (file) => {
    const entries: SessionStoreEntry[] = readFileSync(join(FIXTURE_DIR, file), 'utf8')
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => JSON.parse(l))
    const sid = (entries.find((e) => typeof (e as { sessionId?: unknown }).sessionId === 'string') as unknown as { sessionId: string }).sessionId
    await suite.store().append({ projectKey: FIXTURE_ROOT, sessionId: sid }, entries)
    const { rig } = await suite.setup({ prev: [{ text: 'Welcome back.' }] })
    const h = rig.host(specFor({ root: FIXTURE_ROOT, session: newId(), resume: { sdk_session_id: sid } }))
    await h.open()
    const { events, result } = await rig.turn(h, 'Are you still there? [[fake:prev]]')
    expect(events.map((e) => e.type)).not.toContain('error')
    expect(result.content).toEqual([{ type: 'text', text: 'Welcome back.' }])
  })
})
