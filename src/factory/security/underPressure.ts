/**
 * @fastify/under-pressure options as arc registers them: event-loop readings judge only time after `onReady`.
 * A sample window that overlaps boot measures boot work (index builds, schema compiles), not traffic, so it
 * never sheds a request; heap, RSS and health-check pressure shed from the first request.
 * Pinned by `tests/factory/under-pressure-boot.test.ts`.
 */

import { totalmem } from "node:os";
import { getHeapStatistics } from "node:v8";
import type { FastifyInstance, FastifyReply } from "fastify";
import { ServiceUnavailableError } from "../../utils/errors.js";
import type { UnderPressureOptions } from "../types/plugin-options.js";

/** How often under-pressure samples, passed to the plugin so the boot window below agrees with it. */
export const PRESSURE_SAMPLE_INTERVAL_MS = 1000;
/** The plugin's Retry-After on a shed request. */
const RETRY_AFTER_SECONDS = 10;
const EVENT_LOOP_TYPES = new Set(["eventLoopDelay", "eventLoopUtilization"]);

/**
 * When arc sheds if the host says nothing: once requests WAIT, never because the CPU is busy. A
 * utilization threshold refused 40% of the traffic of a server at 95% load that answered every
 * request in time. The delay is the mean of a one-second window, so one long block does not shed.
 */
export const DEFAULT_PRESSURE: UnderPressureOptions = {
  exposeStatusRoute: true,
  maxEventLoopDelay: 1000,
};

/** 90% of what this process may use: the V8 heap limit, and the container's memory (else the machine's). */
export function processMemoryLimits(): { maxHeapUsedBytes: number; maxRssBytes: number } {
  const container = process.constrainedMemory();
  const memory = container > 0 ? Math.min(container, totalmem()) : totalmem();
  return {
    maxHeapUsedBytes: Math.floor(getHeapStatistics().heap_size_limit * 0.9),
    maxRssBytes: Math.floor(memory * 0.9),
  };
}

/**
 * The options to register: `interval` utilization (the last sample window, never the mean since boot) and a
 * pressure handler that passes event-loop pressure until two sample windows have closed after `onReady`.
 */
export function underPressureOptions(
  fastify: FastifyInstance,
  options: UnderPressureOptions,
  now: () => number = Date.now,
): Record<string, unknown> {
  let readyAt: number | undefined;
  fastify.addHook("onReady", async () => {
    readyAt = now();
  });
  const bootWindowOpen = () =>
    readyAt === undefined || now() < readyAt + 2 * PRESSURE_SAMPLE_INTERVAL_MS;
  return {
    ...options,
    sampleInterval: PRESSURE_SAMPLE_INTERVAL_MS,
    eventLoopUtilizationMode: "interval",
    retryAfter: RETRY_AFTER_SECONDS,
    pressureHandler: (_req: unknown, reply: FastifyReply, type: string) => {
      if (EVENT_LOOP_TYPES.has(type) && bootWindowOpen()) return undefined;
      reply.header("Retry-After", String(RETRY_AFTER_SECONDS));
      return Promise.reject(new ServiceUnavailableError());
    },
  };
}
