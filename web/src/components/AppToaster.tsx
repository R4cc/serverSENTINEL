import { useEffect, useState, type CSSProperties } from "react";
import { Toaster } from "sonner";
import { CheckCircle2, CircleAlert, Info, TriangleAlert } from "lucide-react";
import { Spinner } from "./UiPrimitives";
import { useTopDialog } from "./useDialogFocus";

function ToastSeverityIcon({ type }: { type: "success" | "info" | "warning" | "error" }) {
  const Icon = type === "success" ? CheckCircle2 : type === "info" ? Info : type === "warning" ? TriangleAlert : CircleAlert;
  return <Icon aria-hidden="true" className="toastSeverityIcon" strokeWidth={2.15} />;
}

const topBarLayoutQuery = "(max-width: 1100px)";

function useTopBarLayout() {
  const [topBar, setTopBar] = useState(() => window.matchMedia(topBarLayoutQuery).matches);
  useEffect(() => {
    const media = window.matchMedia(topBarLayoutQuery);
    const update = () => setTopBar(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return topBar;
}

const toastClearance = 72;

/** Distances that keep toasts off the header of the open dialog, and beside a drawer docked to the right edge. */
function useDialogClearance() {
  const dialog = useTopDialog();
  const [clearance, setClearance] = useState({ top: 0, right: 0 });
  useEffect(() => {
    if (!dialog) {
      setClearance({ top: 0, right: 0 });
      return undefined;
    }
    const header = dialog.querySelector("header");
    const measure = () => {
      // The entry animation shifts a drawer sideways, so its left edge comes from its width.
      const { right, width } = dialog.getBoundingClientRect();
      const docked = right >= window.innerWidth - 1 && window.innerWidth - width > 320;
      const headerBox = header?.getBoundingClientRect();
      const top = headerBox && headerBox.top < toastClearance ? Math.round(headerBox.bottom) : 0;
      setClearance((current) => {
        const next = { top, right: docked ? Math.round(width) : 0 };
        return current.top === next.top && current.right === next.right ? current : next;
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(dialog);
    if (header) observer.observe(header);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [dialog]);
  return clearance;
}

export function AppToaster({ darkMode }: { darkMode: boolean }) {
  const topBar = useTopBarLayout();
  const clearance = useDialogClearance();
  const top = clearance.top ? `${clearance.top + 8}px` : undefined;
  const besideDrawer = !topBar && clearance.right > 0;
  return (
    <Toaster
      closeButton
      expand
      gap={8}
      icons={{
        loading: <Spinner size="sm" tone="current" />,
        success: <ToastSeverityIcon type="success" />,
        info: <ToastSeverityIcon type="info" />,
        warning: <ToastSeverityIcon type="warning" />,
        error: <ToastSeverityIcon type="error" />
      }}
      mobileOffset={{ top: top ?? "calc(6px + env(safe-area-inset-top, 0px))", right: "calc(64px + env(safe-area-inset-right, 0px))", left: "12px" }}
      offset={topBar ? { top: top ?? "6px", right: "24px", left: "24px" } : { bottom: "76px", right: `${clearance.right + 24}px` }}
      position={topBar ? "top-center" : "bottom-right"}
      style={besideDrawer ? { "--toast-max-width": `calc(100vw - ${clearance.right + 48}px)` } as CSSProperties : undefined}
      theme={darkMode ? "dark" : "light"}
      toastOptions={{
        className: "sonnerToast",
        descriptionClassName: "sonnerToastDescription"
      }}
      visibleToasts={5}
    />
  );
}
