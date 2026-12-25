import { FormEvent, useState } from "react";
import { api } from "../../api";
import type { AppState, Notify, PlayerHeadsState } from "../../types";
import { trimFormValue } from "../../utils/validation";
import { errorMessage, setValidationNotice } from "../../utils/appHelpers";
import type { RequestConfirmation } from "../../components/ConfirmationModal";

export function useIntegrationSettings(inputs: {
  canManageIntegrations: boolean;
  playerHeads: PlayerHeadsState;
  setAppState: (update: (current: AppState) => AppState) => void;
  notify: Notify;
  refreshApp: () => Promise<void>;
  requestConfirmation: RequestConfirmation;
}) {
  const { canManageIntegrations, playerHeads, setAppState, notify, refreshApp, requestConfirmation } = inputs;
  const [playerHeadsBusy, setPlayerHeadsBusy] = useState(false);
  const [modrinthBusy, setModrinthBusy] = useState(false);
  const [maxmindBusy, setMaxmindBusy] = useState(false);
  const [playerHeadsOnboardingError, setPlayerHeadsOnboardingError] = useState("");

  async function updateModrinthKey(event: FormEvent<HTMLFormElement>): Promise<boolean> {
    event.preventDefault();
    if (!canManageIntegrations || modrinthBusy) return false;
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const key = trimFormValue(form, "modrinthApiKey");
    if (setValidationNotice(formElement, key ? [] : [{ field: "modrinthApiKey", message: "Modrinth API key is required." }], (message) => notify("error", message))) return false;
    setModrinthBusy(true);
    try {
      await api("/api/settings/modrinth", {
        method: "PUT",
        body: JSON.stringify({ modrinthApiKey: key })
      });
      formElement.reset();
      notify("success", "Modrinth API key saved");
      await refreshApp();
      return true;
    } catch (error) {
      notify("error", errorMessage(error, "Could not save the Modrinth API key."));
      return false;
    } finally {
      setModrinthBusy(false);
    }
  }

  async function updateMaxmindCredentials(event: FormEvent<HTMLFormElement>): Promise<boolean> {
    event.preventDefault();
    if (!canManageIntegrations || maxmindBusy) return false;
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const accountId = trimFormValue(form, "maxmindAccountId");
    const licenseKey = trimFormValue(form, "maxmindLicenseKey");
    const problems = [
      ...(accountId ? [] : [{ field: "maxmindAccountId", message: "MaxMind account ID is required." }]),
      ...(licenseKey ? [] : [{ field: "maxmindLicenseKey", message: "MaxMind license key is required." }])
    ];
    if (setValidationNotice(formElement, problems, (message) => notify("error", message))) return false;
    setMaxmindBusy(true);
    try {
      await api("/api/settings/maxmind", {
        method: "PUT",
        body: JSON.stringify({ accountId, licenseKey })
      });
      formElement.reset();
      notify("success", "MaxMind credentials saved");
      await refreshApp();
      return true;
    } catch (error) {
      notify("error", errorMessage(error, "Could not save the MaxMind credentials."));
      return false;
    } finally {
      setMaxmindBusy(false);
    }
  }

  async function updatePlayerHeads(enabled: boolean, onboarding = false) {
    if (!canManageIntegrations || playerHeadsBusy) return false;
    setPlayerHeadsBusy(true);
    if (onboarding) setPlayerHeadsOnboardingError("");
    try {
      const result = await api<{ playerHeads: AppState["playerHeads"] }>("/api/settings/player-heads", {
        method: "PUT",
        body: JSON.stringify({ enabled })
      });
      setAppState((current) => ({ ...current, playerHeads: result.playerHeads }));
      setPlayerHeadsOnboardingError("");
      notify("success", enabled ? "Player heads enabled" : "Player heads disabled");
      return true;
    } catch (error) {
      const message = errorMessage(error, enabled ? "Could not enable player heads." : "Could not disable player heads.");
      if (onboarding) setPlayerHeadsOnboardingError(message);
      else notify("error", message);
      return false;
    } finally {
      setPlayerHeadsBusy(false);
    }
  }

  async function clearPlayerHeadCache() {
    if (!canManageIntegrations || playerHeadsBusy || playerHeads.cacheEntries === 0) return;
    const confirmed = await requestConfirmation({
      title: "Clear cached player heads?",
      description: "This removes every player-head image cached by this instance.",
      warning: playerHeads.enabled
        ? "Player heads are enabled, so images will be downloaded again as players appear on Overview."
        : "The integration remains disabled and no new images will be requested.",
      confirmLabel: "Clear cache",
      cancelLabel: "Keep cache",
      variant: "critical"
    });
    if (!confirmed) return;
    setPlayerHeadsBusy(true);
    try {
      const result = await api<{ playerHeads: AppState["playerHeads"] }>("/api/settings/player-heads/cache", { method: "DELETE" });
      setAppState((current) => ({ ...current, playerHeads: result.playerHeads }));
      notify("success", "Player head cache cleared");
    } catch (error) {
      notify("error", errorMessage(error, "Could not clear the player head cache."));
    } finally {
      setPlayerHeadsBusy(false);
    }
  }

  return {
    playerHeadsBusy,
    integrationBusy: playerHeadsBusy || modrinthBusy || maxmindBusy,
    playerHeadsOnboardingError,
    updateModrinthKey,
    updateMaxmindCredentials,
    updatePlayerHeads,
    clearPlayerHeadCache
  };
}
