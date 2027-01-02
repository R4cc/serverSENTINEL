import { describe, expect, it } from "vitest";
import { parsePlayerLoginAddresses } from "../players/loginAddresses.js";
import { forEachLogLine, parseLogEvent } from "./logEvents.js";

const event = (message: string, level = "INFO") => parseLogEvent(`[10:00:00] [Server thread/${level}]: ${message}`, "docker", 0, new Date("2026-06-01T12:00:00Z"));

describe("server log events", () => {
  it.each([
    ["sodium-0.6.jar was disabled", "sodium-0.6.jar"],
    ["Found old lib.jar and new.jar, disabling both", "Found old lib.jar"],
    ["Disabling mods: a.jar, b.jar", "b.jar"],
    ["Found sodium-0.6.jar.disabled", "Found sodium-0.6.jar"],
    ["Disabled extra+lib.jar", "lib.jar"],
    ["Skipping mod 'Sodium Extra' was disabled by config", "Sodium Extra"],
    ["Disabled mod Lithium: incompatible", "Lithium"]
  ])("names the disabled mod in %j", (message, name) => {
    expect(event(message)).toMatchObject({ eventType: "mod_disabled", message: `Mod disabled: ${name}` });
  });

  it("names an exception by its class", () => {
    expect(event("Caused by: java.lang.IllegalStateException: broken", "ERROR")).toMatchObject({ eventType: "exception_caught", subject: "IllegalStateException" });
  });

  it.each([
    ["jars next to an unrelated word", "x.jar ".repeat(5_000) + "disablx"],
    ["jars after the word", `disabled ${"x.jar ".repeat(5_000)}!`],
    ["mods without an end", "mod ".repeat(8_000) + "disabl"],
    ["spaces in a disconnect", `Disconnecting a${" ".repeat(32_000)}b`],
    ["spaces in a player name", `a(${" ".repeat(32_000)}b lost connection: x`],
    ["a dotted name that is no exception", `${"a.".repeat(16_000)} error`],
    ["half-written logins", `${"name=a (".repeat(4_000)} logged in`]
  ])("reads a very long line of %s without stalling the panel", (_case, message) => {
    const startedAt = performance.now();
    event(message, "ERROR");
    parsePlayerLoginAddresses(message);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });

  it("starts at a line and keeps its number", () => {
    const lines: Array<[string, number]> = [];
    forEachLogLine("one\r\ntwo\nthree", (line, index) => lines.push([line, index]), 5);
    expect(lines).toEqual([["two", 1], ["three", 2]]);
  });
});
