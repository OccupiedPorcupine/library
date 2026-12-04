/**
 * Files that can't be read here (#3): DRM-protected EPUB, MOBI and AZW3 books, and files whose name
 * says MOBI/AZW3 but whose content isn't. They are turned away with a reason instead of becoming a
 * book that never opens.
 */
import JSZip from "jszip";
import type { Format } from "../db.js";
import { isMobi, readMobiHeader } from "./mobi.js";

export interface ImportProblem {
  /** 422 for a DRM-protected book, 415 for a file that isn't the format its name says. */
  status: 415 | 422;
  message: string;
}

const DRM_MESSAGE = "This book is DRM-protected (locked by the store that sold it), so it can't be opened here. Add a DRM-free copy instead.";

/**
 * EPUB encryption.xml algorithms that only obfuscate embedded fonts (the text is readable):
 * the IDPF algorithm and Adobe's.
 */
const FONT_OBFUSCATION = new Set(["http://www.idpf.org/2008/embedding", "http://ns.adobe.com/pdf/enc#RC"]);

/** Files only DRM schemes put in an EPUB: Adobe ADEPT, Apple FairPlay, Readium LCP. */
const DRM_FILES = /^META-INF\/(rights\.xml|sinf\.xml|license\.lcpl)$/i;

async function epubProblem(data: Buffer): Promise<ImportProblem | null> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(data);
  } catch {
    // A damaged archive is not a DRM question; the metadata step copes with it.
    return null;
  }
  if (Object.keys(zip.files).some((n) => DRM_FILES.test(n))) return { status: 422, message: DRM_MESSAGE };
  const enc = zip.file(/^META-INF\/encryption\.xml$/i)[0];
  if (!enc) return null;
  const xml = await enc.async("string");
  const algorithms = [...xml.matchAll(/<(?:\w+:)?EncryptionMethod\b[^>]*\bAlgorithm\s*=\s*["']([^"']+)["']/g)].map((m) => m[1]!.trim());
  return algorithms.some((a) => !FONT_OBFUSCATION.has(a)) ? { status: 422, message: DRM_MESSAGE } : null;
}

function mobiProblem(data: Buffer): ImportProblem | null {
  if (!isMobi(data)) {
    // Newer Kindle downloads: KFX, plain ("CONT") or DRM-wrapped ("\xeaDRMION\xee").
    if (data.subarray(0, 8).equals(Buffer.from("ea44524d494f4eee", "hex"))) return { status: 422, message: DRM_MESSAGE };
    if (data.toString("latin1", 0, 4) === "CONT") {
      return { status: 415, message: "Kindle KFX files aren't supported. Add an AZW3, MOBI or EPUB copy instead." };
    }
    return { status: 415, message: "This file is named like a MOBI/AZW3 book but isn't one." };
  }
  try {
    return readMobiHeader(data).encryption !== 0 ? { status: 422, message: DRM_MESSAGE } : null;
  } catch {
    return null;
  }
}

/** Why a file can't be imported, or null when it can. */
export async function importProblem(format: Format, data: Buffer): Promise<ImportProblem | null> {
  switch (format) {
    case "epub":
      return epubProblem(data);
    case "mobi":
    case "azw3":
      return mobiProblem(data);
    default:
      return null;
  }
}
