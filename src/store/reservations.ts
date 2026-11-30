import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import type { Resource } from "../domain/catalog.js";
import {
  encodeReservationId,
  hashSecret,
  newReservationRef,
  sameHash,
  type ReservationRef,
} from "../domain/ids.js";
import { CANCEL_CUTOFF_MINUTES, HOLD_MINUTES, daySlots, startMs } from "../domain/slots.js";
import { isConditionFailure } from "./client.js";
import { TABLE, keys } from "./schema.js";

export type Status = "HELD" | "BOOKED";

export interface Reservation {
  resourceId: string;
  start: string;
  status: Status;
  customerId: string;
  createdAt: string;
  expiresAt?: string;
  bookedAt?: string;
}

/** Shape of a slot item as stored in DynamoDB. */
export interface SlotItem extends Reservation {
  PK: string;
  SK: string;
  startEpoch: number;
  secretHash: string;
  /** Copied into GSI1PK on confirm (update expressions cannot concatenate). */
  customerKey: string;
  expiresAtEpoch?: number;
  ttl?: number;
  GSI1PK?: string;
  GSI1SK?: string;
}

export type SlotState = "FREE" | "TAKEN" | "PAST";

export class ReservationStore {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {}

  /**
   * Place a short hold on a slot. Exactly one concurrent caller can win: the
   * write is conditional on the slot being empty, or on the existing item
   * being a hold that has already expired. Expired holds are taken over here
   * instead of waiting for TTL, which can lag by hours.
   */
  async hold(
    resource: Resource,
    start: string,
    customerId: string,
    now: Date,
  ): Promise<{ ok: true; id: string; expiresAt: string } | { ok: false; error: "SLOT_TAKEN" }> {
    const ref = newReservationRef(resource.id, start);
    const expiresAtEpoch = now.getTime() + HOLD_MINUTES * 60_000;
    const item: SlotItem = {
      ...keys.slot(resource.id, start),
      resourceId: resource.id,
      start,
      startEpoch: startMs(start),
      status: "HELD",
      customerId,
      secretHash: hashSecret(ref.secret),
      createdAt: now.toISOString(),
      customerKey: keys.customer(customerId),
      expiresAt: new Date(expiresAtEpoch).toISOString(),
      expiresAtEpoch,
      [TABLE.ttlAttribute]: Math.ceil(expiresAtEpoch / 1000),
    };
    try {
      await this.db.send(
        new PutCommand({
          TableName: this.tableName,
          Item: item,
          ConditionExpression:
            "attribute_not_exists(PK) OR (#status = :held AND expiresAtEpoch <= :now)",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: { ":held": "HELD", ":now": now.getTime() },
        }),
      );
    } catch (err) {
      if (isConditionFailure(err)) return { ok: false, error: "SLOT_TAKEN" };
      throw err;
    }
    return { ok: true, id: encodeReservationId(ref), expiresAt: item.expiresAt! };
  }

  /** Turn a live hold into a booking. Confirming twice is a no-op. */
  async confirm(
    ref: ReservationRef,
    now: Date,
  ): Promise<{ ok: true; reservation: Reservation } | { ok: false; error: "NOT_FOUND" | "HOLD_EXPIRED" }> {
    const hash = hashSecret(ref.secret);
    try {
      const res = await this.db.send(this.confirmCommand(ref, hash, now));
      return { ok: true, reservation: toReservation(res.Attributes as SlotItem) };
    } catch (err) {
      if (!isConditionFailure(err)) throw err;
    }
    const current = await this.getItem(ref);
    if (!current || !sameHash(current.secretHash, hash)) return { ok: false, error: "NOT_FOUND" };
    if (current.status === "BOOKED") return { ok: true, reservation: toReservation(current) };
    return { ok: false, error: "HOLD_EXPIRED" };
  }

