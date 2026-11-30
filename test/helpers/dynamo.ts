import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import dynalite from "dynalite";
import { docClient } from "../../src/store/client.js";
import { createLocalTable } from "../../src/store/localTable.js";

/**
 * Integration tests run against a real DynamoDB API implementation, not a
 * mock: DynamoDB Local in CI (DYNAMODB_ENDPOINT), dynalite on a laptop.
 * Both evaluate condition expressions server-side, which is what the
 * double-booking tests depend on.
 */
export async function startDynamo() {
  let endpoint = process.env.DYNAMODB_ENDPOINT;
  let close = async () => {};
  if (!endpoint) {
    const server = dynalite({ createTableMs: 0, deleteTableMs: 0, updateTableMs: 0 });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  }
  const config = { endpoint, region: "us-east-1", credentials: { accessKeyId: "test", secretAccessKey: "test" } };
  const raw = new DynamoDBClient(config);
  return {
    endpoint,
    db: docClient(config),
    /** A fresh table per test keeps tests independent without cleanup. */
    async newTable(): Promise<string> {
      const name = `t-${randomUUID()}`;
      await createLocalTable(raw, name);
      return name;
    },
    close,
  };
}

export const NOW = new Date("2026-12-01T12:00:00Z");
export const at = (iso: string) => new Date(iso);
