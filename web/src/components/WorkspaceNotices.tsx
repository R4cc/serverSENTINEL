import { Fragment, memo, type RefObject } from "react";
import type { ActivePage } from "../types";
import { isServerWorkspacePage, shouldShowApplicationLoadingSkeleton } from "../app/appConfig";
import { InlineState } from "./InlineState";
import { ActiveServerStripLoadingSkeleton, ApplicationLoadingSkeleton } from "./LoadingSkeletons";
import { Banner } from "./UiPrimitives";

export const WorkspaceNotices = memo(function WorkspaceNotices({
  activePage,
  pageTitle,
  headingRef,
  dockerDisconnected,
  provisioningError,
  provisioningErrorDetails,
  showApplicationLoading,
  appLoadError,
  appRefreshing,
  onRetryAppLoad
}: {
  activePage: ActivePage;
  pageTitle: string;
  headingRef: RefObject<HTMLHeadingElement | null>;
  dockerDisconnected: boolean;
  provisioningError: string;
  provisioningErrorDetails: string;
  showApplicationLoading: boolean;
  appLoadError: string;
  appRefreshing: boolean;
  onRetryAppLoad: () => void;
}) {
  return (
    <>
      {dockerDisconnected && (
        <Banner
          tone="error"
          title="Docker integration is not connected"
          message="Local server controls are paused. Connect Docker in Settings, or add a remote node that is online and ready."
        />
      )}

      {provisioningError && activePage === "overview" && (
        <Banner
          tone="error"
          title="Server setup failed"
          message={`${provisioningError} Resolve the reported problem, then try creating the server again.`}
        >
          {provisioningErrorDetails && (
            <details className="failureDetails">
              <summary>Show error details</summary>
              <pre>{provisioningErrorDetails}</pre>
            </details>
          )}
        </Banner>
      )}

      {showApplicationLoading && shouldShowApplicationLoadingSkeleton(activePage) && (
        <Fragment key="application-loading">
          {isServerWorkspacePage(activePage) && <ActiveServerStripLoadingSkeleton pageTitle={pageTitle} headingRef={headingRef} />}
          <ApplicationLoadingSkeleton page={activePage} />
        </Fragment>
      )}

      {appLoadError && (
        <InlineState
          tone="error"
          title="Could not load application state"
          message={`${appLoadError.replace(/\.$/, "")}. Check that the serverSENTINEL backend is reachable, then try again.`}
          actionLabel="Retry"
          onAction={onRetryAppLoad}
          busy={appRefreshing}
        />
      )}
    </>
  );
});
