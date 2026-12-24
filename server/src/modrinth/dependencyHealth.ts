import type { ModrinthVersion } from "../types.js";

type InstalledDependencyIdentity = {
  projectId?: string;
  versionId?: string;
  enabled: boolean;
};

export function assessRequiredModDependencies(
  dependencies: NonNullable<ModrinthVersion["dependencies"]>,
  installed: InstalledDependencyIdentity[]
) {
  const required = dependencies.filter((dependency) => (dependency.dependency_type || "required") === "required");
  // An enabled copy wins over a disabled one of the same project.
  const enabledLast = [...installed].sort((left, right) => Number(left.enabled) - Number(right.enabled));
  const installedByProject = new Map(enabledLast.flatMap((item) => item.projectId ? [[item.projectId, item] as const] : []));
  const installedByVersion = new Map(enabledLast.flatMap((item) => item.versionId ? [[item.versionId, item] as const] : []));
  const missing = required.flatMap((dependency) => {
    const matching = (dependency.project_id ? installedByProject.get(dependency.project_id) : undefined)
      ?? (dependency.version_id ? installedByVersion.get(dependency.version_id) : undefined);
    if (matching?.enabled) return [];
    return [{
      projectId: dependency.project_id,
      versionId: dependency.version_id,
      disabled: Boolean(matching && !matching.enabled)
    }];
  });
  return {
    status: missing.length > 0 ? "missing" as const : "satisfied" as const,
    requiredCount: required.length,
    // Every required dependency, satisfied or not, so the panel can link an installed library
    // back to the mods that need it instead of only reporting the gaps.
    required: required.map((dependency) => ({ projectId: dependency.project_id, versionId: dependency.version_id })),
    missing
  };
}
