import type { DomainValue } from './types.ts';
import { isIP } from 'node:net';

export function normalizeClientIp(value: DomainValue) {
  if (typeof value !== 'string') return null;
  const input = value.trim();
  const version = isIP(input);
  if (version === 4) return input.split('.').map((part: DomainValue) => String(Number(part))).join('.');
  if (version !== 6 || input.includes('%')) return null;

  let canonical: DomainValue;
  try {
    const hostname = new URL(`http://[${input}]/`).hostname;
    canonical = hostname.slice(1, -1);
  } catch {
    return null;
  }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (!mapped) return canonical;
  const high = Number.parseInt(mapped[1], 16), low = Number.parseInt(mapped[2], 16);
  return `${high >>> 8}.${high & 255}.${low >>> 8}.${low & 255}`;
}

export const canonicalClientIp = normalizeClientIp;

export const CLIENT_IP_AUTHORITY = Object.freeze({
  render: 'render_cf_connecting_ip_v1',
  direct: 'direct_socket_v1',
});

export function normalizeClientIpAuthority(value: DomainValue) {
  return Object.values(CLIENT_IP_AUTHORITY).includes(value) ? value : null;
}

export function clientIpContextForRequest(request: DomainValue, {
  trustRenderProxy = false,
  isRender = false,
}: DomainValue = {}) {
  const socketIp = normalizeClientIp(request?.ip);
  const usableSocketIp = socketIp && socketIp !== '0.0.0.0' && socketIp !== '::' ? socketIp : null;
  if (!(trustRenderProxy && isRender)) return {
    ip: socketIp || '0.0.0.0',
    authority: usableSocketIp && !isRender ? CLIENT_IP_AUTHORITY.direct : null,
  };

  const header = request?.headers?.['cf-connecting-ip'];
  const protectedIp = typeof header === 'string' ? normalizeClientIp(header) : null;
  const usableProtectedIp = protectedIp && protectedIp !== '0.0.0.0' && protectedIp !== '::' ? protectedIp : null;
  if (usableProtectedIp) return { ip: usableProtectedIp, authority: CLIENT_IP_AUTHORITY.render };

  return { ip: socketIp || '0.0.0.0', authority: null };
}

export function clientIpForRequest(request: DomainValue, {
  trustRenderProxy = false,
  isRender = false,
}: DomainValue = {}) {
  return clientIpContextForRequest(request, { trustRenderProxy, isRender }).ip;
}
