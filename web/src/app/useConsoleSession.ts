import { useEffect, useState, useSyncExternalStore } from "react";
import { ConsoleSession, type ConsoleSessionEvents } from "./consoleSession";
import { subscribeToPageReactivation } from "./pageReactivation";

export function useConsoleSession(options: {
  serverId: string;
  streaming: boolean;
  blocked: "offline" | "error" | null;
  blockedMessage: string;
  scrollback: number;
  events: ConsoleSessionEvents;
}) {
  const { serverId, streaming, blocked, blockedMessage, scrollback, events } = options;
  const [session] = useState(() => new ConsoleSession(scrollback));
  session.events = events;
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);

  useEffect(() => session.store.setLimit(scrollback), [session, scrollback]);
  useEffect(() => {
    session.update({ serverId, streaming, blocked: blocked ? { connection: blocked, message: blockedMessage } : undefined });
  }, [session, serverId, streaming, blocked, blockedMessage]);
  useEffect(() => {
    const unsubscribe = subscribeToPageReactivation(() => session.wake());
    return () => {
      unsubscribe();
      session.disconnect();
    };
  }, [session]);

  return { session, ...snapshot };
}
