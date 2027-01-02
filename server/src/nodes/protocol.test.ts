import { describe, expect, it } from "vitest";
import type { ManagedNode } from "../types.js";
import {
  fitServerObservationResponse,
  nodeAdvertisesCapability,
  nodeCapabilities,
  nodeFeatures,
  nodeProtocolVersion,
  normalizeNodeHello,
  normalizeNodeToPanelMessage,
  normalizePanelToNodeMessage,
  normalizePanelWelcome,
  encodeTransferChunk,
  createTransferChunkEncoder,
  decodeTransferChunk,
  utf8ExceedsBytes
} from "./protocol.js";

function hello(overrides: Record<string, unknown> = {}) {
  return {
    type: "hello",
    nodeId: "node-1",
    nodeSecret: "secret",
    nodeName: "Remote Node",
    agentVersion: "1.5.2",
    buildId: "commit-sha",
    startupId: "startup-id",
    protocolVersion: nodeProtocolVersion,
    capabilities: [...nodeCapabilities],
    features: [...nodeFeatures],
    dockerStatus: "available",
    dataPathStatus: "ready",
    totalMemory: 1024,
    ...overrides
  };
}

function node(overrides: Partial<ManagedNode> = {}): ManagedNode {
  return {
    id: "node-1",
    name: "Remote Node",
    type: "remote",
    status: "online",
    isInternal: false,
    protocolVersion: nodeProtocolVersion,
    capabilities: [...nodeCapabilities],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides
  };
}

describe("node protocol v3.1", () => {
  it("accepts complete v3.1 secret and join-token hellos", () => {
    expect(normalizeNodeHello(hello())).toMatchObject({ protocolVersion: "3.1", buildId: "commit-sha", features: [...nodeFeatures] });
    expect(normalizeNodeHello(hello({ nodeId: null, nodeSecret: undefined, joinToken: "join-token" }))).toMatchObject({
      nodeId: null,
      joinToken: "join-token"
    });
  });

  it("carries a reported update failure and drops an unusable one without losing the session", () => {
    const failure = {
      at: "2026-08-14T10:00:00.000Z",
      stage: "start",
      message: "The replacement container could not start",
      image: "nl2109/serversentinel:26.8.13",
      recovered: true,
      containerName: "serversentinel-node"
    };

    expect(normalizeNodeHello(hello({ updateFailure: failure })).updateFailure).toEqual(failure);
    expect(normalizeNodeHello(hello({ updateFailure: { ...failure, stage: "invented" } })).updateFailure).toBeUndefined();
    expect(normalizeNodeHello(hello({ updateFailure: { stage: "start" } })).updateFailure).toBeUndefined();
    expect(normalizeNodeHello(hello({ updateFailure: "broken" })).updateFailure).toBeUndefined();
    expect(normalizeNodeHello(hello()).updateFailure).toBeUndefined();
  });

  it("rejects non-current protocols, incomplete hellos, capabilities, and features", () => {
    expect(() => normalizeNodeHello(hello({ protocolVersion: "3.0" }))).toThrow("protocol 3.1 is required");
    expect(() => normalizeNodeHello(hello({ protocolVersion: "2.0" }))).toThrow("protocol 3.1 is required");
    expect(() => normalizeNodeHello({ type: "hello", protocolVersion: "3.1" })).toThrow("capabilities must be an array");
    expect(normalizeNodeHello(hello({ capabilities: ["server.start", "future.safe.command"] })).capabilities).toEqual(["server.start"]);
    expect(() => normalizeNodeHello(hello({ features: ["binary-transfer"] }))).toThrow("missing required protocol features");
  });

  it("centralizes full capability checks for v3 nodes", () => {
    expect(nodeAdvertisesCapability(node({ capabilities: ["server.start"] }), "files.list")).toBe(false);
    expect(nodeAdvertisesCapability(node(), "server.players.read")).toBe(true);
  });

  it("negotiates only known 3.1 transport features", () => {
    expect(normalizePanelWelcome({ type: "welcome", nodeId: "node-1", accepted: true, protocolVersion: "3.1", features: [...nodeFeatures] })).toMatchObject({
      protocolVersion: "3.1",
      features: [...nodeFeatures]
    });
    expect(() => normalizePanelWelcome({ type: "welcome", nodeId: "node-1", accepted: true, features: ["future-feature"] })).toThrow("unsupported features");
  });

  it("requires the current protocol and both transport features only for accepted welcomes", () => {
    const welcome = { type: "welcome", nodeId: "node-1", accepted: true, protocolVersion: nodeProtocolVersion, features: [...nodeFeatures] };
    expect(() => normalizePanelToNodeMessage({ ...welcome, features: ["binary-transfer"] })).toThrow("missing required protocol features");
    expect(() => normalizePanelWelcome({ ...welcome, features: undefined })).toThrow("missing required protocol features");
    expect(() => normalizePanelWelcome({ ...welcome, protocolVersion: "3.0" })).toThrow("unsupported protocol 3.0");
    expect(() => normalizePanelWelcome({ ...welcome, protocolVersion: undefined })).toThrow("unsupported protocol unknown");
    expect(normalizePanelWelcome({ type: "welcome", accepted: false, error: "Authentication failed" })).toMatchObject({ accepted: false, error: "Authentication failed" });
    expect(normalizePanelWelcome({ ...welcome, features: [...nodeFeatures, ...nodeFeatures] }).features).toEqual([...nodeFeatures]);
  });

  it("reuses a transfer header without changing 3.1 frame bytes or sharing mutable frames", () => {
    const id = "00112233-4455-6677-8899-aabbccddeeff";
    const encode = createTransferChunkEncoder(id);
    const first = encode(Buffer.from("first"));
    const second = encode(Buffer.from("second"));
    expect(first).toEqual(Buffer.concat([Buffer.from("0100112233445566778899aabbccddeeff", "hex"), Buffer.from("first")]));
    first.fill(0);
    expect(decodeTransferChunk(second)).toEqual({ id, payload: Buffer.from("second") });
    expect(decodeTransferChunk(encode(Buffer.alloc(0)))).toEqual({ id, payload: Buffer.alloc(0) });
    expect(decodeTransferChunk(encode(Buffer.alloc(256 * 1024))).payload.byteLength).toBe(256 * 1024);
    expect(() => encode(Buffer.alloc(256 * 1024 + 1))).toThrow("256 KiB");
    expect(() => createTransferChunkEncoder(`${id}deadbeef`)).toThrow("UUID");
    expect(() => createTransferChunkEncoder(id.replaceAll("-", ""))).toThrow("UUID");
  });

  it("encodes bounded binary chunks with raw UUID transfer ids", () => {
    const id = "00112233-4455-6677-8899-aabbccddeeff";
    const encoded = encodeTransferChunk(id, Buffer.from("hello"));
    expect(encoded[0]).toBe(0x01);
    expect(encoded.byteLength).toBe(22);
    expect(decodeTransferChunk(encoded)).toEqual({ id, payload: Buffer.from("hello") });
    expect(() => encodeTransferChunk(id, Buffer.alloc(256 * 1024 + 1))).toThrow("256 KiB");
  });

  it("accepts the capability-gated streamed export download", () => {
    expect(nodeCapabilities).toContain("exports.download");
    expect(normalizePanelToNodeMessage({
      type: "transferStart",
      id: "00112233-4455-4677-8899-aabbccddeeff",
      direction: "download",
      command: "exports.download",
      payload: {},
      maxBytes: 1024
    })).toMatchObject({ command: "exports.download", direction: "download", maxBytes: 1024 });
  });

  it("validates the download window", () => {
    const id = "00112233-4455-4677-8899-aabbccddeeff";
    const start = { type: "transferStart", id, direction: "download", command: "files.download", payload: {} };
    expect(normalizePanelToNodeMessage({ ...start, window: 1024 })).toMatchObject({ window: 1024 });
    expect(() => normalizePanelToNodeMessage({ ...start, window: 0 })).toThrow("window must be a positive number");
    expect(normalizePanelToNodeMessage({ type: "transferWindow", id, limit: 2048 })).toEqual({ type: "transferWindow", id, limit: 2048 });
    expect(() => normalizePanelToNodeMessage({ type: "transferWindow", id })).toThrow("limit must be a positive number");
  });

  it("rejects malformed stream and observation messages", () => {
    expect(() => normalizeNodeToPanelMessage({ type: "streamData", id: "stream-1", event: { type: "progress", progress: 101, task: "bad" } })).toThrow("between 0 and 100");
    expect(() => normalizeNodeToPanelMessage({ type: "streamData", id: "stream-1", event: { type: "unknown" } })).toThrow("Unsupported stream event");
  });
});

