import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

const ignore = () => undefined;

/** Runs a hook in a real React root. Nothing is drawn, so the bare minimum of a DOM is enough. */
export async function renderHookForTest<Props, Result>(useHook: (props: Props) => Result, initialProps: Props) {
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  globals.window ??= globalThis;
  const ownerDocument = { nodeType: 9, defaultView: { HTMLIFrameElement: class {} }, addEventListener: ignore, removeEventListener: ignore };
  const container = { nodeType: 1, nodeName: "DIV", tagName: "DIV", ownerDocument, addEventListener: ignore, removeEventListener: ignore };
  const root = createRoot(container as unknown as Element);
  const hook = { current: undefined as unknown as Result };
  function Host({ value }: { value: Props }) {
    hook.current = useHook(value);
    return null;
  }
  const render = (value: Props) => act(async () => root.render(createElement(Host, { value })));
  await render(initialProps);
  return { hook, rerender: render, unmount: () => act(async () => root.unmount()) };
}
