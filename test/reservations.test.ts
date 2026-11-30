import { GetCommand, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { findResource } from "../src/domain/catalog.js";
import { decodeReservationId } from "../src/domain/ids.js";
import { ReservationStore } from "../src/store/reservations.js";
import { keys } from "../src/store/schema.js";
import { NOW, at, startDynamo } from "./helpers/dynamo.js";

const court = findResource("court-1")!;
const SLOT = "2026-12-02T15:00Z";

let dynamo: Awaited<ReturnType<typeof startDynamo>>;
let table: string;
let store: ReservationStore;

beforeAll(async () => {
  dynamo = await startDynamo();
});
afterAll(() => dynamo.close());
beforeEach(async () => {
  table = await dynamo.newTable();
  store = new ReservationStore(dynamo.db, table);
});

const ref = (id: string) => decodeReservationId(id)!;

async function holdOk(customer = "alice", start = SLOT, now = NOW) {
  const r = await store.hold(court, start, customer, now);
  if (!r.ok) throw new Error(`expected hold to succeed, got ${r.error}`);
  return r;
}

describe("hold", () => {
  it("exactly one of many concurrent holds on the same slot wins", async () => {
    const results = await Promise.all(
      Array.from({ length: 25 }, (_, i) => store.hold(court, SLOT, `c${i}`, NOW)),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.error === "SLOT_TAKEN")).toHaveLength(24);
  });

  it("concurrent holds on different slots all succeed", async () => {
    const starts = ["15:00", "16:00", "17:00", "18:00"].map((t) => `2026-12-02T${t}Z`);
    const results = await Promise.all(starts.map((s) => store.hold(court, s, "alice", NOW)));
    expect(results.every((r) => r.ok)).toBe(true);
  });

  it("an expired hold is taken over without waiting for TTL", async () => {
    await holdOk("alice");
    expect(await store.hold(court, SLOT, "bob", at("2026-12-01T12:04:59Z"))).toEqual({ ok: false, error: "SLOT_TAKEN" });
    const bob = await store.hold(court, SLOT, "bob", at("2026-12-01T12:05:00Z"));
    expect(bob.ok).toBe(true);
  });

  it("a booked slot is never taken over, however late", async () => {
    const h = await holdOk();
    await store.confirm(ref(h.id), NOW);
    expect(await store.hold(court, SLOT, "bob", at("2026-12-02T14:59:00Z"))).toEqual({ ok: false, error: "SLOT_TAKEN" });
  });

  it("stores only a hash of the secret, plus a TTL for cleanup", async () => {
    const h = await holdOk();
    const { Item } = await dynamo.db.send(new GetCommand({ TableName: table, Key: keys.slot("court-1", SLOT) }));
    expect(JSON.stringify(Item)).not.toContain(ref(h.id).secret);
    expect(Item).toMatchObject({ status: "HELD", customerId: "alice", ttl: Math.ceil(Date.parse("2026-12-01T12:05:00Z") / 1000) });
    expect(Item!.GSI1PK).toBeUndefined();
  });
});

describe("confirm", () => {
  it("turns a live hold into a booking and is idempotent", async () => {
    const h = await holdOk();
    const first = await store.confirm(ref(h.id), at("2026-12-01T12:04:00Z"));
    expect(first).toMatchObject({ ok: true, reservation: { status: "BOOKED", bookedAt: "2026-12-01T12:04:00.000Z" } });
    const again = await store.confirm(ref(h.id), at("2026-12-01T12:30:00Z"));
    expect(again).toMatchObject({ ok: true, reservation: { status: "BOOKED", bookedAt: "2026-12-01T12:04:00.000Z" } });

    const { Item } = await dynamo.db.send(new GetCommand({ TableName: table, Key: keys.slot("court-1", SLOT) }));
    expect(Item).not.toHaveProperty("ttl");
    expect(Item).not.toHaveProperty("expiresAtEpoch");
    expect(Item).toMatchObject({ GSI1PK: "CUST#alice", GSI1SK: `${SLOT}#court-1` });
  });

  it("fails once the hold has expired", async () => {
    const h = await holdOk();
    expect(await store.confirm(ref(h.id), at("2026-12-01T12:05:00Z"))).toEqual({ ok: false, error: "HOLD_EXPIRED" });
  });

  it("an old id cannot confirm a slot someone else has since held", async () => {
    const alice = await holdOk("alice");
    await holdOk("bob", SLOT, at("2026-12-01T12:06:00Z"));
    expect(await store.confirm(ref(alice.id), at("2026-12-01T12:06:30Z"))).toEqual({ ok: false, error: "NOT_FOUND" });
  });

  it("a forged secret is rejected", async () => {
    const h = await holdOk();
    const forged = { ...ref(h.id), secret: "A".repeat(24) };
    expect(await store.confirm(forged, NOW)).toEqual({ ok: false, error: "NOT_FOUND" });
    expect(await store.get(forged, NOW)).toBeNull();
  });

  it("racing confirms of one hold both report success", async () => {
    const h = await holdOk();
    const [a, b] = await Promise.all([store.confirm(ref(h.id), NOW), store.confirm(ref(h.id), NOW)]);
    expect(a.ok && b.ok).toBe(true);
  });
});

