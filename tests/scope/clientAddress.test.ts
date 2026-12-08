/**
 * `trustedProxies`: a forwarded header counts only from a trusted peer. Cloudflare edges hand
 * over to CF-Connecting-IP; hops and CIDRs walk X-Forwarded-For from the right; anything an
 * untrusted peer sends is ignored.
 */
import { describe, expect, it } from "vitest";
import {
  compileTrustedProxies,
  normalizeAddress,
  parseTrustedProxies,
} from "../../src/scope/clientAddress.js";

const CF_EDGE = "172.64.10.20"; // 172.64.0.0/13
const CF_EDGE_V6 = "2606:4700:10::6814:1";
const STRANGER = "198.51.100.66";
const CLIENT = "203.0.113.5";

describe("compileTrustedProxies().resolve", () => {
  const cloudflare = compileTrustedProxies({ cloudflare: true });

  it("ignores every forwarded header from an untrusted peer", () => {
    const headers = {
      "cf-connecting-ip": "1.1.1.1",
      "true-client-ip": "2.2.2.2",
      "x-forwarded-for": "3.3.3.3",
    };
    expect(cloudflare.resolve(STRANGER, headers)).toBe(STRANGER);
  });

  it("takes CF-Connecting-IP from a Cloudflare edge (IPv4, IPv6, IPv4-mapped peers)", () => {
    const headers = { "cf-connecting-ip": CLIENT, "x-forwarded-for": `6.6.6.6, ${CLIENT}` };
    expect(cloudflare.resolve(CF_EDGE, headers)).toBe(CLIENT);
    expect(cloudflare.resolve(CF_EDGE_V6, headers)).toBe(CLIENT);
    expect(cloudflare.resolve(`::ffff:${CF_EDGE}`, headers)).toBe(CLIENT);
  });

  it("prefers CF-Connecting-IPv6 (Pseudo IPv4 overwrites CF-Connecting-IP)", () => {
    const headers = { "cf-connecting-ip": "240.16.0.1", "cf-connecting-ipv6": "2001:db8::7" };
    expect(cloudflare.resolve(CF_EDGE, headers)).toBe("2001:db8::7");
  });

  it("falls back to the X-Forwarded-For hop Cloudflare appended when the header is absent", () => {
    expect(cloudflare.resolve(CF_EDGE, { "x-forwarded-for": `6.6.6.6, ${CLIENT}` })).toBe(CLIENT);
  });

  it("reads True-Client-IP only when configured", () => {
    const headers = { "true-client-ip": CLIENT };
    expect(cloudflare.resolve(CF_EDGE, headers)).toBe(CF_EDGE);
    const enterprise = compileTrustedProxies({ cloudflare: { trueClientIp: true } });
    expect(enterprise.resolve(CF_EDGE, headers)).toBe(CLIENT);
  });

  it("refuses a header value that is not one address", () => {
    const headers = { "cf-connecting-ip": `${CLIENT}, 9.9.9.9`, "x-forwarded-for": CLIENT };
    expect(cloudflare.resolve(CF_EDGE, headers)).toBe(CLIENT); // the XFF hop, not the list
  });

  it("walks hops from the right: Cloud Run behind a GCP load balancer", () => {
    const run = compileTrustedProxies({ hops: 2 });
    // peer = Google front end, then the LB's own entry, then the client the LB saw.
    const headers = { "x-forwarded-for": `6.6.6.6, ${CLIENT}, 35.191.4.4` };
    expect(run.resolve("169.254.1.1", headers)).toBe(CLIENT);
  });

  it("Cloudflare in front of a load balancer: the edge two hops in hands over", () => {
    const stack = compileTrustedProxies({ cloudflare: true, hops: 2 });
    const headers = {
      "cf-connecting-ip": CLIENT,
      "x-forwarded-for": `6.6.6.6, ${CLIENT}, ${CF_EDGE}, 35.191.4.4`,
    };
    expect(stack.resolve("169.254.1.1", headers)).toBe(CLIENT);
  });

  it("a caller that bypasses Cloudflare is keyed on its own address and logged once", () => {
    const seen: string[] = [];
    const stack = compileTrustedProxies({ cloudflare: true, hops: 2 }, (a) => seen.push(a));
    const forged = { "cf-connecting-ip": "1.1.1.1", "x-forwarded-for": `${STRANGER}, 35.191.4.4` };
    expect(stack.resolve("169.254.1.1", forged)).toBe(STRANGER);
    expect(stack.resolve("169.254.1.1", forged)).toBe(STRANGER);
    expect(seen).toEqual([STRANGER]);
  });

  it("trusts named CIDRs: a reverse proxy on loopback", () => {
    const local = compileTrustedProxies({ cidrs: ["loopback", "10.0.0.0/8"] });
    expect(local.resolve("127.0.0.1", { "x-forwarded-for": `6.6.6.6, ${CLIENT}, 10.1.2.3` })).toBe(
      CLIENT,
    );
    expect(local.resolve(STRANGER, { "x-forwarded-for": CLIENT })).toBe(STRANGER);
  });

  it("stops at the proxy when a forwarded hop is not an address (fail closed)", () => {
    const local = compileTrustedProxies({ cidrs: ["loopback"] });
    expect(local.resolve("127.0.0.1", { "x-forwarded-for": `${CLIENT}, unknown` })).toBe(
      "127.0.0.1",
    );
  });

  it("Fastify's trustProxy function trusts the same peers", () => {
    const stack = compileTrustedProxies({ cloudflare: true, cidrs: ["10.0.0.0/8"] });
    expect(stack.trustProxy(CF_EDGE, 0)).toBe(true);
    expect(stack.trustProxy("10.9.9.9", 3)).toBe(true);
    expect(stack.trustProxy(STRANGER, 0)).toBe(false);
  });
});

