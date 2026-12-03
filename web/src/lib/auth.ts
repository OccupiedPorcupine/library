/*
 * Login state. Any API call that comes back 401 (an expired or revoked session) tells the app to show
 * the login page again. The check lives in one wrapper around fetch, so every request is covered,
 * including ones made outside lib/api.ts.
 */
export const UNAUTHORIZED_EVENT = "library:unauthorized";

/** The auth endpoints answer 401 for a wrong password; that is not a lost session. */
const isAuthCall = (url: string) => url.includes("/api/auth/");

export function notifyUnauthorized(url: string) {
  if (!isAuthCall(url)) dispatchEvent(new Event(UNAUTHORIZED_EVENT));
}

export function installAuthRedirect() {
  const original = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const res = await original(input, init);
    if (res.status === 401) {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      notifyUnauthorized(url);
    }
    return res;
  };
}

export interface AuthStatus {
  setupRequired: boolean;
  authenticated: boolean;
  username: string | null;
}

async function post(url: string, body?: unknown) {
  const res = await fetch(url, {
    method: "POST",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(data.error ?? `${res.status} ${res.statusText}`);
  return data;
}

/**
 * The last signed-in session this device saw (#13). With no connection the app can't ask the server who is
 * signed in, so it trusts this and opens the kept books; the first request that gets through again
 * says whether the session is still good (a 401 goes back to the login page).
 */
const SESSION_KEY = "library:last-session";

export function lastSession(): string | null {
  try {
    return (JSON.parse(localStorage.getItem(SESSION_KEY) ?? "null") as { username: string } | null)?.username ?? null;
  } catch {
    return null;
  }
}

export function rememberSession(username: string | null) {
  try {
    if (username) localStorage.setItem(SESSION_KEY, JSON.stringify({ username }));
    else localStorage.removeItem(SESSION_KEY);
  } catch {
    // private mode: nothing to remember
  }
}

export const authApi = {
  status: async (): Promise<AuthStatus> => {
    const res = await fetch("/api/auth/status");
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    const s = (await res.json()) as AuthStatus;
    // Only an answer from the server changes what is remembered.
    rememberSession(s.authenticated ? s.username : null);
    return s;
  },
  setup: (username: string, password: string) => post("/api/auth/setup", { username, password }),
  login: (username: string, password: string) => post("/api/auth/login", { username, password }),
  logout: () => post("/api/auth/logout").finally(() => rememberSession(null)),
  logoutAll: () => post("/api/auth/logout-all").finally(() => rememberSession(null)),
};
