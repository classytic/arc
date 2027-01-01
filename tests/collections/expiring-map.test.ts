import { afterEach, describe, expect, it, vi } from "vitest";
import { ExpiringMap } from "../../src/collections/expiringMap.js";

let time = 0;
const clock = () => time;

afterEach(() => {
  time = 0;
  vi.restoreAllMocks();
});

describe("ExpiringMap", () => {
  it("drops an entry when its time is up, without a timer", () => {
    const map = new ExpiringMap<string, number>(10, clock);
    map.set("a", 1, 100);
    time = 99;
    expect(map.get("a")).toBe(1);
    time = 100;
    expect(map.get("a")).toBeUndefined();
    expect(map.size).toBe(0);
  });

  it("makes room by dropping expired entries before a live one", () => {
    const map = new ExpiringMap<string, number>(2, clock);
    map.set("live", 1, 10_000);
    map.set("dead", 2, 10);
    time = 20;
    map.set("new", 3, 10_000);
    expect(map.get("live")).toBe(1);
    expect(map.get("new")).toBe(3);
  });

  it("drops the entry written longest ago once every entry is live", () => {
    const map = new ExpiringMap<string, number>(2, clock);
    map.set("a", 1, 1000);
    map.set("b", 2, 1000);
    map.set("a", 1, 1000);
    map.set("c", 3, 1000);
    expect([...map.entries()].map(([key]) => key)).toEqual(["a", "c"]);
  });

  it("does not scan the table for every new key while it is full", () => {
    const map = new ExpiringMap<string, number>(1_000, clock);
    for (let i = 0; i < 1_000; i++) map.set(`k${i}`, i, 60_000);
    const sweep = vi.spyOn(map, "sweep");
    for (let i = 0; i < 5_000; i++) map.set(`flood${i}`, i, 60_000);
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(map.size).toBe(1_000);
    time = 1_000;
    map.set("later", 1, 60_000);
    expect(sweep).toHaveBeenCalledTimes(2);
  });

  it("keeps nothing at capacity 0 and refuses a capacity that is not one", () => {
    const none = new ExpiringMap<string, number>(0, clock);
    none.set("a", 1, 1000);
    expect(none.size).toBe(0);
    expect(() => new ExpiringMap(Number.NaN)).toThrow("capacity must be a non-negative integer");
  });

  it("never drops a live entry at capacity Infinity", () => {
    const map = new ExpiringMap<number, number>(Infinity, clock);
    for (let i = 0; i < 20_000; i++) map.set(i, i, 1000);
    expect(map.size).toBe(20_000);
    time = 1000;
    map.sweep();
    expect(map.size).toBe(0);
  });
});
