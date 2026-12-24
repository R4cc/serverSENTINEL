import { lazy, type ComponentType, type LazyExoticComponent } from "react";

export function lazyPage<Module, Props>(load: () => Promise<Module>, pick: (module: Module) => ComponentType<Props>) {
  let resolved: ComponentType<Props> | null = null;
  let pending: Promise<void> | null = null;

  const preload = () => {
    if (resolved) return Promise.resolve();
    pending ??= load().then(
      (module) => {
        resolved = pick(module);
      },
      (error: unknown) => {
        pending = null;
        throw error;
      }
    );
    return pending;
  };

  const Component = lazy(() => {
    if (resolved) {
      const settled = { default: resolved };
      return { then: (onFulfilled: (value: typeof settled) => void) => onFulfilled(settled) } as unknown as Promise<typeof settled>;
    }
    return preload().then(() => ({ default: resolved as ComponentType<Props> }));
  }) as LazyExoticComponent<ComponentType<Props>>;

  return { Component, preload };
}