describe("observation reply budget", () => {
  it("swaps the largest log and overview sections for retryable errors until the reply fits", () => {
    const tail = (bytes: number) => ({ text: "x".repeat(bytes), source: "logs/latest.log" as const, reset: true });
    const response = {
      observedAt: "2026-12-06T00:00:00.000Z",
      items: [
        { serverId: "small", status: { running: true }, logs: tail(1_000) },
        { serverId: "large", status: { running: true }, logs: tail(60_000) },
        { serverId: "medium", status: { running: true }, logs: tail(30_000), overviewFiles: { properties: "motd=x" } }
      ]
    };

    const fitted = fitServerObservationResponse(response, 50_000);

    expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(50_000);
    expect(fitted.items[1].logs).toBeUndefined();
    expect(fitted.items[1].errors?.logs).toMatchObject({ code: "observation_too_large", retryable: true });
    expect(fitted.items[1].status).toEqual({ running: true });
    expect(fitted.items[0].logs?.text).toHaveLength(1_000);
    expect(fitted.items[2].logs?.text).toHaveLength(30_000);
  });

  it("returns a reply that already fits unchanged", () => {
    const response = { observedAt: "2026-12-06T00:00:00.000Z", items: [{ serverId: "a", logs: { text: "ok", source: "docker" as const } }] };
    expect(fitServerObservationResponse(response, 8_000)).toEqual(response);
  });

  it("decodes consecutive and interleaved transfer UUIDs accurately and checks UTF-8 byte limits", () => {
    const idA = "00112233-4455-6677-8899-aabbccddeeff";
    const idB = "ffeeddcc-bbaa-9988-7766-554433221100";
    const encA = createTransferChunkEncoder(idA);
    const encB = createTransferChunkEncoder(idB);

    expect(decodeTransferChunk(encA(Buffer.from("one")))).toEqual({ id: idA, payload: Buffer.from("one") });
    expect(decodeTransferChunk(encA(Buffer.from("two")))).toEqual({ id: idA, payload: Buffer.from("two") });
    expect(decodeTransferChunk(encB(Buffer.from("three")))).toEqual({ id: idB, payload: Buffer.from("three") });
    expect(decodeTransferChunk(encA(Buffer.from("four")))).toEqual({ id: idA, payload: Buffer.from("four") });

    expect(utf8ExceedsBytes("hello", 5)).toBe(false);
    expect(utf8ExceedsBytes("hello", 4)).toBe(true);
    expect(utf8ExceedsBytes("€€", 6)).toBe(false);
    expect(utf8ExceedsBytes("€€", 5)).toBe(true);
    expect(utf8ExceedsBytes("😀😀", 8)).toBe(false);
    expect(utf8ExceedsBytes("😀😀", 7)).toBe(true);
  });
});
