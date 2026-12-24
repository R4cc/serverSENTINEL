import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "../../api";
import { demoFixtures } from "../../demoRuntime";
import type { ModrinthHit } from "../../types";
import { errorMessage } from "../../utils/appHelpers";
import { delay } from "../../utils/delay";
import { demoFixtureFailureMessage, readModsDemoFixture } from "./modsDemoFixtures";
import { buildModrinthSearchPath } from "./modsWorkspaceHelpers";

const searchDebounceMs = 350;
const pageSize = 20;

type SearchPage = { hits: ModrinthHit[]; total_hits: number; nextOffset: number; hasMore: boolean };

const emptyPage: SearchPage = { hits: [], total_hits: 0, nextOffset: 0, hasMore: false };

function searchErrorMessage(error: unknown) {
  if (error instanceof ApiError && error.status === 424 && /^Request failed with 424$/i.test(error.message)) {
    return "Modrinth is temporarily unavailable. Try the search again in a moment.";
  }
  return errorMessage(error, "Could not search Modrinth. Check the API key and network availability.");
}

async function demoSearchPage(query: string, showIncompatibleResults: boolean, offset: number, signal: AbortSignal): Promise<SearchPage> {
  await delay(250, signal);
  const failure = demoFixtureFailureMessage(readModsDemoFixture(), "search");
  if (failure) throw new Error(failure);
  const results = demoFixtures().demoModSearch(query, showIncompatibleResults);
  const nextOffset = Math.min(offset + pageSize, results.length);
  return { hits: results.slice(offset, nextOffset), total_hits: results.length, nextOffset, hasMore: nextOffset < results.length };
}

/** Modrinth search for the "Add mods" drawer. `reviewing` pauses it while keeping the results behind the review. */
export function useModSearch({ enabled, reviewing, serverId, demo, handleStaleSession }: {
  enabled: boolean;
  reviewing: boolean;
  serverId: string;
  demo: boolean;
  handleStaleSession: (error: unknown) => boolean;
}) {
  const [query, setQuery] = useState("");
  const [settledQuery, setSettledQuery] = useState("");
  const [showIncompatibleResults, setShowIncompatibleResults] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [page, setPage] = useState(emptyPage);
  const [searching, setSearching] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  // Stop after a failure, or the visible sentinel retries forever.
  const [loadMoreError, setLoadMoreError] = useState("");
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const currentSearchRef = useRef<{ signal: AbortSignal; loadingMore: boolean } | null>(null);
  const currentQuery = query.trim();
  const active = enabled && Boolean(currentQuery) && currentQuery === settledQuery;

  function fetchPage(signal: AbortSignal, offset = 0) {
    if (demo) return demoSearchPage(currentQuery, showIncompatibleResults, offset, signal);
    const range = offset ? { offset, limit: pageSize } : {};
    return api<SearchPage>(buildModrinthSearchPath({ query: currentQuery, serverId, showIncompatibleResults, ...range }), { signal });
  }

  useEffect(() => {
    if (!enabled) {
      setSettledQuery("");
      return;
    }
    if (reviewing) return;
    setError("");
    setLoadMoreError("");
    if (!currentQuery) {
      setSettledQuery("");
      setPage(emptyPage);
      return;
    }
    const timeout = window.setTimeout(() => setSettledQuery(currentQuery), searchDebounceMs);
    return () => window.clearTimeout(timeout);
  }, [enabled, reviewing, serverId, currentQuery]);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const { signal } = controller;
    currentSearchRef.current = { signal, loadingMore: false };
    setPage(emptyPage);
    setError("");
    setLoadMoreError("");
    setSearching(true);
    void fetchPage(signal).then((result) => {
      if (!signal.aborted) setPage(result);
    }).catch((searchError) => {
      if (signal.aborted || handleStaleSession(searchError)) return;
      setError(searchErrorMessage(searchError));
    }).finally(() => {
      if (!signal.aborted) setSearching(false);
    });
    return () => {
      controller.abort();
      currentSearchRef.current = null;
      setSearching(false);
      setLoadingMore(false);
    };
  }, [active, attempt, currentQuery, demo, serverId, showIncompatibleResults]);

  async function loadMore() {
    const search = currentSearchRef.current;
    if (!search || search.loadingMore || searching || reviewing || !page.hasMore) return;
    search.loadingMore = true;
    setLoadMoreError("");
    setLoadingMore(true);
    try {
      const next = await fetchPage(search.signal, page.nextOffset);
      if (search.signal.aborted) return;
      setPage((current) => {
        const seen = new Set(current.hits.map((hit) => hit.project_id));
        return { ...next, total_hits: current.total_hits, hits: [...current.hits, ...next.hits.filter((hit) => !seen.has(hit.project_id))] };
      });
    } catch (loadError) {
      if (search.signal.aborted || handleStaleSession(loadError)) return;
      setLoadMoreError(errorMessage(loadError, "Could not load more search results."));
    } finally {
      search.loadingMore = false;
      if (!search.signal.aborted) setLoadingMore(false);
    }
  }

  useEffect(() => {
    if (!sentinelRef.current) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries[0].isIntersecting && !loadMoreError) void loadMore();
    }, { rootMargin: "200px" });
    observer.observe(sentinelRef.current);
    return () => observer.disconnect();
  }, [page, loadingMore, searching, loadMoreError, query, showIncompatibleResults, reviewing]);

  function reset() {
    setQuery("");
    setShowIncompatibleResults(false);
    setPage(emptyPage);
    setError("");
    setLoadMoreError("");
  }

  return {
    query,
    results: page.hits,
    total: page.total_hits,
    showIncompatibleResults,
    // A query that has not settled yet counts as searching.
    searching: searching || (Boolean(currentQuery) && currentQuery !== settledQuery),
    loadingMore,
    error,
    loadMoreError,
    sentinelRef,
    setQuery,
    setShowIncompatibleResults,
    loadMore,
    retry: () => setAttempt((current) => current + 1),
    reset
  };
}
