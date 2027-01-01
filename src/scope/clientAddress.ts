/**
 * The caller's address: the ONE source every arc surface keys on (rate limits, the per-IP
 * ceiling, audit rows, usage actors, Better Auth's client-IP header, MCP tools).
 *
 * Without `trustedProxies` it is Fastify's `request.ip` (the host's `trustProxy`). With it, arc
 * walks the hops itself, starting at the socket peer and moving left through `X-Forwarded-For`
 * while the current address is trusted (one of the first `hops`, inside `cidrs`, or a Cloudflare
 * edge). A Cloudflare edge hands over to `CF-Connecting-IPv6` / `CF-Connecting-IP` (then
 * `True-Client-IP` when enabled), which Cloudflare overwrites; any other header from any other
 * peer is ignored. The walk stops at the first untrusted address, which is the client. When
 * Cloudflare is declared but the walk ends at a non-Cloudflare address, that address is used and
 * logged once: the origin is reachable around Cloudflare.
 */

import { BlockList, isIP } from "node:net";
import { bootError } from "../utils/bootError.js";
import { CLOUDFLARE_IPV4_RANGES, CLOUDFLARE_IPV6_RANGES } from "./cloudflareRanges.js";

/** Who may tell arc the client's address. Wiring: `createApp({ trustedProxies })`. */
export interface TrustedProxiesConfig {
  /**
   * Cloudflare connects to this app (directly, or through the `hops` / `cidrs` proxies). Its edge
   * ranges ship with arc; `ranges` replaces them. `trueClientIp` also reads `True-Client-IP`
   * (Enterprise managed transform).
   */
  readonly cloudflare?:
    | boolean
    | { readonly trueClientIp?: boolean; readonly ranges?: readonly string[] };
  /**
   * Proxies trusted by POSITION, nearest first, whatever their address: a cloud load balancer
   * whose addresses are not fixed (Cloud Run's front end = 1, a GCP external LB before Cloud
   * Run = 2). Safe only when nothing reaches the app except through them.
   */
  readonly hops?: number;
  /** Proxies trusted by address: CIDRs, single addresses, or `loopback` / `linklocal` / `uniquelocal`. */
  readonly cidrs?: readonly string[];
}

export interface ClientAddressResolver {
  /** The client's address for a request from `peer` (the socket address) with these headers. */
  resolve(peer: string | undefined, headers: HeaderBag): string;
  /** The same trust as Fastify's `trustProxy` function, so `request.ip` / `request.ips` agree. */
  trustProxy(address: string, hop: number): boolean;
}

type HeaderBag = Readonly<Record<string, unknown>>;

const KEYWORDS: Record<string, readonly string[]> = {
  loopback: ["127.0.0.0/8", "::1/128"],
  linklocal: ["169.254.0.0/16", "fe80::/10"],
  uniquelocal: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"],
};

const MAX_HOPS = 16;

/** An address as written by a proxy (`[::1]:80`, `1.2.3.4:5678`, `::ffff:1.2.3.4`) in canonical form. */
export function normalizeAddress(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  let value = raw.trim();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(value);
  if (bracketed) value = bracketed[1] ?? "";
  else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(value))
    value = value.slice(0, value.lastIndexOf(":"));
  const kind = isIP(value);
  if (kind === 0) return undefined;
  if (kind === 6) {
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(value);
    if (mapped?.[1] && isIP(mapped[1]) === 4) return mapped[1];
    return value.toLowerCase();
  }
  return value;
}

function invalid(message: string, fix: string): never {
  throw bootError({
    code: "trusted-proxies-invalid",
    message: `[arc] trustedProxies${message}`,
    fix,
  });
}

function addRange(list: BlockList, entry: string, where: string): void {
  const keyword = KEYWORDS[entry];
  if (keyword) {
    for (const range of keyword) addRange(list, range, where);
    return;
  }
  const [base = "", prefixText, extra] = entry.split("/");
  const address = normalizeAddress(base);
  const kind = address ? isIP(address) : 0;
  const bits = kind === 4 ? 32 : 128;
  const prefix = prefixText === undefined ? bits : Number(prefixText);
  if (!address || extra !== undefined || !Number.isInteger(prefix) || prefix < 0 || prefix > bits)
    invalid(
      `${where}: ${JSON.stringify(entry)} is not an address, a CIDR or a keyword.`,
      "Use CIDRs like '10.0.0.0/8' or '2001:db8::/32', single addresses, or loopback / linklocal / uniquelocal.",
    );
  list.addSubnet(address, prefix, kind === 4 ? "ipv4" : "ipv6");
}

