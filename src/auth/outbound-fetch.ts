/**
 * mysql-mcp - Guarded Outbound Fetch & URL Validation
 *
 * Enforces HTTPS (with explicit loopback opt-in), DNS-resolved private/reserved
 * IP blocking (SSRF protection), redirect rejection, and bounded JSON reading
 * for RFC 8414 discovery and JWKS fetches.
 */

import { promises as dns } from "node:dns";
import { isIP } from "node:net";
import type * as jose from "jose";

export const MAX_OAUTH_RESPONSE_BYTES = 65_536;

export const ALLOWED_JWT_TYPS: ReadonlySet<string> = new Set([
  "jwt",
  "at+jwt",
  "application/at+jwt",
]);

export interface OutboundUrlOptions {
  allowLoopback?: boolean;
  lookupFn?: (
    hostname: string,
    options: { all: true },
  ) => Promise<{ address: string; family: number }[]>;
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

function isLoopbackIp(ip: string): boolean {
  const clean = stripIpv6Brackets(ip).toLowerCase();
  if (clean === "::1") return true;
  if (clean.startsWith("::ffff:")) {
    return isLoopbackIp(clean.slice(7));
  }
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(clean);
}

/**
 * Check if a hostname represents a local loopback address.
 */
export function isLoopbackHost(hostname: string): boolean {
  const clean = stripIpv6Brackets(hostname).toLowerCase();
  return clean === "localhost" || isLoopbackIp(clean);
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  const [a, b, c, d] = nums;
  if (a === undefined || b === undefined || c === undefined || d === undefined) {
    return null;
  }
  return [a, b, c, d];
}

function isPrivateIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) return true;
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv6Groups(ip: string): number[] | null {
  const zoneIdx = ip.indexOf("%");
  const clean = (zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip).toLowerCase();
  const halves = clean.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i] ?? "";
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4Octets(tok);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  const left = parseSide(halves[0] ?? "");
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseSide(halves[1] ?? "");
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateIpv6(ip: string): boolean {
  const groups = parseIpv6Groups(ip);
  if (!groups) return true;
  const isAllZeroPrefix = groups.slice(0, 7).every((g) => g === 0);
  const last = groups[7] ?? 0;
  if (isAllZeroPrefix && (last === 0 || last === 1)) return true;

  // ::ffff:0:0/96 IPv4-mapped IPv6
  if (
    groups[0] === 0 && groups[1] === 0 && groups[2] === 0 &&
    groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff
  ) {
    const g6 = groups[6] ?? 0;
    const g7 = groups[7] ?? 0;
    const mappedV4 = `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`;
    return isPrivateIpv4(mappedV4);
  }

  const g0 = groups[0] ?? 0;
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g0 & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
  if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

/**
 * Check if an IPv4 or IPv6 address belongs to a private, loopback, or reserved range.
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const clean = stripIpv6Brackets(ip);
  const ipVersion = isIP(clean);
  if (ipVersion === 4) return isPrivateIpv4(clean);
  if (ipVersion === 6) return isPrivateIpv6(clean);
  return true;
}

function validateIpLiteral(
  host: string,
  allowLoopback: boolean,
): boolean {
  if (allowLoopback && isLoopbackIp(host)) {
    return true;
  }
  return !isPrivateOrReservedIp(host);
}

/**
 * Synchronously validate URL syntax, scheme, embedded credentials, and literal IP restrictions.
 */
export function validateOutboundUrlSyntax(
  rawUrl: string,
  allowLoopback = false,
): URL {
  const url = new URL(rawUrl);
  if (url.username !== "" || url.password !== "") {
    throw new Error("Outbound auth URL must not contain embedded credentials");
  }
  const host = stripIpv6Brackets(url.hostname).toLowerCase();
  if (!host) {
    throw new Error("Outbound auth URL is missing a hostname");
  }
  const loopback = isLoopbackHost(host);
  if (url.protocol === "https:") {
    // Allowed for both remote and loopback hosts
  } else if (url.protocol === "http:" && allowLoopback && loopback) {
    // Plaintext HTTP allowed only when loopback dev opt-in is explicitly enabled
  } else {
    throw new Error(`Disallowed outbound URL protocol: ${url.protocol}`);
  }
  if (isIP(host) !== 0 && !validateIpLiteral(host, allowLoopback)) {
    throw new Error(`Disallowed private or reserved IP address: ${host}`);
  }
  return url;
}

/**
 * Validate an outbound OAuth/JWKS URL with scheme, credential, and DNS-resolved IP SSRF checks.
 */
export async function validateOutboundUrl(
  rawUrl: string,
  options?: OutboundUrlOptions,
): Promise<URL> {
  const allowLoopback = options?.allowLoopback === true;
  const url = validateOutboundUrlSyntax(rawUrl, allowLoopback);
  const host = stripIpv6Brackets(url.hostname).toLowerCase();
  if (isIP(host) !== 0) {
    return url;
  }
  if (allowLoopback && host === "localhost") {
    return url;
  }
  const lookup = options?.lookupFn ?? dns.lookup;
  const records = await lookup(host, { all: true });
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`DNS resolution returned no addresses for ${host}`);
  }
  for (const rec of records) {
    if (!validateIpLiteral(rec.address, allowLoopback)) {
      throw new Error(
        `Outbound URL hostname ${host} resolved to disallowed IP ${rec.address}`,
      );
    }
  }
  return url;
}

