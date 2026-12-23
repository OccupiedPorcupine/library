# Library

A personal library web app: a home for my books with themed shelves, custom animations and synced reading, with the files stored on my home lab.

![Shelves in light mode](docs/screenshots/shelves-light.png)

![Book details panel](docs/screenshots/book-panel-light.png)

## What works today

- Upload EPUB, PDF, CBZ, MOBI/AZW3, FB2, TXT and Markdown (button or drag and drop). Duplicates are detected. With the optional Calibre converter, DOCX, ODT, RTF, DJVU, LIT, PDB and CHM too, read as EPUB copies (see [docs/conversion.md](docs/conversion.md)).
- Metadata is gathered automatically, in this order:
  0. Junk such as download-site watermarks, URLs and tool names in the file's metadata is ignored.
  1. **The file:** EPUB package data and table of contents (nav or NCX), PDF info/XMP, bookmarks and an ISBN found on the first pages (page 1 is rendered as the cover), CBZ ComicInfo.xml.
  1b. **AI (optional):** with `OPENAI_API_KEY` in `.env`, an AI reads the file name, embedded metadata and opening pages and returns a clean title, subtitle, authors, series, year and language (an ISBN only if it is printed in the text). Runs before the online lookups so they search with the cleaned details.
  2. **Open Library** (free, no key), by ISBN, else by title and author.
  3. **Google Books** (free; optional `GOOGLE_BOOKS_API_KEY` in `.env`) for whatever is still missing.
  4. **You:** edit any field or upload a cover. Edited fields are never overwritten by later lookups.

  Fields: title, subtitle, author(s), series and number, cover, description, publisher, publication date, page count, language, ISBN-10/13, subjects and table of contents. Lookups run in a background queue after upload (and once for books added before this existed); set `METADATA_ONLINE=false` to stay offline.
- Click the book facing you (or **Details**) for a preview page: cover, details, description, subjects and the table of contents. Click the cover, **Read**, or any contents entry to open the book right there.
- A minimal in-app reader: foliate-js for EPUB, MOBI/AZW3, FB2 and CBZ; pdf.js for PDF (pages render as you scroll, soft dark mode). Remembers where you were on each device and saves reading progress.
- Spines take their colour from the cover.
- **AI shelving (optional):** new books that land on no shelf are placed on a matching shelf; **Sort with AI** does the same for all unshelved books. When books share a theme no shelf covers, a suggested shelf appears as a card you can rename, add or dismiss. Nothing new is created without you.
- Themed shelves stacked vertically. Books stand as 3D boxes; the one in focus swings round to show its cover. Drag, swipe, scroll sideways, click a spine or use the arrow keys to browse. A sticky pill of shelf names jumps between shelves. Each shelf's head has arrows and **View all**, which opens that shelf on its own page (linkable, Back returns to where you were) as the 3D shelf or a plain grid of covers; the choice is saved per device. Opening a book grows the reader out of it (a plain fade with reduced motion).
- Reading progress lights each book from the bottom up; finished books are at full brightness. This dimming can be turned off in display settings (saved per device).
- Porcelain design in light and dark mode.
- Storage on a folder (local disk or NAS mount) or any S3-compatible server.
- Books put straight into the storage folder or bucket are imported on their own. Every upload is followed by a sync a few seconds later, whether it came through the app or was copied into the storage folder (`AUTO_SYNC=false` turns this off). Files still being copied are left until they are complete. As a fallback, for S3 and for changes a NAS doesn't announce, storage is also scanned shortly after startup and then every `SCAN_INTERVAL_MINUTES` (default 30; `0` turns it off). The **Sync** button in the top bar (or `POST /api/library/scan`) runs it straight away. Files already in the library are skipped.
- **Deleting a book** (**Delete book** at the foot of its preview, or **Delete** in selection mode) asks first, then removes it with its highlights, notes, bookmarks, tags, shelf places, reading progress, search text, cover and converted copy, and its copy on this device. A file uploaded through the app (stored at `books/<id>/` in the storage folder) is deleted. A file you put into the storage folder or bucket yourself is never touched: it stays where it is, and syncs leave it out from then on (matched by content, or by path and size). Uploading the same file through the app brings the book back. Deleting needs a connection; it is never queued offline. `DELETE /api/books/<id>`.
- Metadata and covers are read from EPUB, PDF, CBZ (ComicInfo.xml), MOBI/AZW3 (EXTH header) and FB2 (title-info and coverpage). DRM-protected books (EPUB with Adobe/Apple/LCP encryption, MOBI/AZW3 with Mobipocket encryption, Kindle KFX) are turned away with a message on upload and listed as skipped by a scan, instead of becoming books that never open.
- **Export notes:** the reader's highlights panel exports that book's highlights, notes and bookmarks, and the All notes panel exports every book's (`GET /api/notes/export?format=md|json[&book=<id>]`). Markdown is made for Obsidian: YAML frontmatter (title, authors, format, tags, export date), highlights grouped by chapter with the quote, your note, the colour, the page (printed page numbers for PDFs) and an **Open in Library** link back to the spot. All books come as a zip with one `.md` per book; JSON has everything, for importing later. Set `PUBLIC_URL` for the links' address. With `EXPORT_DIR` set, the same Markdown files are kept in that folder (e.g. a vault on the NAS): written at startup and a few seconds after notes change, renamed when a title changes and removed when a book's notes are all deleted. Other files in the folder are never overwritten.

