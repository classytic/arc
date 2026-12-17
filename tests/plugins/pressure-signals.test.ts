/** The MongoDB pool-wait signal, driven by hand-fired driver events (no database). */
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { mongoPoolWaitSignal } from "../../src/plugins/pressure-signals.js";

describe("mongoPoolWaitSignal", () => {
  it("counts requests waiting for a connection, as a share of saturatedAt", () => {
    const client = new EventEmitter();
    const signal = mongoPoolWaitSignal(client, { saturatedAt: 10 });
    for (let i = 0; i < 6; i++) client.emit("connectionCheckOutStarted");
    client.emit("connectionCheckedOut");
    client.emit("connectionCheckOutFailed");
    expect(signal.waiting()).toBe(4);
    expect(signal.read()).toBe(0.4);
    expect(signal.name).toBe("mongo-pool-wait");
  });

  it("never goes below zero and stops counting once detached", () => {
    const client = new EventEmitter();
    const signal = mongoPoolWaitSignal(client);
    client.emit("connectionCheckedOut");
    expect(signal.waiting()).toBe(0);
    signal.detach();
    client.emit("connectionCheckOutStarted");
    expect(signal.waiting()).toBe(0);
    expect(client.listenerCount("connectionCheckOutStarted")).toBe(0);
  });

  it("refuses a non-positive saturatedAt", () => {
    expect(() => mongoPoolWaitSignal(new EventEmitter(), { saturatedAt: 0 })).toThrow(
      /saturatedAt/,
    );
  });
});
