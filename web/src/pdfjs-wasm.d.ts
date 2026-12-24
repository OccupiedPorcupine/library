// pdf.js's wasm decoders, copied into the build by vite.config.ts (#114).
declare module "virtual:pdfjs-wasm" {
  /** The folder holding them, with a trailing slash: pdf.js's `wasmUrl` option. */
  export const wasmUrl: string;
  /** Their file names in that folder. */
  export const wasmFiles: string[];
}
