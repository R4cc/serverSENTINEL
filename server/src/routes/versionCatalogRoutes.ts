import type { FastifyInstance } from "fastify";
import { requireRequestPermission, requireVersionCatalogAccess } from "../auth/sessionService.js";
import { badRequest } from "../http/errors.js";
import { optionalString } from "../storage/valueValidation.js";
import { serverRuntimeDefinition } from "@serversentinel/contracts";
import { parseServerRuntimeType, serverJarProvider } from "../servers/provisioning.js";

export function registerVersionCatalogRoutes(app: FastifyInstance) {
app.get("/api/runtime/types", async (request) => {
  await requireVersionCatalogAccess(request);
  return {
    runtimes: (["fabric", "paper"] as const).map((runtimeType) => serverRuntimeDefinition(runtimeType))
  };
});

app.get<{ Params: { runtimeType: string } }>("/api/runtime/:runtimeType/minecraft-versions", async (request) => {
  await requireVersionCatalogAccess(request);
  const runtimeType = parseServerRuntimeType(request.params.runtimeType);
  return { runtimeType, versions: await serverJarProvider.listMinecraftVersions(runtimeType) };
});

app.get<{ Params: { runtimeType: string }; Querystring: { minecraftVersion?: string; refresh?: string } }>("/api/runtime/:runtimeType/versions", async (request) => {
  await requireVersionCatalogAccess(request);
  const minecraftVersion = optionalString(request.query.minecraftVersion, "minecraftVersion")?.trim();
  if (!minecraftVersion) badRequest("minecraftVersion is required", { code: "VALIDATION_ERROR" });
  const runtimeType = parseServerRuntimeType(request.params.runtimeType);
  return {
    runtimeType,
    minecraftVersion,
    runtimeVersions: await serverJarProvider.listRuntimeVersions(runtimeType, minecraftVersion, { forceRefresh: request.query.refresh === "true" })
  };
});

app.post<{ Params: { runtimeType: string }; Body: { minecraftVersion?: string; runtimeVersion?: string; preferStable?: boolean; refresh?: boolean } }>("/api/runtime/:runtimeType/resolve", async (request) => {
  await requireRequestPermission(request, "servers.create");
  const minecraftVersion = optionalString(request.body.minecraftVersion, "minecraftVersion")?.trim();
  if (!minecraftVersion) badRequest("minecraftVersion is required", { code: "VALIDATION_ERROR" });
  const runtimeType = parseServerRuntimeType(request.params.runtimeType);
  const runtimeProfile = await serverJarProvider.resolveServerJar({
    runtimeType,
    minecraftVersion,
    runtimeVersion: optionalString(request.body.runtimeVersion, "runtimeVersion")?.trim() || "latest",
    preferStable: request.body.preferStable !== false,
    forceRefresh: request.body.refresh === true
  });
  return { runtimeProfile, warnings: [] };
});

}
