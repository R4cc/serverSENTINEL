import type { RefObject } from "react";
import { LoadingLabel, SkeletonBlock } from "./UiPrimitives";
import { BrandLogo, BrandWordmark } from "./BrandLogo";
import type { ActivePage } from "../types";

function pageWidthClass(page: ActivePage) {
  return page === "create" ? "layoutReadable" : "layoutWide";
}

export function AuthLoadingSkeleton() {
  return (
    <main className="authShell">
      <section className="authPanel authLoadingSkeleton" aria-busy="true">
        <LoadingLabel>Checking session</LoadingLabel>
        <div className="brandLockup" aria-hidden="true">
          <BrandLogo />
          <BrandWordmark />
        </div>
        <div className="authSkeletonFields" aria-hidden="true">
          <SkeletonBlock className="authSkeletonLabel" /><SkeletonBlock className="authSkeletonInput" />
          <SkeletonBlock className="authSkeletonLabel" /><SkeletonBlock className="authSkeletonInput" />
          <SkeletonBlock className="authSkeletonInput authSkeletonButton" />
        </div>
      </section>
    </main>
  );
}

export function ApplicationLoadingSkeleton({ page = "overview" }: { page?: ActivePage }) {
  return (
    <section className={`tabPage applicationLoadingSkeleton applicationLoadingSkeleton--${page} ${pageWidthClass(page)}`} aria-busy="true">
      <LoadingLabel>Loading application</LoadingLabel>
      <ApplicationSkeletonContent page={page} />
    </section>
  );
}

function ApplicationSkeletonContent({ page }: { page: ActivePage }) {
  if (page === "overview") {
    return (
      <div className="applicationSkeletonStack" aria-hidden="true">
        <SkeletonMetrics count={6} />
        <div className="applicationSkeletonPanel applicationSkeletonTimeline">
          <SkeletonHeader action />
          <SkeletonBlock className="applicationSkeletonChart" />
        </div>
        <div className="applicationSkeletonPanel applicationSkeletonPlayers">
          <SkeletonHeader />
          <SkeletonRows count={4} />
        </div>
        <div className="applicationSkeletonSplit">
          <SkeletonListPanel rows={1} />
          <SkeletonListPanel rows={1} />
        </div>
      </div>
    );
  }

  if (page === "files") {
    return (
      <div className="applicationSkeletonPanel applicationSkeletonFill" aria-hidden="true">
        <SkeletonToolbar />
        <SkeletonBlock className="applicationSkeletonField" />
        <SkeletonRows count={6} dense />
      </div>
    );
  }

  if (page === "mods") {
    return (
      <div className="applicationSkeletonStack" aria-hidden="true">
        <SkeletonToolbar />
        <SkeletonListPanel rows={6} search />
      </div>
    );
  }

  if (page === "console") {
    return (
      <div className="applicationSkeletonPanel applicationSkeletonFill applicationConsoleSkeleton" aria-hidden="true">
        <SkeletonHeader action />
        <TerminalLoadingSkeleton />
      </div>
    );
  }

  if (page === "schedule") {
    return (
      <div className="applicationSkeletonStack" aria-hidden="true">
        <SkeletonToolbar />
        <SkeletonListPanel rows={2} search />
        <SkeletonListPanel rows={2} />
      </div>
    );
  }

  if (page === "players") {
    return (
      <div className="applicationSkeletonStack applicationPlayersSkeleton" aria-hidden="true">
        <SkeletonMetrics count={4} />
        <SkeletonListPanel rows={8} search />
      </div>
    );
  }

  if (page === "nodes") {
    return (
      <div className="applicationSkeletonStack" aria-hidden="true">
        <SkeletonMetrics count={3} />
        <SkeletonToolbar />
        <div className="applicationSkeletonSplit">
          {Array.from({ length: 4 }, (_, index) => <SkeletonListPanel rows={4} key={index} />)}
        </div>
      </div>
    );
  }

  if (page === "create") {
    return (
      <div className="applicationCreateSkeleton" aria-hidden="true">
        <div className="applicationCreateStepper">
          {Array.from({ length: 4 }, (_, index) => (
            <div className="applicationCreateStep" key={index}>
              <SkeletonBlock className="applicationCreateStepNumber" />
              <div>
                <SkeletonBlock className="applicationCreateStepTitle" />
                <SkeletonBlock className="applicationCreateStepSubtitle" />
              </div>
              {index < 3 && <SkeletonBlock className="applicationCreateStepLine" />}
            </div>
          ))}
        </div>
        <SkeletonFormPanel className="applicationCreateCard" fields={2} />
      </div>
    );
  }

  return (
    <div className="applicationSkeletonStack" aria-hidden="true">
      <SkeletonFormPanel fields={3} />
      <SkeletonFormPanel fields={4} />
    </div>
  );
}

function SkeletonMetrics({ count }: { count: number }) {
  return (
    <div className={`uiMetricStrip applicationSkeletonMetrics applicationSkeletonMetrics--${count}`}>
      {Array.from({ length: count }, (_, index) => (
        <div className="uiMetricTile" key={index}>
          <SkeletonBlock className="applicationSkeletonMetricLabel" />
          <SkeletonBlock className="applicationSkeletonMetricValue" />
          <SkeletonBlock className="applicationSkeletonMetricDetail" />
        </div>
      ))}
    </div>
  );
}

