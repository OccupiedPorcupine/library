/** A short name for this device, sent with the reading position so another device can say
 *  "Jump to where you left off on iPhone" (#7). Kept in localStorage; the default is read off the user agent. */
const KEY = "reader:device";

export function deviceName(): string {
  try {
    const saved = localStorage.getItem(KEY)?.trim();
    if (saved) return saved.slice(0, 60);
  } catch {
    /* private mode */
  }
  const ua = navigator.userAgent;
  let name = "this device";
  if (/iPhone/.test(ua)) name = "iPhone";
  else if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) name = "iPad";
  else if (/Android/.test(ua)) name = "Android phone";
  else if (/Macintosh|Mac OS X/.test(ua)) name = "Mac";
  else if (/Windows/.test(ua)) name = "Windows PC";
  else if (/Linux|X11/.test(ua)) name = "Linux PC";
  try {
    localStorage.setItem(KEY, name);
  } catch {
    /* private mode */
  }
  return name;
}
