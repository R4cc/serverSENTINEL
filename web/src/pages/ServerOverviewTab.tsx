import { memo, Suspense } from "react";
import { lazyPage } from "../app/lazyPage";
import type { ManagedServer, PlayerSnapshot, ScheduleNavigationTarget, ServerOverviewData, ServerStatus, ServerStorageSummary, ServerTimelineResourcePoint, ServerTimelineResponse } from "../types";
import type { ModUpdatePlan } from "../types";
import { InlineState } from "../components/InlineState";
import { ServerTimelineLoadingSkeleton } from "../components/LoadingSkeletons";
import type { ManagedContentTerminology } from "../features/mods/contentTerminology";
import { useServerStorageSummary } from "../features/overview/useServerStorageSummary";
import { ActivePlayersPanel, ModHealthPanel, OverviewSummary, OverviewCard, SchedulePanel } from "./OverviewPage";

import { LoadingLabel, SkeletonBlock } from "../components/UiPrimitives";

const { Component: RecentEventsPanel, preload: loadRecentEventsPanel } = lazyPage(() => import("./RecentEventsPanel"), (module) => module.RecentEventsPanel);

const { Component: ServerTimeline, preload: loadTimelineChunk } = lazyPage(
  () => import("../components/ServerTimeline"),
  (module) => module.ServerTimeline
);
export const loadServerTimeline = () => Promise.all([loadTimelineChunk(), loadRecentEventsPanel()]);

/**
 * The overview dashboard. It stays mounted while the rest of the server workspace is browsed and
 * hides itself when another page is showing: the timeline builds three chart instances, and doing
 * that again on every visit costs more than everything else the page does put together.
 *
 * It is memoized because it stays mounted under the console: App re-renders once per frame while
 * console output streams in, and none of that output reaches the overview.
 */
export const ServerOverviewTab = memo(ServerOverviewTabContent);

function ServerOverviewTabContent({
  active,
  server,
  status,
  dockerSocketMounted,
  overviewData,
  overviewError,
  overviewLoading,
  overviewInitialLoading,
  onRetryOverview,
  timelineVisible,
  timelineLatestSample,
  onTimelineLatestSample,
  loadTimeline,
  loadStorageSummary,
  cacheScope,
  playerSnapshot,
  playerHeadsEnabled,
  modUpdatePlan,
  modUpdatePlanLoading,
  modUpdatePlanError = "",
  canViewMods,
  onOpenMods,
  onRefreshModUpdates,
  managedContent,
  canViewSchedules,
  onOpenSchedules,
  onOpenConsole,
  relativeTimestamps,
  formatDate,
  formatTime,
  formatShortTime
}: {
  active: boolean;
  server: ManagedServer;
  status: ServerStatus | null;
  dockerSocketMounted: boolean;
  overviewData: ServerOverviewData;
  overviewError: string;
  overviewLoading: boolean;
  overviewInitialLoading: boolean;
  onRetryOverview: () => void;
  timelineVisible: boolean;
  timelineLatestSample: ServerTimelineResourcePoint | undefined;
  onTimelineLatestSample: (sample?: ServerTimelineResourcePoint) => void;
  loadTimeline: (from: number, to: number, maxPoints: number) => Promise<ServerTimelineResponse>;
  loadStorageSummary: (serverId: string, signal?: AbortSignal) => Promise<ServerStorageSummary>;
  cacheScope: string;
  playerSnapshot: PlayerSnapshot | undefined;
  playerHeadsEnabled: boolean;
  modUpdatePlan: ModUpdatePlan | null;
  modUpdatePlanLoading: boolean;
  modUpdatePlanError?: string;
  canViewMods: boolean;
  onOpenMods: () => void;
  onRefreshModUpdates: () => void;
  managedContent: ManagedContentTerminology;
  canViewSchedules: boolean;
  onOpenSchedules: (target?: ScheduleNavigationTarget) => void;
  onOpenConsole: () => void;
  relativeTimestamps: boolean;
  formatDate: (value: string | number | Date) => string;
  formatTime: (value: string | number | Date) => string;
  formatShortTime: (value: string | number | Date) => string;
}) {
  const storageSummary = useServerStorageSummary(server.id, active, loadStorageSummary, cacheScope);

  return (
    <section className="tabPage overviewPage layoutWide" hidden={!active}>
      {storageSummary.error && <InlineState tone="warning" title="Storage is not up to date" message={storageSummary.error} />}
      {overviewError && (
        <InlineState
          tone="warning"
          title="Overview is not up to date"
          message={`${overviewError} Previously loaded activity is still shown when available.`}
          actionLabel="Retry"
          onAction={onRetryOverview}
          busy={overviewLoading}
        />
      )}
      <div className={`overviewDashboardGrid ${timelineVisible ? "overviewDashboardGrid--timeline" : "overviewDashboardGrid--chartless"}`}>
        <OverviewSummary
          server={server}
          status={status}
          dockerSocketMounted={dockerSocketMounted}
          activity={overviewData.activity}
          latestResourceSample={timelineVisible ? timelineLatestSample : undefined}
          worldSizeBytes={storageSummary.worldSizeBytes}
          storageAvailableBytes={storageSummary.availableBytes}
          storageTotalBytes={storageSummary.totalBytes}
          storageLoading={storageSummary.loading}
          loading={overviewInitialLoading}
        />

        {timelineVisible && (
          <Suspense fallback={<ServerTimelineLoadingSkeleton />}>
            <ServerTimeline
              key={server.id}
              loadTimeline={loadTimeline}
              formatTime={formatTime}
              formatShortTime={formatShortTime}
              formatDate={formatDate}
              serverId={server.id}
              playerHeadsEnabled={playerHeadsEnabled}
              onLatestSample={onTimelineLatestSample}
              onOpenSchedules={onOpenSchedules}
              paused={!active}
            />
          </Suspense>
        )}

        {!timelineVisible && (
          <ActivePlayersPanel
            snapshot={playerSnapshot}
            running={Boolean(status?.docker.running)}
            loading={!playerSnapshot && overviewInitialLoading}
            serverId={server.id}
            playerHeadsEnabled={playerHeadsEnabled}
          />
        )}
        <div className="overviewSupportStack">
          <ModHealthPanel
            updatePlan={modUpdatePlan}
            loading={modUpdatePlanLoading}
            error={modUpdatePlanError}
            canView={canViewMods}
            onOpenMods={onOpenMods}
            onRefresh={onRefreshModUpdates}
            contentPlural={managedContent.plural}
            contentPluralTitle={managedContent.pluralTitle}
          />
          <SchedulePanel
            schedules={server.schedules ?? []}
            active={active}
            canView={canViewSchedules}
            formatDate={formatDate}
            relativeTimestamps={relativeTimestamps}
            onOpenSchedules={onOpenSchedules}
          />
        </div>
        <Suspense fallback={<OverviewCard className="eventsPanel" title="Server events" loading>
          <LoadingLabel>Loading server events</LoadingLabel>
          <div className="serverEventsSkeleton" aria-hidden="true">{Array.from({ length: 5 }, (_, index) => <SkeletonBlock className="eventSkeletonRow" key={index} />)}</div>
        </OverviewCard>}>
        <RecentEventsPanel
          events={overviewData.events}
          eventsStatus={overviewData.eventsStatus}
          active={active}
          formatDate={formatDate}
          relativeTimestamps={relativeTimestamps}
          serverId={server.id}
          playerHeadsEnabled={playerHeadsEnabled}
          onOpenConsole={onOpenConsole}
          loading={overviewLoading && overviewData.events.length === 0}
        />
        </Suspense>
      </div>
    </section>
  );
}
