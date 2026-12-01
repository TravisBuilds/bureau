/**
 * SSRF guards for outbound clone-wake POSTs.
 * v1 allowlist: https://api2.cursor.sh/automations/webhook/<id> on port 443 only.
 * Resolve every address, reject any private/reserved IP, and pin those addresses
 * on the socket so a later DNS change cannot rebound to a private host.
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import { Agent, request } from 'undici';
import * as ipaddr from 'ipaddr.js';

export const WAKE_HOST = 'api2.cursor.sh';
export const WAKE_PATH_PREFIX = '/automations/webhook/';
export const WAKE_TIMEOUT_MS = 8000;

export type LookupAll = typeof dnsLookup;

export class WakeUrlError extends Error {
  constructor(public readonly code: string, message = code) {
    super(message);
    this.name = 'WakeUrlError';
  }
}

/** Test hooks. Production code leaves these as the defaults. Never point them at a secret. */
export const wakeIo: {
  lookup: LookupAll;
  transport: WakeTransport | null;
} = {
  lookup: dnsLookup,
  transport: null,
};

export type WakeTransport = (req: {
  url: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}) => Promise<{ status: number }>;

export function isPrivateOrReservedIp(ipString: string): boolean {
  try {
    const ip = ipString.startsWith('[') && ipString.endsWith(']')
      ? ipString.slice(1, -1)
      : ipString;
    const addr = ipaddr.process(ip);
    return addr.range() !== 'unicast';
  } catch {
    return true;
  }
}

/**
 * Parse and statically validate a Grok Bot routine webhook URL.
 * Does not perform DNS. Throws WakeUrlError with a short class code.
 */
export function parseWakeUrl(raw: string): URL {
  if (typeof raw !== 'string' || raw.trim().length < 16 || raw.trim().length > 2048) {
    throw new WakeUrlError('url_invalid');
  }
  const trimmed = raw.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new WakeUrlError('url_invalid');
  }
  if (url.protocol !== 'https:') throw new WakeUrlError('url_not_https');
  if (url.username || url.password) throw new WakeUrlError('url_userinfo');
  if (url.search || url.hash) throw new WakeUrlError('url_query');
  const host = url.hostname.replace(/\.$/, '').toLowerCase();
  if (host !== WAKE_HOST) throw new WakeUrlError('host_not_allowed');
  if (url.port && url.port !== '443') throw new WakeUrlError('url_port');
  const id = url.pathname.slice(WAKE_PATH_PREFIX.length);
  if (!url.pathname.startsWith(WAKE_PATH_PREFIX) || !/^[A-Za-z0-9._-]{8,200}$/.test(id)) {
    throw new WakeUrlError('url_path');
  }
  // Rebuild a canonical href so we never keep userinfo or a non-443 port.
  return new URL(`https://${WAKE_HOST}${url.pathname}`);
}

export function validateSenderKey(raw: unknown): string {
  if (typeof raw !== 'string') throw new WakeUrlError('key_invalid');
  const key = raw.trim();
  if (key.length < 16 || key.length > 1000) throw new WakeUrlError('key_invalid');
  if (/\s/.test(key)) throw new WakeUrlError('key_invalid');
  // Grok Bot routine webhook secrets may start with whsec_ (Standard Webhooks
  // / GitHub-style). Do not reject that prefix.
  return key;
}

export async function resolvePublicAddresses(
  hostname: string,
  lookup: LookupAll = wakeIo.lookup,
): Promise<Array<{ address: string; family: 4 | 6 }>> {
  let results: Array<{ address: string; family: number }>;
  try {
    results = await lookup(hostname, { all: true });
  } catch {
    throw new WakeUrlError('dns');
  }
  const addresses = (results || []).map((r) => ({
    address: r.address,
    family: r.family as 4 | 6,
  }));
  if (addresses.length === 0) throw new WakeUrlError('dns');
  for (const addr of addresses) {
    if (isPrivateOrReservedIp(addr.address)) throw new WakeUrlError('dns_private');
  }
  return addresses;
}

/** Validate the URL and resolve public IPs. Use at register time and again before send. */
export async function assertSafeWakeUrl(raw: string): Promise<{ url: URL; addresses: Array<{ address: string; family: 4 | 6 }> }> {
  const url = parseWakeUrl(raw);
  const addresses = await resolvePublicAddresses(url.hostname);
  return { url, addresses };
}

const defaultTransport: WakeTransport = async ({ url, headers, body, timeoutMs }) => {
  const parsed = parseWakeUrl(url);
  const addresses = await resolvePublicAddresses(parsed.hostname);
  const agent = new Agent({
    connect: {
      lookup(_hostname, options, callback) {
        if (options?.all) callback(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
      },
    },
  });
  try {
    // undici v7+ does not follow redirects by default (maxRedirections is not on request()).
    const res = await request(parsed.href, {
      method: 'POST',
      headers,
      body,
      dispatcher: agent,
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
    });
    // Drain the body so the socket can close; we only care about the status.
    await res.body.dump();
    return { status: res.statusCode };
  } finally {
    await agent.close();
  }
};

export async function postWake(opts: {
  url: string;
  senderKey: string;
  body: unknown;
  timeoutMs?: number;
}): Promise<{ status: number; durationMs: number }> {
  const parsed = parseWakeUrl(opts.url);
  await resolvePublicAddresses(parsed.hostname);
  const payload = JSON.stringify(opts.body);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    authorization: `Bearer ${opts.senderKey}`,
    accept: 'application/json',
    'user-agent': 'Bureau-Clone-Wake/1.0',
  };
  const timeoutMs = opts.timeoutMs ?? WAKE_TIMEOUT_MS;
  const started = Date.now();
  const transport = wakeIo.transport ?? defaultTransport;
  try {
    const out = await transport({ url: parsed.href, headers, body: payload, timeoutMs });
    return { status: out.status, durationMs: Date.now() - started };
  } catch (err) {
    if (err instanceof WakeUrlError) throw err;
    const msg = err instanceof Error ? err.message : '';
    if (/timeout|aborted|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT/i.test(msg)) {
      throw new WakeUrlError('timeout');
    }
    throw new WakeUrlError('network');
  }
}
