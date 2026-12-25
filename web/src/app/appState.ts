import { useEffect, useState } from "react";
import { contrastStorageKey, readContrast, readTranslucency, translucencyStorageKey } from "../features/settings/appearancePreferences";
import {
  clearStoredCommandHistory,
  consoleFontSizeStorageKey,
  consoleHistoryStorageKey,
  consoleScrollbackStorageKey,
  readConsoleFontSize,
  readConsoleHistoryEnabled,
  readConsoleScrollback
} from "../features/settings/settingsPreferences";
import { writeStoredValue } from "../utils/browserStorage";
import { readDisplayTimeZonePreference, readRegionalFormatPreference, readRelativeTimestampsPreference, readThemePreference } from "../utils/format";
import { demoLocalStorageKey, readStoredDemoMode } from "./appConfig";

function useStoredPreference<T>(key: string, read: () => T) {
  const [value, setValue] = useState(() => read());
  useEffect(() => writeStoredValue(key, String(value)), [key, value]);
  return [value, setValue] as const;
}

export function usePreferencesState() {
  const [themePreference, setThemePreference] = useStoredPreference("serversentinel-theme", readThemePreference);
  const [translucency, setTranslucency] = useStoredPreference(translucencyStorageKey, readTranslucency);
  const [contrast, setContrast] = useStoredPreference(contrastStorageKey, readContrast);
  const [demoMode, setDemoMode] = useStoredPreference(demoLocalStorageKey, readStoredDemoMode);
  const [regionalFormatPreference, setRegionalFormatPreference] = useStoredPreference("serversentinel-regional-format", readRegionalFormatPreference);
  const [displayTimeZonePreference, setDisplayTimeZonePreference] = useStoredPreference("serversentinel-display-time-zone", readDisplayTimeZonePreference);
  const [relativeTimestamps, setRelativeTimestamps] = useStoredPreference("serversentinel-relative-timestamps", readRelativeTimestampsPreference);
  const [rememberConsoleHistory, setRememberConsoleHistory] = useStoredPreference(consoleHistoryStorageKey, readConsoleHistoryEnabled);
  const [consoleFontSize, setConsoleFontSize] = useStoredPreference(consoleFontSizeStorageKey, readConsoleFontSize);
  const [consoleScrollback, setConsoleScrollback] = useStoredPreference(consoleScrollbackStorageKey, readConsoleScrollback);
  const [systemDark, setSystemDark] = useState(() => window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false);

  useEffect(() => {
    const query = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!query) return;
    const update = () => setSystemDark(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    if (!rememberConsoleHistory) clearStoredCommandHistory();
  }, [rememberConsoleHistory]);

  return {
    themePreference,
    setThemePreference,
    translucency,
    setTranslucency,
    contrast,
    setContrast,
    demoMode,
    setDemoMode,
    regionalFormatPreference,
    setRegionalFormatPreference,
    displayTimeZonePreference,
    setDisplayTimeZonePreference,
    relativeTimestamps,
    setRelativeTimestamps,
    rememberConsoleHistory,
    setRememberConsoleHistory,
    consoleFontSize,
    setConsoleFontSize,
    consoleScrollback,
    setConsoleScrollback,
    systemDark
  };
}
