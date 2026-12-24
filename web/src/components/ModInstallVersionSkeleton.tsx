import { SkeletonBlock } from "./UiPrimitives";

export function ModInstallVersionSkeleton() {
  return (
    <div className="modInstallVersionSkeleton" aria-hidden="true">
      <div className="modsRecommendedVersion">
        <div>
          <SkeletonBlock className="modInstallSkeletonEyebrow" />
          <SkeletonBlock className="modInstallSkeletonVersion" />
          <SkeletonBlock className="modInstallSkeletonNote" />
        </div>
        <SkeletonBlock className="modInstallSkeletonButton" />
      </div>
      <div className="modsAdvancedOptions">
        <SkeletonBlock className="modInstallSkeletonSummary" />
      </div>
    </div>
  );
}
