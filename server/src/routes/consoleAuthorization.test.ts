import Fastify, { type FastifyInstance } from "fastify";
import websocket from "@fastify/websocket";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { Session, StoredUser } from "../types.js";
import { registerServerRoutes } from "./serverRoutes.js";

const state = vi.hoisted(() => ({
  session: undefined as Session | undefined,
  user: undefined as StoredUser | undefined,
  attach: vi.fn(),
  detach: vi.fn(),
  sendConsoleCommand: vi.fn()
}));
vi.mock("../appServices.js", () => ({
  runtimeForNodeId: vi.fn(), runtimeForServer: () => ({ sendConsoleCommand: state.sendConsoleCommand }),
  services: {
    sessionsRepository: { find: () => state.session, delete: () => { state.session = undefined; } },
    usersRepository: { findById: () => state.user },
    exportCoordinator: { withMutation: (_id: string, action: () => unknown) => action() }
  }
}));
vi.mock("../servers/store.js", () => ({ getServer: async () => ({ id: "server" }), listManagedServers: async () => [] }));
vi.mock("../servers/consoleService.js", () => ({ consoleHub: { attach: state.attach } }));

let app: FastifyInstance;
let socket: WebSocket | undefined;
beforeEach(async () => {
  state.session = { id: "token", userId: "user", createdAt: new Date().toISOString() };
  state.user = { id: "user", username: "viewer", permissions: ["console.view"] } as StoredUser;
  state.detach.mockReset();
  state.sendConsoleCommand.mockReset().mockResolvedValue({ ok: true });
  state.attach.mockReset().mockReturnValue(state.detach);
  app = Fastify();
  await app.register(websocket);
  registerServerRoutes(app);
  await app.ready();
});
afterEach(async () => {
  socket?.terminate();
  socket = undefined;
  await app.close();
});

async function connect() {
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  socket = new WebSocket(`${address.replace("http", "ws")}/ws/console?serverId=server`, { headers: { cookie: "serversentinel_session=token" } });
  await vi.waitFor(() => expect(state.attach).toHaveBeenCalledOnce());
  return socket;
}

describe("console socket session revocation", () => {
  it.each(["missing session", "missing permission"])("rejects and closes an unauthorized console socket with %s", async (reason) => {
    if (reason === "missing session") state.session = undefined;
    else state.user!.permissions = [];
    const closed = Promise.withResolvers<number>();
    socket = await app.injectWS("/ws/console?serverId=server", { headers: { cookie: "serversentinel_session=token" } }, {
      onInit: (client) => { client.once("close", (code) => closed.resolve(code)); }
    });
    expect(await closed.promise).toBe(1008);
    expect(state.attach).not.toHaveBeenCalled();
  });

  it.each(["logout", "permission removal"])("closes a live socket and refuses further output after %s", async (reason) => {
    const client = await connect();
    const closed = new Promise<number>((resolve) => client.once("close", (code) => resolve(code)));
    const authorized = state.attach.mock.calls[0][2] as () => boolean;
    expect(authorized()).toBe(true);
    if (reason === "logout") state.session = undefined;
    else state.user!.permissions = [];
    expect(authorized()).toBe(false);
    expect(await closed).toBe(1008);
    await vi.waitFor(() => expect(state.detach).toHaveBeenCalledOnce());
  });

  it("detaches when the viewer disconnects", async () => {
    const client = await connect();
    client.close();
    await vi.waitFor(() => expect(state.detach).toHaveBeenCalledOnce());
  });
});

describe("console commands", () => {
  const send = (payload?: Record<string, unknown>) => app.inject({
    method: "POST", url: "/api/servers/server/command", headers: { cookie: "serversentinel_session=token" }, ...(payload ? { payload } : {})
  });
  beforeEach(() => { state.user!.permissions = ["console.view", "console.command"]; });

  it("requires permission to send commands", async () => {
    state.user!.permissions = ["console.view"];
    expect((await send({ command: "list" })).statusCode).toBe(403);
    expect(state.sendConsoleCommand).not.toHaveBeenCalled();
  });

  it.each([undefined, {}, { command: 5 }, { command: "  " }, { command: "say one\nsay two" }, { command: "say \u0003" }])("rejects %j as a bad request", async (payload) => {
    expect((await send(payload)).statusCode).toBe(400);
    expect(state.sendConsoleCommand).not.toHaveBeenCalled();
  });

  it("delivers commands that arrive while another one is still being sent", async () => {
    const pending = Promise.withResolvers<unknown>();
    state.sendConsoleCommand.mockReturnValueOnce(pending.promise);
    const first = send({ command: "save-all" });
    await vi.waitFor(() => expect(state.sendConsoleCommand).toHaveBeenCalledOnce());
    const second = await send({ command: " say\thello " });
    pending.resolve({ ok: true });
    expect([(await first).statusCode, second.statusCode]).toEqual([200, 200]);
    expect(state.sendConsoleCommand.mock.calls.map(([, command]) => command)).toEqual(["save-all", "say hello"]);
  });
});
