import { readStoredValue } from "../../utils/browserStorage";

export const translucencyStorageKey = "serversentinel-glass-translucency";
export const contrastStorageKey = "serversentinel-contrast";

export const appearanceSliderStep = 5;
export const defaultTranslucency = 50;
export const defaultContrast = 0;

function sliderValueFromStoredValue(value: string | null, fallback: number) {
  if (value === null || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(100, Math.max(0, Math.round(parsed)));
}

export function translucencyFromStoredValue(value: string | null) {
  return sliderValueFromStoredValue(value, defaultTranslucency);
}

export function contrastFromStoredValue(value: string | null) {
  return sliderValueFromStoredValue(value, defaultContrast);
}

export function readTranslucency() {
  return translucencyFromStoredValue(readStoredValue(translucencyStorageKey));
}

export function readContrast() {
  return contrastFromStoredValue(readStoredValue(contrastStorageKey));
}

export function appearanceProperties(translucency: number, contrast: number): Record<string, string> {
  return {
    "--glass-opacity": `${100 - translucency * 0.4}%`,
    "--glass-blur-scale": translucency === 0 ? "0" : String(0.5 + translucency / 100),
    "--contrast-boost": `${contrast * 0.6}%`,
    "--contrast-border-boost": `${contrast * 0.3}%`
  };
}

export function applyAppearance(root: HTMLElement, translucency: number, contrast: number) {
  for (const [property, value] of Object.entries(appearanceProperties(translucency, contrast))) {
    root.style.setProperty(property, value);
  }
}