  /** Releases a hold, or cancels a booking that is not too close to its start. */
  async cancel(
    ref: ReservationRef,
    now: Date,
  ): Promise<{ ok: true } | { ok: false; error: "NOT_FOUND" | "TOO_LATE" }> {
    const hash = hashSecret(ref.secret);
    try {
      await this.db.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: keys.slot(ref.resourceId, ref.start),
          ConditionExpression:
            "secretHash = :hash AND (#status = :held OR (#status = :booked AND startEpoch > :cutoff))",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":hash": hash,
            ":held": "HELD",
            ":booked": "BOOKED",
            ":cutoff": now.getTime() + CANCEL_CUTOFF_MINUTES * 60_000,
          },
        }),
      );
      return { ok: true };
    } catch (err) {
      if (!isConditionFailure(err)) throw err;
    }
    const current = await this.getItem(ref);
    if (current && sameHash(current.secretHash, hash) && current.status === "BOOKED") {
      return { ok: false, error: "TOO_LATE" };
    }
    return { ok: false, error: "NOT_FOUND" };
  }

  /** The reservation behind an id, or null if it is gone, expired or not yours. */
  async get(ref: ReservationRef, now: Date): Promise<Reservation | null> {
    const item = await this.getItem(ref);
    if (!item || !sameHash(item.secretHash, hashSecret(ref.secret))) return null;
    if (isExpiredHold(item, now)) return null;
    return toReservation(item);
  }

  async availability(
    resource: Resource,
    date: string,
    now: Date,
  ): Promise<{ start: string; state: SlotState }[]> {
    const taken = new Set<string>();
    let cursor: Record<string, unknown> | undefined;
    do {
      const page = await this.db.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: "PK = :pk AND begins_with(SK, :day)",
          ExpressionAttributeValues: {
            ":pk": keys.slot(resource.id, "").PK,
            ":day": keys.slotPrefixForDay(date),
          },
          ProjectionExpression: "#start, #status, expiresAtEpoch",
          ExpressionAttributeNames: { "#start": "start", "#status": "status" },
          ConsistentRead: true,
          ExclusiveStartKey: cursor,
        }),
      );
      for (const item of (page.Items ?? []) as SlotItem[]) {
        if (!isExpiredHold(item, now)) taken.add(item.start);
      }
      cursor = page.LastEvaluatedKey;
    } while (cursor);

    return daySlots(resource, date).map((start) => ({
      start,
      state: startMs(start) <= now.getTime() ? "PAST" : taken.has(start) ? "TAKEN" : "FREE",
    }));
  }

  /**
   * Confirmed bookings for a customer, soonest first. Reads a GSI, which is
   * eventually consistent: a booking confirmed a moment ago may be missing.
   */
  async listForCustomer(customerId: string, limit = 50): Promise<Reservation[]> {
    const out: Reservation[] = [];
    let cursor: Record<string, unknown> | undefined;
    do {
      const page = await this.db.send(
        new QueryCommand({
          TableName: this.tableName,
          IndexName: TABLE.gsi1.name,
          KeyConditionExpression: "GSI1PK = :pk",
          ExpressionAttributeValues: { ":pk": keys.customer(customerId) },
          Limit: limit - out.length,
          ExclusiveStartKey: cursor,
        }),
      );
      for (const item of (page.Items ?? []) as SlotItem[]) out.push(toReservation(item));
      cursor = page.LastEvaluatedKey;
    } while (cursor && out.length < limit);
    return out;
  }

  private confirmCommand(ref: ReservationRef, hash: string, now: Date) {
    return new UpdateCommand({
      TableName: this.tableName,
      Key: keys.slot(ref.resourceId, ref.start),
      UpdateExpression:
        "SET #status = :booked, bookedAt = :nowIso, GSI1PK = customerKey, GSI1SK = :gsk REMOVE #ttl, expiresAt, expiresAtEpoch",
      ConditionExpression: "#status = :held AND secretHash = :hash AND expiresAtEpoch > :now",
      ExpressionAttributeNames: { "#status": "status", "#ttl": TABLE.ttlAttribute },
      ExpressionAttributeValues: {
        ":booked": "BOOKED",
        ":held": "HELD",
        ":hash": hash,
        ":now": now.getTime(),
        ":nowIso": now.toISOString(),
        ":gsk": keys.customerSort(ref.start, ref.resourceId),
      },
      ReturnValues: "ALL_NEW",
    });
  }

  private async getItem(ref: ReservationRef): Promise<SlotItem | undefined> {
    const res = await this.db.send(
      new GetCommand({
        TableName: this.tableName,
        Key: keys.slot(ref.resourceId, ref.start),
        ConsistentRead: true,
      }),
    );
    return res.Item as SlotItem | undefined;
  }
}

function isExpiredHold(item: Pick<SlotItem, "status" | "expiresAtEpoch">, now: Date): boolean {
  return item.status === "HELD" && (item.expiresAtEpoch ?? 0) <= now.getTime();
}

export function toReservation(item: SlotItem): Reservation {
  return {
    resourceId: item.resourceId,
    start: item.start,
    status: item.status,
    customerId: item.customerId,
    createdAt: item.createdAt,
    ...(item.expiresAt ? { expiresAt: item.expiresAt } : {}),
    ...(item.bookedAt ? { bookedAt: item.bookedAt } : {}),
  };
}

