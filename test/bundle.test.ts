import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startDynamo } from "./helpers/dynamo.js";

/*
 * Smoke test of the artifact that would actually be deployed: the minified
 * dist/api/index.mjs, configured only through environment variables, the way
 * Lambda runs it. The SDK is pointed at the local emulator with the standard
 * AWS_ENDPOINT_URL_DYNAMODB variable; the code itself has no test hooks.
 */
let dynamo: Awaited<ReturnType<typeof startDynamo>>;
let handler: (e: unknown) => Promise<{ statusCode: number; body: string }>;

beforeAll(async () => {
  dynamo = await startDynamo();
  Object.assign(process.env, {
    TABLE_NAME: await dynamo.newTable(),
    AWS_ENDPOINT_URL_DYNAMODB: dynamo.endpoint,
    AWS_REGION: "us-east-1",
    AWS_ACCESS_KEY_ID: "test",
    AWS_SECRET_ACCESS_KEY: "test",
  });
  ({ handler } = await import(pathToFileURL(resolve("dist/api/index.mjs")).href));
});
afterAll(() => dynamo.close());

const ev = (method: string, path: string, body?: unknown) => ({
  version: "2.0",
  rawPath: path,
  headers: { "idempotency-key": "bundle-test-1" },
  body: body ? JSON.stringify(body) : undefined,
  isBase64Encoded: false,
  requestContext: { requestId: "smoke", http: { method, path } },
});

describe("bundled API Lambda", () => {
  it("serves requests against DynamoDB", async () => {
    const start = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10) + "T15:00Z";
    const held = await handler(ev("POST", "/reservations", { resourceId: "court-1", start, customerId: "smoke" }));
    expect(held.statusCode).toBe(201);
    const { id } = JSON.parse(held.body);
    expect((await handler(ev("POST", `/reservations/${id}/confirm`))).statusCode).toBe(200);
    expect(JSON.parse((await handler(ev("GET", `/reservations/${id}`))).body).status).toBe("BOOKED");
  });
});
