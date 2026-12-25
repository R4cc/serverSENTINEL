import { useMemo, useState } from "react";
import { api } from "../../api";
import type { ModInstallModalState } from "../../app/uiState";
import { demoFixtures } from "../../demoRuntime";
import type { InstalledMod, ManagedServer, ModrinthHit, ModrinthInstallVersion, ModrinthInstallVersionsResponse, ReleaseChannel } from "../../types";
import { errorMessage } from "../../utils/appHelpers";
import { useRequestScope } from "../../utils/useRequestScope";
import { getInstallVersionHealth } from "./modHealth";
import { demoFixtureFailureMessage, readModsDemoFixture } from "./modsDemoFixtures";
import { fallbackReleaseChannel, hasInstallVersions, pendingRequiredDependencies, preferredInstallVersionId } from "./modsWorkspaceHelpers";

function modrinthHitFromInstalledMod(mod: InstalledMod, modrinth: NonNullable<InstalledMod["modrinth"]>): ModrinthHit {
  return {
    project_id: modrinth.projectId,
    title: mod.displayName,
    description: mod.description || "",
    downloads: 0,
    icon_url: mod.iconUrl,
    date_modified: mod.modifiedAt,
    compatibility: mod.compatibility,
    client_side: modrinth.clientSide,
    server_side: modrinth.serverSide
  };
}

/** Choosing and confirming the version to install or switch to, for one project at a time. */
export function useModInstallReview({ activeServer, demo, installedMods, handleStaleSession }: {
  activeServer?: ManagedServer;
  demo: boolean;
  installedMods: InstalledMod[];
  handleStaleSession: (error: unknown) => boolean;
}) {
  const [review, setReview] = useState<ModInstallModalState | null>(null);
  const requests = useRequestScope(activeServer?.id ?? "");
  const patchReview = (patch: Partial<ModInstallModalState>) => setReview((current) => current && { ...current, ...patch });

  const selectedVersion = useMemo(() => {
    if (!review?.data || !review.selectedVersionId) return null;
    return [...review.data.compatibleVersions, ...review.data.otherVersions].find((version) => version.id === review.selectedVersionId) ?? null;
  }, [review?.data, review?.selectedVersionId]);
  const pendingDependencies = useMemo(
    () => review?.mode === "switch" ? [] : pendingRequiredDependencies(selectedVersion, installedMods),
    [installedMods, review?.mode, selectedVersion]
  );

  function canInstall(version: ModrinthInstallVersion | null) {
    if (!review || !version?.selectable) return false;
    const health = getInstallVersionHealth(version);
    return health.safeToRunDirectly
      || (review.showOtherVersions && health.requiresAcknowledgement && review.acknowledgeMinecraftMismatch && review.selectedVersionId === version.id);
  }

  async function fetchVersions(serverId: string, mod: ModrinthHit, channel: ReleaseChannel) {
    if (!demo) return api<ModrinthInstallVersionsResponse>(`/api/modrinth/projects/${encodeURIComponent(mod.project_id)}/versions?serverId=${encodeURIComponent(serverId)}&channel=${encodeURIComponent(channel)}`);
    const failure = demoFixtureFailureMessage(readModsDemoFixture(), "versions");
    if (failure) throw new Error(failure);
    return demoFixtures().demoInstallVersions(activeServer, mod, channel);
  }

  async function loadVersions(mod: ModrinthHit, channel: ReleaseChannel, options: { useFallbackChannel?: boolean } = {}) {
    if (!activeServer) return;
    requests.invalidate();
    const isCurrent = requests.capture();
    setReview((current) => current && { ...current, channel, loading: true, installing: false, error: "", step: 1, acknowledgeMinecraftMismatch: false, selectedVersionId: "", data: current.channel === channel ? current.data : null });
    try {
      let resolvedChannel = channel;
      let data = await fetchVersions(activeServer.id, mod, resolvedChannel);
      while (options.useFallbackChannel && !hasInstallVersions(data)) {
        const fallback = fallbackReleaseChannel(resolvedChannel);
        if (!fallback) break;
        resolvedChannel = fallback;
        data = await fetchVersions(activeServer.id, mod, resolvedChannel);
      }
      if (isCurrent()) patchReview({ channel: resolvedChannel, loading: false, data, selectedVersionId: preferredInstallVersionId(data) });
    } catch (error) {
      if (!isCurrent() || handleStaleSession(error)) return;
      patchReview({ loading: false, error: errorMessage(error, "Could not load Modrinth versions for this project."), data: null });
    }
  }

  function open(target: Pick<ModInstallModalState, "mode" | "mod" | "sourceFilename" | "channel">) {
    setReview({ ...target, step: 1, loading: true, installing: false, error: "", data: null, selectedVersionId: "", showOtherVersions: false, acknowledgeMinecraftMismatch: false });
    void loadVersions(target.mod, target.channel, { useFallbackChannel: true });
  }

  return {
    review,
    selectedVersion,
    pendingDependencies,
    canContinue: canInstall(selectedVersion),
    /** Returns a check that fails once the review is closed, replaced or reloaded. */
    capture: requests.capture,
    patchReview,
    loadVersions,
    openInstall: (mod: ModrinthHit) => open({ mode: "install", mod, channel: "release" }),
    openSwitch(mod: InstalledMod) {
      if (!mod.modrinth) return false;
      open({
        mode: "switch",
        mod: modrinthHitFromInstalledMod(mod, mod.modrinth),
        sourceFilename: mod.filename,
        channel: mod.preferredChannel || mod.modrinth.versionType || "release"
      });
      return true;
    },
    close() {
      requests.invalidate();
      setReview(null);
    },
    select(version: ModrinthInstallVersion) {
      if (!version.selectable) return;
      setReview((current) => current && {
        ...current,
        selectedVersionId: version.id,
        acknowledgeMinecraftMismatch: getInstallVersionHealth(version).requiresAcknowledgement && current.acknowledgeMinecraftMismatch
      });
    },
    continueWith(version = selectedVersion) {
      if (!version || !canInstall(version)) return;
      const { requiresAcknowledgement } = getInstallVersionHealth(version);
      setReview((current) => current && {
        ...current,
        selectedVersionId: version.id,
        acknowledgeMinecraftMismatch: requiresAcknowledgement && current.acknowledgeMinecraftMismatch,
        step: 2
      });
    },
    toggleOtherVersions: () => setReview((current) => {
      if (!current) return current;
      const showOtherVersions = !current.showOtherVersions;
      return {
        ...current,
        showOtherVersions,
        selectedVersionId: showOtherVersions ? current.selectedVersionId : current.data ? preferredInstallVersionId(current.data) : "",
        acknowledgeMinecraftMismatch: false
      };
    })
  };
}
