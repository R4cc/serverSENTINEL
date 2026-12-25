import type { KeyboardEventHandler, ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import { useDialogFocus } from "./useDialogFocus";

export function DialogSurface({
  className,
  mobileFullscreen = false,
  labelledBy,
  describedBy,
  onClose,
  onKeyDown,
  initialFocusRef,
  allowDocumentScrollOnPhone = false,
  backdrop,
  dismissible = true,
  backdropDismiss,
  children
}: {
  className: string;
  mobileFullscreen?: boolean;
  labelledBy: string;
  describedBy?: string;
  onClose: () => void;
  onKeyDown?: KeyboardEventHandler<HTMLElement>;
  initialFocusRef?: RefObject<HTMLElement | null>;
  allowDocumentScrollOnPhone?: boolean;
  backdrop?: true | string;
  dismissible?: boolean;
  backdropDismiss?: boolean;
  children: ReactNode;
}) {
  const closeOnEscape = () => {
    if (dismissible) onClose();
  };
  const closeOnBackdrop = () => {
    if (backdropDismiss ?? dismissible) onClose();
  };
  const dialogRef = useDialogFocus<HTMLElement>({ onClose: closeOnEscape, initialFocusRef, allowDocumentScrollOnPhone });

  const surface = (
    <section
      ref={dialogRef}
      className={`uiGlassSurface uiGlassSurface--modal ${mobileFullscreen ? "uiDialog--mobileFullscreen" : ""} ${className}`}
      role="dialog"
      aria-modal="true"
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      onKeyDown={onKeyDown}
      tabIndex={-1}
    >
      {children}
    </section>
  );

  if (!backdrop) return surface;

  const overlay = (
    <div
      className={backdrop === true ? "modalBackdrop" : `modalBackdrop ${backdrop}`}
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) closeOnBackdrop();
      }}
    >
      {surface}
    </div>
  );
  return typeof document === "undefined" ? overlay : createPortal(overlay, document.body);
}
