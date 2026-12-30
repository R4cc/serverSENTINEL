import { useEffect, useRef, useSyncExternalStore, type RefObject } from "react";

const focusableSelector = [
  "button:not([disabled])",
  "[href]",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "details > summary:first-of-type",
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]:not([tabindex="-1"])'
].join(", ");

const dialogStack: symbol[] = [];
const openDialogs = new Map<symbol, HTMLElement | null>();
const dialogListeners = new Set<() => void>();

function subscribeToDialogs(listener: () => void) {
  dialogListeners.add(listener);
  return () => {
    dialogListeners.delete(listener);
  };
}

function topDialog() {
  const id = dialogStack.at(-1);
  return id ? openDialogs.get(id) ?? null : null;
}

export function useTopDialog() {
  return useSyncExternalStore(subscribeToDialogs, topDialog, () => null);
}
let bodyLockCount = 0;
let previousDocumentOverflow = "";
type DialogTrackingWindow = Window & {
  __serverSentinelDialogTriggerTracking?: boolean;
  __serverSentinelDialogTrigger?: HTMLElement | null;
  __serverSentinelDialogTriggerAt?: number;
};

if (typeof document !== "undefined") {
  const trackingWindow = window as DialogTrackingWindow;
  if (!trackingWindow.__serverSentinelDialogTriggerTracking) {
    document.addEventListener("pointerdown", (event) => {
      if (event.target instanceof Element) {
        trackingWindow.__serverSentinelDialogTrigger = event.target.closest<HTMLElement>(focusableSelector);
        trackingWindow.__serverSentinelDialogTriggerAt = performance.now();
      }
    }, true);
    trackingWindow.__serverSentinelDialogTriggerTracking = true;
  }
}

export function useDialogFocus<T extends HTMLElement>({
  onClose,
  initialFocusRef,
  allowDocumentScrollOnPhone = false
}: {
  onClose: () => void;
  initialFocusRef?: RefObject<HTMLElement | null>;
  allowDocumentScrollOnPhone?: boolean;
}) {
  const dialogRef = useRef<T>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const dialogId = Symbol("dialog");
    const activeElement = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
      ? document.activeElement
      : null;
    const trackingWindow = window as DialogTrackingWindow;
    const pointerTrigger = trackingWindow.__serverSentinelDialogTrigger;
    const recentPointerTrigger = pointerTrigger?.isConnected && performance.now() - (trackingWindow.__serverSentinelDialogTriggerAt || 0) < 1_000
      ? pointerTrigger
      : null;
    const trigger = recentPointerTrigger || activeElement;
    dialogStack.push(dialogId);
    openDialogs.set(dialogId, dialogRef.current);
    dialogListeners.forEach((listener) => listener());

    const lockDocumentScroll = !(allowDocumentScrollOnPhone && window.matchMedia("(max-width: 720px)").matches);
    if (lockDocumentScroll && bodyLockCount === 0) {
      previousDocumentOverflow = document.documentElement.style.overflow;
      document.documentElement.style.overflow = "hidden";
    }
    if (lockDocumentScroll) bodyLockCount += 1;

    const focusTarget = initialFocusRef?.current ?? dialogRef.current;
    focusTarget?.focus({ preventScroll: true });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (dialogStack.at(-1) !== dialogId) return;
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;

      const dialog = dialogRef.current;
      const focusable = Array.from(dialog?.querySelectorAll<HTMLElement>(focusableSelector) ?? []).filter((element) => (
        element.getAttribute("tabindex") === null || element.tabIndex >= 0
      ) && !element.matches(":disabled") && !element.closest("[inert]")
        && element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible");
      if (!focusable.length) {
        event.preventDefault();
        dialog?.focus({ preventScroll: true });
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      const focusNeedsBoundary = active === dialog || !dialog?.contains(active);
      if (event.shiftKey && (active === first || focusNeedsBoundary)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || focusNeedsBoundary)) {
        event.preventDefault();
        first.focus();
      }
    };

    const blockOutsideScroll = (event: WheelEvent | TouchEvent) => {
      if (dialogStack.at(-1) !== dialogId) return;
      const dialog = dialogRef.current;
      if (dialog && event.target instanceof Node && dialog.contains(event.target)) return;
      if (event.cancelable) event.preventDefault();
    };

    window.addEventListener("keydown", handleKeyDown);
    document.addEventListener("wheel", blockOutsideScroll, { capture: true, passive: false });
    document.addEventListener("touchmove", blockOutsideScroll, { capture: true, passive: false });
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("wheel", blockOutsideScroll, true);
      document.removeEventListener("touchmove", blockOutsideScroll, true);
      const stackIndex = dialogStack.lastIndexOf(dialogId);
      if (stackIndex >= 0) dialogStack.splice(stackIndex, 1);
      openDialogs.delete(dialogId);
      dialogListeners.forEach((listener) => listener());
      if (lockDocumentScroll) bodyLockCount = Math.max(0, bodyLockCount - 1);
      if (lockDocumentScroll && bodyLockCount === 0) {
        document.documentElement.style.overflow = previousDocumentOverflow;
      }
      if (trigger?.isConnected) window.setTimeout(() => trigger.focus({ preventScroll: true }), 0);
    };
  }, [allowDocumentScrollOnPhone, initialFocusRef]);

  return dialogRef;
}
