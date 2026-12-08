/**
 * `RedisStreamTransport` blocks on its own connection: a publish never queues behind `XREADGROUP BLOCK`,
 * every published event still reaches the consumer, and `close()` drops only the reader it created.
 *
 * The fake is a connection model, not a stub: commands on one connection run one at a time in order
 * (as on a Redis socket), and a BLOCK holds its connection until an entry arrives or the block times out.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { DomainEvent } from "../../src/events/EventTransport.js";
import {
  type RedisStreamLike,
  RedisStreamTransport,
} from "../../src/events/transports/redis-stream.js";

const BLOCK_MS = 400;

interface Server {
  entries: Array<[string, string[]]>;
  delivered: number;
  waiters: Set<() => void>;
}

type Connection = RedisStreamLike & { disconnected: boolean; commands: string[] };

/** One socket: a command starts only after the previous one on this connection answered. */
function connection(server: Server, opts: { duplicable: boolean }): Connection {
  let tail: Promise<unknown> = Promise.resolve();
  const commands: string[] = [];
  const run = <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    commands.push(name);
    const next = tail.then(fn);
    tail = next.catch(() => undefined);
    return next;
  };
  const conn: Connection = {
    disconnected: false,
    commands,
    xadd: (_key, ...args) =>
      run("xadd", async () => {
        const id = `${server.entries.length + 1}-0`;
        server.entries.push([id, args.slice(args.indexOf("*") + 1)]);
        for (const wake of server.waiters) wake();
        return id;
      }),
    xreadgroup: (...args) =>
      run("xreadgroup", async () => {
        const block = Number(args[args.indexOf("BLOCK") + 1]);
        if (server.delivered === server.entries.length) {
          await new Promise<void>((resolve) => {
            const wake = () => {
              clearTimeout(timer);
              server.waiters.delete(wake);
              resolve();
            };
            const timer = setTimeout(wake, block);
            server.waiters.add(wake);
          });
        }
        if (conn.disconnected) throw new Error("Connection is closed.");
        const fresh = server.entries.slice(server.delivered);
        server.delivered = server.entries.length;
        return fresh.length ? [["s", fresh]] : null;
      }),
    xack: () => run("xack", async () => 1),
    xgroup: () => run("xgroup", async () => "OK"),
    xpending: () => run("xpending", async () => []),
    xclaim: () => run("xclaim", async () => []),
    xlen: () => run("xlen", async () => server.entries.length),
    hset: () => run("hset", async () => 1),
    hgetall: () => run("hgetall", async () => ({})),
    del: () => run("del", async () => 1),
    pexpire: () => run("pexpire", async () => 1),
    quit: async () => "OK",
    disconnect() {
      conn.disconnected = true;
      for (const wake of server.waiters) wake();
    },
    ...(opts.duplicable ? { duplicate: () => connection(server, opts) } : {}),
  };
  return conn;
}

function event(n: number): DomainEvent {
  return { type: "order.placed", payload: { n }, meta: { id: `e-${n}`, timestamp: new Date() } };
}

const open: RedisStreamTransport[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((t) => t.close()));
});

async function consuming(client: Connection, logger = { warn: vi.fn(), error: vi.fn() }) {
  const transport = new RedisStreamTransport(client, {
    blockTimeMs: BLOCK_MS,
    externalLifecycle: true,
    logger,
  });
  open.push(transport);
  const received: number[] = [];
  await transport.subscribe("order.*", async (e) => {
    received.push((e.payload as { n: number }).n);
  });
  // Let the loop reach its BLOCK.
  await new Promise((resolve) => setTimeout(resolve, 50));
  return { transport, received, logger };
}

async function timedPublish(transport: RedisStreamTransport, n: number) {
  const began = performance.now();
  await transport.publish(event(n));
  return performance.now() - began;
}

describe("RedisStreamTransport — the blocking read has its own connection", () => {
  it("a publish answers at once while the consumer blocks, and the consumer receives every event", async () => {
    const server: Server = { entries: [], delivered: 0, waiters: new Set() };
    const client = connection(server, { duplicable: true });
    const { transport, received } = await consuming(client);

    const waits: number[] = [];
    for (let n = 1; n <= 5; n++) waits.push(await timedPublish(transport, n));
    expect(Math.max(...waits), `publish waits ${waits.map(Math.round).join(", ")} ms`).toBeLessThan(
      BLOCK_MS / 4,
    );
    await vi.waitFor(() => expect(received).toEqual([1, 2, 3, 4, 5]), { timeout: 2_000 });
    expect(client.commands, "the host client never blocks").not.toContain("xreadgroup");
  });

  it("close() drops the reader it created and leaves the host's client alone", async () => {
    const server: Server = { entries: [], delivered: 0, waiters: new Set() };
    const client = connection(server, { duplicable: true });
    const { transport } = await consuming(client);
    const began = performance.now();
    await transport.close();
    expect(performance.now() - began, "close does not wait out the BLOCK").toBeLessThan(
      BLOCK_MS / 2,
    );
    expect(client.disconnected).toBe(false);
  });

  it("a client without duplicate() shares its connection, and says so", async () => {
    const server: Server = { entries: [], delivered: 0, waiters: new Set() };
    const client = connection(server, { duplicable: false });
    const { logger } = await consuming(client);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("lacks duplicate()"));
  });
});
