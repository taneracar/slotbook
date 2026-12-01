import { DeleteCommand, GetCommand, PutCommand, UpdateCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { isConditionFailure } from "./client.js";
import { TABLE, keys } from "./schema.js";

/** Longer than the Lambda timeout, so a live invocation never loses its lock. */
export const LOCK_MS = 30_000;
export const RECORD_TTL_HOURS = 24;

export type BeginResult =
  | { kind: "started" }
  | { kind: "replay"; statusCode: number; body: unknown }
  | { kind: "in_progress" }
  | { kind: "key_reused" };

interface IdemItem {
  status: "IN_PROGRESS" | "COMPLETED";
  requestHash: string;
  lockUntil: number;
  statusCode?: number;
  body?: string;
}

/**
 * Idempotency for POST /reservations, without transactions:
 *
 * 1. Claim the key with a conditional put (IN_PROGRESS + short lock lease).
 * 2. Do the work.
 * 3. Store the response (COMPLETED), or delete the claim on an unexpected error
 *    so the client's retry can run again.
 *
 * A crash between 1 and 3 leaves a stale lock that the next retry takes over
 * once the lease runs out. Keys are scoped per customer.
 */
export class IdempotencyStore {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {}

  async begin(customerId: string, key: string, requestHash: string, now: Date): Promise<BeginResult> {
    try {
      await this.db.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            ...keys.idempotency(customerId, key),
            status: "IN_PROGRESS",
            requestHash,
            lockUntil: now.getTime() + LOCK_MS,
            [TABLE.ttlAttribute]: Math.ceil(now.getTime() / 1000) + RECORD_TTL_HOURS * 3600,
          },
          ConditionExpression:
            "attribute_not_exists(PK) OR (#status = :inProgress AND lockUntil < :now AND requestHash = :hash)",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: { ":inProgress": "IN_PROGRESS", ":now": now.getTime(), ":hash": requestHash },
        }),
      );
      return { kind: "started" };
    } catch (err) {
      if (!isConditionFailure(err)) throw err;
    }

    const res = await this.db.send(
      new GetCommand({ TableName: this.tableName, Key: keys.idempotency(customerId, key), ConsistentRead: true }),
    );
    const item = res.Item as IdemItem | undefined;
    // Vanished between the two calls (TTL or abandon): ask the client to retry.
    if (!item) return { kind: "in_progress" };
    if (item.requestHash !== requestHash) return { kind: "key_reused" };
    if (item.status === "COMPLETED") {
      return { kind: "replay", statusCode: item.statusCode!, body: JSON.parse(item.body!) };
    }
    return { kind: "in_progress" };
  }

  async complete(customerId: string, key: string, requestHash: string, statusCode: number, body: unknown): Promise<void> {
    await this.db.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: keys.idempotency(customerId, key),
        UpdateExpression: "SET #status = :completed, statusCode = :code, body = :body REMOVE lockUntil",
        ConditionExpression: "#status = :inProgress AND requestHash = :hash",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":completed": "COMPLETED",
          ":inProgress": "IN_PROGRESS",
          ":hash": requestHash,
          ":code": statusCode,
          ":body": JSON.stringify(body),
        },
      }),
    );
  }

  async abandon(customerId: string, key: string): Promise<void> {
    await this.db.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: keys.idempotency(customerId, key),
        ConditionExpression: "#status = :inProgress",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":inProgress": "IN_PROGRESS" },
      }),
    ).catch((err) => {
      if (!isConditionFailure(err)) throw err;
    });
  }
}
