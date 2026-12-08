/**
 * Work that runs after the response goes through ONE seam, so a serverless platform keeps it alive.
 * Sources, first match: a `toFetchHandler` invocation (awaited, or the platform's `waitUntil`), the
 * request's platform registration (`createApp({ waitUntil })`), else tracked and awaited on close.
 * Design: designs/serverless-post-response-2026-12.md. Tests: tests/utils/after-response.test.ts.
 */

import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { requestContext } from "../context/requestContext.js";
import { bootError } from "./bootError.js";

/** The platform's hook, same signature as Vercel's `waitUntil` and Workers' `ctx.waitUntil`. */
export type WaitUntil = (promise: Promise<unknown>) => void;

/** Collects promises and awaits them recursively: a task that schedules another is awaited too. */
export class TaskAwaiter {
  readonly #pending = new Set<Promise<unknown>>();

  add(task: Promise<unknown>): void {
    this.#pending.add(task);
    const drop = (): void => {
      this.#pending.delete(task);
    };
    task.then(drop, drop);
  }

  get size(): number {
    return this.#pending.size;
  }

  async settled(): Promise<void> {
    while (this.#pending.size > 0) await Promise.allSettled([...this.#pending]);
  }
}

/** One `toFetchHandler` call: every task scheduled inside it lands in its awaiter. */
export interface FetchInvocation {
  readonly awaiter: TaskAwaiter;
}

/**
 * The request header that ties an injected request to its invocation. AsyncLocalStorage does not
 * survive `app.inject()`, so the id travels on the request; an unknown id is ignored and removed.
 */
export const FETCH_INVOCATION_HEADER = "x-arc-fetch-invocation";

const invocations = new Map<string, FetchInvocation>();

/** Open one fetch invocation: send the returned id in {@link FETCH_INVOCATION_HEADER}, then close it. */
export function openFetchInvocation(invocation: FetchInvocation): {
  id: string;
  close(): void;
} {
  const id = randomUUID();
  invocations.set(id, invocation);
  return { id, close: () => invocations.delete(id) };
}

export interface AfterResponseRuntime {
  /** App-wide platform `waitUntil` (`createApp({ waitUntil })`), when one was given. */
  readonly platform: WaitUntil | undefined;
  /** Schedule work that may outlive the response. Never throws; a rejection is logged. */
  schedule(task: Promise<unknown>, request?: FastifyRequest): void;
  /**
   * Called from `onRequest`. With a platform `waitUntil`, hands it this request's settled promise
   * BEFORE the handler runs. Returns the handle the request scope carries.
   */
  beginRequest(request: FastifyRequest, reply: FastifyReply): AfterResponseScope;
  /** Await every task scheduled so far, and those they schedule. */
  drain(): Promise<void>;
  /** True when a platform or a fetch invocation ends with this request: buffered work must flush now. */
  ending(request: FastifyRequest): boolean;
}

/** What a request scope carries (`requestContext` store key `afterResponse`). */
export interface AfterResponseScope {
  readonly runtime: AfterResponseRuntime;
  readonly request: FastifyRequest;
}

declare module "fastify" {
  interface FastifyInstance {
    arcAfterResponse: AfterResponseRuntime;
  }
  interface FastifyRequest {
    /**
     * Keep `promise` alive after the response: awaited by `toFetchHandler` (default), handed to the
     * platform's `waitUntil` when one is configured, else awaited when the app closes.
     */
    waitUntil(promise: Promise<unknown>): void;
  }
}

function scopeOf(): AfterResponseScope | undefined {
  const value = requestContext.get()?.afterResponse;
  return typeof value === "object" && value !== null && "runtime" in value && "request" in value
    ? (value as AfterResponseScope)
    : undefined;
}

/** After the response is written, one macrotask (the onResponse chain), then every task of `work`. */
function settledAfter(res: ServerResponse, work: TaskAwaiter): Promise<void> {
  return new Promise<void>((resolve) => {
    let fired = false;
    const done = (): void => {
      if (fired) return;
      fired = true;
      setImmediate(() => {
        work.settled().then(resolve, resolve);
      });
    };
    if (res.writableFinished || res.destroyed) done();
    else {
      res.once("finish", done);
      res.once("close", done);
    }
  });
}

function createRuntime(
  fastify: FastifyInstance,
  platform: WaitUntil | undefined,
): AfterResponseRuntime {
  const tracked = new TaskAwaiter();
  const perRequest = new WeakMap<FastifyRequest, TaskAwaiter>();
  const guard = (task: Promise<unknown>): Promise<void> =>
    Promise.resolve(task).then(
      () => undefined,
      (err: unknown) => {
        fastify.log.error({ err }, "[arc] work scheduled after the response failed");
      },
    );
  const runtime: AfterResponseRuntime = {
    platform,
    schedule(task, request) {
      const guarded = guard(task);
      tracked.add(guarded);
      const scope = scopeOf();
      const owner = request ?? (scope?.runtime === runtime ? scope.request : undefined);
      const work = owner ? perRequest.get(owner) : undefined;
      if (work) {
        work.add(guarded);
        return;
      }
      platform?.(guarded);
    },
    beginRequest(request, reply) {
      const id = request.headers[FETCH_INVOCATION_HEADER];
      if (id !== undefined) {
        delete request.headers[FETCH_INVOCATION_HEADER];
        const invocation = typeof id === "string" ? invocations.get(id) : undefined;
        if (invocation) {
          perRequest.set(request, invocation.awaiter);
          return { runtime, request };
        }
      }
      if (platform) {
        const work = new TaskAwaiter();
        perRequest.set(request, work);
        platform(settledAfter(reply.raw, work));
      }
      return { runtime, request };
    },
    drain: () => tracked.settled(),
    ending: (request) => perRequest.has(request),
  };
  return runtime;
}

/**
 * Install the seam on `fastify` once; later calls return the installed one. `createApp` installs it
 * with the host's `waitUntil`; a plugin used without `createApp` installs the default.
 */
export function ensureAfterResponse(
  fastify: FastifyInstance,
  options: { waitUntil?: WaitUntil } = {},
): AfterResponseRuntime {
  if (fastify.hasDecorator("arcAfterResponse")) {
    if (options.waitUntil && fastify.arcAfterResponse.platform !== options.waitUntil) {
      throw bootError({
        code: "after-response-platform-mismatch",
        message:
          "[arc] waitUntil: the after-response seam is already installed without this platform waitUntil.",
        fix: "Pass it once, to createApp({ waitUntil }).",
      });
    }
    return fastify.arcAfterResponse;
  }
  const runtime = createRuntime(fastify, options.waitUntil);
  fastify.decorate("arcAfterResponse", runtime);
  if (!fastify.hasRequestDecorator("waitUntil")) {
    fastify.decorateRequest(
      "waitUntil",
      function waitUntil(this: FastifyRequest, task: Promise<unknown>) {
        runtime.schedule(task, this);
      },
    );
  }
  return runtime;
}

/** Schedule from code that holds the app but no request (an outbox nudge, an audit emit); never installs. */
export function scheduleAfterResponse(fastify: FastifyInstance, task: Promise<unknown>): void {
  const runtime = (fastify as Partial<FastifyInstance>).arcAfterResponse;
  if (runtime) runtime.schedule(task);
  else scheduleInScope(task);
}

/**
 * Schedule from code that has no app (compensation steps, the cleanup queue): the request scope keeps
 * it alive. Outside one it runs detached; the caller already guards its rejection.
 */
export function scheduleInScope(task: Promise<unknown>): void {
  const scope = scopeOf();
  scope?.runtime.schedule(task, scope.request);
}
