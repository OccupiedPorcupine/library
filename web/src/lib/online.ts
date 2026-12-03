import { useSyncExternalStore } from "react";

const subscribe = (l: () => void) => {
  addEventListener("online", l);
  addEventListener("offline", l);
  return () => (removeEventListener("online", l), removeEventListener("offline", l));
};

/** Whether the browser thinks it has a connection. */
export const useOnline = () =>
  useSyncExternalStore(
    subscribe,
    () => navigator.onLine,
    () => true,
  );
