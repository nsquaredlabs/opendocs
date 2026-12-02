// Keep fetch_url from reaching private networks (prompt-injected pages could try).
import dns from 'node:dns/promises'
import net from 'node:net'

function isPrivate(ip: string) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number)
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
  }
  const v = ip.toLowerCase()
  return v === '::1' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80') || v.startsWith('::ffff:127.') || v.startsWith('::ffff:10.') || v.startsWith('::ffff:192.168.')
}

export async function assertPublicUrl(url: string) {
  if (process.env.OPENDOCS_FETCH_PRIVATE === 'true') return
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '')
  const addrs = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map(a => a.address)
  if (addrs.some(isPrivate)) throw new Error('refusing to fetch a private-network address (set OPENDOCS_FETCH_PRIVATE=true to allow)')
}
