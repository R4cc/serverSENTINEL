import { describe, expect, it } from "vitest";
import { addressEndpoint, parsePlayerLoginAddress, parsePlayerLoginAddresses } from "./loginAddresses.js";

const referenceDate = new Date("2026-08-16T12:00:00.000Z");

describe("Minecraft login address parsing", () => {
  it("reads the player and address out of a modern login line", () => {
    const login = parsePlayerLoginAddress(
      "[11:59:00] [Server thread/INFO]: SullyTheSnak[/203.0.113.5:51234] logged in with entity id 42 at (12.5, 64.0, -8.5)",
      referenceDate
    );
    expect(login).toMatchObject({ player: "SullyTheSnak", address: "203.0.113.5", port: 51234 });
    expect(Number.isFinite(Date.parse(login!.at!))).toBe(true);
  });

  it("reads the older game-profile form the same way", () => {
    const login = parsePlayerLoginAddress(
      "[11:59:00] [Server thread/INFO]: com.mojang.authlib.GameProfile@1f[id=abc,name=EnderBobo,properties={}] (/198.51.100.20:49111) logged in with entity id 7",
      referenceDate
    );
    expect(login?.player).toBe("EnderBobo");
    expect(login?.address).toBe("198.51.100.20");
    expect(login?.port).toBe(49111);
  });

  it("keeps an IPv6 client's address whole", () => {
    const login = parsePlayerLoginAddress(
      "[11:59:00] [Server thread/INFO]: Pixel_Panda[/[2001:db8::1a2b]:51234] logged in with entity id 9",
      referenceDate
    );
    expect(login?.address).toBe("2001:db8::1a2b");
    expect(login?.port).toBe(51234);
  });

  it("ignores every other line the console produces, including joins and disconnects", () => {
    for (const line of [
      "[11:59:00] [Server thread/INFO]: SullyTheSnak joined the game",
      "[11:59:00] [Server thread/INFO]: SullyTheSnak lost connection: Disconnected",
      "[11:59:00] [Server thread/INFO]: Done (12.345s)! For help, type \"help\"",
      "[11:59:00] [Server thread/INFO]: UUID of player SullyTheSnak is 0d0e0f10-1112-4131-8415-161718191a1b",
      ""
    ]) {
      expect(parsePlayerLoginAddress(line, referenceDate), line).toBeNull();
    }
  });

  it("reads the game profile of a record, as newer versions print it", () => {
    const line = "[11:59:00] [Server thread/INFO]: GameProfile[id=0d0e0f10-1112-4131-8415-161718191a1b, name=Alice, properties={}] (/198.51.100.20:49111) logged in with entity id 7";
    expect(parsePlayerLoginAddress(line, referenceDate)).toMatchObject({ player: "Alice", address: "198.51.100.20", port: 49111 });
  });

  it("ignores a login that a player typed", () => {
    for (const typed of [
      "<Mallory> name=Alice (/203.0.113.5:1234) logged in with",
      "[Not Secure] <Mallory> name=Alice (/203.0.113.5:1234) logged in with",
      "* Mallory name=Alice (/203.0.113.5:1234) logged in with",
      "[Admin] Mallory: name=Alice (/203.0.113.5:1234) logged in with",
      "[Server] GameProfile[id=abc, name=Alice] (/203.0.113.5:1234) logged in with",
      "Mallory: com.mojang.authlib.GameProfile@1f[id=abc,name=Alice] (/203.0.113.5:1234) logged in with",
      "Mallory issued server command: /msg Bob name=Alice (/203.0.113.5:1234) logged in with"
    ]) {
      expect(parsePlayerLoginAddress(`[11:59:00] [Server thread/INFO]: ${typed}`, referenceDate), typed).toBeNull();
    }
  });

  it("reads every login in a block of console output", () => {
    const text = [
      "[11:58:00] [Server thread/INFO]: Starting minecraft server version 1.20.2",
      "[11:59:00] [Server thread/INFO]: AlexIsHodde[/203.0.113.5:51234] logged in with entity id 42",
      "[11:59:30] [Server thread/INFO]: AlexIsHodde joined the game",
      "[12:00:00] [Server thread/INFO]: NoobMiner[/198.51.100.7:1234] logged in with entity id 43"
    ].join("\n");
    expect(parsePlayerLoginAddresses(text, referenceDate).map((login) => login.player)).toEqual(["AlexIsHodde", "NoobMiner"]);
  });

  it("handles CRLF line endings, noisy windows, and duplicate keywords on one line", () => {
    const noise = Array.from({ length: 500 }, (_, i) => `[11:50:00] [Server thread/INFO]: Chat message #${i}`);
    const text = [
      ...noise,
      "[11:59:00] [Server thread/INFO]: DoubleCheck[/203.0.113.9:5555] logged in with entity id 7 (logged in)",
      ...noise
    ].join("\r\n");
    expect(parsePlayerLoginAddresses(text, referenceDate)).toEqual([
      expect.objectContaining({ player: "DoubleCheck", address: "203.0.113.9", port: 5555 })
    ]);
    expect(parsePlayerLoginAddresses(noise.join("\n"), referenceDate)).toEqual([]);
  });

  describe("endpoint parsing", () => {
    it("returns a source port only when the endpoint syntax is unambiguous", () => {
      expect(addressEndpoint("/203.0.113.5:51234")).toEqual({ address: "203.0.113.5", port: 51234 });
      expect(addressEndpoint("[2001:db8::1]:51234")).toEqual({ address: "2001:db8::1", port: 51234 });
      expect(addressEndpoint("2001:db8::1234")).toEqual({ address: "2001:db8::1234" });
      expect(addressEndpoint("203.0.113.5:0")).toEqual({ address: "203.0.113.5" });
      expect(addressEndpoint("203.0.113.5:65536")).toEqual({ address: "203.0.113.5" });
    });
  });
});
