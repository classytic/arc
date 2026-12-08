/**
 * Both Redis event transports against a REAL server, given a host client built with `lazyConnect` and no
 * offline queue: each opens the duplicate it owns (pub/sub subscriber, stream reader), delivers, and on close
 * leaves the host's client connected.
 *
 * Runs only when `REDIS_URL` is set (loaded from `.env` when present):
 *
 *   REDIS_URL=redis://127.0.0.1:6379 npx vitest run tests/contract/redis-lazy-client-live.test.ts
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { createEvent } from "../../src/events/EventTransport.js";
import { RedisEventTransport, type RedisLike } from "../../src/events/transports/redis.js";
import {
  type RedisStreamLike,
  RedisStreamTransport,
} from "../../src/events/transports/redis-stream.js";

try {
  process.loadEnvFile?.(new URL("../../.env", import.meta.url).pathname.replace(/^\//, ""));
} catch {
  /* no .env — rely on the process environment */
}

const REDIS_URL = process.env.REDIS_URL;
const NAMESPACE = `arc-test-lazy:${process.pid}:${Date.now()}`;

/**
 * The host shape that defeated a self-made duplicate: lazy, and refusing commands while not ready.
 * Passed through `as unknown as`: ioredis' overloaded signatures are not structurally the transports' narrow ones.
 */
async function lazyHostClient() {
  const { default: Redis } = await import("ioredis");
  const client = new Redis(REDIS_URL as string, {
    lazyConnect: true,
    enableOfflineQueue: false,
    connectTimeout: 5_000,
  });
  await client.connect();
  return client;
}

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

describe.skipIf(!REDIS_URL)("event transports on a lazy host client against live Redis", () => {
  it("pub/sub: the subscriber duplicate opens itself, every event arrives, close leaves the host client up", async () => {
    const host = await lazyHostClient();
    cleanup.push(async () => host.disconnect());
    const logger = { warn: vi.fn(), error: vi.fn() };
    const transport = new RedisEventTransport(host as unknown as RedisLike, {
      channel: `${NAMESPACE}:broadcast`,
      externalLifecycle: true,
      logger,
    });
    const received: string[] = [];
    await transport.subscribe("probe.*", async (event) => {
      received.push(event.meta.id);
    });
    const sent = Array.from({ length: 5 }, (_, n) => createEvent("probe.sent", { n }));
    for (const event of sent) await transport.publish(event);
    await vi.waitFor(() => expect(received.sort()).toEqual(sent.map((e) => e.meta.id).sort()), {
      timeout: 5_000,
    });
    await transport.close();
    expect(host.status).toBe("ready");
    // Opened before its first command: no refused command, no poll error, no back-off.
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("stream: the reader duplicate opens itself, every event arrives, close leaves the host client up", async () => {
    const host = await lazyHostClient();
    const stream = `${NAMESPACE}:events`;
    cleanup.push(async () => {
      await host.del(stream);
      host.disconnect();
    });
    const logger = { warn: vi.fn(), error: vi.fn() };
    const transport = new RedisStreamTransport(host as unknown as RedisStreamLike, {
      stream,
      group: `${NAMESPACE}:group`,
      blockTimeMs: 1_000,
      externalLifecycle: true,
      logger,
    });
    const received: string[] = [];
    await transport.subscribe("probe.*", async (event) => {
      received.push(event.meta.id);
    });
    const sent = Array.from({ length: 5 }, (_, n) => createEvent("probe.sent", { n }));
    for (const event of sent) await transport.publish(event);
    await vi.waitFor(() => expect(received.sort()).toEqual(sent.map((e) => e.meta.id).sort()), {
      timeout: 5_000,
    });
    await transport.close();
    expect(host.status).toBe("ready");
    // Opened before its first command: no refused command, no poll error, no back-off.
    expect(logger.error).not.toHaveBeenCalled();
  });
});
