import { useState } from "react";
import { Puzzle } from "lucide-react";

export function ModIconImage({ src }: { src: string }) {
  const [failedSrc, setFailedSrc] = useState("");
  const activeSrc = src && failedSrc !== src ? src : "";

  if (!activeSrc) {
    return <span className="modsWorkspaceFallback"><Puzzle aria-hidden="true" /></span>;
  }

  return <img src={activeSrc} alt="" loading="lazy" decoding="async" onError={() => setFailedSrc(activeSrc)} />;
}
