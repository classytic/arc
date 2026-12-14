/** Measure sequential route requests and enforce CPU, wall-time and counted-operation budgets. */
import { ARC_ERROR_CODES as C } from "@classytic/repo-core/errors";
import type { FastifyInstance, InjectOptions } from "fastify";
import { ArcError } from "../utils/errors.js";

export interface MeasureRouteOptions {
  /** Measured requests. Default 50. */
  iterations?: number;
  /** Requests sent first and not measured (JIT, caches, lazy schema compilation). Default 5. */
  warmup?: number;
  /** Monotonic counters read before and after the measured requests (e.g. database commands). */
  counters?: Record<string, () => number>;
  /** Status codes a request may answer. Default any 2xx. A request outside it fails the measurement. */
  expectStatus?: number | readonly number[];
}

export interface RouteMeasurement {
  iterations: number;
  /** Process CPU (user + system) per request, milliseconds. */
  cpuMsPerRequest: number;
  /** Wall time per request (sequential, in process), milliseconds. */
  wallMsMean: number;
  wallMsP95: number;
  /** Each counter's increase per request. */
  perRequest: Record<string, number>;
}

export interface RouteBudget {
  cpuMsPerRequest?: number;
  wallMsP95?: number;
  /** Ceilings for the counters named in `MeasureRouteOptions.counters`. */
  perRequest?: Record<string, number>;
}

/** One request, or a factory building the i-th request. */
export type RequestSpec = InjectOptions | ((i: number) => InjectOptions);

const accepted = (status: number, expect: MeasureRouteOptions["expectStatus"]): boolean => {
  if (expect === undefined) return status >= 200 && status < 300;
  return typeof expect === "number" ? status === expect : expect.includes(status);
};

/** Inject `request` `warmup + iterations` times, one at a time, and report the cost per measured request. */
export async function measureRoute(
  app: FastifyInstance,
  request: RequestSpec,
  options: MeasureRouteOptions = {},
): Promise<RouteMeasurement> {
  const iterations = options.iterations ?? 50;
  const warmup = options.warmup ?? 5;
  if (iterations < 1)
    throw new ArcError("[arc/testing] measureRoute: iterations must be at least 1", {
      code: C.BAD_REQUEST,
      statusCode: 400,
    });
  const spec = (i: number) => (typeof request === "function" ? request(i) : request);
  const send = async (i: number) => {
    const opts = spec(i);
    const res = await app.inject(opts);
    if (!accepted(res.statusCode, options.expectStatus)) {
      throw new ArcError(
        `[arc/testing] measureRoute: ${opts.method ?? "GET"} ${String(opts.url)} answered ${res.statusCode}: ${res.body.slice(0, 200)}`,
        { code: C.INTERNAL_ERROR },
      );
    }
  };
  for (let i = 0; i < warmup; i++) await send(i);
  const counters = Object.entries(options.counters ?? {});
  const before = counters.map(([, read]) => read());
  const walls: number[] = [];
  const cpu0 = process.cpuUsage();
  for (let i = 0; i < iterations; i++) {
    const t = performance.now();
    await send(warmup + i);
    walls.push(performance.now() - t);
  }
  const cpu = process.cpuUsage(cpu0);
  const perRequest = Object.fromEntries(
    counters.map(([name, read], k) => [name, (read() - (before[k] ?? 0)) / iterations]),
  );
  walls.sort((a, b) => a - b);
  const p95 = walls[Math.min(walls.length - 1, Math.ceil(walls.length * 0.95) - 1)] ?? 0;
  return {
    iterations,
    cpuMsPerRequest: (cpu.user + cpu.system) / 1000 / iterations,
    wallMsMean: walls.reduce((a, b) => a + b, 0) / walls.length,
    wallMsP95: p95,
    perRequest,
  };
}

/**
 * `measureRoute`, then throw when a figure exceeds its budget (every breach in one message, code
 * `arc.internal_error`, the measurement on `error.measurement`). Returns the measurement.
 */
export async function assertRouteBudget(
  app: FastifyInstance,
  request: RequestSpec,
  budget: RouteBudget,
  options: MeasureRouteOptions = {},
): Promise<RouteMeasurement> {
  for (const name of Object.keys(budget.perRequest ?? {})) {
    if (!options.counters?.[name]) {
      throw new ArcError(
        `[arc/testing] assertRouteBudget: budget names counter '${name}' but no such counter was given`,
        { code: C.BAD_REQUEST, statusCode: 400 },
      );
    }
  }
  const m = await measureRoute(app, request, options);
  const breaches: string[] = [];
  const fmt = (n: number) => (Math.round(n * 100) / 100).toString();
  if (budget.cpuMsPerRequest !== undefined && m.cpuMsPerRequest > budget.cpuMsPerRequest) {
    breaches.push(
      `CPU ${fmt(m.cpuMsPerRequest)} ms per request > budget ${budget.cpuMsPerRequest}`,
    );
  }
  if (budget.wallMsP95 !== undefined && m.wallMsP95 > budget.wallMsP95) {
    breaches.push(`p95 ${fmt(m.wallMsP95)} ms > budget ${budget.wallMsP95}`);
  }
  for (const [name, max] of Object.entries(budget.perRequest ?? {})) {
    const got = m.perRequest[name] ?? 0;
    if (got > max) breaches.push(`${name} ${fmt(got)} per request > budget ${max}`);
  }
  if (breaches.length > 0) {
    const spec = typeof request === "function" ? request(0) : request;
    const error = new ArcError(
      `[arc/testing] route budget exceeded for ${spec.method ?? "GET"} ${String(spec.url)}:\n  ${breaches.join("\n  ")}`,
      { code: C.INTERNAL_ERROR },
    );
    Object.assign(error, { measurement: m });
    throw error;
  }
  return m;
}
