export function serverFixture({ id, displayName, storageName, runtimeProfile, ...overrides }) {
  const now = new Date().toISOString();
  return {
    id, displayName, nodeId: "local", nodeName: "Panel Host",
    directoryLabel: `/test/${storageName}`, storageName, schedules: [],
    runtimeProfile: { minecraftVersion: "1.21.4", runtimeType: "fabric", javaMajorVersion: 21, ...runtimeProfile },
    dockerContainer: storageName, dockerImage: "test", hasDockerContainer: true,
    javaArgs: "-Xmx2G", createdAt: now, updatedAt: now,
    ...overrides
  };
}

export async function panelFixture(context, baseUrl, servers, appOverrides = {}) {
  const read = async path => (await context.request.get(`${baseUrl}${path}`, { headers: { "X-Requested-With": "XMLHttpRequest" } })).json();
  const session = await read("/api/auth/session");
  const nodes = [{ id: "local", name: "Panel Host", type: "local", status: "online", isInternal: true, dockerStatus: "available", dataPathStatus: "ready", totalMemory: 32 * 1024 ** 3 }];
  return {
    session: { ...session, demo: false },
    nodes,
    app: { ...await read("/api/app"), servers, nodes, currentUser: session.user, dockerSocketMounted: true, ...appOverrides }
  };
}
