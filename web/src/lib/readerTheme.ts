/** Reader themes (#4): Light, Sepia, Dark, Black, or follow the app's own theme. Kept per device. */

export type ReaderTheme = "auto" | "light" | "sepia" | "dark" | "black";
export type ResolvedTheme = Exclude<ReaderTheme, "auto">;

export const THEMES: { id: ReaderTheme; label: string }[] = [
  { id: "auto", label: "Auto" },
  { id: "light", label: "Light" },
  { id: "sepia", label: "Sepia" },
  { id: "dark", label: "Dark" },
  { id: "black", label: "Black" },
];

/** Text and link colours inside a book's own pages, per theme. The page itself stays transparent. */
export const CONTENT: Record<ResolvedTheme, { fg: string; link: string; dark: boolean }> = {
  light: { fg: "#1d1f24", link: "#1d2b44", dark: false },
  sepia: { fg: "#3b2f1e", link: "#7a4a14", dark: false },
  dark: { fg: "#e6e3dc", link: "#e0b46a", dark: true },
  black: { fg: "#d8d5ce", link: "#e0b46a", dark: true },
};

const KEY = "reader:theme";

export const appIsDark = () =>
  document.documentElement.dataset.theme === "dark" ||
  (document.documentElement.dataset.theme !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);

export const resolveTheme = (pref: ReaderTheme, appDark: boolean): ResolvedTheme => (pref === "auto" ? (appDark ? "dark" : "light") : pref);

export function loadThemePref(): ReaderTheme {
  try {
    const v = localStorage.getItem(KEY);
    return THEMES.some((t) => t.id === v) ? (v as ReaderTheme) : "auto";
  } catch {
    return "auto";
  }
}

export function saveThemePref(t: ReaderTheme) {
  try {
    localStorage.setItem(KEY, t);
  } catch {
    /* private mode */
  }
}