describe("cancel", () => {
  it("releases a hold so the slot is free again", async () => {
    const h = await holdOk();
    expect(await store.cancel(ref(h.id), NOW)).toEqual({ ok: true });
    expect((await store.hold(court, SLOT, "bob", NOW)).ok).toBe(true);
  });

  it("cancels a booking up to the cutoff, then refuses", async () => {
    const h = await holdOk();
    await store.confirm(ref(h.id), NOW);
    expect(await store.cancel(ref(h.id), at("2026-12-02T14:00:00Z"))).toEqual({ ok: false, error: "TOO_LATE" });
    expect(await store.cancel(ref(h.id), at("2026-12-02T13:59:59Z"))).toEqual({ ok: true });
    expect(await store.cancel(ref(h.id), NOW)).toEqual({ ok: false, error: "NOT_FOUND" });
  });

  it("someone else's id cannot cancel", async () => {
    const h = await holdOk();
    await store.confirm(ref(h.id), NOW);
    expect(await store.cancel({ ...ref(h.id), secret: "B".repeat(24) }, NOW)).toEqual({ ok: false, error: "NOT_FOUND" });
    expect(await store.get(ref(h.id), NOW)).toMatchObject({ status: "BOOKED" });
  });
});

describe("reads", () => {
  it("availability treats expired holds as free and earlier slots as past", async () => {
    await holdOk("alice", "2026-12-01T15:00Z");
    const booked = await holdOk("bob", "2026-12-01T16:00Z");
    await store.confirm(ref(booked.id), NOW);

    const during = await store.availability(court, "2026-12-01", at("2026-12-01T14:30:00Z"));
    expect(during.slice(0, 4)).toEqual([
      { start: "2026-12-01T14:00Z", state: "PAST" },
      { start: "2026-12-01T15:00Z", state: "FREE" }, // alice's hold expired at 12:05
      { start: "2026-12-01T16:00Z", state: "TAKEN" },
      { start: "2026-12-01T17:00Z", state: "FREE" },
    ]);
    const live = await store.availability(court, "2026-12-01", at("2026-12-01T12:01:00Z"));
    expect(live[1]).toEqual({ start: "2026-12-01T15:00Z", state: "TAKEN" });
  });

  it("availability for one day ignores neighbouring days and resources", async () => {
    await holdOk("alice", "2026-12-03T15:00Z");
    await store.hold(findResource("court-2")!, SLOT, "alice", NOW);
    const slots = await store.availability(court, "2026-12-02", NOW);
    expect(slots.every((s) => s.state === "FREE")).toBe(true);
  });

  it("a customer's list holds bookings only, soonest first", async () => {
    const later = await holdOk("alice", "2026-12-04T15:00Z");
    const sooner = await holdOk("alice", "2026-12-02T18:00Z");
    await holdOk("alice", "2026-12-03T15:00Z"); // never confirmed
    const bobs = await holdOk("bob", "2026-12-02T19:00Z");
    for (const h of [later, sooner, bobs]) await store.confirm(ref(h.id), NOW);

    const list = await store.listForCustomer("alice");
    expect(list.map((r) => r.start)).toEqual(["2026-12-02T18:00Z", "2026-12-04T15:00Z"]);
    expect(list.every((r) => r.status === "BOOKED")).toBe(true);
  });

  it("nothing secret is readable through a scan of the table", async () => {
    const h = await holdOk();
    await store.confirm(ref(h.id), NOW);
    const { Items } = await dynamo.db.send(new ScanCommand({ TableName: table }));
    expect(JSON.stringify(Items)).not.toContain(ref(h.id).secret);
    expect(JSON.stringify(Items)).not.toContain(h.id);
  });
});
