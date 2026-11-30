import { describe, expect, it } from "vitest";
import { findResource } from "../src/domain/catalog.js";
import { decodeReservationId, encodeReservationId, hashSecret, newReservationRef } from "../src/domain/ids.js";
import { canonicalStart, checkSlot, daySlots, isValidDate } from "../src/domain/slots.js";
import { NOW } from "./helpers/dynamo.js";

const court = findResource("court-1")!; // 14:00-22:00 UTC, 60 min
const studio = findResource("studio-a")!; // 16:00-20:00 UTC, 30 min

describe("canonicalStart", () => {
  it("collapses every spelling of the same instant to one key", () => {
    for (const s of ["2026-12-02T15:00Z", "2026-12-02T15:00:00Z", "2026-12-02T15:00:00.000Z", "2026-12-02T15:00:00.0Z"]) {
      expect(canonicalStart(s)).toBe("2026-12-02T15:00Z");
    }
  });

  it("rejects non-UTC, partial seconds and impossible dates", () => {
    for (const s of [
      "2026-12-02T15:00",
      "2026-12-02T15:00+00:00",
      "2026-12-02T10:00-05:00",
      "2026-12-02T15:00:30Z",
      "2026-12-02T15:00:00.001Z",
      "2026-02-30T15:00Z",
      "2026-12-02T24:00Z",
      "2026-12-02 15:00Z",
      "",
    ]) {
      expect(canonicalStart(s), s).toBeNull();
    }
  });
});

describe("checkSlot", () => {
  it("accepts a future slot on the grid", () => {
    expect(checkSlot(court, "2026-12-02T15:00:00Z", NOW)).toEqual({ ok: true, start: "2026-12-02T15:00Z" });
    expect(checkSlot(studio, "2026-12-02T16:30Z", NOW)).toEqual({ ok: true, start: "2026-12-02T16:30Z" });
  });

  it.each([
    ["2026-12-02T15:30Z", "NOT_ON_GRID"],
    ["2026-12-02T13:00Z", "OUTSIDE_HOURS"],
    ["2026-12-02T22:00Z", "OUTSIDE_HOURS"],
    ["2026-12-01T12:00Z", "OUTSIDE_HOURS"],
    ["2026-12-01T14:00Z", "OK"],
    ["2026-11-30T15:00Z", "IN_PAST"],
    ["2027-01-01T15:00Z", "TOO_FAR_AHEAD"],
    ["tomorrow", "BAD_FORMAT"],
  ])("%s -> %s", (input, expected) => {
    const r = checkSlot(court, input, NOW);
    expect(r.ok ? "OK" : r.error).toBe(expected);
  });

  it("the last slot must end by closing time", () => {
    expect(checkSlot(court, "2026-12-02T21:00Z", NOW).ok).toBe(true);
    expect(checkSlot(studio, "2026-12-02T19:30Z", NOW).ok).toBe(true);
    expect(checkSlot(studio, "2026-12-02T20:00Z", NOW).ok).toBe(false);
  });

  it("a slot starting exactly now is already in the past", () => {
    const r = checkSlot(court, "2026-12-02T15:00Z", new Date("2026-12-02T15:00:00Z"));
    expect(r).toEqual({ ok: false, error: "IN_PAST" });
  });
});

describe("daySlots / isValidDate", () => {
  it("lists every slot of the day", () => {
    expect(daySlots(court, "2026-12-02")).toHaveLength(8);
    expect(daySlots(studio, "2026-12-02")).toEqual([
      "2026-12-02T16:00Z", "2026-12-02T16:30Z", "2026-12-02T17:00Z", "2026-12-02T17:30Z",
      "2026-12-02T18:00Z", "2026-12-02T18:30Z", "2026-12-02T19:00Z", "2026-12-02T19:30Z",
    ]);
  });

  it("validates calendar dates", () => {
    expect(isValidDate("2026-12-02")).toBe(true);
    expect(isValidDate("2028-02-29")).toBe(true);
    expect(isValidDate("2026-02-29")).toBe(false);
    expect(isValidDate("2026-12-2")).toBe(false);
  });
});

describe("reservation ids", () => {
  it("round-trip and carry a secret that is only stored hashed", () => {
    const ref = newReservationRef("court-1", "2026-12-02T15:00Z");
    const id = encodeReservationId(ref);
    expect(decodeReservationId(id)).toEqual(ref);
    expect(id).not.toContain(hashSecret(ref.secret));
    expect(hashSecret(ref.secret)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("reject malformed or tampered ids", () => {
    const ref = newReservationRef("court-1", "2026-12-02T15:00Z");
    const bad = [
      "x",
      Buffer.from("court-1|2026-12-02T15:00Z").toString("base64url"),
      Buffer.from(`COURT|2026-12-02T15:00Z|${ref.secret}`).toString("base64url"),
      Buffer.from(`court-1|2026-12-02T15:00Z|short`).toString("base64url"),
      encodeReservationId(ref) + "!",
    ];
    for (const id of bad) expect(decodeReservationId(id), id).toBeNull();
  });

  it("are unguessable: two holds on the same slot get different secrets", () => {
    const a = newReservationRef("court-1", "2026-12-02T15:00Z");
    const b = newReservationRef("court-1", "2026-12-02T15:00Z");
    expect(a.secret).not.toBe(b.secret);
  });
});
