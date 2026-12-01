import type { Resource } from "./catalog.js";

export const HOLD_MINUTES = 5;
export const BOOKING_HORIZON_DAYS = 30;
/** Bookings cannot be cancelled this close to their start time. */
export const CANCEL_CUTOFF_MINUTES = 60;

const ISO_UTC = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?Z$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export type SlotError =
  | "BAD_FORMAT"
  | "NOT_ON_GRID"
  | "OUTSIDE_HOURS"
  | "IN_PAST"
  | "TOO_FAR_AHEAD";

/**
 * Canonical slot key form: `YYYY-MM-DDTHH:MMZ`.
 *
 * The same instant can be spelled many ways in ISO 8601 ("…T15:00Z",
 * "…T15:00:00Z", "…T15:00:00.000Z"). The slot start is part of the DynamoDB
 * key, so every spelling must collapse to one string, or two clients could
 * "hold" the same slot under different keys.
 */
export function canonicalStart(input: string): string | null {
  const m = ISO_UTC.exec(input);
  if (!m) return null;
  const [, date, hh, mm, ss = "00", ms = "0"] = m;
  if (Number(ss) !== 0 || Number(ms) !== 0) return null;
  const d = new Date(`${date}T${hh}:${mm}:00Z`);
  // Rejects 2026-02-30, 25:00 and friends: Date would silently roll them over.
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 16) !== `${date}T${hh}:${mm}`) {
    return null;
  }
  return `${date}T${hh}:${mm}Z`;
}

export function isValidDate(date: string): boolean {
  if (!DATE.test(date)) return false;
  const d = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === date;
}

export function startMs(canonical: string): number {
  return Date.parse(canonical.replace("Z", ":00Z"));
}

export function checkSlot(
  resource: Resource,
  input: string,
  now: Date,
): { ok: true; start: string } | { ok: false; error: SlotError } {
  const start = canonicalStart(input);
  if (!start) return { ok: false, error: "BAD_FORMAT" };

  const t = new Date(startMs(start));
  const minutesOfDay = t.getUTCHours() * 60 + t.getUTCMinutes();
  const open = resource.opensHour * 60;
  const close = resource.closesHour * 60;
  if (minutesOfDay < open || minutesOfDay + resource.slotMinutes > close) {
    return { ok: false, error: "OUTSIDE_HOURS" };
  }
  if ((minutesOfDay - open) % resource.slotMinutes !== 0) {
    return { ok: false, error: "NOT_ON_GRID" };
  }
  if (t.getTime() <= now.getTime()) return { ok: false, error: "IN_PAST" };
  if (t.getTime() > now.getTime() + BOOKING_HORIZON_DAYS * 86_400_000) {
    return { ok: false, error: "TOO_FAR_AHEAD" };
  }
  return { ok: true, start };
}

/** Every slot start for a resource on a UTC date, in canonical form. */
export function daySlots(resource: Resource, date: string): string[] {
  const out: string[] = [];
  for (let m = resource.opensHour * 60; m + resource.slotMinutes <= resource.closesHour * 60; m += resource.slotMinutes) {
    const hh = String(Math.floor(m / 60)).padStart(2, "0");
    const mm = String(m % 60).padStart(2, "0");
    out.push(`${date}T${hh}:${mm}Z`);
  }
  return out;
}
