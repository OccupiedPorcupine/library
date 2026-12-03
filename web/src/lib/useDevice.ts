import { useSyncExternalStore } from "react";
import { deviceStore } from "./deviceBooks";

/** What is kept on this device and what is downloading now (#13). */
export const useDevice = () => useSyncExternalStore(deviceStore.subscribe, deviceStore.getSnapshot);

/** Just the ids of kept books: stable between download progress ticks, so shelves don't redraw for them. */
export const useKept = () => useSyncExternalStore(deviceStore.subscribe, () => deviceStore.getSnapshot().kept);
