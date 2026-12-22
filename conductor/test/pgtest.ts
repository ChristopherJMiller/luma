import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import pg from 'pg'

// A throwaway Postgres for the conductor's tests, like Core's storetest: a
// fresh cluster per call, serving TLS only on 127.0.0.1 (a throwaway
// self-signed certificate; plain TCP is rejected by pg_hba), with only the
// `-- +goose Up` section of Core's migration applied and the conductor role
// granted exactly what Core's GrantConductor grants. Needs initdb, pg_ctl and
// openssl on PATH (`nix develop`).

const MIGRATION = resolve(import.meta.dirname, '../../core/internal/store/migrations/0001_init.sql')
const SUPERUSER = 'postgres'
const CONDUCTOR_ROLE = 'luma_conductor'
const DATABASE = 'luma'

export interface TestPg {
  /** C6's PG variables for the conductor role, over TLS (PGSSLMODE=require). */
  env: NodeJS.ProcessEnv
  /** A superuser client on the unix socket, for setup and checks. */
  admin: pg.Client
  stop(): Promise<void>
}

export async function startPg(): Promise<TestPg> {
  const dir = mkdtempSync(join(tmpdir(), 'luma-pgtest-'))
  const data = join(dir, 'data')
  const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { stdio: 'pipe' })
  try {
    run('initdb', ['-D', data, '-U', SUPERUSER, '--auth=trust', '-E', 'UTF8', '--no-sync'])
    const crt = join(dir, 'server.crt')
    const key = join(dir, 'server.key')
    run('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-keyout', key, '-out', crt])
    chmodSync(key, 0o600)
    const hba = join(dir, 'pg_hba.conf')
    writeFileSync(hba, ['local all all trust', 'hostssl all all 127.0.0.1/32 trust', 'hostnossl all all 127.0.0.1/32 reject', ''].join('\n'))
    const port = await freePort()
    const opts = [
      `-p ${port}`,
      `-k ${dir}`,
      '-c listen_addresses=127.0.0.1',
      '-c fsync=off',
      '-c ssl=on',
      `-c ssl_cert_file=${crt}`,
      `-c ssl_key_file=${key}`,
      `-c hba_file=${hba}`,
    ].join(' ')
    run('pg_ctl', ['start', '-w', '-t', '60', '-D', data, '-l', join(dir, 'log'), '-o', opts])

    const setup = new pg.Client({ host: dir, port, user: SUPERUSER, database: 'postgres' })
    await setup.connect()
    await setup.query(`create database ${DATABASE}`)
    await setup.query(`create role ${CONDUCTOR_ROLE} login`)
    await setup.end()

    const admin = new pg.Client({ host: dir, port, user: SUPERUSER, database: DATABASE })
    await admin.connect()
    await admin.query(upSection(readFileSync(MIGRATION, 'utf8')))
    const seq = (await admin.query<{ seq: string }>(`select pg_get_serial_sequence('sdk_transcript_entries', 'seq') as seq`)).rows[0]!.seq
    for (const q of [
      `revoke all on database ${DATABASE} from public`,
      'revoke all on schema public from public',
      `grant connect on database ${DATABASE} to ${CONDUCTOR_ROLE}`,
      `grant usage on schema public to ${CONDUCTOR_ROLE}`,
      `grant select, insert, delete on sdk_transcript_entries to ${CONDUCTOR_ROLE}`,
      `grant usage on sequence ${seq} to ${CONDUCTOR_ROLE}`,
    ]) {
      await admin.query(q)
    }

    return {
      env: {
        PGHOST: '127.0.0.1',
        PGPORT: String(port),
        PGDATABASE: DATABASE,
        PGUSER: CONDUCTOR_ROLE,
        PGPASSWORD: 'synthetic-pg-password', // trust auth: never checked
        PGSSLMODE: 'require',
      },
      admin,
      stop: async () => {
        await admin.end().catch(() => {})
        try {
          run('pg_ctl', ['stop', '-m', 'immediate', '-D', data])
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      },
    }
  } catch (e) {
    try {
      run('pg_ctl', ['stop', '-m', 'immediate', '-D', data])
    } catch {
      // never started
    }
    rmSync(dir, { recursive: true, force: true })
    throw e
  }
}

/** The text between `-- +goose Up` and `-- +goose Down`. */
function upSection(sql: string): string {
  const up = sql.indexOf('-- +goose Up')
  const down = sql.indexOf('-- +goose Down')
  if (up < 0 || down < up) throw new Error('pgtest: the migration has no goose Up/Down sections')
  return sql.slice(up, down)
}

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createServer()
    s.once('error', fail)
    s.listen(0, '127.0.0.1', () => {
      const a = s.address()
      s.close(() => (typeof a === 'object' && a ? ok(a.port) : fail(new Error('pgtest: no port'))))
    })
  })
}
