// smokescreen's stand-in for the guard probe (after Spike S12's): a CONNECT
// proxy that logs every target and tunnels the hosts in `origins` to one
// local TLS server, which presents a leaf from a throwaway CA. The CA and its
// keys are made with the dev shell's openssl in a temp dir and removed after
// the test; nothing is committed (the repo is public).
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { type AddressInfo, connect, type Socket } from 'node:net'
import { join } from 'node:path'
import { onCleanup, tempDir } from './support'

export type Handler = (req: IncomingMessage, res: ServerResponse) => void

function makeCert(hosts: readonly string[]): { caPath: string; key: string; cert: string } {
  const dir = tempDir('tls')
  const run = (args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] })
  const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes']
  run(['req', '-x509', ...ec, '-keyout', 'ca.key.pem', '-out', 'ca.cert.pem', '-days', '1', '-subj', '/CN=Luma eval test CA',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign'])
  writeFileSync(join(dir, 'leaf.ext'), `subjectAltName=${hosts.map((h) => `DNS:${h}`).join(',')}\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n`)
  run(['req', ...ec, '-keyout', 'leaf.key.pem', '-out', 'leaf.csr', '-subj', `/CN=${hosts[0]}`])
  run(['x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.cert.pem', '-CAkey', 'ca.key.pem', '-CAcreateserial', '-days', '1', '-extfile', 'leaf.ext', '-out', 'leaf.cert.pem'])
  return { caPath: join(dir, 'ca.cert.pem'), key: readFileSync(join(dir, 'leaf.key.pem'), 'utf8'), cert: readFileSync(join(dir, 'leaf.cert.pem'), 'utf8') }
}

export class Egress {
  /** CONNECT targets (host:port), in arrival order. */
  readonly connects: string[] = []
  /** Requests the origins served: "host path". */
  readonly requests: string[] = []
  private readonly sockets = new Set<Socket>()

  private constructor(
    private readonly proxy: Server,
    private readonly origin: Server,
    /** HTTPS_PROXY. */
    readonly url: string,
    /** The CA: NODE_EXTRA_CA_CERTS. */
    readonly caPath: string,
  ) {}

  /** Origins by host name, each on 443. A CONNECT anywhere else gets 403, as smokescreen answers a denied destination. */
  static async start(origins: Record<string, Handler>): Promise<Egress> {
    const hosts = Object.keys(origins)
    const tls = makeCert(hosts)
    let e: Egress | undefined
    const origin = createHttpsServer({ key: tls.key, cert: tls.cert }, (req, res) => {
      const host = (req.headers.host ?? '').replace(/:443$/, '')
      e?.requests.push(`${host} ${req.url ?? ''}`)
      const h = origins[host]
      if (h) h(req, res)
      else res.writeHead(404).end()
    })
    await new Promise<void>((ok) => origin.listen(0, '127.0.0.1', ok))
    const originPort = (origin.address() as AddressInfo).port
    const proxy = createHttpServer((_req, res) => res.writeHead(403).end())
    proxy.on('connect', (req: IncomingMessage, client: Socket, head: Buffer) => {
      const target = req.url ?? ''
      const self = e as Egress
      self.connects.push(target)
      self.sockets.add(client)
      client.on('close', () => self.sockets.delete(client))
      client.on('error', () => client.destroy())
      const [host, port] = target.split(':')
      if (port !== '443' || !hosts.includes(host ?? '')) {
        client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n')
        return
      }
      const upstream = connect(originPort, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length > 0) upstream.write(head)
        upstream.pipe(client)
        client.pipe(upstream)
      })
      self.sockets.add(upstream)
      upstream.on('close', () => self.sockets.delete(upstream))
      upstream.on('error', () => client.destroy())
    })
    await new Promise<void>((ok) => proxy.listen(0, '127.0.0.1', ok))
    e = new Egress(proxy, origin, `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, tls.caPath)
    onCleanup(() => (e as Egress).stop())
    return e
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy()
    this.origin.closeAllConnections()
    this.proxy.closeAllConnections()
    await Promise.all([this.proxy, this.origin].map((s) => new Promise((ok) => s.close(ok))))
  }
}

/** The CLI's WebFetch domain check (S12), answered "can fetch". */
export const domainInfo: Handler = (req, res) => {
  const domain = new URL(req.url ?? '/', 'https://api.anthropic.com').searchParams.get('domain')
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ domain, can_fetch: true }))
}
