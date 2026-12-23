import { ContinueReading } from "./components/ContinueReading";
import { OfflineBadge } from "./components/OfflineBadge";
import { useOnline } from "./lib/online";
import { useKept } from "./lib/useDevice";
import { lazy, Suspense, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { uploads } from "./lib/uploads";
import { syncMessage } from "./lib/sync";
import { NoteList, noteTarget } from "./components/NoteList";
import { TextHits } from "./components/TextHits";
import type { NoteHit, TextHit } from "./lib/api";

const NotesPanel = lazy(() => import("./components/NotesPanel"));
const UploadPanel = lazy(() => import("./components/UploadPanel"));
const ShelfPage = lazy(() => import("./components/ShelfPage"));
const Styleguide = lazy(() => import("./components/Styleguide"));
const STATUSES = [
  ["unread", "Unread"],
  ["reading", "Reading"],
  ["finished", "Finished"],
] as const;
const statusOf = (b: Book) => (b.finishedAt ? "finished" : b.progress > 0 ? "reading" : "unread");
import { BookPanel } from "./components/BookPanel";
import { ChatDock } from "./components/ChatDock";
import { READABLE, Reader } from "./components/Reader";
import { SettingsMenu } from "./components/SettingsMenu";
import { Shelf3D } from "./components/Shelf3D";
import { ShelfSuggestions, Spark } from "./components/ShelfSuggestions";
import { ShelfEditor } from "./components/ShelfEditor";
import { ShelfTabs } from "./components/ShelfTabs";
import { api, type Book, type LibraryOverview } from "./lib/api";
import { SelectionBar } from "./components/SelectionBar";
import { type BookDrop, VIRTUAL } from "./lib/bookDrag";
import { markOpenOrigin } from "./lib/openTransition";
import { startPrefsSync } from "./lib/prefs";
import { Chip, Toast } from "./components/ui";

const UNSHELVED = "unshelved";
const SEARCH = `${VIRTUAL}search`;
/** Binding colours for books that are still uploading (the server picks the real one). */
const PENDING_SPINES = ["#2f4b6e", "#7a2e35", "#2f5a46", "#5b4a7a", "#8a6a3a", "#3a3d44"];

export function App() {
  const [data, setData] = useState<LibraryOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [toast, setToast] = useState<string | null>(null);
  const [editingShelves, setEditingShelves] = useState(false);
  const [dragging, setDragging] = useState(false);
  // Selection mode: pick several books, then tag or move them together.
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const toggleSelected = useCallback(
    (b: Book) =>
      setSelected((s) => {
        const next = new Set(s);
        if (!next.delete(b.id)) next.add(b.id);
        return next;
      }),
    [],
  );
  const endSelecting = useCallback(() => (setSelecting(false), setSelected(new Set())), []);
  const deferredQuery = useDeferredValue(query);
  const [format, setFormat] = useState("");
  const [status, setStatus] = useState("");
  const [notesOpen, setNotesOpen] = useState(false);
  // Server search (ranked, prefix-matching). Until it answers, the instant client filter below is used.
  const q = deferredQuery.trim();
  const searchKey = `${q}|${format}|${status}`;
  const [hits, setHits] = useState<{ key: string; books: Book[]; notes: NoteHit[]; text?: TextHit[] } | null>(null);
  useEffect(() => {
    if (!q && !format && !status) return void setHits(null);
    const ctl = new AbortController();
    const t = setTimeout(
      () =>
        api
          .search(q, { format, status }, ctl.signal)
          .then((r) => setHits({ key: searchKey, ...r }))
          .catch(() => {}),
      q ? 180 : 0,
    );
    return () => (clearTimeout(t), ctl.abort());
  }, [q, format, status, searchKey, data]);
  const answer = hits && hits.key === searchKey ? hits : null;
  const [detailId, setDetailId] = useState<string | null>(bookFromHash);
  const [reading, setReading] = useState(readFromHash);
  // One shelf on its own page (#shelf=<id>, from "View all"); panels and the reader open on top of it.
  const [shelfPage, setShelfPage] = useState<string | null>(shelfFromHash);
  // The styleguide (#19) at #styleguide, linked from Settings.
  const [styleguide, setStyleguide] = useState(styleguideFromHash);

  // The open book lives in the URL (#book=<id>), so Back closes the panel and links can be shared.
  useEffect(() => {
    const sync = () => (setDetailId(bookFromHash()), setReading(readFromHash()), setShelfPage(shelfFromHash()), setStyleguide(styleguideFromHash()));
    addEventListener("popstate", sync);
    addEventListener("hashchange", sync);
    return () => (removeEventListener("popstate", sync), removeEventListener("hashchange", sync));
  }, []);
  // Offline, only books kept on this device can be opened (#13); the others are greyed out.
  const online = useOnline();
  const keptIds = useKept();
  const available = useCallback((b: Book) => online || keptIds.has(b.id), [online, keptIds]);
  const needsConnection = useCallback(() => setToast("That book isn’t on this device. Turn on Keep downloaded for it while you’re online."), []);
  const openDetails = useCallback((b: Book) => {
    if (bookFromHash() === b.id) return;
    history.pushState({ panel: true }, "", pageHash({ book: b.id }));
    setDetailId(b.id);
  }, []);
  // The reader sits on top of the preview: #read=<id>&at=<href or page>. Back returns to the preview.
  // It grows out of the book it was opened from (or the last tap), see lib/openTransition.
  const openReader = useCallback((id: string, at?: string, from?: Element | null) => {
    markOpenOrigin(from);
    history.pushState({ reader: true }, "", pageHash(at ? { read: id, at } : { read: id }));
    setReading({ id, at: at ?? null });
  }, []);
  const closeReader = useCallback(() => {
    if (history.state?.reader) return history.back();
    const id = readFromHash()?.id;
    history.replaceState(null, "", pageHash(id ? { book: id } : {}));
    setReading(null);
    setDetailId(id ?? null);
  }, []);

  const closeDetails = useCallback(() => {
    if (history.state?.panel) return history.back();
    // Opened from a link: clear the hash without leaving the app.
    history.replaceState(null, "", pageHash({}));
    setDetailId(null);
  }, []);

  // "View all" opens a shelf on its own page; Back (or "All shelves") returns to where you were on the home page.
  const homeScroll = useRef(0);
  const openShelf = useCallback((id: string) => {
    homeScroll.current = scrollY;
    history.pushState({ shelf: true }, "", shelfHref(id));
    setShelfPage(id);
  }, []);
  const closeShelf = useCallback(() => {
    if (history.state?.shelf) return history.back();
    history.replaceState(null, "", location.pathname + location.search);
    setShelfPage(null);
  }, []);
  const closeStyleguide = useCallback(() => {
    history.replaceState(null, "", location.pathname + location.search);
    setStyleguide(false);
  }, []);
  useLayoutEffect(() => {
    if (styleguide) scrollTo(0, 0);
  }, [styleguide]);
  const shownPage = useRef(shelfPage);
  useLayoutEffect(() => {
    if (shownPage.current === shelfPage) return;
    const wasHome = !shownPage.current;
    shownPage.current = shelfPage;
    if (shelfPage) scrollTo(0, 0);
    else if (!wasHome) scrollTo(0, homeScroll.current);
  }, [shelfPage]);

  // Books still on their way show on the Unshelved shelf and build up from the bottom as bytes arrive.
  const queue = useSyncExternalStore(uploads.subscribe, uploads.getSnapshot);
  const [uploadPanel, setUploadPanel] = useState<"closed" | "open" | "min">("closed");
  const pending = useMemo<Book[]>(
    () =>
      queue
        .filter((u) => u.status === "uploading" || u.status === "processing")
        .map((u) => ({
          id: `uploading-${u.id}`,
          title: u.file.name.replace(/\.[^.]+$/, ""),
          author: null,
          format: (u.file.name.split(".").pop() ?? "").toLowerCase(),
          size: u.file.size,
          coverUrl: null,
          spineColor: PENDING_SPINES[u.id % PENDING_SPINES.length]!,
          progress: 0,
          finishedAt: null,
          addedAt: new Date().toISOString(),
          transfer: u.status === "processing" ? 1 : Math.min(1, u.loaded / (u.total || 1)),
        })),
    [queue],
  );

  const load = useCallback(
    () =>
      api
        .library()
        .then((d) => (setData(d), setError(null), void import("./lib/autoKeep").then((a) => a.applyAutoKeep(d))))
        .catch((e: Error) => setError(e.message)),
    [],
  );
  useEffect(() => void load(), [load]);

  // Changes made offline are sent now and whenever the connection returns (#13).
  useEffect(() => void import("./lib/outbox").then((o) => o.startOutbox()), []);
  // Theme and dimming follow the account (#19): pulled now and whenever the app comes back into view.
  useEffect(() => startPrefsSync(), []);

  // Books kept on this device (#13): load what is there, and pick up downloads that were cut off.
  useEffect(() => {
    void import("./lib/deviceBooks").then((d) => {
      void d.loadDevice().then(d.resumeDownloads);
    });
    const back = () => void import("./lib/deviceBooks").then((d) => d.resumeDownloads().then(() => import("./lib/autoKeep").then((a) => a.applyAutoKeep())));
    addEventListener("online", back);
    return () => removeEventListener("online", back);
  }, []);

  // The AI shelves new books in the background a little after upload: refresh to show where they went.
  const later = useRef<number[]>([]);
  const refreshSoon = useCallback(() => {
    later.current.forEach(clearTimeout);
    later.current = [8000, 20000, 45000].map((ms) => window.setTimeout(() => void load(), ms));
  }, [load]);
  useEffect(() => () => later.current.forEach(clearTimeout), []);

  /** New books arrived by a sync: show them, and again once covers and shelves have settled. */
  const onScanned = useCallback(
    (added: number) => {
      void load();
      if (added) refreshSoon();
    },
    [load, refreshSoon],
  );
  // The Sync button (#105). The server also syncs by itself after every upload.
  const [syncing, setSyncing] = useState(false);
  const sync = useCallback(async () => {
    setSyncing(true);
    try {
      const r = await api.scanLibrary();
      setToast(syncMessage(r));
      onScanned(r.imported);
    } catch (e) {
      setToast(`Couldn’t sync: ${(e as Error).message}`);
    } finally {
      setSyncing(false);
    }
  }, [onScanned]);

  const [sorting, setSorting] = useState(false);
  const sortWithAi = useCallback(async () => {
    setSorting(true);
    try {
      const r = await api.sortLibrary();
      setToast(
        [r.placed && `Placed ${r.placed} ${r.placed === 1 ? "book" : "books"}`, r.suggestions.length && `${r.suggestions.length} shelf ${r.suggestions.length === 1 ? "idea" : "ideas"} to review`]
          .filter(Boolean)
          .join(" · ") || "Nothing to change",
      );
      await load();
    } catch (e) {
      setToast((e as Error).message);
    } finally {
      setSorting(false);
    }
  }, [load]);

  const booksById = useMemo(
    () => new Map((data ? [...data.shelves.flatMap((s) => s.books), ...data.unshelved] : []).map((b) => [b.id, b])),
    [data],
  );

  // An action offered on the toast (Undo), cleared with it.
  const [toastAction, setToastAction] = useState<{ label: string; run: () => void; for: string } | null>(null);
  const action = toastAction && toastAction.for === toast ? toastAction : null;
  useEffect(() => {
    if (!toast) return void setToastAction(null);
    const t = setTimeout(() => setToast(null), action ? 7000 : 4000);
    return () => clearTimeout(t);
  }, [toast, action]);

  /** A book dragged from one shelf onto another (or onto Unshelved, to take it off). */
  const moveBook = useCallback(
    async ({ book, from, to, copy: wantCopy, at }: BookDrop) => {
      // Books on a computed shelf ("Currently reading"...) aren't on any real shelf: dropping adds them.
      const copy = wantCopy || from.startsWith(VIRTUAL);
      const fromId = from === UNSHELVED || from.startsWith(VIRTUAL) ? null : from;
      const toId = to === UNSHELVED ? null : to;
      const name = (sid: string | null) => data?.shelves.find((s) => s.id === sid)?.name ?? "Unshelved";
      // Dropped back on its own shelf: a manual reorder (not while a search hides some of the books).
      if (from === to && toId && at !== undefined && !deferredQuery.trim()) {
        const before = data?.shelves.find((s) => s.id === toId)?.books.findIndex((b) => b.id === book.id) ?? -1;
        if (before < 0 || before === at) return;
        try {
          await api.moveBooks([book.id], toId, toId, at);
          await load();
          const text = `Moved “${book.title}” to place ${at + 1} on ${name(toId)}`;
          setToast(text);
          setToastAction({
            for: text,
            label: "Undo",
            run: () =>
              void api
                .moveBooks([book.id], toId, toId, before)
                .then(load)
                .then(() => setToast(null))
                .catch((e: Error) => setToast(e.message)),
          });
        } catch (e) {
          setToast((e as Error).message);
        }
        return;
      }
      if (fromId === toId || (!toId && (copy || !fromId))) return;
      try {
        await api.moveBooks([book.id], toId, copy ? null : fromId);
        await load();
        const text = toId ? `${copy ? "Added" : "Moved"} “${book.title}” to ${name(toId)}` : `Took “${book.title}” off ${name(fromId)}`;
        setToast(text);
        setToastAction({
          for: text,
          label: "Undo",
          run: () =>
            void (toId ? api.moveBooks([book.id], copy ? null : fromId, toId) : api.moveBooks([book.id], fromId))
              .then(load)
              .then(() => setToast(null))
              .catch((e: Error) => setToast(e.message)),
        });
      } catch (e) {
        setToast((e as Error).message);
      }
    },
    [data, load, deferredQuery],
  );

  /** Selection bar actions: apply to every picked book, then reload. */
  const tagSelected = useCallback(
    async (tag: string) => {
      const ids = [...selected];
      try {
        await api.bulkTags(ids, [tag]);
        await load();
        setToast(`Tagged ${ids.length} ${ids.length === 1 ? "book" : "books"} “${tag}”`);
      } catch (e) {
        setToast((e as Error).message);
      }
    },
    [selected, load],
  );
  const moveSelected = useCallback(
    async (shelfId: string) => {
      const ids = [...selected];
      try {
        await api.moveBooks(ids, shelfId, null);
        await load();
        setToast(`Added ${ids.length} ${ids.length === 1 ? "book" : "books"} to ${data?.shelves.find((s) => s.id === shelfId)?.name ?? "the shelf"}`);
      } catch (e) {
        setToast((e as Error).message);
      }
    },
    [selected, load, data],
  );

  /**
   * Books were deleted on the server: out of every open view (the preview, the reader, the selection), off
   * this device (kept copy, range cache, cached notes), and the shelves and search results reloaded.
   */
  const booksDeleted = useCallback(
    (ids: string[], message: string) => {
      const gone = new Set(ids);
      if (reading && gone.has(reading.id)) closeReader();
      else if (detailId && gone.has(detailId)) closeDetails();
      setSelected((s) => new Set([...s].filter((id) => !gone.has(id))));
      void import("./lib/deviceBooks").then(async (d) => {
        for (const id of ids) await d.forgetBook(id);
      });
      void load();
      setToast(message);
    },
    [reading, detailId, closeReader, closeDetails, load],
  );

  /** Deletes every picked book, one request each; the ones that fail stay picked, with why. */
  const deleteSelected = useCallback(async () => {
    const ids = [...selected];
    const done: string[] = [];
    let reason = "";
    for (const id of ids) {
      try {
        await api.deleteBook(id);
        done.push(id);
      } catch (e) {
        reason = (e as Error).message;
        // No connection: the rest would fail the same way.
        if (!navigator.onLine) break;
      }
    }
    const failed = ids.length - done.length;
    const message = [
      done.length && `Deleted ${done.length} ${done.length === 1 ? "book" : "books"}.`,
      failed && `Couldn’t delete ${failed}: ${reason}`,
    ]
      .filter(Boolean)
      .join(" ");
    if (done.length) booksDeleted(done, message);
    else setToast(message);
  }, [selected, booksDeleted]);

  // Files go through the upload queue (lib/uploads.ts); the panel that shows it loads on first use.
  const upload = useCallback((files: File[], shelfId?: string) => {
    if (!files.length) return;
    uploads.add(files, shelfId);
    setUploadPanel("open");
    requestAnimationFrame(() => document.getElementById(`shelf-${UNSHELVED}`)?.scrollIntoView({ behavior: "smooth", block: "start" }));
  }, []);
  // When the queue empties, show what arrived. Covers, cleaned titles and AI shelving follow in the background.
  useEffect(
    () =>
      uploads.onIdle((added) => {
        void load();
        if (added) refreshSoon();
      }),
    [load, refreshSoon],
  );
  const placeUploaded = useCallback(
    async (bookIds: string[], shelfId: string) => {
      await api.moveBooks(bookIds, shelfId, null);
      await load();
    },
    [load],
  );

  // Drop files anywhere on the page.
  useEffect(() => {
    let depth = 0;
    const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes("Files");
    const enter = (e: DragEvent) => hasFiles(e) && (depth++, setDragging(true));
    const leave = (e: DragEvent) => hasFiles(e) && --depth <= 0 && ((depth = 0), setDragging(false));
    const over = (e: DragEvent) => hasFiles(e) && e.preventDefault();
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDragging(false);
      // Dropped on a shelf (or its tab)? Put the books there.
      const el = e.target instanceof Element ? e.target : null;
      const target = el?.closest<HTMLElement>("[data-shelf]")?.dataset.shelf ?? el?.closest<HTMLElement>(".tabs [data-id]")?.dataset.id;
      void upload([...(e.dataTransfer?.files ?? [])], target && target !== UNSHELVED && !target.startsWith(VIRTUAL) ? target : undefined);
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragleave", leave);
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", drop);
    };
  }, [upload]);

  const { shelves, everyShelf } = useMemo(() => {
    if (!data) return { shelves: [], everyShelf: [] };
    const lower = q.toLowerCase();
    const filtering = !!(q || format || status);
    // The server's answer when it has arrived, else the same idea computed here, instantly.
    const ids = answer ? new Set(answer.books.map((b) => b.id)) : null;
    const match = (b: Book) =>
      ids
        ? ids.has(b.id)
        : (!lower || b.title.toLowerCase().includes(lower) || (b.author ?? "").toLowerCase().includes(lower)) &&
          (!format || b.format === format) &&
          (!status || statusOf(b) === status);
    if (q && answer) {
      // Ranked results: one shelf in relevance order.
      const byId = new Map(booksById);
      const ranked = answer.books.map((b) => byId.get(b.id)).filter((b): b is Book => !!b);
      const best = { id: SEARCH, name: "Best matches", position: -1, books: ranked, total: ranked.length };
      return { shelves: ranked.length ? [best] : [], everyShelf: [best] };
    }
    // "Currently reading" and "Recently added" come first; they are computed, so only shown when not empty or filtering.
    const every = [...(data.virtualShelves ?? []), ...data.shelves];
    // New uploads land unshelved; books still uploading show there first.
    const loose = [...pending, ...data.unshelved];
    if (loose.length) every.push({ id: UNSHELVED, name: "Unshelved", position: 1e9, books: loose });
    const filtered = every.map((s) => ({ ...s, books: s.books.filter(match), total: s.books.length }));
    return {
      shelves: filtered.filter((s) => s.books.length > 0 && !(filtering && s.id.startsWith(VIRTUAL))),
      // The single-shelf page keeps its shelf even when the filters empty it.
      everyShelf: filtered,
    };
  }, [data, pending, q, format, status, answer, booksById]);
  const pageShelf = shelfPage ? (everyShelf.find((s) => s.id === shelfPage) ?? null) : null;
  const formats = useMemo(
    () => [...new Set(data ? [...data.shelves.flatMap((s) => s.books), ...data.unshelved].map((b) => b.format) : [])].sort(),
    [data],
  );

  // What clicking a book does, wherever it is (shelf, grid): details, or the reader, if it can be opened here.
  const showDetails = useCallback((b: Book) => (available(b) ? openDetails(b) : needsConnection()), [available, openDetails, needsConnection]);
  const readBook = useCallback(
    (b: Book, from?: Element | null) =>
      !available(b) ? needsConnection() : READABLE.has(b.format) ? openReader(b.id, undefined, from) : void window.open(api.fileUrl(b.id), "_blank", "noopener"),
    [available, needsConnection, openReader],
  );
  const filters = (
    <div className="filters" role="group" aria-label="Filter books">
      <div className="pills" role="group" aria-label="Format">
        {formats.map((f) => (
          <Chip key={f} selected={format === f} onToggle={() => setFormat(format === f ? "" : f)}>
            {f.toUpperCase()}
          </Chip>
        ))}
      </div>
      <div className="pills" role="group" aria-label="Reading status">
        {STATUSES.map(([v, label]) => (
          <Chip key={v} selected={status === v} onToggle={() => setStatus(status === v ? "" : v)}>
            {label}
          </Chip>
        ))}
      </div>
    </div>
  );

  const total = data ? new Set([...data.shelves.flatMap((s) => s.books), ...data.unshelved].map((b) => b.id)).size : 0;
  const inProgress = data
    ? new Set([...data.shelves.flatMap((s) => s.books), ...data.unshelved].filter((b) => b.progress > 0 && !b.finishedAt).map((b) => b.id)).size
    : 0;

  return (
    <div className={`app${data?.ai ? " has-chat" : ""}`}>
      <TopBar query={query} onQuery={setQuery} onUpload={upload} onNotes={() => setNotesOpen(true)} onScanned={onScanned} onSync={() => void sync()} syncing={syncing} />

      <main className="main">
        {styleguide && (
          <Suspense fallback={null}>
            <Styleguide onClose={closeStyleguide} />
          </Suspense>
        )}
        {!styleguide && shelfPage && error && <p className="notice">Couldn’t load the library: {error}</p>}
        {!styleguide && shelfPage && data && (
          <Suspense fallback={null}>
            <ShelfPage
              shelf={pageShelf}
              total={pageShelf?.total ?? 0}
              filters={filters}
              filtering={!!(q || format || status)}
              onBack={closeShelf}
              onDetails={showDetails}
              onRead={readBook}
              onMove={moveBook}
              available={available}
              selecting={selecting}
              selected={selected}
              onToggle={toggleSelected}
            />
          </Suspense>
        )}
        {!styleguide && !shelfPage && (
          <>
            <header className="hero">
              <p className="hero__eyebrow">
                <span className="hero__dot" aria-hidden />
                Personal library
              </p>
              <h1 className="hero__title">Your shelves</h1>
              <p className="hero__sub">
                {data ? (
                  <>
                    {total} {total === 1 ? "book" : "books"}
                    {inProgress > 0 && <> · {inProgress} in progress</>}
                    {total > 0 && (
                      <button type="button" className="hero__sort" aria-pressed={selecting} onClick={() => (selecting ? endSelecting() : setSelecting(true))}>
                        {selecting ? "Done selecting" : "Select"}
                      </button>
                    )}
                    {data.ai && data.unshelved.length > 0 && (
                      <button type="button" className="hero__sort" onClick={sortWithAi} disabled={sorting}>
                        <Spark /> {sorting ? "Sorting…" : `Sort ${data.unshelved.length} unshelved with AI`}
                      </button>
                    )}
                  </>
                ) : (
                  " "
                )}
              </p>
            </header>

            {error && <p className="notice">Couldn’t load the library: {error}</p>}

            {data && total === 0 && pending.length === 0 && <EmptyState onUpload={upload} />}

            {data && (total > 0 || pending.length > 0) && (
              <>
                <ShelfSuggestions suggestions={data.suggestions ?? []} books={booksById} onChanged={load} onToast={setToast} />
                {!query.trim() && <ContinueReading books={[...data.shelves.flatMap((s) => s.books), ...data.unshelved]} onRead={(b) => (available(b) ? openReader(b.id) : needsConnection())} />}
                {filters}
                <ShelfTabs
                  shelves={shelves.map((s) => ({ id: s.id, name: s.name, count: s.books.length }))}
                  onCreate={(name) =>
                    api
                      .createShelf(name)
                      .then(load)
                      .catch((e: Error) => setToast(e.message))
                  }
                  onEdit={() => setEditingShelves(true)}
                />
                <div className="shelves">
                  {shelves.map((s, i) => (
                    <Shelf3D
                      key={s.id}
                      index={i}
                      id={s.id}
                      name={s.name}
                      books={s.books}
                      onDetails={showDetails}
                      onMove={moveBook}
                      selecting={selecting}
                      selected={selected}
                      onToggle={toggleSelected}
                      onRead={readBook}
                      // Search results are already a list of their own; every other shelf can open on its page.
                      onViewAll={s.id === SEARCH ? undefined : () => openShelf(s.id)}
                      viewAllHref={shelfHref(s.id)}
                    />
                  ))}
                  {shelves.length === 0 && <p className="notice">No books match{q ? ` “${q}”` : " these filters"}.</p>}
                </div>
                {q && answer && answer.text && answer.text.length > 0 && (
                  <section className="search-notes" aria-label="Matching text">
                    <h2>In the text</h2>
                    <TextHits hits={answer.text} onOpen={(h) => openReader(h.book.id, h.at ? encodeURI(h.at) : String(h.page))} />
                  </section>
                )}
                {q && answer && answer.notes.length > 0 && (
                  <section className="search-notes" aria-label="Matching notes">
                    <h2>In your notes</h2>
                    <NoteList hits={answer.notes} grouped={false} onOpen={(h) => openReader(h.book.id, noteTarget(h))} />
                  </section>
                )}
              </>
            )}
          </>
        )}
      </main>

      {detailId && !reading && (
        <BookPanel
          bookId={detailId}
          onClose={closeDetails}
          onChanged={load}
          onRead={(at) => openReader(detailId, at)}
          shelves={data?.shelves.map((s) => ({ id: s.id, name: s.name })) ?? []}
          onDeleted={(b) => booksDeleted([b.id], `Deleted “${b.title}”.${b.fromFolder ? " Its file is still in your books folder." : ""}`)}
        />
      )}
      {reading && <Reader key={`${reading.id}:${reading.at}`} bookId={reading.id} at={reading.at} onClose={closeReader} onProgress={load} />}

      {editingShelves && data && (
        <ShelfEditor
          shelves={data.shelves.map((s) => ({ id: s.id, name: s.name, count: s.books.length }))}
          onClose={() => setEditingShelves(false)}
          onChanged={load}
          onToast={setToast}
        />
      )}
      {uploadPanel !== "closed" && (
        <Suspense fallback={null}>
          <UploadPanel
            minimised={uploadPanel === "min"}
            onMinimise={(m) => setUploadPanel(m ? "min" : "open")}
            onClose={() => setUploadPanel("closed")}
            shelves={data?.shelves.map((s) => ({ id: s.id, name: s.name })) ?? []}
            onPlace={placeUploaded}
            onShow={() => document.getElementById(`shelf-${UNSHELVED}`)?.scrollIntoView({ behavior: "smooth", block: "start" })}
          />
        </Suspense>
      )}
      {notesOpen && (
        <Suspense fallback={null}>
          <NotesPanel
            onClose={() => setNotesOpen(false)}
            onOpen={(h) => {
              setNotesOpen(false);
              openReader(h.book.id, noteTarget(h));
            }}
          />
        </Suspense>
      )}
      {selecting && data && (
        <SelectionBar
          count={selected.size}
          fromFolder={[...selected].filter((id) => booksById.get(id)?.fromFolder).length}
          shelves={data.shelves.map((s) => ({ id: s.id, name: s.name }))}
          onTag={tagSelected}
          onMove={moveSelected}
          onDelete={deleteSelected}
          onClear={() => setSelected(new Set())}
          onDone={endSelecting}
        />
      )}
      {data?.ai && !reading && !selecting && <ChatDock onChanged={load} onOpenBook={(id) => openReader(id)} />}
      {dragging && (
        <div className="dropzone" aria-hidden>
          <div className="dropzone__card">Drop to add to your library, or onto a shelf to put it there</div>
        </div>
      )}
      <Toast message={toast} action={action} />
    </div>
  );
}