function SkeletonToolbar() {
  return (
    <div className="applicationSkeletonToolbar">
      <SkeletonBlock className="applicationSkeletonButton" />
      <SkeletonBlock className="applicationSkeletonButton" />
    </div>
  );
}

function SkeletonHeader({ action = false }: { action?: boolean }) {
  return (
    <div className="applicationSkeletonHeader">
      <SkeletonBlock className="applicationSkeletonHeading" />
      {action && <SkeletonBlock className="applicationSkeletonButton" />}
    </div>
  );
}

function SkeletonRows({ count, dense = false }: { count: number; dense?: boolean }) {
  return (
    <div className={`applicationSkeletonRows${dense ? " applicationSkeletonRows--dense" : ""}`}>
      {Array.from({ length: count }, (_, index) => (
        <div className="applicationSkeletonRow" key={index}>
          <SkeletonBlock className="applicationSkeletonRowIcon" />
          <div>
            <SkeletonBlock className="applicationSkeletonRowTitle" />
            {!dense && <SkeletonBlock className="applicationSkeletonRowMeta" />}
          </div>
          <SkeletonBlock className="applicationSkeletonRowEnd" />
        </div>
      ))}
    </div>
  );
}

function SkeletonListPanel({ rows, search = false }: { rows: number; search?: boolean }) {
  return (
    <div className="applicationSkeletonPanel">
      <SkeletonHeader />
      {search && <SkeletonBlock className="applicationSkeletonField" />}
      <SkeletonRows count={rows} />
    </div>
  );
}

function SkeletonFormPanel({ fields, className = "" }: { fields: number; className?: string }) {
  return (
    <div className={`applicationSkeletonPanel ${className}`.trim()}>
      <SkeletonHeader />
      <div className="applicationSkeletonFields">
        {Array.from({ length: fields }, (_, index) => (
          <div key={index}>
            <SkeletonBlock className="applicationSkeletonMetricLabel" />
            <SkeletonBlock className="applicationSkeletonInput" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function ActiveServerStripLoadingSkeleton({ pageTitle, headingRef }: { pageTitle: string; headingRef?: RefObject<HTMLHeadingElement | null> }) {
  return (
    <div className="activeServerStrip activeServerStripLoadingSkeleton">
      <div className="serverStripPrimary">
        <div className="serverStripLeft">
          <h2 ref={headingRef} tabIndex={-1} className="serverStripPageTitle">{pageTitle}</h2>
          <div className="serverStripDetails" aria-hidden="true">
            <div className="serverStripTitleRow">
              <SkeletonBlock className="serverStripLoadingTitle" />
              <SkeletonBlock className="serverStripLoadingBadge" />
            </div>
            <div className="serverStripMetaRow">
              <SkeletonBlock className="serverStripLoadingMeta" />
            </div>
          </div>
        </div>
        <div className="serverStripRight" aria-hidden="true">
          <div className="runtimeControls runtimeControlsCompact">
            <SkeletonBlock className="serverStripLoadingButton" />
            <SkeletonBlock className="serverStripLoadingButton" />
          </div>
          <SkeletonBlock className="refreshStatusButton serverStripLoadingIconButton" />
        </div>
      </div>
    </div>
  );
}

export function FeaturePageLoadingSkeleton({ label, page = "overview" }: { label: string; page?: ActivePage }) {
  return (
    <section className={`tabPage featurePageLoadingSkeleton applicationLoadingSkeleton applicationLoadingSkeleton--${page} ${pageWidthClass(page)}`} aria-busy="true">
      <LoadingLabel>{label}</LoadingLabel>
      <ApplicationSkeletonContent page={page} />
    </section>
  );
}

export function ServerTimelineLoadingSkeleton() {
  return (
    <section className="panel serverTimelinePanel serverTimelineLoadingSkeleton" aria-busy="true">
      <LoadingLabel>Loading server timeline</LoadingLabel>
      <div className="serverTimelineSkeletonContent" aria-hidden="true">
        <div className="serverTimelineSkeletonHeader">
          <SkeletonBlock className="serverTimelineSkeletonTitle" />
          <SkeletonBlock className="serverTimelineSkeletonRange" />
        </div>
        <SkeletonBlock className="serverTimelineSkeletonToolbar" />
        <SkeletonBlock className="serverTimelineSkeletonChart" />
      </div>
    </section>
  );
}

export function CodeLoadingSkeleton({ label = "Loading content" }: { label?: string }) {
  return (
    <div className="codeLoadingSkeleton" aria-busy="true">
      <LoadingLabel>{label}</LoadingLabel>
      <div aria-hidden="true">
        {Array.from({ length: 12 }, (_, index) => <SkeletonBlock className="codeSkeletonLine" key={index} style={{ width: `${45 + (index * 23) % 50}%` }} />)}
      </div>
    </div>
  );
}

export function TerminalLoadingSkeleton() {
  return (
    <div className="terminalLoadingSkeleton" aria-busy="true">
      <LoadingLabel>Connecting to live console</LoadingLabel>
      <div aria-hidden="true">
        {Array.from({ length: 10 }, (_, index) => <SkeletonBlock className="terminalSkeletonLine" key={index} style={{ width: `${38 + (index * 29) % 56}%` }} />)}
      </div>
    </div>
  );
}
