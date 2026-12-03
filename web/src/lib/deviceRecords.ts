/**
 * What is kept on this device (#13): one record per book in IndexedDB, with the details the app needs
 * to show it offline (title, author, cover, contents, ETag). The file itself is in OPFS (deviceFiles.ts).
 */
import type { BookDetail } from "./api";
import { dbAll, dbDelete, dbGet, dbPut } from "./deviceDb";

/** One stored version of a book's file. */
export interface DeviceCopy {
  etag: string;
  length: number;
  /** File name in the OPFS folder. */
  file: string;
}

export interface KeptBook {
  id: string;
  /** The complete copy that can be read now (absent during a first download). */
  have?: DeviceCopy;
  /** A copy being downloaded: a first copy, or a newer version replacing a stale one. */
  want?: DeviceCopy & { written: number };
  /** Why the last download attempt stopped, if it did. */
  error?: string;
  detail: BookDetail;
  cover?: Blob;
  keptAt: number;
  /** Kept by hand ("manual": never removed for you) or by a rule such as a marked shelf ("auto"). */
  source?: "manual" | "auto";
}

const STORE = "books";

export const getKept = (id: string) => dbGet<KeptBook>(STORE, id).catch(() => undefined);
export const listKept = () => dbAll<KeptBook>(STORE).catch(() => [] as KeptBook[]);
export const putKept = (k: KeptBook) => dbPut(STORE, k);
export const deleteKept = (id: string) => dbDelete(STORE, id);

/** The complete copy of a book on this device, if there is one. */
export async function completeCopy(id: string): Promise<DeviceCopy | null> {
  return (await getKept(id))?.have ?? null;
}