const hashParams = () => new URLSearchParams(location.hash.slice(1));
function shelfFromHash(): string | null {
  return hashParams().get("shelf");
}
const shelfHref = (id: string) => `#${new URLSearchParams({ shelf: id })}`;
/** The URL for a panel or the reader opened from the current page: keeps the single-shelf page (#shelf=) underneath. */
function pageHash(params: Record<string, string>): string {
  const shelf = shelfFromHash();
  const q = new URLSearchParams(shelf ? { shelf, ...params } : params);
  const h = q.toString();
  return h ? `#${h}` : location.pathname + location.search;
}
// The animation playground (#18) opens through the styleguide's lazy chunk.
const styleguideFromHash = () => hashParams().has("styleguide") || hashParams().has("playground");
function bookFromHash(): string | null {
  return hashParams().get("book");
}
function readFromHash(): { id: string; at: string | null } | null {
  const p = hashParams();
  const id = p.get("read");
  return id ? { id, at: p.get("at") } : null;
}

function TopBar({
  query,
  onQuery,
  onUpload,
  onNotes,
  onScanned,
  onSync,
  syncing,
}: {
  query: string;
  onQuery: (q: string) => void;
  onUpload: (f: File[]) => void;
  onNotes: () => void;
  /** A storage scan from settings finished, having added this many books. */
  onScanned: (added: number) => void;
  onSync: () => void;
  syncing: boolean;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  return (
    <header className="topbar">
      {/* A solid strip behind the status bar, so iOS fills it with one colour instead of its blur (#95). */}
      <div className="edge-top" aria-hidden="true" />
      <a className="brand" href="/">
        <Logo />
        <span>Library</span>
      </a>
      <label className="search">
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
          <circle cx="7" cy="7" r="4.8" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="m10.6 10.6 3.4 3.4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
        <input type="search" placeholder="Search books or authors" value={query} onChange={(e) => onQuery(e.target.value)} />
      </label>
      <div className="topbar__actions">
        <button type="button" className="icon-btn" onClick={onNotes} aria-label="All notes" title="All notes">
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
            <path d="M3.5 2.5h9v11l-4.5-2.5-4.5 2.5z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
          </svg>
        </button>
        <OfflineBadge />
        <button type="button" className="icon-btn" onClick={onSync} disabled={syncing} aria-busy={syncing} aria-label={syncing ? "Syncing" : "Sync library"} title="Sync: look for new files in storage">
          <svg className={syncing ? "spin" : undefined} width="16" height="16" viewBox="0 0 16 16" aria-hidden>
            <path d="M13.2 6.6A5.4 5.4 0 0 0 3.5 5M2.8 9.4A5.4 5.4 0 0 0 12.5 11M3.2 2.2V5.2h3M12.8 13.8v-3h-3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <SettingsMenu onScanned={onScanned} />
        <button type="button" className="btn btn--primary btn--add" onClick={() => fileRef.current?.click()} aria-label="Add books">
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden>
            <path d="M7 2v10M2 7h10" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
          </svg>
          <span className="btn__label">Add books</span>
        </button>
        <input
          ref={fileRef}
          type="file"
          multiple
          hidden
          accept=".epub,.pdf,.cbz,.zip,.txt,.md,.mobi,.azw3,.azw,.fb2"
          onChange={(e) => {
            onUpload([...(e.target.files ?? [])]);
            e.target.value = "";
          }}
        />
      </div>
    </header>
  );
}

function EmptyState({ onUpload }: { onUpload: (f: File[]) => void }) {
  return (
    <div className="empty">
      <div className="empty__shelf" aria-hidden>
        <div className="empty__ledge" />
      </div>
      <h2>An empty shelf, waiting.</h2>
      <p>Drop EPUB, PDF, CBZ, MOBI, TXT or Markdown files anywhere on this page, or choose them below.</p>
      <label className="btn btn--primary">
        Choose files
        <input
          type="file"
          multiple
          hidden
          accept=".epub,.pdf,.cbz,.zip,.txt,.md,.mobi,.azw3,.azw,.fb2"
          onChange={(e) => onUpload([...(e.target.files ?? [])])}
        />
      </label>
    </div>
  );
}

function Logo() {
  return (
    <svg width="22" height="22" viewBox="0 0 32 32" aria-hidden>
      <rect x="4" y="6" width="5" height="21" rx="1.2" fill="currentColor" opacity=".9" />
      <rect x="11" y="4" width="5" height="23" rx="1.2" fill="currentColor" opacity=".6" />
      <rect x="19" y="7" width="7" height="20" rx="1.2" fill="currentColor" opacity=".35" transform="rotate(-9 22.5 17)" />
    </svg>
  );
}
