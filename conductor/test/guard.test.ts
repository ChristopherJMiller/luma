import { describe, expect, it } from 'vitest'
import { checkFetchUrl } from '../src/guard'

describe('checkFetchUrl', () => {
  const denied: [string, string, string[]?][] = [
    ['https://10.96.0.1/', 'ip_literal'],
    ['https://192.168.0.1/', 'ip_literal'],
    ['https://[::1]/', 'ip_literal'],
    ['https://[fd00::1]/', 'ip_literal'],
    ['http://2130706433/', 'ip_literal'],
    ['http://0x7f.1/', 'ip_literal'],
    ['http://017700000001/', 'ip_literal'],
    ['http://127.1/', 'ip_literal'],
    ['https://127.0.0.1./', 'ip_literal'],
    ['https://luma-core-internal:8081/', 'port'],
    ['https://luma-core-internal/', 'single_label'],
    ['https://localhost:9091/', 'port'],
    ['https://localhost/', 'localhost'],
    ['https://grafana.localhost/', 'localhost'],
    ['https://a.svc/', 'internal_suffix'],
    ['https://x.cluster.local/', 'internal_suffix'],
    ['https://printer.local/', 'internal_suffix'],
    ['https://metadata.google.internal/', 'internal_suffix'],
    ['https://user@example.com/', 'userinfo'],
    ['https://user:pw@example.com/', 'userinfo'],
    ['file:///proc/self/environ', 'scheme'],
    ['ftp://example.com/', 'scheme'],
    ['javascript:alert(1)', 'scheme'],
    ['https://example.com:8443/', 'port'],
    ['http://example.com:443/', 'port'],
    ['https://home.chrismiller.xyz/', 'our_domain', ['chrismiller.xyz']],
    ['https://chrismiller.xyz./', 'our_domain', ['chrismiller.xyz']],
    ['https://localhost./', 'localhost'],
    ['https://api.anthropic.com/v1/messages', 'anthropic_api'],
    ['https://API.Anthropic.com./api/web/domain_info?domain=x', 'anthropic_api'],
    ['https://eu.api.anthropic.com/', 'anthropic_api'],
    ['not a url', 'invalid'],
    ['', 'invalid'],
  ]
  for (const [url, reason, deny] of denied) {
    it(`${url || '(empty)'} is ${reason}`, () => {
      expect(checkFetchUrl(url, deny ?? [])).toEqual({ ok: false, reason })
    })
  }

  it('ordinary pages are ok, docs.anthropic.com included', () => {
    for (const url of ['https://example.com/a?b=1', 'https://docs.anthropic.com/', 'http://example.com:80/', 'https://example.com:443/x', 'https://notchrismiller.xyz/']) {
      expect(checkFetchUrl(url, ['chrismiller.xyz']), url).toEqual({ ok: true })
    }
  })

  it('a deny domain matches its subdomains, not a longer name that ends with it', () => {
    expect(checkFetchUrl('https://a.b.internal.example/', ['internal.example'])).toEqual({ ok: false, reason: 'our_domain' })
    expect(checkFetchUrl('https://notinternal.example/', ['internal.example'])).toEqual({ ok: true })
  })
})
