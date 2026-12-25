type ScheduleDelayUnit = "seconds" | "minutes" | "hours";

const secondsPerUnit: Record<ScheduleDelayUnit, number> = {
  seconds: 1,
  minutes: 60,
  hours: 3600
};

export function scheduleDelayToSeconds(value: number, unit: string) {
  const multiplier = secondsPerUnit[unit as ScheduleDelayUnit];
  return Number.isFinite(value) && multiplier ? value * multiplier : Number.NaN;
}

export function scheduleDelayParts(seconds: number): { value: number; unit: ScheduleDelayUnit } {
  if (seconds > 0 && seconds % 3600 === 0) return { value: seconds / 3600, unit: "hours" };
  if (seconds > 0 && seconds % 60 === 0) return { value: seconds / 60, unit: "minutes" };
  return { value: seconds, unit: "seconds" };
}

export function scheduleStepOffsets(delaysSeconds: number[]) {
  let elapsed = 0;
  return delaysSeconds.map((delay) => {
    elapsed += Number.isFinite(delay) && delay > 0 ? delay : 0;
    return elapsed;
  });
}

export function scheduleOffsetBadge(seconds: number) {
  return seconds <= 0 ? "start" : formatScheduleOffset(seconds);
}

export function formatScheduleOffset(seconds: number) {
  if (seconds <= 0) return "at the scheduled time";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  const parts = [
    hours ? `${hours}h` : "",
    minutes ? `${minutes}m` : "",
    remainder ? `${remainder}s` : ""
  ].filter(Boolean);
  return `+${parts.join(" ")}`;
}
