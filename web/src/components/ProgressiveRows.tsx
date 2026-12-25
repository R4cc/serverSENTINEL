import { useDeferredValue, type ReactNode } from "react";

/** Covers a tall screen, so the rows that follow only ever appear below the fold. */
export const firstRowCount = 40;

/** Renders the first rows of a long list at once and the rest right after, without blocking input. */
export function ProgressiveRows<Item>({ items, children }: { items: readonly Item[]; children: (item: Item) => ReactNode }) {
  const complete = useDeferredValue(true, false);
  return (complete ? items : items.slice(0, firstRowCount)).map(children);
}
