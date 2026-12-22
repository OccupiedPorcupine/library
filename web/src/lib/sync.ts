import type { ScanResult } from "./api";

const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;
const baseName = (key: string) => key.split("/").pop() || key;

/** What a sync found, in one line for the toast. A single file that can't be imported is named, with why. */
export function syncMessage(r: ScanResult): string {
  const problems = [...r.rejected, ...r.errors];
  return [
    r.imported ? `Added ${count(r.imported, "book")}` : r.copying ? "" : "Library is up to date",
    r.copying && `${count(r.copying, "file")} still copying`,
    problems.length === 1 && `Couldn’t import ${baseName(problems[0]!.file)}: ${problems[0]!.reason}`,
    problems.length > 1 && `${problems.length} files couldn’t be imported (see Settings)`,
  ]
    .filter(Boolean)
    .join(" · ");
}
