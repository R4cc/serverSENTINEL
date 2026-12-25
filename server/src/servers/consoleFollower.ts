import { DockerLogResume, type DockerLogAttachment, type DockerLogCursor } from "../docker/dockerLogResume.js";
import { errorLogFields, logWarn } from "../logging.js";
import type { ManagedServer } from "../types.js";
import type { ConsoleFailure, ConsoleUpstream } from "./consoleChannel.js";
import { serverLogFields } from "./serverLogFields.js";

export const consoleRetryMs = 1_000;

export type ConsoleFollower = {
  stop(): void;
  /** Reconnect now instead of at the next retry. */
  retry(): void;
};

type ConsoleConnection = {
  signal: AbortSignal;
  cursor: DockerLogCursor | undefined;
  open(container: string): DockerLogAttachment;
};

export function consoleFailure(message: string, failure: ConsoleFailure) {
  return Object.assign(new Error(message), failure);
}

/** Resolve `connect` when the log ends. "hold" waits for `retry` because reconnecting would replay old lines. */
export function followConsole(
  server: ManagedServer,
  upstream: ConsoleUpstream,
  connect: (connection: ConsoleConnection) => Promise<"hold" | void>
): ConsoleFollower {
  const stopped = new AbortController();
  const { signal } = stopped;
  const resume = new DockerLogResume();
  let announceReattach = false;
  let lastFailure = "";
  let wake = () => {};

  const open = (container: string) => {
    announceReattach ||= resume.cursor !== undefined;
    return resume.attachment(container, (text) => {
      if (signal.aborted) return;
      if (announceReattach) {
        announceReattach = false;
        upstream.notice("[serverSENTINEL] Reattached to the container log stream.");
      }
      upstream.write(text);
    });
  };

  const run = async () => {
    while (!signal.aborted) {
      let hold = false;
      try {
        hold = await connect({ signal, cursor: resume.cursor, open }) === "hold";
        lastFailure = "";
      } catch (error) {
        if (signal.aborted) return;
        const failure = error as Error & ConsoleFailure;
        if (failure.message !== lastFailure) logWarn({ ...serverLogFields(server), source: "console", ...errorLogFields(error) }, "Console log stream unavailable");
        lastFailure = failure.message;
        upstream.unavailable(failure.message, { code: failure.code?.toUpperCase(), retryable: failure.retryable });
      }
      if (signal.aborted) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>((resolve) => {
        wake = resolve;
        if (!hold) timer = setTimeout(resolve, consoleRetryMs).unref();
      });
      clearTimeout(timer);
    }
  };
  void run();

  return {
    stop: () => {
      stopped.abort();
      wake();
    },
    retry: () => wake()
  };
}
