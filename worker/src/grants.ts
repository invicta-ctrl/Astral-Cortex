// One row for each app or device the owner approved. Its access and refresh tokens name the row, and every request is
// checked against it, so that revoking takes effect at once. Anything that cannot be read counts as not allowed.
import type { D1Database } from "./index";

/** A grant not used for this long has ended. */
export const IDLE_SECONDS = 30 * 86400;
/** "Last used" is written this often at most, to spare the day's writes. */
const TOUCH_SECONDS = 600;

export interface GrantStore {
  /** False when there is already one with this ID, or it cannot be written. */
  add(id: string, name: string, now: number): Promise<boolean>;
  /** Whether the grant still holds. Notes that it was used. */
  live(id: string, now: number): Promise<boolean>;
}

interface Row { id: string; name: string; created_at: number; last_used: number; revoked_at: number | null }
const date = (seconds: number | null) => (seconds === null ? null : new Date(seconds * 1000).toISOString());

export function d1Grants(db: D1Database) {
  return {
    async add(id: string, name: string, now: number) {
      try {
        await db.prepare("INSERT INTO grants (id, name, created_at, last_used) VALUES (?, ?, ?, ?)").bind(id, name.slice(0, 80), now, now).run();
        return true;
      } catch {
        return false;
      }
    },
    async live(id: string, now: number) {
      try {
        const row = await db.prepare("SELECT last_used, revoked_at FROM grants WHERE id = ?").bind(id).first<Pick<Row, "last_used" | "revoked_at">>();
        if (!row || row.revoked_at !== null || now - row.last_used > IDLE_SECONDS) return false;
        if (now - row.last_used > TOUCH_SECONDS) await db.prepare("UPDATE grants SET last_used = ? WHERE id = ? AND revoked_at IS NULL").bind(now, id).run();
        return true;
      } catch {
        return false;
      }
    },
    async list() {
      const rows = await db.prepare("SELECT id, name, created_at, last_used, revoked_at FROM grants ORDER BY created_at, id").all<Row>();
      return rows.results.map((r) => ({ id: r.id, name: r.name, created_at: date(r.created_at), last_used: date(r.last_used), revoked_at: date(r.revoked_at) }));
    },
    /** One grant, or every one. Returns how many it ended. */
    async revoke(id: string | null, now: number) {
      const which = id === null ? "revoked_at IS NULL" : "revoked_at IS NULL AND id = ?";
      const values = id === null ? [] : [id];
      const found = await db.prepare(`SELECT COUNT(*) AS n FROM grants WHERE ${which}`).bind(...values).first<{ n: number }>();
      await db.prepare(`UPDATE grants SET revoked_at = ? WHERE ${which}`).bind(now, ...values).run();
      return found?.n ?? 0;
    },
  };
}
