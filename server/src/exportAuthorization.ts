export function selectedExportServerIdsOrAll(requestedServerIds: readonly string[] | undefined) {
  return requestedServerIds === undefined ? undefined : [...new Set(requestedServerIds)];
}
