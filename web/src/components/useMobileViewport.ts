import { useEffect, useState } from "react";

const phoneLayoutQuery = "(max-width: 720px)";
export const overviewTimelineQuery = "(min-width: 981px), (orientation: landscape)";

function viewportHeight() {
  return Math.round(window.visualViewport?.height ?? window.innerHeight);
}

/** iOS shifts the visual viewport when the keyboard opens. */
function viewportOffsetTop() {
  return Math.round(window.visualViewport?.offsetTop ?? 0);
}

export function useMobileViewport() {
  const [phoneLayout, setPhoneLayout] = useState(() => window.matchMedia(phoneLayoutQuery).matches);

  useEffect(() => {
    const phoneLayoutMedia = window.matchMedia(phoneLayoutQuery);
    const visualViewport = window.visualViewport;
    let writtenHeight: number | null = null;
    let writtenOffsetTop: number | null = null;
    const synchronizeViewport = () => {
      setPhoneLayout(phoneLayoutMedia.matches);
      const height = viewportHeight();
      const offsetTop = viewportOffsetTop();
      if (height !== writtenHeight) {
        writtenHeight = height;
        document.documentElement.style.setProperty("--visual-viewport-height", `${height}px`);
      }
      if (offsetTop !== writtenOffsetTop) {
        writtenOffsetTop = offsetTop;
        document.documentElement.style.setProperty("--visual-viewport-offset-top", `${offsetTop}px`);
      }
    };

    synchronizeViewport();
    phoneLayoutMedia.addEventListener("change", synchronizeViewport);
    visualViewport?.addEventListener("resize", synchronizeViewport);
    visualViewport?.addEventListener("scroll", synchronizeViewport);
    window.addEventListener("resize", synchronizeViewport);

    return () => {
      phoneLayoutMedia.removeEventListener("change", synchronizeViewport);
      visualViewport?.removeEventListener("resize", synchronizeViewport);
      visualViewport?.removeEventListener("scroll", synchronizeViewport);
      window.removeEventListener("resize", synchronizeViewport);
      document.documentElement.style.removeProperty("--visual-viewport-height");
      document.documentElement.style.removeProperty("--visual-viewport-offset-top");
    };
  }, []);

  return phoneLayout;
}

export function useOverviewTimelineVisibility() {
  const [visible, setVisible] = useState(() => window.matchMedia(overviewTimelineQuery).matches);

  useEffect(() => {
    const media = window.matchMedia(overviewTimelineQuery);
    const update = () => setVisible(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  return visible;
}