function contains(list: BlockList, address: string): boolean {
  return list.check(address, isIP(address) === 4 ? "ipv4" : "ipv6");
}

function headerValue(headers: HeaderBag, name: string): string | undefined {
  const value = headers[name];
  if (typeof value === "string") return value;
  return Array.isArray(value) ? value.filter((v) => typeof v === "string").join(",") : undefined;
}

/** Refuses a config that trusts nothing or names something it cannot parse. */
export function compileTrustedProxies(
  config: TrustedProxiesConfig,
  onUntrustedEdge: (address: string) => void = () => {},
): ClientAddressResolver {
  if (typeof config !== "object" || config === null || Array.isArray(config))
    invalid(" must be an object.", "Pass { cloudflare?, hops?, cidrs? }.");
  for (const key of Object.keys(config))
    if (key !== "cloudflare" && key !== "hops" && key !== "cidrs")
      invalid(`.${key} is not an option.`, "Use cloudflare, hops and cidrs.");
  const hops = config.hops ?? 0;
  if (!Number.isSafeInteger(hops) || hops < 0 || hops > MAX_HOPS)
    invalid(
      `.hops must be an integer from 0 to ${MAX_HOPS}.`,
      "Count the proxies in front of the app, nearest first.",
    );
  const cidrs = new BlockList();
  if (config.cidrs !== undefined && !Array.isArray(config.cidrs))
    invalid(".cidrs must be an array.", "Pass an array of CIDRs.");
  for (const entry of config.cidrs ?? []) addRange(cidrs, String(entry), ".cidrs");

  const cf = config.cloudflare;
  const cloudflare = cf === true || (typeof cf === "object" && cf !== null);
  if (cf !== undefined && typeof cf !== "boolean" && (typeof cf !== "object" || cf === null))
    invalid(
      ".cloudflare must be true, false or { trueClientIp?, ranges? }.",
      "Pass cloudflare: true.",
    );
  const cfOptions = typeof cf === "object" && cf !== null ? cf : {};
  for (const key of Object.keys(cfOptions))
    if (key !== "trueClientIp" && key !== "ranges")
      invalid(`.cloudflare.${key} is not an option.`, "Use trueClientIp and ranges.");
  const trueClientIp = cfOptions.trueClientIp === true;
  const edge = new BlockList();
  if (cloudflare) {
    const ranges = cfOptions.ranges ?? [...CLOUDFLARE_IPV4_RANGES, ...CLOUDFLARE_IPV6_RANGES];
    if (!Array.isArray(ranges) || ranges.length === 0)
      invalid(
        ".cloudflare.ranges must be a non-empty array.",
        "Omit it to use the ranges arc ships.",
      );
    for (const range of ranges) addRange(edge, String(range), ".cloudflare.ranges");
  }
  if (!cloudflare && hops === 0 && (config.cidrs ?? []).length === 0)
    invalid(
      " trusts nothing: no cloudflare, no hops, no cidrs.",
      "Omit trustedProxies when clients connect directly, or name the proxies in front of the app.",
    );

  const isEdge = (address: string) => cloudflare && contains(edge, address);
  const trusted = (address: string, hop: number) => hop < hops || contains(cidrs, address);
  let warned = false;

  const fromCloudflare = (headers: HeaderBag): string | undefined =>
    normalizeAddress(headerValue(headers, "cf-connecting-ipv6")) ??
    normalizeAddress(headerValue(headers, "cf-connecting-ip")) ??
    (trueClientIp ? normalizeAddress(headerValue(headers, "true-client-ip")) : undefined);

  return {
    trustProxy(raw, hop) {
      const address = normalizeAddress(raw);
      return address !== undefined && (trusted(address, hop) || isEdge(address));
    },
    resolve(peer, headers) {
      const first = normalizeAddress(peer);
      if (!first) return peer ?? "";
      const chain = [first];
      const forwarded = headerValue(headers, "x-forwarded-for");
      if (forwarded) {
        const entries = forwarded.split(",");
        for (let i = entries.length - 1; i >= 0; i--) {
          const address = normalizeAddress(entries[i]);
          // A hop a trusted proxy could not parse ends the chain at that proxy (fail closed).
          if (!address) break;
          chain.push(address);
        }
      }
      for (let hop = 0; hop < chain.length; hop++) {
        const address = chain[hop] as string;
        if (isEdge(address)) {
          const client = fromCloudflare(headers);
          if (client) return client;
        } else if (!trusted(address, hop)) {
          if (cloudflare && !warned) {
            warned = true;
            onUntrustedEdge(address);
          }
          return address;
        }
      }
      return chain[chain.length - 1] as string;
    },
  };
}

