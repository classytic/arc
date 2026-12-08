/**
 * `arcPlugins` and every options object under it refuse a key arc does not read, at boot,
 * naming the nearest key arc does read: an unread key configures nothing and says nothing.
 */

import { describe, expect, it } from "vitest";
import { createApp } from "../../src/factory/createApp.js";

type AppOptions = Parameters<typeof createApp>[0];

async function bootProblems(arcPlugins: unknown) {
  try {
    const app = await createApp({ preset: "testing", logger: false, arcPlugins } as AppOptions);
    await app.close();
    return undefined;
  } catch (err) {
    return err as Error & { problems?: Array<{ code: string; message: string; fix: string }> };
  }
}

describe("arcPlugins unknown keys", () => {
  it("schedules: a job list passed to the runner options is refused, not dropped", async () => {
    const err = await bootProblems({ schedules: { singleReplica: true, schedules: [] } });
    expect(err?.problems).toEqual([
      expect.objectContaining({
        code: "config-unknown-key",
        message: expect.stringContaining("arcPlugins.schedules: unknown key `schedules`"),
        fix: expect.stringContaining("scheduledJobs"),
      }),
    ]);
  });

  it("names the nearest key, on arcPlugins itself and on each options object", async () => {
    const err = await bootProblems({
      helth: true,
      events: { logEvent: true },
      health: { check: [] },
      gracefulShutdown: { drainDelay: 10 },
      caching: { maxage: 5 },
      metrics: { paht: "/m" },
    });
    const byWhere = Object.fromEntries((err?.problems ?? []).map((p) => [p.message, p.fix]));
    expect(byWhere).toEqual({
      "arcPlugins: unknown key `helth`": "did you mean `health`?",
      "arcPlugins.events: unknown key `logEvent`": "did you mean `logEvents`?",
      "arcPlugins.health: unknown key `check`": "did you mean `checks`?",
      "arcPlugins.gracefulShutdown: unknown key `drainDelay`": "did you mean `drainDelayMs`?",
      "arcPlugins.caching: unknown key `maxage`": "did you mean `maxAge`?",
      "arcPlugins.metrics: unknown key `paht`": "did you mean `path`?",
    });
  });

  it("boots with every key spelled the way arc reads it", async () => {
    const err = await bootProblems({
      requestId: true,
      health: { checks: [] },
      events: { logEvents: false },
      schedules: { singleReplica: true },
      caching: false,
      metrics: false,
    });
    expect(err).toBeUndefined();
  });
});
