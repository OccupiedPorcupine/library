// The loaders the reader uses to open EPUB and CBZ from entry routes instead of a whole file (#71).
declare module "foliate-js/epub.js" {
  export class EPUB {
    constructor(loader: {
      loadText: (name: string) => Promise<string | null>;
      loadBlob: (name: string) => Promise<Blob | null>;
      getSize: (name: string) => number;
    });
    init(): Promise<unknown>;
  }
}
declare module "foliate-js/comic-book.js" {
  export function makeComicBook(
    loader: {
      entries: { filename: string }[];
      loadBlob: (name: string) => Promise<Blob | null>;
      getSize: (name: string) => number;
      getComment: () => Promise<string>;
    },
    file: { name: string },
  ): Promise<unknown>;
}
