import type { SessionKey, SessionStore, SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk'
import type pg from 'pg'

export interface PgSessionStoreOptions {
  /** Called after a batch is written (it is loadable by then). */
  onAppend?: (key: SessionKey, entries: SessionStoreEntry[]) => void
}

/**
 * The Agent SDK's transcript mirror, in Core's sdk_transcript_entries
 * (P5, P6, P18). projectKey is the conversation tree's root id, so a tree is
 * one projectKey and deleteProject removes it. The conductor role holds
 * select, insert and delete on this one table (Core's GrantConductor).
 *
 * There is no listSessions or listSessionSummaries (#268): Core, not the SDK,
 * lists conversations.
 */
export class PgSessionStore implements SessionStore {
  /** Each key's pending appends, chained so they commit in call order. */
  private readonly tails = new Map<string, Promise<unknown>>()

  constructor(
    private readonly pool: pg.Pool,
    private readonly opts: PgSessionStoreOptions = {},
  ) {}

  /**
   * Writes one batch in one statement, in order: seq follows the batch, and a
   * uuid already stored for the key is skipped (the SDK retries batches).
   * Entries without a uuid are always appended. Batches for one key commit in
   * append-call order, even when the SDK has several in flight.
   */
  append(key: SessionKey, entries: SessionStoreEntry[]): Promise<void> {
    const id = keyId(key)
    const prev = this.tails.get(id) ?? Promise.resolve()
    const run = prev.catch(() => {}).then(() => this.insert(key, entries))
    const tail = run.catch(() => {})
    this.tails.set(id, tail)
    void tail.then(() => {
      if (this.tails.get(id) === tail) this.tails.delete(id)
    })
    return run
  }

  private async insert(key: SessionKey, entries: SessionStoreEntry[]): Promise<void> {
    if (entries.length === 0) return
    const uuids = entries.map((e) => (typeof e.uuid === 'string' && e.uuid !== '' ? e.uuid : null))
    const texts = entries.map((e) => JSON.stringify(e))
    await this.pool.query(
      `insert into sdk_transcript_entries (project_key, session_id, subpath, uuid, entry)
       select $1, $2, $3, t.uuid, t.entry
         from unnest($4::text[], $5::text[]) with ordinality as t(uuid, entry, ord)
        order by t.ord
       on conflict (project_key, session_id, subpath, uuid) where uuid is not null do nothing`,
      [key.projectKey, key.sessionId, key.subpath ?? '', uuids, texts],
    )
    this.opts.onAppend?.(key, entries)
  }

  /** Every entry of one transcript in seq order, or null when it has none. */
  async load(key: SessionKey): Promise<SessionStoreEntry[] | null> {
    const r = await this.pool.query<{ entry: string }>(
      `select entry from sdk_transcript_entries
        where project_key = $1 and session_id = $2 and subpath = $3
        order by seq`,
      [key.projectKey, key.sessionId, key.subpath ?? ''],
    )
    return r.rows.length === 0 ? null : r.rows.map((row) => JSON.parse(row.entry) as SessionStoreEntry)
  }

  /** One sdk session: its main transcript and every subpath, or one subpath when the key names it. */
  async delete(key: SessionKey): Promise<void> {
    if (key.subpath) {
      await this.pool.query(`delete from sdk_transcript_entries where project_key = $1 and session_id = $2 and subpath = $3`, [
        key.projectKey,
        key.sessionId,
        key.subpath,
      ])
      return
    }
    await this.pool.query(`delete from sdk_transcript_entries where project_key = $1 and session_id = $2`, [key.projectKey, key.sessionId])
  }

  /** The session's subagent transcripts (never the main one), sorted. */
  async listSubkeys(key: { projectKey: string; sessionId: string }): Promise<string[]> {
    const r = await this.pool.query<{ subpath: string }>(
      `select distinct subpath from sdk_transcript_entries
        where project_key = $1 and session_id = $2 and subpath <> ''
        order by subpath`,
      [key.projectKey, key.sessionId],
    )
    return r.rows.map((row) => row.subpath)
  }

  /** Every row of a tree (a purge). */
  async deleteProject(projectKey: string): Promise<void> {
    await this.pool.query(`delete from sdk_transcript_entries where project_key = $1`, [projectKey])
  }
}

function keyId(k: SessionKey): string {
  return JSON.stringify([k.projectKey, k.sessionId, k.subpath ?? ''])
}
