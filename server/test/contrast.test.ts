/**
 * WCAG AA contrast for the design tokens (#19), in light and dark: 4.5:1 for text, 3:1 for large text
 * and the parts of controls you need to see (focus ring, a switch that is on). Reads web/src/styles/tokens.css,
 * so a token change that breaks a pair fails `npm test`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const css = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../web/src/styles/tokens.css"), "utf8");

/** The body of the first rule whose selector line matches, with nested braces handled. */
function block(selector: RegExp): string {
  const m = selector.exec(css);
  assert.ok(m, `tokens.css has ${selector}`);
  let depth = 0;
  const start = css.indexOf("{", m.index);
  for (let i = start; i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}" && --depth === 0) return css.slice(start + 1, i);
  }
  throw new Error(`unclosed ${selector}`);
}

function vars(body: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of body.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) out.set(m[1]!, m[2]!.trim());
  return out;
}

const light = vars(block(/^:root,\s*\[data-theme-scope="light"\]\s*\{/m));
const darkOwn = vars(block(/^:root\[data-theme="dark"\],\s*\[data-theme-scope="dark"\]\s*\{/m));
const darkMedia = vars(block(/:root:not\(\[data-theme="light"\]\)\s*\{/m));
const dark = new Map([...light, ...darkOwn]);

type Rgba = [number, number, number, number];

function color(value: string, scheme: Map<string, string>, seen = new Set<string>()): Rgba {
  const v = value.trim();
  const ref = /^var\(--([\w-]+)\)$/.exec(v);
  if (ref) {
    assert.ok(!seen.has(ref[1]!), `loop at --${ref[1]}`);
    const next = scheme.get(ref[1]!);
    assert.ok(next, `--${ref[1]} is defined`);
    return color(next, scheme, new Set([...seen, ref[1]!]));
  }
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(v);
  if (hex) {
    const h = hex[1]!.length === 3 ? [...hex[1]!].map((c) => c + c).join("") : hex[1]!;
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 1];
  }
  const fn = /^rgba?\(([^)]+)\)$/.exec(v);
  if (fn) {
    const parts = fn[1]!.split(/[\s,/]+/).filter(Boolean).map(Number);
    return [parts[0]!, parts[1]!, parts[2]!, parts[3] ?? 1];
  }
  throw new Error(`can't read colour "${v}"`);
}

/** A translucent colour seen over an opaque one. */
const over = (fg: Rgba, bg: Rgba): Rgba => [0, 1, 2].map((i) => fg[i]! * fg[3] + bg[i]! * (1 - fg[3])).concat(1) as Rgba;

const luminance = ([r, g, b]: Rgba) => {
  const lin = (c: number) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
};

function contrast(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

const TEXT = 4.5;
const UI = 3;
const SURFACES = ["wall", "wall-top", "surface", "surface-raised", "surface-inset"];

/** [foreground, background, minimum ratio, where it is used]. Backgrounds that are translucent sit on the wall. */
const PAIRS: [string, string, number, string][] = [
  ...SURFACES.flatMap((bg): [string, string, number, string][] => [
    ["ink", bg, TEXT, "body text"],
    ["ink-soft", bg, TEXT, "secondary text"],
    ["ink-faint", bg, TEXT, "hints, labels, placeholders"],
    ["danger", bg, TEXT, "error messages"],
    ["accent", bg, UI, "focus ring, selection"],
  ]),
  ["accent", "surface-raised", TEXT, "toast action, links"],
  ["accent-ink", "accent", TEXT, "primary button, chosen pill"],
  ["danger-ink", "danger", TEXT, "danger button"],
  ["wall", "ink", TEXT, "chosen shelf tab"],
  ["overlay-ink", "overlay", TEXT, "label over a cover"],
  // A switch shows "on" by its filled track (and the knob's side), so the track is what must stand out.
  ["accent", "surface-raised", UI, "switch track that is on"],
];

for (const [name, scheme] of [
  ["light", light],
  ["dark", dark],
] as const) {
  test(`${name} theme: text and controls meet WCAG AA`, () => {
    const wall = color("var(--wall)", scheme);
    const failures: string[] = [];
    for (const [fg, bg, min, use] of PAIRS) {
      const back = over(color(`var(--${bg})`, scheme), wall);
      const ratio = contrast(over(color(`var(--${fg})`, scheme), back), back);
      if (ratio < min) failures.push(`--${fg} on --${bg}: ${ratio.toFixed(2)} < ${min} (${use})`);
    }
    assert.deepEqual(failures, []);
  });
}

test("dark tokens are the same with the system setting and with the manual override", () => {
  assert.deepEqual(Object.fromEntries(darkMedia), Object.fromEntries(darkOwn));
});
