import { useCallback, useRef } from "react";

/** A callback that keeps its identity across renders and always runs the latest version. */
export function useStableCallback<Args extends unknown[], Result>(callback: (...args: Args) => Result) {
  const latestRef = useRef(callback);
  latestRef.current = callback;
  return useCallback((...args: Args) => latestRef.current(...args), []);
}
