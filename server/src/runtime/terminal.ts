import { badRequest } from "../http/errors.js";

export const minecraftTerminalProfile = {
  tty: true,
  env: ["TERM=xterm-256color", "COLORTERM=truecolor"]
} as const;

type MinecraftTerminalProfile = {
  tty: boolean;
  env: readonly string[];
};

export function minecraftTerminalContainerConfig() {
  return {
    Tty: minecraftTerminalProfile.tty,
    Env: [...minecraftTerminalProfile.env]
  };
}

export function minecraftTerminalConfigFingerprint(profile: MinecraftTerminalProfile = minecraftTerminalProfile) {
  return JSON.stringify({ tty: profile.tty, env: [...profile.env] });
}

/** The container has a TTY, so a control character would act on the terminal: Ctrl-C stops the server. */
export function consoleCommandLine(command: unknown) {
  const line = typeof command === "string" ? command.replaceAll("\t", " ").trim() : "";
  if (!line) badRequest("Command is required");
  if (/[\r\n]/.test(line)) badRequest("Only one console command can be sent at a time");
  if (/[\x00-\x1f\x7f]/.test(line)) badRequest("Console commands cannot contain control characters");
  return line;
}
