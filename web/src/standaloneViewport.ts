const coverViewport = "width=device-width, initial-scale=1.0, viewport-fit=cover";

export interface ViewportHost {
  navigator: { standalone?: boolean };
  matchMedia: (query: string) => { matches: boolean };
  document: { querySelector: (selector: string) => { setAttribute: (name: string, value: string) => void } | null };
}

export function isStandaloneDisplay(view: ViewportHost) {
  if (view.navigator.standalone) return true;
  return view.matchMedia("(display-mode: standalone)").matches;
}

export function applyStandaloneViewport(view: ViewportHost = window) {
  if (!isStandaloneDisplay(view)) return false;
  const viewport = view.document.querySelector('meta[name="viewport"]');
  if (!viewport) return false;
  viewport.setAttribute("content", coverViewport);
  return true;
}
