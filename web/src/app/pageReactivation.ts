type PageWindow = Pick<Window, "addEventListener" | "removeEventListener">;
type PageDocument = Pick<Document, "addEventListener" | "removeEventListener" | "hidden">;

export type PageReactivationTargets = {
  windowTarget: PageWindow;
  documentTarget: PageDocument;
};

export function subscribeToPageReactivation(
  refresh: () => void,
  targets: PageReactivationTargets = { windowTarget: window, documentTarget: document }
) {
  let lastRefresh = -Infinity;
  const refreshWhenVisible = () => {
    const now = Date.now();
    if (!targets.documentTarget.hidden && now - lastRefresh >= 250) {
      lastRefresh = now;
      refresh();
    }
  };

  targets.windowTarget.addEventListener("focus", refreshWhenVisible);
  targets.windowTarget.addEventListener("online", refreshWhenVisible);
  targets.windowTarget.addEventListener("pageshow", refreshWhenVisible);
  targets.documentTarget.addEventListener("visibilitychange", refreshWhenVisible);

  return () => {
    targets.windowTarget.removeEventListener("focus", refreshWhenVisible);
    targets.windowTarget.removeEventListener("online", refreshWhenVisible);
    targets.windowTarget.removeEventListener("pageshow", refreshWhenVisible);
    targets.documentTarget.removeEventListener("visibilitychange", refreshWhenVisible);
  };
}

/** Calls `refresh` every `intervalMs` while the page is visible, and with `reactivated` when it comes back. */
export function refreshWhileVisible(refresh: (reactivated: boolean) => void, intervalMs: number) {
  const interval = window.setInterval(() => {
    if (!document.hidden) refresh(false);
  }, intervalMs);
  const unsubscribe = subscribeToPageReactivation(() => refresh(true));
  return () => {
    window.clearInterval(interval);
    unsubscribe();
  };
}
