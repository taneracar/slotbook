import { marshall } from "@aws-sdk/util-dynamodb";
import type { DynamoDBRecord, DynamoDBStreamEvent } from "aws-lambda";
import { describe, expect, it } from "vitest";
import { createStreamHandler, toDomainEvent, type DomainEvent, type Publisher } from "../src/stream/events.js";

/*
 * Stream records here are hand-built fixtures in the DynamoDB Streams shape
 * (dynalite and DynamoDB Local's stream emulation are not wired in). The item
 * images mirror what ReservationStore writes.
 */
const held = {
  PK: "RES#court-1", SK: "SLOT#2026-12-02T15:00Z", resourceId: "court-1", start: "2026-12-02T15:00Z",
  status: "HELD", customerId: "alice", secretHash: "f".repeat(64), customerKey: "CUST#alice", createdAt: "2026-12-01T12:00:00.000Z",
};
const booked = { ...held, status: "BOOKED", bookedAt: "2026-12-01T12:01:00.000Z", GSI1PK: "CUST#alice" };

let seq = 100;
function record(eventName: "INSERT" | "MODIFY" | "REMOVE", oldImage?: object, newImage?: object): DynamoDBRecord {
  const keySource = (newImage ?? oldImage) as { PK: string; SK: string };
  seq += 1;
  return {
    eventID: `evt-${seq}`,
    eventName,
    eventSource: "aws:dynamodb",
    dynamodb: {
      ApproximateCreationDateTime: 1_796_126_460,
      Keys: marshall({ PK: keySource.PK, SK: keySource.SK }) as never,
      OldImage: oldImage ? (marshall(oldImage) as never) : undefined,
      NewImage: newImage ? (marshall(newImage) as never) : undefined,
      SequenceNumber: String(seq),
      StreamViewType: "NEW_AND_OLD_IMAGES",
    },
  };
}

const confirmed = () => record("MODIFY", held, booked);

class FakePublisher implements Publisher {
  calls: DomainEvent[][] = [];
  constructor(private readonly fail: (e: DomainEvent, callIndex: number) => boolean = () => false) {}
  async publish(events: DomainEvent[]) {
    const n = this.calls.push(events) - 1;
    return events.flatMap((e, i) => (this.fail(e, n) ? [i] : []));
  }
}

const run = (publisher: Publisher, records: DynamoDBRecord[]) =>
  createStreamHandler(publisher, () => {})({ Records: records } as DynamoDBStreamEvent);

describe("toDomainEvent", () => {
  it("HELD -> BOOKED is ReservationConfirmed", () => {
    const r = confirmed();
    expect(toDomainEvent(r)).toEqual({
      eventId: r.eventID, type: "ReservationConfirmed", resourceId: "court-1", start: "2026-12-02T15:00Z",
      customerId: "alice", occurredAt: "2026-12-01T12:01:00.000Z",
    });
  });

  it("a deleted booking is ReservationCancelled", () => {
    expect(toDomainEvent(record("REMOVE", booked))?.type).toBe("ReservationCancelled");
  });

  it("hold lifecycle changes are not events", () => {
    expect(toDomainEvent(record("INSERT", undefined, held))).toBeNull();
    expect(toDomainEvent(record("MODIFY", held, { ...held, customerId: "bob" }))).toBeNull(); // expired hold taken over
    expect(toDomainEvent(record("REMOVE", held))).toBeNull(); // released, or TTL
  });

  it("a later update to a booking is not a second confirmation", () => {
    expect(toDomainEvent(record("MODIFY", booked, { ...booked, note: "racket hire" }))).toBeNull();
  });

  it("events carry no secret material", () => {
    expect(JSON.stringify(toDomainEvent(confirmed()))).not.toContain("f".repeat(64));
  });
});

describe("stream handler", () => {
  it("publishes in chunks of 10 (the PutEvents limit) and reports no failures", async () => {
    const pub = new FakePublisher();
    const res = await run(pub, Array.from({ length: 23 }, confirmed));
    expect(pub.calls.map((c) => c.length)).toEqual([10, 10, 3]);
    expect(res.batchItemFailures).toEqual([]);
  });

  it("skips idempotency records and non-events", async () => {
    const pub = new FakePublisher();
    const idem = { PK: "IDEM#alice#k", SK: "IDEM", status: "COMPLETED" };
    await run(pub, [record("INSERT", undefined, idem), record("REMOVE", idem), record("INSERT", undefined, held)]);
    expect(pub.calls).toEqual([]);
  });

  it("on a partial failure, checkpoints at the earliest failed record and stops", async () => {
    const records = Array.from({ length: 15 }, confirmed);
    const failing = new Set([records[3]!.eventID, records[7]!.eventID]);
    const pub = new FakePublisher((e) => failing.has(e.eventId));
    const res = await run(pub, records);
    expect(res.batchItemFailures).toEqual([{ itemIdentifier: records[3]!.dynamodb!.SequenceNumber }]);
    expect(pub.calls).toHaveLength(1); // the second chunk is not sent: it will be redelivered anyway
  });

  it("if the publisher throws, the whole chunk is retried from its first record", async () => {
    const records = Array.from({ length: 12 }, confirmed);
    const pub: Publisher = { publish: async (events) => { if (events.length === 2) throw new Error("network"); return []; } };
    const res = await run(pub, records);
    expect(res.batchItemFailures).toEqual([{ itemIdentifier: records[10]!.dynamodb!.SequenceNumber }]);
  });

  it("retried deliveries reuse the same eventId, so consumers can dedupe", async () => {
    const r = confirmed();
    const pub = new FakePublisher();
    await run(pub, [r]);
    await run(pub, [r]);
    expect(pub.calls[0]![0]!.eventId).toBe(pub.calls[1]![0]!.eventId);
  });
});
