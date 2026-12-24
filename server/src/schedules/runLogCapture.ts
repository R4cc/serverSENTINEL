const MAX_LOG_ENTRIES = 60;
const MAX_LOG_CHARACTERS = 24_000;
const controlCharHint = /[\u0000-\u001f\u007f-\u009f]/;

type ScheduledCommandLogCapture = {
  logs?: string[];
  logCaptureStatus: "captured" | "empty" | "unavailable";
};

function lines(text: string) {
  const normalized = text.indexOf("\r") === -1 ? text : text.replace(/\r\n?/g, "\n");
  const raw = normalized.split("\n");
  const result = new Array<string>(raw.length);
  for (let index = 0; index < raw.length; index += 1) {
    result[index] = sanitizeTerminalEntry(raw[index]);
  }
  if (result.length > 0 && result[result.length - 1] === "") result.pop();
  return result;
}

function sanitizeTerminalEntry(entry: string) {
  if (!controlCharHint.test(entry)) return entry.trim();
  return entry
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-_]/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "")
    .trim();
}

function boundedEntries(entries: string[]) {
  let characters = 0;
  const boundedReversed: string[] = [];
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.length === 0) continue;
    if (boundedReversed.length >= MAX_LOG_ENTRIES) break;
    if (characters + entry.length > MAX_LOG_CHARACTERS) break;
    boundedReversed.push(entry);
    characters += entry.length;
  }
  boundedReversed.reverse();
  return boundedReversed;
}

/**
 * Longest suffix of `beforeLines` equal to a prefix of `afterLines`, computed in O(N + M)
 * via KMP prefix-function matching without per-candidate slice allocations.
 */
function longestLineOverlap(beforeLines: readonly string[], afterLines: readonly string[]) {
  const m = afterLines.length;
  const n = beforeLines.length;
  if (m === 0 || n === 0) return 0;

  const lps = new Int32Array(m);
  for (let i = 1, j = 0; i < m; i += 1) {
    while (j > 0 && afterLines[i] !== afterLines[j]) j = lps[j - 1];
    if (afterLines[i] === afterLines[j]) j += 1;
    lps[i] = j;
  }

  let matched = 0;
  for (let i = Math.max(0, n - m); i < n; i += 1) {
    while (matched > 0 && (matched === m || beforeLines[i] !== afterLines[matched])) {
      matched = lps[matched - 1];
    }
    if (beforeLines[i] === afterLines[matched]) matched += 1;
  }
  return matched;
}

export function captureScheduledCommandLogs(before: string | undefined, after: string | undefined): ScheduledCommandLogCapture {
  if (before === undefined || after === undefined) return { logCaptureStatus: "unavailable" };
  if (before === after) return { logCaptureStatus: "empty", logs: [] };

  if (after.startsWith(before)) {
    const appended = boundedEntries(lines(after.slice(before.length)));
    return appended.length
      ? { logCaptureStatus: "captured", logs: appended }
      : { logCaptureStatus: "empty", logs: [] };
  }

  const beforeLines = lines(before);
  const afterLines = lines(after);
  const overlap = longestLineOverlap(beforeLines, afterLines);
  if (overlap === 0) return { logCaptureStatus: "unavailable" };

  const appended = boundedEntries(afterLines.slice(overlap));
  return appended.length
    ? { logCaptureStatus: "captured", logs: appended }
    : { logCaptureStatus: "empty", logs: [] };
}
