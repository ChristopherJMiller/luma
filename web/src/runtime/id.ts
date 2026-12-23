/**
 * A random v4 UUID, for client ids. `crypto.randomUUID` exists only in a
 * secure context, and a plain-http page on any host but localhost is not one
 * (the e2e cluster's `http://luma.e2e.test`, a dev box on the LAN);
 * `crypto.getRandomValues` works everywhere.
 */
export function newId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16))
  b[6] = (b[6]! & 0x0f) | 0x40 // version 4
  b[8] = (b[8]! & 0x3f) | 0x80 // RFC 9562 variant
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}
