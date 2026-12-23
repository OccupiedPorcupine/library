import path from "node:path";
import type { BookRow } from "../db.js";

/** Where a book's converted EPUB is kept (#15): next to the covers, in the same storage as the books. */
export const CONVERTED_PREFIX = "converted/";
export const convertedKey = (bookId: string) => `${CONVERTED_PREFIX}${bookId}.epub`;

/**
 * The file the reader opens: the converted EPUB when the book has one (#15), else the book itself. It is
 * the book's row with the file fields swapped, so the file route, the chapter-by-chapter route (#71) and
 * the DTOs serve and describe the EPUB without knowing about conversion. The stored row, its original file
 * and its hash (duplicate detection) are untouched.
 */
export function readingCopy(b: BookRow): BookRow {
  if (!b.converted_key || !b.converted_hash || b.converted_size == null) return b;
  return {
    ...b,
    format: "epub",
    file_key: b.converted_key,
    file_size: b.converted_size,
    file_hash: b.converted_hash,
    file_version: 1,
    file_name: `${path.basename(b.file_name, path.extname(b.file_name))}.epub`,
  };
}
