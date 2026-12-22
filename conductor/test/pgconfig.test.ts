import { describe, expect, it } from 'vitest'
import { pgConfigFromEnv } from '../src/pgconfig'

const PG = {
  PGHOST: 'luma-db-rw',
  PGPORT: '5432',
  PGDATABASE: 'luma',
  PGUSER: 'luma_conductor',
  PGPASSWORD: 'synthetic-pg-password',
  PGSSLMODE: 'require',
}

describe('pgConfigFromEnv', () => {
  it('pgConfigFromEnv maps require to rejectUnauthorized false', () => {
    const c = pgConfigFromEnv(PG)
    expect(c).toEqual({
      host: 'luma-db-rw',
      port: 5432,
      database: 'luma',
      user: 'luma_conductor',
      password: 'synthetic-pg-password',
      ssl: { rejectUnauthorized: false },
    })
    expect(c.connectionString).toBeUndefined()
  })

  it('maps every PGSSLMODE the chart can set', () => {
    for (const [mode, ssl] of [
      ['disable', false],
      ['prefer', { rejectUnauthorized: false }],
      ['require', { rejectUnauthorized: false }],
      ['verify-full', { rejectUnauthorized: true }],
    ] as const) {
      expect(pgConfigFromEnv({ ...PG, PGSSLMODE: mode }).ssl, mode).toEqual(ssl)
    }
  })

  it('refuses a mode it cannot honour', () => {
    // verify-ca checks the chain but not the host name; node-postgres has no such mode.
    for (const mode of ['verify-ca', 'allow', 'REQUIRE', '']) {
      expect(() => pgConfigFromEnv({ ...PG, PGSSLMODE: mode }), mode).toThrow(/PGSSLMODE/)
    }
  })

  it('PGDATABASE defaults to luma, as Core', () => {
    const { PGDATABASE: _, ...env } = PG
    expect(pgConfigFromEnv(env).database).toBe('luma')
  })

  it('names every missing variable, and never the password', () => {
    let msg = ''
    try {
      pgConfigFromEnv({ PGPASSWORD: 'synthetic-pg-password', PGPORT: '99999' })
    } catch (e) {
      msg = (e as Error).message
    }
    for (const name of ['PGHOST', 'PGPORT', 'PGUSER', 'PGSSLMODE']) expect(msg).toContain(name)
    expect(msg).not.toContain('synthetic-pg-password')
    expect(() => pgConfigFromEnv({ ...PG, PGPASSWORD: '' })).toThrow(/PGPASSWORD/)
  })

  it('never reads process.env', () => {
    const saved = { ...process.env }
    try {
      process.env.PGHOST = 'from-process-env'
      expect(() => pgConfigFromEnv({})).toThrow(/PGHOST/)
    } finally {
      process.env = saved
    }
  })
})
