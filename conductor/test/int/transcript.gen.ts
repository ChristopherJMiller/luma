// `make transcript-fixture`: drives the pinned CLI through the real host
// against fakeanthropic with a scripted, synthetic conversation (a reply, a
// remember round, a clean close that writes cost-state), and writes the
// store's entries as test/fixtures/transcripts/cli-<cli version>.jsonl.
// resume-previous-cli.int.test.ts resumes every fixture there, so a CLI bump
// keeps the previous CLI's transcript resumable.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SessionKey, SessionStore, SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk'
import { expect, it } from 'vitest'
import { FIXTURE_DIR, FIXTURE_ROOT, Fake, newId, REPO_ROOT, Rig, removeDir, specFor, tempDir } from './support'

class RecordingStore implements SessionStore {
  readonly rows: { key: SessionKey; entry: SessionStoreEntry }[] = []
  async append(key: SessionKey, entries: SessionStoreEntry[]): Promise<void> {
    for (const entry of entries) this.rows.push({ key, entry })
  }
  async load(key: SessionKey): Promise<SessionStoreEntry[] | null> {
    const rows = this.rows.filter((r) => r.key.projectKey === key.projectKey && r.key.sessionId === key.sessionId && !r.key.subpath)
    return rows.length > 0 ? rows.map((r) => r.entry) : null
  }
}

it('writes the CLI transcript fixture', { timeout: 120_000 }, async () => {
  const cli = JSON.parse(readFileSync(join(REPO_ROOT, 'conductor/package.json'), 'utf8')).dependencies['@anthropic-ai/claude-code']
  const dir = tempDir('fixture')
  const fake = await Fake.start(join(dir, 'fake'), {
    fx: [{ text: 'Hello. How can I help?' }, { tool_uses: [{ name: 'mcp__luma__remember', input: { fact: 'Likes kites.' } }] }, { text: 'Saved that you like kites.' }],
  })
  const store = new RecordingStore()
  const rig = await Rig.start({ fake, store, dataDir: join(dir, 'data') })
  try {
    const h = rig.host(specFor({ root: FIXTURE_ROOT, session: newId() }))
    await h.open()
    await rig.turn(h, 'Hello [[fake:fx]]')
    await rig.turn(h, 'Please remember that I like kites [[fake:fx]]')
    const sid = h.sdkSessionId
    await h.close('idle')
    const main = store.rows.filter((r) => r.key.projectKey === FIXTURE_ROOT && r.key.sessionId === sid && !r.key.subpath).map((r) => r.entry)
    expect(main.some((e) => e.type === 'cost-state')).toBe(true)
    mkdirSync(FIXTURE_DIR, { recursive: true })
    writeFileSync(join(FIXTURE_DIR, `cli-${cli}.jsonl`), main.map((e) => JSON.stringify(e)).join('\n') + '\n')
  } finally {
    await rig.cleanup()
    await fake.stop()
    removeDir(dir)
  }
})