**Login:** the first visit shows a setup screen to create the single owner account (password hashed with argon2). After that every `/api` route, book files and covers need a session cookie (HttpOnly, SameSite=Lax, 180 days, sliding; Secure over HTTPS). Settings has Log out and Log out everywhere. Failed logins are limited to 5 per 15 minutes per IP (`LOGIN_MAX_FAILURES`, `LOGIN_WINDOW_MINUTES`). Behind a proxy keep `TRUST_PROXY=1` (one proxy hop) so the client IP and HTTPS are detected; use `0` if the app is reachable directly.

Sync and offline mode are next. See the [v1 milestone](https://github.com/OccupiedPorcupine/library/milestone/1).

## Run it locally

```sh
npm install
npm run seed --workspace server   # optional: demo shelves
npm run dev                       # server on :8080, web on :5173
```

Open http://localhost:5173.

## Deploy

See [docs/hosting.md](docs/hosting.md) for how it is hosted today (Proxmox LXC, Docker Compose, Tailscale, Cloudflare Tunnel and Access), and [docs/deploy.md](docs/deploy.md) and [docs/storage.md](docs/storage.md) for NAS and S3 storage options.

## Install it as an app

The site is a progressive web app: installed, it opens full screen without browser bars.

- **iPhone / iPad (Safari):** open the library, tap **Share**, then **Add to Home Screen**, then **Add**. Open it from the new icon. The first time, you may need to sign in again, because Home Screen apps keep their own cookies, separate from Safari.
- **Mac (Safari 17+):** open the library, then **File → Add to Dock**.
- **Mac / Windows (Chrome or Edge):** click the install icon at the right of the address bar, or open the menu and choose **Cast, save and share → Install page as app**.

A small service worker keeps the app shell, so the app starts quickly and still opens without a connection (books themselves need one for now). To regenerate the icons after a design change, run `node scripts/make-icons.mjs`.

## Layout

| Path | What |
| --- | --- |
| `server/` | Fastify API, SQLite (`better-sqlite3`), storage drivers, format detection and metadata |
| `web/` | React + Vite app. Design tokens in `web/src/styles/tokens.css` |
| `docs/` | Concept art, performance budget, deploy guide |

## Docs

- [Hosting runbook](docs/hosting.md)
- [Deploy guide](docs/deploy.md) and [storage options](docs/storage.md)
- [Public access through Cloudflare](docs/cloudflare.md): tunnel, Access, caching and the app's Access check
- [Performance budget](docs/performance.md)
- [Concept art](docs/concepts/)
- **Styleguide:** every design token and base component in light and dark mode, in the app at `#styleguide` (or **Styleguide** in Settings). Screenshots: [tokens](docs/screenshots/styleguide-tokens.png), [components](docs/screenshots/styleguide-components.png).
