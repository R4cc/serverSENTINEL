type FocusTarget = { focus?: (options?: { preventScroll?: boolean }) => void };

export interface ClipboardHost {
  isSecureContext: boolean;
  navigator: { clipboard?: { writeText(text: string): Promise<void> } };
  document: Pick<Document, "createElement" | "body" | "execCommand" | "activeElement">;
}

export async function copyToClipboard(text: string, host: ClipboardHost = window): Promise<boolean> {
  if (!text) return false;
  try {
    if (host.isSecureContext && host.navigator.clipboard) {
      await host.navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
  }
  return copyThroughCarrier(text, host);
}

function copyThroughCarrier(text: string, host: ClipboardHost) {
  let carrier: HTMLTextAreaElement | undefined;
  const focused = host.document.activeElement as FocusTarget | null;
  try {
    carrier = host.document.createElement("textarea");
    carrier.value = text;
    carrier.readOnly = true;
    // Off screen, not hidden: hidden elements copy nothing.
    carrier.style.position = "fixed";
    carrier.style.top = "-1000px";
    carrier.style.opacity = "0";
    host.document.body.appendChild(carrier);
    carrier.select();
    // iOS needs an explicit range on read-only fields.
    carrier.setSelectionRange(0, text.length);
    return host.document.execCommand("copy");
  } catch {
    return false;
  } finally {
    carrier?.remove();
    focused?.focus?.({ preventScroll: true });
  }
}
