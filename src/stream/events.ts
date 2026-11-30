import type { AttributeValue as LambdaAttributeValue, DynamoDBBatchResponse, DynamoDBRecord, DynamoDBStreamEvent } from "aws-lambda";
import type { AttributeValue } from "@aws-sdk/client-dynamodb";
import { unmarshall } from "@aws-sdk/util-dynamodb";
import type { SlotItem } from "../store/reservations.js";

export const EVENT_SOURCE = "slotbook.reservations";

export interface DomainEvent {
  /** The stream record's eventID: stable across retries, so consumers can dedupe. */
  eventId: string;
  type: "ReservationConfirmed" | "ReservationCancelled";
  resourceId: string;
  start: string;
  customerId: string;
  occurredAt: string;
}

export interface Publisher {
  /** Returns the indexes of entries that failed to publish. */
  publish(events: DomainEvent[]): Promise<number[]>;
}

/**
 * Turns table changes into domain events. Only two transitions matter:
 * HELD -> BOOKED (confirmed) and a deleted BOOKED item (cancelled). Holds
 * being placed, taken over, released or expired by TTL are not events.
 * Secrets (secretHash) never leave this function.
 */
export function toDomainEvent(record: DynamoDBRecord): DomainEvent | null {
  const oldItem = image(record.dynamodb?.OldImage);
  const newItem = image(record.dynamodb?.NewImage);
  const occurredAt = new Date((record.dynamodb?.ApproximateCreationDateTime ?? 0) * 1000).toISOString();
  const base = (item: SlotItem) => ({
    eventId: record.eventID!,
    resourceId: item.resourceId,
    start: item.start,
    customerId: item.customerId,
    occurredAt,
  });

  if (record.eventName === "MODIFY" && oldItem?.status === "HELD" && newItem?.status === "BOOKED") {
    return { type: "ReservationConfirmed", ...base(newItem) };
  }
  if (record.eventName === "REMOVE" && oldItem?.status === "BOOKED") {
    return { type: "ReservationCancelled", ...base(oldItem) };
  }
  return null;
}

/**
 * Stream batches are ordered per shard. With ReportBatchItemFailures, Lambda
 * retries from the lowest failed sequence number, so everything after it is
 * delivered again too: events are at-least-once and carry eventId for dedupe.
 */
export function createStreamHandler(publisher: Publisher, log: (e: Record<string, unknown>) => void) {
  return async (event: DynamoDBStreamEvent): Promise<DynamoDBBatchResponse> => {
    const pending: { record: DynamoDBRecord; event: DomainEvent }[] = [];
    for (const record of event.Records) {
      if (!record.dynamodb?.Keys?.PK?.S?.startsWith("RES#")) continue;
      const e = toDomainEvent(record);
      if (e) pending.push({ record, event: e });
    }

    let firstFailure: string | undefined;
    // EventBridge PutEvents takes at most 10 entries per call.
    for (let i = 0; i < pending.length && !firstFailure; i += 10) {
      const chunk = pending.slice(i, i + 10);
      let failed: number[];
      try {
        failed = await publisher.publish(chunk.map((p) => p.event));
      } catch (err) {
        log({ level: "error", msg: "publish threw", err: String(err) });
        failed = chunk.map((_, idx) => idx);
      }
      if (failed.length > 0) {
        firstFailure = chunk[Math.min(...failed)]!.record.dynamodb!.SequenceNumber!;
      }
    }

    log({ level: "info", msg: "stream batch", records: event.Records.length, events: pending.length, failed: Boolean(firstFailure) });
    return { batchItemFailures: firstFailure ? [{ itemIdentifier: firstFailure }] : [] };
  };
}

function image(img: Record<string, LambdaAttributeValue> | undefined): SlotItem | undefined {
  return img ? (unmarshall(img as Record<string, AttributeValue>) as SlotItem) : undefined;
}
