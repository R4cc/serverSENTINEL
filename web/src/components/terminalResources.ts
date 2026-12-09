let renderer: Promise<typeof import("@xterm/addon-webgl") | null> | undefined;
let fonts: Promise<unknown> | undefined;
let terminalModule: Promise<typeof import("./MinecraftTerminal")> | undefined;

/** Start the optional renderer alongside the terminal chunk, rather than after it mounts. */
export function loadTerminalRenderer() {
  return renderer ??= import("@xterm/addon-webgl").catch(() => {
    renderer = undefined;
    return null;
  });
}

/** Shared loader for the xterm component so both shell preloads and the console tab reuse one request. */
export function loadMinecraftTerminalModule() {
  return terminalModule ??= import("./MinecraftTerminal").catch((error) => {
    terminalModule = undefined;
    throw error;
  });
}

/** Resolve regular and bold metrics before xterm measures cells or displays wrapped output. */
export function loadTerminalFonts() {
  if (fonts) return fonts;
  if (!document.fonts) return Promise.resolve();
  const family = getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim() || "monospace";
  return fonts ??= Promise.all([
    document.fonts.load(`400 14px ${family}`),
    document.fonts.load(`600 14px ${family}`)
  ]).catch(() => {
    // A missing font uses the browser fallback for this visit; leave future visits free to retry.
    fonts = undefined;
  });
}

/** Preloads xterm, its WebGL addon, and monospace font metrics in parallel. */
export function preloadTerminalResources() {
  void loadTerminalRenderer();
  return Promise.all([loadMinecraftTerminalModule(), loadTerminalFonts()]).then(() => {});
}
