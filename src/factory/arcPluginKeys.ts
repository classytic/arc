/**
 * Refuse a key under `arcPlugins` that arc does not read, with the nearest key it does. An unread
 * key configures nothing: `schedules: { schedules: [...] }` arms no job. Each table is
 * `satisfies Record<keyof T, true>`, so a field added to an options type without its entry here
 * fails the build.
 */

import { nearestKey, UNKNOWN_KEY_CODE } from "../core/defineResource/configKeys.js";
import { ArcBootError, type BootProblem, formatBootProblems } from "../utils/bootError.js";
import type { CreateAppOptions } from "./types/app-options.js";

type ArcPlugins = NonNullable<CreateAppOptions["arcPlugins"]>;
type OptionsOf<K extends keyof ArcPlugins> = Extract<NonNullable<ArcPlugins[K]>, object>;

const ARC_PLUGIN_KEYS = {
  requestId: true,
  health: true,
  gracefulShutdown: true,
  emitEvents: true,
  events: true,
  schedules: true,
  caching: true,
  sse: true,
  realtime: true,
  queryCache: true,
  metrics: true,
  versioning: true,
} as const satisfies Record<keyof ArcPlugins, true>;

const OPTION_KEYS: { readonly [K in keyof ArcPlugins]?: Record<string, true> } = {
  health: {
    prefix: true,
    checks: true,
    metrics: true,
    metricsCollector: true,
    version: true,
    collectHttpMetrics: true,
  } satisfies Record<keyof OptionsOf<"health">, true>,
  gracefulShutdown: {
    timeout: true,
    onShutdown: true,
    signals: true,
    logEvents: true,
    drainDelayMs: true,
    onForceExit: true,
  } satisfies Record<keyof OptionsOf<"gracefulShutdown">, true>,
  events: {
    memoryTransport: true,
    singleProcess: true,
    logEvents: true,
    failOpen: true,
    wal: true,
    retry: true,
    deadLetterQueue: true,
    onPublish: true,
    onPublishError: true,
    registry: true,
    validateMode: true,
    warnOnDuplicate: true,
  } satisfies Record<keyof OptionsOf<"events">, true>,
  schedules: {
    lock: true,
    holderId: true,
    enabled: true,
    singleReplica: true,
    drainTimeoutMs: true,
  } satisfies Record<keyof OptionsOf<"schedules">, true>,
  caching: {
    maxAge: true,
    etag: true,
    conditional: true,
    methods: true,
    exclude: true,
    rules: true,
  } satisfies Record<keyof OptionsOf<"caching">, true>,
  sse: {
    path: true,
    requireAuth: true,
    patterns: true,
    heartbeat: true,
    orgScoped: true,
    filter: true,
    tokenQueryParam: true,
    audience: true,
    connectionKey: true,
  } satisfies Record<keyof OptionsOf<"sse">, true>,
  realtime: {
    path: true,
    heartbeat: true,
    resources: true,
    operations: true,
    tokenQueryParam: true,
    maxConnectionMs: true,
  } satisfies Record<keyof OptionsOf<"realtime">, true>,
  queryCache: { store: true, defaults: true } satisfies Record<keyof OptionsOf<"queryCache">, true>,
  metrics: {
    path: true,
    maxSeries: true,
    prefix: true,
    onCollect: true,
  } satisfies Record<keyof OptionsOf<"metrics">, true>,
  versioning: {
    type: true,
    defaultVersion: true,
    headerName: true,
    responseHeader: true,
    versions: true,
    deprecated: true,
    sunset: true,
  } satisfies Record<keyof OptionsOf<"versioning">, true>,
};

/** A key that has a home elsewhere: the fix names that home instead of a near spelling. */
const MOVED: Readonly<Record<string, string>> = {
  "schedules.schedules":
    "jobs are declared by a module: `defineModule({ scheduledJobs: [...] })`; `arcPlugins.schedules` only configures the runner",
  "events.transport": "pass the transport as `stores.events`",
};

function unknownKeys(
  value: object,
  known: Record<string, true>,
  where: string,
  movedPrefix: string,
  problems: BootProblem[],
): void {
  const knownKeys = Object.keys(known);
  for (const key of Object.keys(value)) {
    if (Object.hasOwn(known, key)) continue;
    const moved = MOVED[`${movedPrefix}${key}`];
    const near = nearestKey(key, knownKeys);
    problems.push({
      code: UNKNOWN_KEY_CODE,
      message: `${where}: unknown key \`${key}\``,
      fix:
        moved ??
        (near ? `did you mean \`${near}\`?` : `remove it; arc reads: ${knownKeys.join(", ")}`),
    });
  }
}

/** Every unknown key on `arcPlugins` and on each options object under it, in one throw. */
export function assertKnownArcPluginKeys(arcPlugins: unknown): void {
  if (arcPlugins === undefined || arcPlugins === null || typeof arcPlugins !== "object") return;
  const problems: BootProblem[] = [];
  unknownKeys(arcPlugins, ARC_PLUGIN_KEYS, "arcPlugins", "", problems);
  for (const [name, value] of Object.entries(arcPlugins)) {
    const known = OPTION_KEYS[name as keyof ArcPlugins];
    if (!known || value === null || typeof value !== "object" || Array.isArray(value)) continue;
    unknownKeys(value, known, `arcPlugins.${name}`, `${name}.`, problems);
  }
  if (problems.length === 0) return;
  throw new ArcBootError(
    formatBootProblems("createApp: arcPlugins keys arc does not read", problems),
    problems,
  );
}
