import { canvasBlob, type Capture } from "./snapshot";

/**
 * A static copy of the text on screen in a foliate book (#73). The book lives in an iframe, which
 * can't be drawn to a canvas, so the visible part of its text is copied as markup, each element
 * carrying the styles it is drawn with, and laid out again where it was. No scripts, images or
 * links come along: it is only shown inside a sandboxed frame, for a moment.
 */

/** What the visible text needs to look the same. */
const PROPS = [
  "display", "fontFamily", "fontSize", "fontWeight", "fontStyle", "fontVariant", "lineHeight", "letterSpacing",
  "wordSpacing", "textAlign", "textAlignLast", "textIndent", "textTransform", "textDecorationLine", "color", "whiteSpace",
  "hyphens", "marginTop", "marginBottom", "marginLeft", "marginRight", "paddingTop", "paddingBottom", "paddingLeft",
  "paddingRight", "listStyleType", "listStylePosition", "verticalAlign", "direction", "unicodeBidi", "writingMode",
] as const;

const DROP = "script,style,link,img,svg,image,picture,video,audio,iframe,object,embed,canvas,form,input,button,textarea,select,noscript,base,meta";
const MAX_HTML = 400_000;

export function snapshotText(range: Range | null | undefined, stage: HTMLElement | null): Capture | null {
  if (!range || !stage) return null;
  const doc = range.startContainer.ownerDocument;
  const win = doc?.defaultView;
  const frame = win?.frameElement as HTMLElement | null | undefined;
  if (!doc || !win || !frame?.isConnected) return null;
  const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
  if (!rects.length) return null;
  const html = win.getComputedStyle(doc.documentElement);
  const colWidth = parseFloat(html.columnWidth);
  if (!(colWidth > 0)) return null; // scrolled flow, or a layout this doesn't know
  const st = stage.getBoundingClientRect();
  const fr = frame.getBoundingClientRect();
  // Frames are scaled when the page is zoomed; text sizes already include it.
  const k = fr.width / (frame.offsetWidth || fr.width) || 1;
  const first = rects.reduce((a, r) => (r.top < a.top - 1 || (Math.abs(r.top - a.top) <= 1 && r.left < a.left) ? r : a), rects[0]!);
  const fx = fr.left - st.left + first.left * k;
  const fy = fr.top - st.top + first.top * k;

  // Mark the elements the range touches, clone, and give each clone its original's computed style.
  const root = range.commonAncestorContainer.nodeType === 1 ? (range.commonAncestorContainer as Element) : range.commonAncestorContainer.parentElement;
  if (!root) return null;
  const marked: Element[] = [];
  root.querySelectorAll("*").forEach((el) => {
    if (range.intersectsNode(el)) {
      el.setAttribute("data-snap", String(marked.length));
      marked.push(el);
    }
  });
  const frag = range.cloneContents();
  marked.forEach((el) => el.removeAttribute("data-snap"));
  const box = document.createElement("div");
  box.append(frag);
  box.querySelectorAll(DROP).forEach((n) => n.remove());
  box.querySelectorAll<HTMLElement>("[data-snap]").forEach((c) => {
    const orig = marked[Number(c.getAttribute("data-snap"))];
    if (!orig) return;
    const cs = win.getComputedStyle(orig);
    const css: string[] = [];
    for (const p of PROPS) css.push(`${p.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase())}:${cs[p]}`);
    for (const a of [...c.attributes]) c.removeAttribute(a.name);
    c.setAttribute("style", css.join(";"));
  });
  // The first block is cut at the page edge, wherever the text carries on from.
  const firstEl = box.firstElementChild as HTMLElement | null;
  if (firstEl) firstEl.style.marginTop = "0";
  const body = win.getComputedStyle(doc.body);
  // The page's own columns: as wide and tall as the live page's content box, filled column by column.
  const px = (v: string) => parseFloat(v) || 0;
  const padL = px(html.paddingLeft);
  const padT = px(html.paddingTop);
  const cw = (px(html.width) - padL - px(html.paddingRight)) * k;
  const ch = (px(html.height) - padT - px(html.paddingBottom)) * k;
  const gap = px(html.columnGap) * k;
  const style = `position:absolute;left:${fr.left - st.left + padL * k}px;top:${fr.top - st.top + padT * k}px;width:${cw}px;height:${ch}px;overflow:hidden;column-width:${colWidth * k}px;column-gap:${gap}px;column-fill:auto;font-family:${body.fontFamily};font-size:${body.fontSize};line-height:${body.lineHeight};color:${body.color};text-align:${body.textAlign}`;
  const out = `<!doctype html><meta charset="utf-8"><body style="margin:0;overflow:hidden;background:transparent"><div id="c" data-fx="${fx}" data-fy="${fy}" style="${style}">${box.innerHTML}</div>`;
  if (out.length > MAX_HTML) return null;
  return { kind: "html", w: Math.round(st.width), h: Math.round(st.height), html: out };
}

/**
 * Once the copy is in its frame, nudge it so its first line sits exactly where the live page's did
 * (the page's own margins around the first block can't be known without drawing it).
 */
export function alignSnapshotText(doc: Document | null | undefined) {
  const c = doc?.getElementById("c");
  if (!doc || !c) return;
  const fx = Number(c.dataset.fx);
  const fy = Number(c.dataset.fy);
  const w = doc.createTreeWalker(c, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.textContent?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT) });
  const t = w.nextNode();
  if (!t) return;
  const r = doc.createRange();
  r.selectNodeContents(t);
  const b = [...r.getClientRects()][0];
  if (!b) return;
  c.style.left = `${parseFloat(c.style.left) + (fx - b.left)}px`;
  c.style.top = `${parseFloat(c.style.top) + (fy - b.top)}px`;
}

/** The comic page(s) in view, drawn onto a canvas the size of the stage, each where it is on screen. */
export function snapshotComic(docs: Document[], stage: HTMLElement | null): Capture | null {
  if (!stage) return null;
  const st = stage.getBoundingClientRect();
  if (!st.width || !st.height) return null;
  const dpr = Math.min(2, devicePixelRatio || 1);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(st.width * dpr);
  canvas.height = Math.round(st.height * dpr);
  const ctx = canvas.getContext("2d")!;
  let drew = false;
  // Newest page first: frames of earlier turns can still be in the DOM under the current ones, so a
  // frame that lands on one already drawn is an old page.
  const taken: DOMRect[] = [];
  for (const d of [...docs].reverse()) {
    const frame = d.defaultView?.frameElement as HTMLElement | null | undefined;
    const img = d.querySelector("img");
    if (!frame?.isConnected || !img?.complete || !img.naturalWidth) continue;
    const fr = frame.getBoundingClientRect();
    if (fr.right <= st.left || fr.left >= st.right || fr.width < 2) continue;
    const covered = taken.some((t) => Math.min(t.right, fr.right) - Math.max(t.left, fr.left) > fr.width * 0.5 && Math.min(t.bottom, fr.bottom) - Math.max(t.top, fr.top) > fr.height * 0.5);
    if (covered) continue;
    taken.push(fr);
    const k = fr.width / (frame.offsetWidth || fr.width) || 1;
    const ir = img.getBoundingClientRect();
    ctx.drawImage(img, (fr.left - st.left + ir.left * k) * dpr, (fr.top - st.top + ir.top * k) * dpr, ir.width * k * dpr, ir.height * k * dpr);
    drew = true;
  }
  return drew ? { kind: "image", w: Math.round(st.width), h: Math.round(st.height), blob: canvasBlob(canvas) } : null;
}
