import type { PoolConfig } from 'pg'

/**
 * node-postgres has no verify-ca: it checks the host name whenever it checks
 * the chain. `prefer` is taken as `require` (the chart never relies on a
 * plaintext fallback).
 */
const SSL: Record<string, PoolConfig['ssl']> = {
  disable: false,
  prefer: { rejectUnauthorized: false },
  require: { rejectUnauthorized: false },
  'verify-full': { rejectUnauthorized: true },
}

const DEFAULT_DATABASE = 'luma'

/**
 * The conductor's pool config from C6's PG variables. It is never a
 * connectionString (so no value is parsed out of a URL), and it reads only
 * env: node-postgres's own PG* fallbacks never apply, because every field is
 * set. Errors name the variable, never its value.
 */
export function pgConfigFromEnv(env: NodeJS.ProcessEnv): PoolConfig {
  const problems: string[] = []
  const required = (name: string): string => {
    const v = env[name] ?? ''
    if (v === '') problems.push(`${name} is required`)
    return v
  }
  const host = required('PGHOST')
  const portText = required('PGPORT')
  const port = Number(portText)
  if (portText !== '' && !(Number.isInteger(port) && port >= 1 && port <= 65535)) problems.push('PGPORT must be a port number')
  const database = env.PGDATABASE || DEFAULT_DATABASE
  const user = required('PGUSER')
  const password = required('PGPASSWORD')
  const mode = required('PGSSLMODE')
  if (mode !== '' && !Object.hasOwn(SSL, mode)) problems.push('PGSSLMODE must be disable, prefer, require or verify-full')
  if (problems.length > 0) throw new Error(`conductor database config: ${problems.join('; ')}`)
  return { host, port, database, user, password, ssl: SSL[mode] }
}
