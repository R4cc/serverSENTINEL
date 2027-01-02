import { useState } from "react";
import { Puzzle } from "lucide-react";

type Props = {
  src: string;
  /** Unused: Overview and the version switch dialog still pass it. */
  fallback?: string;
};

export function ModIconImage({ src }: Props) {
  const [failedSrc, setFailedSrc] = useState("");
  const activeSrc = src && failedSrc !== src ? src : "";

  if (!activeSrc) {
    return <span className="modsWorkspaceFallback"><Puzzle aria-hidden="true" /></span>;
  }

  return <img src={activeSrc} alt="" loading="lazy" decoding="async" onError={() => setFailedSrc(activeSrc)} />;
}
