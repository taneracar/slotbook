/**
 * Local development server: the real API handler behind node:http, backed by
 * dynalite (an in-process DynamoDB emulator). No AWS account or Docker needed.
 * Set DYNAMODB_ENDPOINT to use DynamoDB Local instead.
 *
 *   npm run local
 *   curl localhost:3070/resources
 */
import { createServer } from "node:http";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { randomUUID } from "node:crypto";
import { createApp } from "../api/app.js";
import { docClient } from "../store/client.js";
import { IdempotencyStore } from "../store/idempotency.js";
import { createLocalTable } from "../store/localTable.js";
import { ReservationStore } from "../store/reservations.js";

const PORT = Number(process.env.PORT ?? 3070);
const TABLE = "slotbook-local";

let endpoint = process.env.DYNAMODB_ENDPOINT;
if (!endpoint) {
  const { default: dynalite } = await import("dynalite");
  const server = dynalite({ createTableMs: 0, deleteTableMs: 0, updateTableMs: 0 });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

const config = { endpoint, region: "us-east-1", credentials: { accessKeyId: "local", secretAccessKey: "local" } };
await createLocalTable(new DynamoDBClient(config), TABLE).catch((err) => {
  if (err.name !== "ResourceInUseException") throw err;
});
const db = docClient(config);
const app = createApp({
  reservations: new ReservationStore(db, TABLE),
  idempotency: new IdempotencyStore(db, TABLE),
  now: () => new Date(),
  log: (e) => console.log(JSON.stringify(e)),
});

createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const url = new URL(req.url ?? "/", "http://local");
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v;
  const event = {
    version: "2.0",
    routeKey: "$default",
    rawPath: url.pathname,
    rawQueryString: url.search.slice(1),
    headers,
    queryStringParameters: Object.fromEntries(url.searchParams),
    body: Buffer.concat(chunks).toString("utf8"),
    isBase64Encoded: false,
    requestContext: { requestId: randomUUID(), http: { method: req.method ?? "GET", path: url.pathname } },
  } as unknown as APIGatewayProxyEventV2;
  const out = await app(event);
  res.writeHead(out.statusCode ?? 200, out.headers as Record<string, string>);
  res.end(out.body ?? "");
}).listen(PORT, () => console.log(`slotbook local API on http://localhost:${PORT} (DynamoDB at ${endpoint})`));
