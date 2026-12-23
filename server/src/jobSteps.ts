import type { JobStep } from "./jobs.js";
import { pageLabelsStep } from "./pageLabels.js";
import { pageTextStep } from "./pageText.js";
import { packPdfStep } from "./pdfPack.js";
import { previewStep } from "./previews.js";
import { sectionTextStep } from "./sectionText.js";

/**
 * The steps of the per-book background job, in the order they run. See the header of ./jobs.ts for how
 * to add one. Append new steps at the END (#70 page text, #76 page labels, #72 previews, #71 EPUB text).
 */
export const BOOK_STEPS: JobStep[] = [packPdfStep, pageTextStep, previewStep, pageLabelsStep, sectionTextStep];
