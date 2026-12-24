import { useState } from "react";
import { demoFixtures, demoFixturesLoaded } from "../demoRuntime";
import { readModsDemoFixture } from "../features/mods/modsDemoFixtures";
import { readScheduleDemoFixture } from "../features/schedules/scheduleDemoFixtures";
import type { InstalledMod, ScheduledExecution } from "../types";

const initialFiles = () => ({ ...demoFixtures().initialDemoFiles });
const initialMods = () => demoFixtures().modsForDemoFixture(readModsDemoFixture());
const initialSchedules = () => demoFixtures().schedulesForDemoFixture(readScheduleDemoFixture());

/** The state of the simulated server, which only demo mode changes. */
export function useDemoState() {
  const [demoRunning, setDemoRunning] = useState(true);
  const [demoFiles, setDemoFiles] = useState<Record<string, string>>(() => demoFixturesLoaded() ? initialFiles() : {});
  const [demoInstalledMods, setDemoInstalledMods] = useState<InstalledMod[]>(() => demoFixturesLoaded() ? initialMods() : []);
  const [demoSchedules, setDemoSchedules] = useState<ScheduledExecution[]>(() => demoFixturesLoaded() ? initialSchedules() : []);

  function resetDemoState() {
    setDemoRunning(true);
    setDemoFiles(initialFiles());
    setDemoInstalledMods(initialMods());
    setDemoSchedules(initialSchedules());
  }

  return { demoRunning, setDemoRunning, demoFiles, setDemoFiles, demoInstalledMods, setDemoInstalledMods, demoSchedules, setDemoSchedules, resetDemoState };
}
