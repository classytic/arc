/**
 * A Redis stand-in on a real TCP port, so a real ioredis client exercises its own connect,
 * ready check, offline queue and EVALSHA → NOSCRIPT → EVAL path. It runs
 * `@fastify/rate-limit`'s two Lua scripts natively (fixed-window INCR and its read) and arc's
 * token-bucket script (an independent port of `TOKEN_BUCKET_LUA`, with `now` standing in for `TIME`), keyed by
 * what the script calls, and answers PING, INFO, SCRIPT LOAD and anything else with +OK.
 *
 * `firstReplyDelayMs` delays every reply on a connection until that connection's first reply
 * has been written (a cold connection); `silent` accepts connections and never answers.
 */
import { createHash } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";

export interface RespStubOptions {
  firstReplyDelayMs?: number;
  silent?: boolean;
  /** The server clock in ms (Redis `TIME`); default `Date.now`. */
  now?: () => number;
}

export interface RespStub {
  readonly url: string;
  /** Commands received, by upper-case name. */
  readonly commands: Map<string, number>;
  /** Every key a script ran against. */
  readonly scriptKeys: Set<string>;
  close(): Promise<void>;
}

type Reply = string | number | Error | null | Reply[];

function encode(reply: Reply): string {
  if (reply === null) return "$-1\r\n";
  if (reply instanceof Error) return `-${reply.message}\r\n`;
  if (typeof reply === "number") return `:${Math.trunc(reply)}\r\n`;
  if (Array.isArray(reply)) return `*${reply.length}\r\n${reply.map(encode).join("")}`;
  return `$${Buffer.byteLength(reply)}\r\n${reply}\r\n`;
}

/** Parse complete RESP arrays of bulk strings off the front of `buf`; returns the rest. */
function parse(buf: Buffer, out: string[][]): Buffer {
  let offset = 0;
  for (;;) {
    if (offset >= buf.length || buf[offset] !== 0x2a /* * */) return buf.subarray(offset);
    const headerEnd = buf.indexOf("\r\n", offset);
    if (headerEnd < 0) return buf.subarray(offset);
    const count = Number(buf.toString("utf8", offset + 1, headerEnd));
    let cursor = headerEnd + 2;
    const args: string[] = [];
    for (let i = 0; i < count; i++) {
      const lenEnd = buf.indexOf("\r\n", cursor);
      if (lenEnd < 0) return buf.subarray(offset);
      const len = Number(buf.toString("utf8", cursor + 1, lenEnd));
      const start = lenEnd + 2;
      if (start + len + 2 > buf.length) return buf.subarray(offset);
      args.push(buf.toString("utf8", start, start + len));
      cursor = start + len + 2;
    }
    out.push(args);
    offset = cursor;
  }
}

export async function startRespStub(options: RespStubOptions = {}): Promise<RespStub> {
  const counts = new Map<string, { current: number; expires: number }>();
  const buckets = new Map<string, { tokens: number; ts: number; expires: number }>();
  const clock = options.now ?? Date.now;
  const scripts = new Map<string, string>();
  const commands = new Map<string, number>();
  const scriptKeys = new Set<string>();
  const sockets = new Set<Socket>();

  const sha = (lua: string) => createHash("sha1").update(lua).digest("hex");

  /** `args` = [script or sha, numkeys, key, ...argv]. */
  function runScript(lua: string, args: string[]): Reply {
    const key = args[2] ?? "";
    scriptKeys.add(key);
    const now = clock();
    if (lua.includes("arc token-bucket")) return bucket(key, args.slice(3, 7).map(Number), now);
    const slot = counts.get(key);
    const live = slot && slot.expires > now ? slot : undefined;
    if (lua.includes("'INCR'")) {
      const timeWindow = Number(args[3]);
      const next = live ?? { current: 0, expires: now + timeWindow };
      next.current++;
      counts.set(key, next);
      return [next.current, next.expires - now];
    }
    return live ? [live.current, live.expires - now] : [0, 0];
  }

  /** The token bucket as the script defines it: ARGV max, windowMs, burst, op (1 take, 0 read, -1 refund). */
  function bucket(key: string, argv: number[], nowMs: number): Reply {
    const [max = 0, windowMs = 0, burst = 0, op = 0] = argv;
    const nowUs = Math.round(nowMs * 1000);
    const slot = buckets.get(key);
    const live = slot && slot.expires > nowMs ? slot : undefined;
    const ratePerUs = max / (windowMs * 1000);
    let tokens = live
      ? Math.min(burst, live.tokens + Math.max(0, nowUs - live.ts) * ratePerUs)
      : burst;
    let allowed = 1;
    if (op > 0) {
      if (tokens + 1e-9 >= 1) tokens = Math.max(0, tokens - 1);
      else allowed = 0;
    } else if (op < 0) tokens = Math.min(burst, tokens + 1);
    const msPerToken = windowMs / max;
    const resetMs = Math.max(0, Math.ceil((burst - tokens) * msPerToken - 1e-6));
    if (op !== 0 && allowed === 1) {
      if (resetMs > 0) buckets.set(key, { tokens, ts: nowUs, expires: nowMs + resetMs });
      else buckets.delete(key);
    }
    const retry = allowed ? 0 : Math.max(1, Math.ceil((1 - tokens) * msPerToken - 1e-6));
    return [allowed, Math.floor(tokens + 1e-9), resetMs, retry];
  }

  function answer(args: string[]): Reply {
    const name = (args[0] ?? "").toUpperCase();
    commands.set(name, (commands.get(name) ?? 0) + 1);
    switch (name) {
      case "PING":
        return "PONG";
      case "INFO":
        return "# Server\r\nredis_version:7.2.0\r\nloading:0\r\n";
      case "SCRIPT":
        if ((args[1] ?? "").toUpperCase() === "LOAD") {
          const lua = args[2] ?? "";
          scripts.set(sha(lua), lua);
          return sha(lua);
        }
        return "OK";
      case "EVAL": {
        const lua = args[1] ?? "";
        scripts.set(sha(lua), lua);
        return runScript(lua, args.slice(1));
      }
      case "EVALSHA": {
        const lua = scripts.get(args[1] ?? "");
        if (lua === undefined) return new Error("NOSCRIPT No matching script. Please use EVAL.");
        return runScript(lua, args.slice(1));
      }
      default:
        return "OK";
    }
  }

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let pending = Buffer.alloc(0);
    let firstWritten = false;
    socket.on("data", (chunk) => {
      const parsed: string[][] = [];
      pending = parse(Buffer.concat([pending, chunk]), parsed);
      if (options.silent) return;
      for (const args of parsed) {
        const bytes = encode(answer(args));
        const write = () => {
          firstWritten = true;
          if (!socket.destroyed) socket.write(bytes);
        };
        if (firstWritten || !options.firstReplyDelayMs) write();
        else setTimeout(write, options.firstReplyDelayMs);
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `redis://127.0.0.1:${port}/0`,
    commands,
    scriptKeys,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
