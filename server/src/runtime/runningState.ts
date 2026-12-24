/** Reads a lifecycle reply, which is a status or, from the panel host, only its Docker part. */
export function runtimeResultRunning(result: unknown) {
  const { running, docker } = (result ?? {}) as { running?: unknown; docker?: { running?: unknown } };
  return running === true || docker?.running === true;
}

export function runtimeRunning(status: unknown) {
  if (!status || typeof status !== "object") return undefined;
  const docker = "docker" in status ? (status as { docker?: { running?: unknown } }).docker : status as { running?: unknown };
  return typeof docker?.running === "boolean" ? docker.running : undefined;
}
