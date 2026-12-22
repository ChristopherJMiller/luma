import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import pg from 'pg'
import type { Logger } from 'pino'
import { ConversationHost } from './host'
import { CoreLink } from './link'
import { newLogger } from './log'
import { MemoryMcpServer } from './mcp/server'
import { createMetrics, type Metrics } from './metrics'
import { pgConfigFromEnv } from './pgconfig'
import { HostPool } from './pool'
import { PgSessionStore } from './sessionstore/pg'
import { loadSite } from './site'

const METRICS_PORT = 9091
const RSS_EVERY_MS = 15_000

/**
 * S34: TMPDIR (mode 0700) with no claude-resume-* dir left in it. A container
 * restart keeps the emptyDir, so a killed process's store-resume copies,
 * each a transcript, would otherwise stay.
 */
export function prepareTmpDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  for (const d of readdirSync(dir)) {
    if (d.startsWith('claude-resume-')) rmSync(join(dir, d), { recursive: true, force: true })
  }
}

/** Resident memory of this process's CLI children (VmRSS, summed), in bytes. */
export function cliRssBytes(cliPath: string, parent = process.pid): number {
  let total = 0
  for (const p of readdirSync('/proc')) {
    if (!/^\d+$/.test(p)) continue
    try {
      const stat = readFileSync(`/proc/${p}/stat`, 'utf8')
      if (Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]) !== parent) continue
      if (readFileSync(`/proc/${p}/cmdline`, 'utf8').split('\0')[0] !== cliPath) continue
      const kb = /^VmRSS:\s+(\d+) kB$/m.exec(readFileSync(`/proc/${p}/status`, 'utf8'))?.[1]
      if (kb) total += Number(kb) * 1024
    } catch {
      // gone
    }
  }
  return total
}

function positiveInt(env: NodeJS.ProcessEnv, name: string, dflt: number): number {
  const raw = env[name]
  if (raw === undefined || raw === '') return dflt
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a positive integer`)
  return n
}

export interface Conductor {
  link: CoreLink
  pool: HostPool
  metrics: Metrics
  http: Server
  stop(): Promise<void>
}

/** C6's conductor: the pool, its link to Core, the memory server, and /healthz, /readyz and /metrics. */
export async function start(env: NodeJS.ProcessEnv, o: { log?: Logger; metricsPort?: number } = {}): Promise<Conductor> {
  const log = o.log ?? newLogger()
  const site = loadSite(env, 'interactive')
  const coreUrl = env.LUMA_CORE_URL ?? 'ws://luma-core-internal:8081/internal/v1/conductor'
  const tokenFile = env.LUMA_CORE_TOKEN_FILE ?? '/var/run/secrets/luma/core/token'
  const maxHosts = positiveInt(env, 'LUMA_MAX_HOSTS', 4)
  const idleMs = positiveInt(env, 'LUMA_IDLE_MINUTES', 10) * 60_000
  const pkg = createRequire(import.meta.url)('../package.json') as { version: string; dependencies: Record<string, string> }

  prepareTmpDir(site.tmpDir)
  const db = new pg.Pool(pgConfigFromEnv(env))
  const store = new PgSessionStore(db)
  const metrics = createMetrics()

  let link: CoreLink | null = null
  const rpc = {
    memory: (...a: Parameters<CoreLink['memory']>) => (link ? link.memory(...a) : Promise.reject(new Error('core link is down'))),
  }
  const mcp = new MemoryMcpServer(rpc, { host: '127.0.0.1', port: 0 })
  await mcp.start()
  let mcpListening = true

  const pool = new HostPool({
    max: maxHosts,
    idleMs,
    dataDir: site.dataDir,
    store,
    factory: (spec) => {
      const io = (link as CoreLink).hostDeps(spec.session_id)
      return new ConversationHost(spec, { site, store, mcp, emit: io.emit, onState: io.onState, metrics })
    },
  })
  link = new CoreLink(coreUrl, tokenFile, {
    pool,
    log,
    hello: {
      conductor_version: pkg.version,
      sdk_version: pkg.dependencies['@anthropic-ai/claude-agent-sdk'] as string,
      cli_version: pkg.dependencies['@anthropic-ai/claude-code'] as string,
      max_hosts: maxHosts,
    },
  })

  const http = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]
    if (path === '/healthz') {
      res.writeHead(200).end('ok')
    } else if (path === '/readyz') {
      const ready = (link as CoreLink).up && mcpListening
      res.writeHead(ready ? 200 : 503).end(ready ? 'ok' : 'not ready')
    } else if (path === '/metrics') {
      metrics.registry.metrics().then(
        (body) => res.writeHead(200, { 'content-type': metrics.registry.contentType }).end(body),
        () => res.writeHead(500).end(),
      )
    } else {
      res.writeHead(404).end()
    }
  })
  await new Promise<void>((ok) => http.listen(o.metricsPort ?? METRICS_PORT, ok))

  const rss = setInterval(() => metrics.cliRssBytes.set(cliRssBytes(site.cliPath)), RSS_EVERY_MS)
  rss.unref()
  link.connect()
  log.info({ max_hosts: maxHosts, idle_minutes: idleMs / 60_000 }, 'conductor started')

  let stopping: Promise<void> | null = null
  return {
    link,
    pool,
    metrics,
    http,
    stop: () => {
      stopping ??= (async () => {
        clearInterval(rss)
        pool.stop()
        await pool.closeAll('shutdown')
        ;(link as CoreLink).stop()
        mcpListening = false
        await mcp.stop()
        await new Promise((ok) => http.close(ok))
        await db.end()
      })()
      return stopping
    },
  }
}

if (import.meta.main) {
  const log = newLogger()
  start(process.env, { log }).then(
    (c) => {
      for (const sig of ['SIGTERM', 'SIGINT'] as const) {
        process.once(sig, () => {
          log.info({ signal: sig }, 'conductor stopping')
          c.stop().then(
            () => process.exit(0),
            () => process.exit(1),
          )
        })
      }
    },
    (e: unknown) => {
      // Startup errors name variables, never values (loadSite, pgConfigFromEnv).
      log.error({ err: e instanceof Error ? e.message : 'unknown' }, 'conductor failed to start')
      process.exit(1)
    },
  )
}
