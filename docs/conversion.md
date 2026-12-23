# Converting books to EPUB (optional)

The reader opens EPUB, PDF, CBZ, MOBI/AZW3, FB2, TXT and Markdown itself. For everything else, and for old
MOBI or odd AZW3 files that it shows badly, the app can use Calibre's `ebook-convert` to make an EPUB copy.
This is off unless you set it up.

| Format | Without a converter | With a converter |
|---|---|---|
| DOCX, ODT, RTF, LIT, PDB, CHM | Refused on upload, skipped by scans | Imported and converted as soon as they are added |
| DJVU | Refused | Imported; converts **only if the file has a text layer**. Plain page scans fail with Calibre's message ("contains no text, only images") and stay downloadable. |
| MOBI, AZW3 | Read as they are | Read as they are, plus a **Convert to EPUB** button in the book panel and in the reader when a book won't open |

## Set it up

### Docker (recommended): the converter sidecar

`converter/` in this repo is a small image with Calibre and a tiny HTTP wrapper (`converter/server.py`,
standard-library Python). It is in `docker-compose.yml` behind the `converter` profile, so a normal
`docker compose up -d` doesn't build or start it.

```sh
echo 'CONVERTER_URL=http://converter:8080' >> .env
docker compose --profile converter up -d --build
```

The image is large (about 2 GB, mostly Calibre and the Qt libraries Debian ships it with) and is built on
your machine; CI checks that it builds but doesn't publish it.

What it can reach: nothing but the app. It has no volumes (it never sees your books folder or the database),
sits on an internal network with no internet, runs as a non-root user with a read-only filesystem, no
capabilities and memory/process limits. The app posts the bytes of one book and gets an EPUB back; every
conversion happens in a temporary folder that is removed afterwards. Only one runs at a time.

### Without Docker: a local ebook-convert

Install Calibre and point the app at its `ebook-convert`:

```sh
EBOOK_CONVERT_PATH=ebook-convert            # found on PATH
# or EBOOK_CONVERT_PATH=/opt/calibre/ebook-convert
```

It runs as the app's own user, in a temporary folder, with the same limits. Calibre then parses untrusted
files with the app's permissions, so prefer the sidecar where you can.

### Settings

| Variable | Default | What it does |
|---|---|---|
| `CONVERTER_URL` | (off) | The sidecar's address. Wins over `EBOOK_CONVERT_PATH`. |
| `EBOOK_CONVERT_PATH` | (off) | A local `ebook-convert`. |
| `CONVERT_ON_IMPORT` | `true` | Convert DOCX, RTF and the other formats the reader can't open as soon as they are added. `false`: they wait for a click on Convert to EPUB. MOBI/AZW3 are only ever converted on request. |
| `CONVERT_TIMEOUT_SECONDS` | `300` | Longest one conversion may take. |
| `CONVERT_MAX_INPUT_MB` | `200` | Larger files aren't sent to the converter. |
| `CONVERT_MAX_OUTPUT_MB` | `200` | A larger EPUB is thrown away. |

The compose file passes the three limits to the sidecar as well (never the rest of `.env`).

## What happens to a converted book

- **The original stays as it is.** The file in your books folder is never changed, duplicate detection keeps
  using its hash, and the book panel has a "Download the original" link (`GET /api/books/:id/original`).
- **The EPUB is stored next to the covers**, at `converted/<book id>.epub` in the same storage (folder or
  bucket). It is not in the rebuildable previews cache: a copy made again by another Calibre version would
  differ, and positions and highlights saved in it would drift. Scans skip `converted/`. Deleting the book
  deletes the copy.
- **The reader opens the EPUB** from then on: the file route, chapter-by-chapter loading and offline
  downloads all serve the converted copy, and the book shows as "EPUB, converted from MOBI".
- **Reading position and highlights start fresh.** The converted copy is a different document, and a
  position or highlight from the original would point at the wrong place in it (or nowhere). So:
  - the position in the original is kept aside on the server (`original_locator`, `original_progress`) and the
    EPUB opens at its beginning; the percentage on the shelf stays until you read on;
  - a position saved before the conversion, by any device and however late it arrives, is ignored;
  - highlights, notes and bookmarks made in the original stay on the server but are not drawn in the EPUB,
    and opening one from the notes search opens the book instead of jumping to it.
- **A failed conversion** shows Calibre's reason in the book panel with a "Try converting again" button.
  Nothing else changes; the original stays readable or downloadable as before.

How it runs: conversion is a step of the per-book background job (`server/src/jobs.ts`), so it never runs
next to another conversion. A click puts that book at the front of the queue; the web app polls
`GET /api/books/:id/conversion` until it is done. `GET /api/convert` says whether a converter is set up (the
Convert button is hidden otherwise).

Not done yet: switching a converted book back to its original, and indexing a converted copy's text for
the library-wide search (searching inside the open book works).
