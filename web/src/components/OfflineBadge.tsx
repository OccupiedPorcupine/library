import { useSyncExternalStore } from "react";
import { outboxStore } from "../lib/outbox";
import { useOnline } from "../lib/online";

/** Shown in the top bar when there is no connection, or changes are waiting to be sent (#13). */
export function OfflineBadge() {
  const online = useOnline();
  const box = useSyncExternalStore(outboxStore.subscribe, outboxStore.getSnapshot);
  if (online && !box.pending) return null;
  const waiting = box.pending ? ` · ${box.pending} ${box.pending === 1 ? "change" : "changes"} waiting` : "";
  const text = !online ? `Offline${waiting}` : box.waitingForSignIn ? `Sign in to send ${box.pending} ${box.pending === 1 ? "change" : "changes"}` : `Sending ${box.pending} ${box.pending === 1 ? "change" : "changes"}…`;
  return (
    <span className={`offline-badge${online ? " is-sending" : ""}`} role="status" title={!online ? "Books kept on this device can still be read. Changes are sent when you are back online." : undefined}>
      <span className="offline-badge__dot" aria-hidden />
      {text}
    </span>
  );
}
