import type { FastifyInstance } from "fastify";
import type { Db } from "./db.js";

/**
 * Display preferences that follow the user from device to device (#19): the theme, whether unread
 * books are dimmed, and the animation module picked for each slot (#18). Each setting is last-write-wins on its own, by the time the client says it was
 * changed (capped at the server clock, as reading progress does it, #7), so a theme picked on the phone
 * and a dimming change made on the laptop both survive.
 */

/** The settings the server keeps, with the JSON schema of each value. Unknown keys are dropped. */
const ANIMATION = { type: "string", pattern: "^[a-z0-9-]{1,40}$" } as const;
const PREF_SCHEMAS = {
  theme: { enum: ["system", "light", "dark"] },
  dimByProgress: { type: "boolean" },
  // Module ids (web/src/animations/registry.ts). Not checked against the list, so a newer client's
  // module survives an older one; the web app uses the default for an id it doesn't know.
  animOpen: ANIMATION,
  animTurn: ANIMATION,
  animShelf: ANIMATION,
  /** Experimental animation modules are listed. */
  labs: { type: "boolean" },
} as const;

export type PrefKey = keyof typeof PREF_SCHEMAS;
export type Prefs = {
  theme?: "system" | "light" | "dark";
  dimByProgress?: boolean;
  animOpen?: string;
  animTurn?: string;
  animShelf?: string;
  labs?: boolean;
};

export interface PrefsDto {
  prefs: Prefs;
  /** When each setting was last changed. */
  at: Partial<Record<PrefKey, string>>;
}

export function readPrefs(db: Db, userId: string): PrefsDto {
  const rows = db.prepare("SELECT key, value, updated_at FROM user_prefs WHERE user_id = ?").all(userId) as {
    key: string;
    value: string;
    updated_at: string;
  }[];
  const out: PrefsDto = { prefs: {}, at: {} };
  for (const r of rows) {
    if (!(r.key in PREF_SCHEMAS)) continue;
    const key = r.key as PrefKey;
    (out.prefs as Record<string, unknown>)[key] = JSON.parse(r.value);
    out.at[key] = r.updated_at;
  }
  return out;
}

/** Writes each given setting unless the stored one is newer. Returns what is stored afterwards. */
export function writePrefs(db: Db, userId: string, prefs: Prefs, clientAt?: string | null): PrefsDto {
  const nowMs = Date.now();
  const clientMs = clientAt ? Date.parse(clientAt) : NaN;
  const at = new Date(Number.isFinite(clientMs) ? Math.min(clientMs, nowMs) : nowMs).toISOString();
  const current = db.prepare("SELECT updated_at FROM user_prefs WHERE user_id = ? AND key = ?");
  const upsert = db.prepare(
    `INSERT INTO user_prefs (user_id, key, value, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  );
  db.transaction(() => {
    for (const [key, value] of Object.entries(prefs)) {
      if (!(key in PREF_SCHEMAS) || value === undefined) continue;
      const stored = current.get(userId, key) as { updated_at: string } | undefined;
      // Same rule as progress: an older write is ignored, an equal or newer one replaces.
      if (stored && at < stored.updated_at) continue;
      upsert.run(userId, key, JSON.stringify(value), at);
    }
  })();
  return readPrefs(db, userId);
}

export function registerPrefsRoutes(app: FastifyInstance, db: Db) {
  app.get("/api/prefs", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    return readPrefs(db, req.userId!);
  });

  app.put<{ Body: { prefs: Prefs; at?: string } }>(
    "/api/prefs",
    {
      schema: {
        body: {
          type: "object",
          required: ["prefs"],
          properties: {
            prefs: { type: "object", properties: PREF_SCHEMAS },
            at: { type: "string" },
          },
        },
      },
    },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      return writePrefs(db, req.userId!, req.body.prefs, req.body.at);
    },
  );
}
