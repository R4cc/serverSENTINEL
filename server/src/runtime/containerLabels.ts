export const managedLabel = "serversentinel.managed";
export const serverIdLabel = "serversentinel.server-id";
export const configHashLabel = "serversentinel.config-hash";

/** Old node agents wrote this key; existing containers still carry it. */
export const legacyServerIdLabel = "serversentinel.serverId";

export type ContainerLabels = Record<string, string> | undefined;

export function managedContainerLabels(serverId: string, configHash: string): Record<string, string> {
  return {
    [managedLabel]: "true",
    [serverIdLabel]: serverId,
    [configHashLabel]: configHash
  };
}

export function isManagedContainer(labels: ContainerLabels) {
  return labels?.[managedLabel] === "true";
}

export function isManagedContainerFor(labels: ContainerLabels, serverId: string) {
  if (!isManagedContainer(labels)) return false;
  const owner = labels?.[serverIdLabel] ?? labels?.[legacyServerIdLabel];
  return owner === serverId;
}

export function containerConfigHash(labels: ContainerLabels) {
  return labels?.[configHashLabel];
}
