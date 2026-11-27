/**
 * `ModuleTestApp.reset()` / `resetAppData(app)`: one booted app serves many test files. A reset
 * empties the database through the factory that provisioned it (indexes kept) and then runs every
 * module's `onDataReset` arm, so in-memory state derived from data (caches, versions) is dropped by
 * the module that owns it. A factory that cannot reset, or a hook that throws, fails the reset.
 */
import mongoose from "mongoose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defineModule, extendModule } from "../../src/factory/module/index.js";
import type { ModuleTestApp } from "../../src/testing/bootModuleApp.js";
import { bootModuleApp } from "../../src/testing/bootModuleApp.js";
import { resetAppData } from "../../src/testing/dataReset.js";

describe("reset on the built-in Mongo database", () => {
  let t: ModuleTestApp;
  const calls: string[] = [];
  let cachedVersion: number | undefined;

  beforeAll(async () => {
    t = await bootModuleApp([
      defineModule({
        name: "settings",
        bootstrap: () => ({}),
        onDataReset: () => {
          calls.push("settings");
          cachedVersion = undefined;
        },
      }),
      extendModule(
        defineModule({
          name: "catalog",
          dependsOn: ["settings"],
          bootstrap: () => ({}),
          onDataReset: () => {
            calls.push("catalog");
          },
        }),
        { onDataReset: () => void calls.push("catalog:host") },
      ),
    ]);
  }, 120_000);

  afterAll(async () => {
    await t?.close();
  });

  it("empties every collection and keeps its indexes", async () => {
    const widgets = mongoose.connection.collection("widgets");
    await widgets.createIndex({ sku: 1 }, { unique: true, name: "sku_unique" });
    await widgets.insertMany([{ sku: "a" }, { sku: "b" }]);
    await mongoose.connection.collection("gadgets").insertOne({ n: 1 });

    await t.reset();

    expect(await widgets.countDocuments()).toBe(0);
    expect(await mongoose.connection.collection("gadgets").countDocuments()).toBe(0);
    const names = (await widgets.indexes()).map((i) => i.name);
    expect(names).toContain("sku_unique");
    // The unique index still fences: a reset that dropped it would accept the duplicate.
    await widgets.insertOne({ sku: "a" });
    await expect(widgets.insertOne({ sku: "a" })).rejects.toThrow(/duplicate key/);
  });

  it("runs every module's onDataReset in composition order, a host extension after its module", async () => {
    calls.length = 0;
    cachedVersion = 7;
    await t.reset();
    expect(calls).toEqual(["settings", "catalog", "catalog:host"]);
    expect(cachedVersion).toBeUndefined();
  });

  it("resetAppData(app) runs the hooks alone, for a host that owns its database lease", async () => {
    calls.length = 0;
    await mongoose.connection.collection("kept").insertOne({ n: 1 });
    await resetAppData(t.app);
    expect(calls).toEqual(["settings", "catalog", "catalog:host"]);
    expect(await mongoose.connection.collection("kept").countDocuments()).toBe(1);
  });
});

describe("reset refusals", () => {
  it("a database factory without reset() refuses rather than leaving data behind", async () => {
    const t = await bootModuleApp([defineModule({ name: "demo", bootstrap: () => ({}) })], {
      database: async () => ({ uri: "fake://", connection: {}, teardown: async () => {} }),
    });
    try {
      await expect(t.reset()).rejects.toThrow(/cannot reset/);
    } finally {
      await t.close();
    }
  });

  it("a throwing hook fails the reset and names its module; the others still run", async () => {
    const ran: string[] = [];
    let wiped = false;
    const t = await bootModuleApp(
      [
        defineModule({
          name: "broken",
          bootstrap: () => ({}),
          onDataReset: () => {
            throw new Error("cache refused");
          },
        }),
        defineModule({
          name: "after",
          bootstrap: () => ({}),
          onDataReset: () => void ran.push("after"),
        }),
      ],
      {
        database: async () => ({
          uri: "fake://",
          connection: {},
          reset: async () => {
            wiped = true;
          },
          teardown: async () => {},
        }),
      },
    );
    try {
      await expect(t.reset()).rejects.toThrow(/broken.*cache refused/);
      expect(wiped).toBe(true);
      expect(ran).toEqual(["after"]);
    } finally {
      await t.close();
    }
  });
});
