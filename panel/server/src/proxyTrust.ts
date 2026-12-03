import { BlockList, isIP } from 'node:net';
import { isLoopbackHost } from './host-guard.js';

export function buildTrustedProxyList(entries: string[]): BlockList {
  const list = new BlockList();
  for (const entry of entries) {
    const [addr, bits] = entry.split('/');
    const type = isIP(addr) === 6 ? 'ipv6' : isIP(addr) === 4 ? 'ipv4' : null;
    if (!type) continue;
    try {
      if (bits === undefined) list.addAddress(addr, type);
      else list.addSubnet(addr, Number(bits), type);
    } catch {
      /* 写错的条目忽略 */
    }
  }
  return list;
}

export function normalizePeerIp(remoteAddress: string | undefined | null): string {
  return (remoteAddress || '?').replace(/^::ffff:/, '');
}

export function isTrustedProxyPeer(remoteAddress: string | undefined | null, trusted: BlockList | null): boolean {
  const peer = normalizePeerIp(remoteAddress);
  if (isLoopbackHost(peer)) return true;
  const ipVer = isIP(peer);
  if (ipVer === 0 || !trusted) return false;
  return trusted.check(peer, ipVer === 6 ? 'ipv6' : 'ipv4');
}

function rightmostHeaderHop(raw: string | string[] | undefined): string {
  const joined = Array.isArray(raw) ? raw.join(',') : raw || '';
  const hops = joined
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return hops.length ? hops[hops.length - 1] : '';
}

/**
 * Determine whether the incoming request arrived over HTTPS.
 * - Direct TLS (socket.encrypted) is always trusted.
 * - X-Forwarded-Proto is honored ONLY when the direct peer is a trusted proxy
 *   (loopback, Docker proxy subnet, or WOC_TRUSTED_PROXIES), using the rightmost hop
 *   added by the nearest trusted proxy (matching resolveClientIp / loginSource).
 * - Never relies on Fastify's req.protocol when trustProxy: true, because that blindly
 *   trusts client-supplied X-Forwarded-Proto headers from untrusted peers.
 */
export function isHttpsFromRequest(
  socket: { remoteAddress?: string; encrypted?: boolean } | undefined | null,
  headers: Record<string, any> | undefined | null,
  trusted: BlockList | null,
): boolean {
  if (socket?.encrypted) return true;
  if (!isTrustedProxyPeer(socket?.remoteAddress, trusted)) return false;
  const proto = rightmostHeaderHop(headers?.['x-forwarded-proto']).toLowerCase();
  return proto === 'https';
}

export function resolveClientIpWithTrusted(
  socket: { remoteAddress?: string } | undefined | null,
  headers: Record<string, any> | undefined | null,
  trusted: BlockList | null,
): { ip: string; peer: string; viaProxy: boolean } {
  const peer = normalizePeerIp(socket?.remoteAddress);
  const fromProxy = isTrustedProxyPeer(peer, trusted);
  const nearest = rightmostHeaderHop(headers?.['x-forwarded-for']);
  if (fromProxy && nearest) return { ip: nearest, peer, viaProxy: true };
  return { ip: peer, peer, viaProxy: false };
}
