import { useEffect, useState } from "react";
import { Toaster } from "sonner";
import { CheckCircle2, CircleAlert, Info, TriangleAlert } from "lucide-react";
import { Spinner } from "./UiPrimitives";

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

export function AppToaster({ darkMode }: { darkMode: boolean }) {
  const topBar = useTopBarLayout();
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
      mobileOffset={{ top: "calc(6px + env(safe-area-inset-top, 0px))", right: "calc(64px + env(safe-area-inset-right, 0px))", left: "12px" }}
      offset={topBar ? { top: "6px", right: "24px", left: "24px" } : { bottom: "76px", right: "24px" }}
      position={topBar ? "top-center" : "bottom-right"}
      theme={darkMode ? "dark" : "light"}
      toastOptions={{
        className: "sonnerToast",
        descriptionClassName: "sonnerToastDescription"
      }}
      visibleToasts={5}
    />
  );
}