describe("compileTrustedProxies boot refusals", () => {
  it.each([
    [{}, /trusts nothing/],
    [{ cloudflare: false }, /trusts nothing/],
    [{ cidrs: ["10.0.0.0/33"] }, /not an address, a CIDR or a keyword/],
    [{ cidrs: ["office"] }, /not an address, a CIDR or a keyword/],
    [{ hops: -1 }, /hops must be an integer/],
    [{ hops: 1.5 }, /hops must be an integer/],
    [{ cloudfare: true }, /cloudfare is not an option/],
    [{ cloudflare: { ranges: [] } }, /ranges must be a non-empty array/],
  ])("refuses %j", (config, message) => {
    expect(() => compileTrustedProxies(config as never)).toThrow(message);
  });
});

describe("parseTrustedProxies (one env setting, every host)", () => {
  it.each([
    [undefined, undefined],
    ["", undefined],
    ["none", undefined],
    ["false", undefined],
    ["cloudflare", { cloudflare: true }],
    ["cloudflare:true-client-ip", { cloudflare: { trueClientIp: true } }],
    ["cloudflare, hops=1", { cloudflare: true, hops: 1 }],
    ["loopback,10.0.1.0/24", { cidrs: ["loopback", "10.0.1.0/24"] }],
    [["hops=2"], { hops: 2 }],
  ])("%j → %j", (setting, expected) => {
    expect(parseTrustedProxies(setting)).toEqual(expected);
  });

  it.each([
    ["true", /trusts whatever a client sends/],
    ["*", /trusts whatever a client sends/],
    ["1", /trusts whatever a client sends/],
    ["none,loopback", /"none" cannot be combined/],
    ["hops=17", /hops must be an integer/],
    ["10.0.0.0/33", /not an address, a CIDR or a keyword/],
  ])("refuses %s where it is read", (setting, message) => {
    expect(() => parseTrustedProxies(setting)).toThrow(message);
  });

  it("the parsed Cloudflare setting resolves the client behind the edge", () => {
    const config = parseTrustedProxies("cloudflare");
    if (!config) throw new Error("expected a config");
    const resolver = compileTrustedProxies(config);
    expect(resolver.resolve("162.158.1.10", { "cf-connecting-ip": "203.0.113.1" })).toBe(
      "203.0.113.1",
    );
  });
});

describe("normalizeAddress", () => {
  it.each([
    ["1.2.3.4:5678", "1.2.3.4"],
    ["[2001:db8::1]:443", "2001:db8::1"],
    ["::FFFF:1.2.3.4", "1.2.3.4"],
    [" 2001:DB8::1 ", "2001:db8::1"],
    ["unknown", undefined],
  ])("%s → %s", (raw, expected) => {
    expect(normalizeAddress(raw)).toBe(expected);
  });
});
