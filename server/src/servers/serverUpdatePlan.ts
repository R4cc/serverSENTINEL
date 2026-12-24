import { defaultDockerImageForMinecraftVersion } from "@serversentinel/contracts";
import { maxServerPort, minServerPort } from "../config.js";
import { optionalStrictBoolean, validateDockerContainerName, validateDockerImageName, validateJavaArgs } from "../http/validation.js";
import { runtimeProfileForServer } from "../runtime/profile.js";
import { DEFAULT_MINECRAFT_JAVA_ARGS } from "../runtime/minecraftRuntime.js";
import { runtimeSelection, runtimeUpdatePlan } from "../runtime/selection.js";
import { defaultServerContainerName } from "../storage/serverIdentity.js";
import { isValidServerPort } from "./ports.js";
import type { ManagedServer, ServerRuntimeProfile } from "../types.js";

type ServerUpdateInput = {
  displayName?: string;
  runtime?: unknown;
  dockerContainer?: string;
  dockerImage?: string;
  dockerPorts?: string;
  queryPort?: string;
  javaArgs?: string;
  serverPort?: string;
  startOnNodeStart?: boolean;
};

type ServerUpdatePlan = {
  runtimeProfile: ServerRuntimeProfile;
  displayName: string;
  dockerContainer: string;
  dockerImage: string;
  javaArgs: string;
  serverPort: string;
  requestedDockerPorts: string | undefined;
  startOnNodeStart: boolean;
  jarChanged: boolean;
  containerConfigChanged: (finalDockerPorts: string | undefined) => boolean;
};

export function followedDockerImage(current: Pick<ManagedServer, "dockerImage" | "runtimeProfile">, nextMinecraftVersion: string) {
  const previousDefaultImage = defaultDockerImageForMinecraftVersion(runtimeProfileForServer(current).minecraftVersion);
  const customized = Boolean(current.dockerImage) && current.dockerImage !== previousDefaultImage;
  return { image: customized ? current.dockerImage! : defaultDockerImageForMinecraftVersion(nextMinecraftVersion), customized, previousDefaultImage };
}

export async function planServerUpdate(
  current: ManagedServer,
  input: ServerUpdateInput,
  options: {
    resolveServerJar: (request: {
      runtimeType: ServerRuntimeProfile["runtimeType"];
      minecraftVersion: string;
      runtimeVersion?: string;
      preferStable: boolean;
    }) => Promise<ServerRuntimeProfile | null | undefined>;
    provisioningUnavailableMessage: (runtimeDisplayName: string) => string;
  }
): Promise<ServerUpdatePlan> {
  const currentRuntime = runtimeProfileForServer(current);
  const selectedRuntime = input.runtime === undefined ? undefined : runtimeSelection(input.runtime);
  const { runtimeType, runtimeDefinition, minecraftVersion, requestedRuntimeVersion, serverJar, shouldResolveRuntime } =
    runtimeUpdatePlan(currentRuntime, selectedRuntime);

  if (shouldResolveRuntime && !runtimeDefinition.managedProvisioning) {
    throw new Error(options.provisioningUnavailableMessage(runtimeDefinition.displayName));
  }
  const resolvedRuntime = shouldResolveRuntime
    ? await options.resolveServerJar({
        runtimeType,
        minecraftVersion,
        runtimeVersion: requestedRuntimeVersion,
        preferStable: true
      })
    : currentRuntime;
  if (!resolvedRuntime) {
    throw new Error("A runtime profile is required before changing server settings");
  }
  const runtimeProfile: ServerRuntimeProfile = {
    ...resolvedRuntime,
    jarArtifact: {
      ...resolvedRuntime.jarArtifact,
      filename: serverJar
    }
  };

  const serverPort = input.serverPort?.trim() ?? "";
  if (serverPort && !isValidServerPort(serverPort)) {
    throw new Error(`Server port must be between ${minServerPort} and ${maxServerPort}`);
  }
  const dockerContainer = validateDockerContainerName(
    input.dockerContainer?.trim() || current.dockerContainer || defaultServerContainerName(current.id)
  );
  const dockerImage = validateDockerImageName(input.dockerImage?.trim() || followedDockerImage(current, runtimeProfile.minecraftVersion).image);
  const requestedDockerPorts = input.dockerPorts?.trim() || (serverPort ? `${serverPort}:${serverPort}/tcp` : current.dockerPorts);
  const javaArgs = validateJavaArgs(input.javaArgs?.trim() || current.javaArgs || DEFAULT_MINECRAFT_JAVA_ARGS);
  const startOnNodeStart = optionalStrictBoolean(input.startOnNodeStart, "startOnNodeStart", current.startOnNodeStart ?? false);

  const jarChanged = currentRuntime.minecraftVersion !== minecraftVersion
    || currentRuntime.runtimeType !== runtimeProfile.runtimeType
    || currentRuntime.runtimeVersion !== runtimeProfile.runtimeVersion
    || currentRuntime.jarArtifact.filename !== serverJar
    || current.runtimeProfile.jarArtifact.downloadUrl !== runtimeProfile.jarArtifact.downloadUrl;
  const containerConfigChanged = (finalDockerPorts: string | undefined) =>
    current.dockerContainer !== dockerContainer
    || current.dockerImage !== dockerImage
    || current.dockerPorts !== finalDockerPorts
    || current.javaArgs !== javaArgs
    || currentRuntime.jarArtifact.filename !== serverJar;

  return {
    runtimeProfile,
    displayName: input.displayName?.trim() || current.displayName,
    dockerContainer,
    dockerImage,
    javaArgs,
    serverPort,
    requestedDockerPorts,
    startOnNodeStart,
    jarChanged,
    containerConfigChanged
  };
}
