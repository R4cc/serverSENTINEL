import { useLayoutEffect, useState } from "react";
import { createRequestScope } from "./requestScope";

export function useRequestScope(key?: string) {
  const [scope] = useState(createRequestScope);
  useLayoutEffect(() => {
    scope.invalidate();
    return () => scope.invalidate();
  }, [scope, key]);
  return scope;
}
