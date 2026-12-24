export function runtimeRunning(status: unknown) {
  if (!status || typeof status !== "object") return undefined;
  const docker = "docker" in status ? (status as { docker?: { running?: unknown } }).docker : status as { running?: unknown };
  return typeof docker?.running === "boolean" ? docker.running : undefined;
}
