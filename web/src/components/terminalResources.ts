let renderer: Promise<typeof import("@xterm/addon-webgl") | null> | undefined;
let fonts: Promise<unknown> | undefined;
let terminalModule: Promise<typeof import("./MinecraftTerminal")> | undefined;

export function loadTerminalRenderer() {
  return renderer ??= import("@xterm/addon-webgl").catch(() => {
    renderer = undefined;
    return null;
  });
}

export function loadMinecraftTerminalModule() {
  return terminalModule ??= import("./MinecraftTerminal").catch((error) => {
    terminalModule = undefined;
    throw error;
  });
}

export function loadTerminalFonts() {
  if (fonts) return fonts;
  if (!document.fonts) return Promise.resolve();
  const family = getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim() || "monospace";
  return fonts ??= Promise.all([
    document.fonts.load(`400 14px ${family}`),
    document.fonts.load(`600 14px ${family}`)
  ]).catch(() => {
    fonts = undefined;
  });
}

export function preloadTerminalResources() {
  void loadTerminalRenderer();
  return Promise.all([loadMinecraftTerminalModule(), loadTerminalFonts()]).then(() => {});
}
