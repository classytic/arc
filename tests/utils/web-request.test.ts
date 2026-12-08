/**
 * `toWebRequest`: a Fastify request as a Web `Request` — the URL keeps the
 * Host port, repeated headers stay repeated, the body is re-encoded the way
 * it arrived (or the exact bytes with `rawBody`), and `clone()` survives a
 * read body. `disconnectSignal` aborts when the client goes away.
 */

import Fastify, { type FastifyRequest } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { disconnectSignal, toWebRequest } from "../../src/utils/webRequest.js";

let app: ReturnType<typeof Fastify> | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

/** Inject one request and hand back what `toWebRequest` built from it. */
async function captured(
  inject: Parameters<ReturnType<typeof Fastify>["inject"]>[0],
  options?: Parameters<typeof toWebRequest>[1],
) {
  app = Fastify();
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(String(body)))),
  );
  let web: Request | undefined;
  app.all("/hook", async (request: FastifyRequest) => {
    web = toWebRequest(request, options);
    return { ok: true };
  });
  await app.inject(inject);
  if (!web) throw new Error("the route did not run");
  return web;
}

describe("toWebRequest", () => {
  it("keeps the Host port, the method, and repeated headers", async () => {
    const web = await captured({
      method: "GET",
      url: "/hook?x=1",
      headers: { host: "api.example.com:8443", "x-tag": ["a", "b"] },
    });
    expect(web.url).toBe("http://api.example.com:8443/hook?x=1");
    expect(web.method).toBe("GET");
    expect(web.headers.get("x-tag")).toBe("a, b");
  });

  it("re-encodes a JSON body, and clone() still reads after the body was read", async () => {
    const web = await captured({ method: "POST", url: "/hook", payload: { amount: 13000 } });
    expect(await web.json()).toEqual({ amount: 13000 });
    expect(await web.clone().json()).toEqual({ amount: 13000 });
  });

  it("re-encodes a form body as a form", async () => {
    const web = await captured({
      method: "POST",
      url: "/hook",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: "name=Alice&role=admin",
    });
    expect(await web.text()).toBe("name=Alice&role=admin");
  });

  it("body: false leaves the body off; headers() adjusts the headers", async () => {
    const web = await captured(
      { method: "POST", url: "/hook", payload: { a: 1 }, headers: { "x-client-ip": "spoofed" } },
      {
        body: false,
        headers: (headers) => headers.set("x-client-ip", "10.0.0.1"),
      },
    );
    expect(web.body).toBeNull();
    expect(web.headers.get("x-client-ip")).toBe("10.0.0.1");
  });
});

describe("disconnectSignal", () => {
  it("is not aborted for a response that finished", async () => {
    app = Fastify();
    let signal: AbortSignal | undefined;
    app.get("/done", async (_request, reply) => {
      signal = disconnectSignal(reply);
      return { ok: true };
    });
    await app.inject({ method: "GET", url: "/done" });
    expect(signal?.aborted).toBe(false);
  });

  it("aborts when the client goes away mid-response", async () => {
    app = Fastify();
    let signal: AbortSignal | undefined;
    const aborted = new Promise<void>((resolve) => {
      app?.get("/slow", (_request, reply) => {
        signal = disconnectSignal(reply);
        signal.addEventListener("abort", () => resolve(), { once: true });
        // Never answers: only the client leaving ends this request.
      });
    });
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const client = new AbortController();
    const request = fetch(`${address}/slow`, { signal: client.signal }).catch(() => undefined);
    await expect.poll(() => signal !== undefined).toBe(true);
    client.abort();
    await aborted;
    await request;
    expect(signal?.aborted).toBe(true);
  });
});
