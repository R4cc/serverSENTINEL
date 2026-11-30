import { useEffect, useRef, type RefObject } from "react";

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

    const lockDocumentScroll = !(allowDocumentScrollOnPhone && window.matchMedia("(max-width: 720px)").matches);
    // Only the root element is locked. The root's overflow propagates to the viewport, so this
    // alone stops wheel, keyboard, and scrollbar scrolling. Locking `body` as well makes it a
    // scrollport of its own, which leaves viewport-sticky elements -- the sidebar, the settings
    // category rail -- stuck to the top of the document instead of the top of the screen, so they
    // jump up by the scroll offset for as long as a dialog is open.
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
      if (lockDocumentScroll) bodyLockCount = Math.max(0, bodyLockCount - 1);
      if (lockDocumentScroll && bodyLockCount === 0) {
        document.documentElement.style.overflow = previousDocumentOverflow;
      }
      if (trigger?.isConnected) window.setTimeout(() => trigger.focus({ preventScroll: true }), 0);
    };
  }, [allowDocumentScrollOnPhone, initialFocusRef]);

  return dialogRef;
}