/**
 * `trustedProxies` from one setting (an env var such as `TRUST_PROXY`), so every host spells it
 * alike: comma-separated `cloudflare`, `cloudflare:true-client-ip`, `hops=N`, CIDRs, addresses
 * and `loopback` / `linklocal` / `uniquelocal`; `none` (or `false`) alone, or nothing, is `undefined` (clients
 * connect directly). Refuses `true`, `*` and a bare number, which trust whatever a client sends.
 */
export function parseTrustedProxies(
  setting: string | readonly string[] | undefined,
): TrustedProxiesConfig | undefined {
  const entries = (typeof setting === "string" ? setting.split(",") : (setting ?? []))
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0) return undefined;
  if (entries.includes("none") || entries.includes("false")) {
    if (entries.length > 1)
      invalid(
        `: "none" cannot be combined with ${entries.join(",")}.`,
        "Name the proxies, or none.",
      );
    return undefined;
  }
  let cloudflare: TrustedProxiesConfig["cloudflare"];
  let hops: number | undefined;
  const cidrs: string[] = [];
  for (const entry of entries) {
    const hop = /^hops=(\d+)$/.exec(entry);
    if (entry === "cloudflare") cloudflare ??= true;
    else if (entry === "cloudflare:true-client-ip") cloudflare = { trueClientIp: true };
    else if (hop) hops = Number(hop[1]);
    else if (entry === "true" || entry === "*" || /^\d+$/.test(entry))
      invalid(
        `: ${JSON.stringify(entry)} trusts whatever a client sends.`,
        "Name the proxies: cloudflare, hops=N (only where nothing reaches the app around them), or their CIDRs.",
      );
    else cidrs.push(entry);
  }
  const config: TrustedProxiesConfig = {
    ...(cloudflare !== undefined ? { cloudflare } : {}),
    ...(hops !== undefined ? { hops } : {}),
    ...(cidrs.length ? { cidrs } : {}),
  };
  compileTrustedProxies(config); // refuses a bad CIDR or hop count here, where the setting is read
  return config;
}

const RESOLVER = Symbol.for("arc.clientAddressResolver");
const RESOLVED = Symbol.for("arc.clientAddress");

/** Make `resolver` the app's client-address source (arc's factory, once per app). */
export function installClientAddressResolver(app: object, resolver: ClientAddressResolver): void {
  Reflect.set(app, RESOLVER, resolver);
}

/** What `clientAddress` reads: a Fastify request, or a plain `{ ip }` from a non-HTTP caller. */
export interface ClientAddressSource {
  readonly ip: string;
  readonly headers?: HeaderBag;
  readonly raw?: { readonly socket?: { readonly remoteAddress?: string | undefined } };
  readonly server?: object;
}

/** The request's client address (see the file header); memoised per request. */
export function clientAddress(req: ClientAddressSource): string {
  const cached: unknown = Reflect.get(req, RESOLVED);
  if (typeof cached === "string") return cached;
  const server: unknown = Reflect.get(req, "server");
  const resolver =
    typeof server === "object" && server !== null
      ? (Reflect.get(server, RESOLVER) as ClientAddressResolver | undefined)
      : undefined;
  if (!resolver) return req.ip;
  const address = resolver.resolve(req.raw?.socket?.remoteAddress ?? req.ip, req.headers ?? {});
  Reflect.set(req, RESOLVED, address);
  return address;
}