function checkContentLengthHeader(
  response: Response,
  maxBytes: number,
): void {
  const rawLen = response.headers?.get("content-length");
  if (rawLen === null || rawLen === undefined || rawLen === "") return;
  if (!/^\d+$/.test(rawLen.trim())) {
    throw new Error("Invalid Content-Length header on auth response");
  }
  const declared = Number(rawLen.trim());
  if (!Number.isSafeInteger(declared) || declared > maxBytes) {
    throw new Error(`Auth response exceeds maximum allowed size (${maxBytes} bytes)`);
  }
}

async function readBoundedStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number,
): Promise<string> {
  const chunks: Uint8Array[] = [];
  let total = 0;

  const pump = async (): Promise<void> => {
    const { done, value } = await reader.read();
    if (done) return;
    if (value !== undefined) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel("Response size limit exceeded");
        throw new Error(`Auth response exceeds maximum allowed size (${maxBytes} bytes)`);
      }
      chunks.push(value);
    }
    return pump();
  };

  try {
    await pump();
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

/**
 * Read a Response body as UTF-8 text while enforcing a strict byte-length limit.
 */
export async function readBoundedText(
  response: Response,
  maxBytes = MAX_OAUTH_RESPONSE_BYTES,
): Promise<string> {
  checkContentLengthHeader(response, maxBytes);

  if (response.body && typeof response.body.getReader === "function") {
    return readBoundedStream(response.body.getReader(), maxBytes);
  }

  if (typeof response.text === "function") {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`Auth response exceeds maximum allowed size (${maxBytes} bytes)`);
    }
    return text;
  }

  const rawJson: unknown = await response.json();
  const serialized = JSON.stringify(rawJson);
  if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
    throw new Error(`Auth response exceeds maximum allowed size (${maxBytes} bytes)`);
  }
  return serialized;
}

/**
 * Read and parse a JSON Response body while enforcing a strict byte-length limit.
 */
export async function readBoundedJson(
  response: Response,
  maxBytes = MAX_OAUTH_RESPONSE_BYTES,
): Promise<unknown> {
  const text = await readBoundedText(response, maxBytes);
  return JSON.parse(text) as unknown;
}

/**
 * Build a redirect-blocking, SSRF-guarded, size-capped fetch implementation for jose JWKS.
 */
export function createGuardedFetch(options?: {
  allowLoopback?: boolean;
  maxBytes?: number;
  lookupFn?: OutboundUrlOptions["lookupFn"];
}): jose.FetchImplementation {
  const allowLoopback = options?.allowLoopback === true;
  const maxBytes = options?.maxBytes ?? MAX_OAUTH_RESPONSE_BYTES;

  return async (url, init) => {
    const validatedUrl = await validateOutboundUrl(url, {
      allowLoopback,
      ...(options?.lookupFn !== undefined ? { lookupFn: options.lookupFn } : {}),
    });
    const response = await fetch(validatedUrl.toString(), {
      ...init,
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      return response;
    }
    const text = await readBoundedText(response, maxBytes);
    return new Response(text, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}
