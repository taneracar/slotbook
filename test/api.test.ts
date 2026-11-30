import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp, redactPath, type Deps } from "../src/api/app.js";
import { IdempotencyStore, LOCK_MS } from "../src/store/idempotency.js";
import { ReservationStore } from "../src/store/reservations.js";
import { NOW, startDynamo } from "./helpers/dynamo.js";

let dynamo: Awaited<ReturnType<typeof startDynamo>>;
let deps: Deps;
let logs: Record<string, unknown>[];
let clock: Date;

beforeAll(async () => {
  dynamo = await startDynamo();
});
afterAll(() => dynamo.close());
beforeEach(async () => {
  const table = await dynamo.newTable();
  logs = [];
  clock = NOW;
  deps = {
    reservations: new ReservationStore(dynamo.db, table),
    idempotency: new IdempotencyStore(dynamo.db, table),
    now: () => clock,
    log: (e) => logs.push(e),
  };
});

/** Builds the API Gateway HTTP API (payload v2) event the Lambda receives. */
function event(method: string, path: string, opts: { body?: unknown; headers?: Record<string, string>; query?: Record<string, string> } = {}) {
  return {
    version: "2.0",
    routeKey: `${method} ${path}`,
    rawPath: path,
    rawQueryString: new URLSearchParams(opts.query).toString(),
    headers: opts.headers ?? {},
    queryStringParameters: opts.query,
    body: opts.body === undefined ? undefined : typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body),
    isBase64Encoded: false,
    requestContext: { requestId: "req-1", http: { method, path } },
  } as unknown as APIGatewayProxyEventV2;
}

async function call(method: string, path: string, opts: Parameters<typeof event>[2] = {}) {
  const res = (await createApp(deps)(event(method, path, opts))) as APIGatewayProxyStructuredResultV2;
  return { status: res.statusCode!, headers: res.headers ?? {}, body: res.body ? JSON.parse(res.body as string) : undefined };
}

const create = (body: Record<string, unknown>, key = "key-00000001") =>
  call("POST", "/reservations", { body, headers: { "Idempotency-Key": key } });

const BODY = { resourceId: "court-1", start: "2026-12-02T15:00Z", customerId: "alice" };

describe("happy path", () => {
  it("hold -> confirm -> read -> list -> cancel", async () => {
    const held = await create(BODY);
    expect(held.status).toBe(201);
    expect(held.body).toMatchObject({ status: "HELD", start: "2026-12-02T15:00Z", expiresAt: "2026-12-01T12:05:00.000Z" });
    const id = held.body.id as string;

    const confirmed = await call("POST", `/reservations/${id}/confirm`);
    expect(confirmed).toMatchObject({ status: 200, body: { id, status: "BOOKED" } });

    expect(await call("GET", `/reservations/${id}`)).toMatchObject({ status: 200, body: { status: "BOOKED", customerId: "alice" } });
    const list = await call("GET", "/customers/alice/reservations");
    expect(list.body).toMatchObject({ consistency: "eventual", reservations: [{ start: "2026-12-02T15:00Z" }] });

    const avail = await call("GET", "/resources/court-1/availability", { query: { date: "2026-12-02" } });
    expect(avail.body.slots[1]).toEqual({ start: "2026-12-02T15:00Z", state: "TAKEN" });

    expect((await call("DELETE", `/reservations/${id}`)).status).toBe(204);
    expect((await call("GET", `/reservations/${id}`)).status).toBe(404);
  });

  it("lists resources and sets no-store on every JSON response", async () => {
    const res = await call("GET", "/resources");
    expect(res.body.resources.map((r: { id: string }) => r.id)).toEqual(["court-1", "court-2", "studio-a"]);
    expect(res.headers["cache-control"]).toBe("no-store");
  });
});

describe("double booking", () => {
  it("a second customer gets 409 for a held slot", async () => {
    await create(BODY);
    const second = await create({ ...BODY, customerId: "bob" }, "key-bob-0001");
    expect(second).toMatchObject({ status: 409, body: { error: { code: "SLOT_TAKEN" } } });
  });

  it("another spelling of the same instant is still the same slot", async () => {
    await create(BODY);
    const res = await create({ ...BODY, start: "2026-12-02T15:00:00.000Z", customerId: "bob" }, "key-bob-0001");
    expect(res.status).toBe(409);
  });

  it("the hold expires after five minutes and the slot can be held again", async () => {
    const alice = await create(BODY);
    clock = new Date("2026-12-01T12:05:00Z");
    expect((await call("POST", `/reservations/${alice.body.id}/confirm`)).status).toBe(410);
    expect((await call("GET", `/reservations/${alice.body.id}`)).status).toBe(404);
    expect((await create({ ...BODY, customerId: "bob" }, "key-bob-0001")).status).toBe(201);
  });
});

describe("idempotency", () => {
  it("a retried request replays the first response instead of failing with 409", async () => {
    const first = await create(BODY);
    const retry = await create(BODY);
    expect(retry.status).toBe(201);
    expect(retry.body).toEqual(first.body);
    expect(retry.headers["idempotent-replayed"]).toBe("true");
    expect(first.headers["idempotent-replayed"]).toBeUndefined();
  });

  it("a retry with a different spelling of the same start is the same request", async () => {
    const first = await create(BODY);
    const retry = await create({ ...BODY, start: "2026-12-02T15:00:00Z" });
    expect(retry.body.id).toBe(first.body.id);
  });

  it("reusing a key for a different request is rejected", async () => {
    await create(BODY);
    const res = await create({ ...BODY, start: "2026-12-02T16:00Z" });
    expect(res).toMatchObject({ status: 422, body: { error: { code: "IDEMPOTENCY_KEY_REUSED" } } });
  });

  it("keys are scoped per customer", async () => {
    await create(BODY);
    const bob = await create({ ...BODY, customerId: "bob", start: "2026-12-02T16:00Z" });
    expect(bob.status).toBe(201);
  });

  it("a 409 is replayed too, even if the slot frees up later", async () => {
    const alice = await create(BODY);
    expect((await create({ ...BODY, customerId: "bob" }, "key-bob-0001")).status).toBe(409);
    await call("DELETE", `/reservations/${alice.body.id}`);
    expect((await create({ ...BODY, customerId: "bob" }, "key-bob-0001")).status).toBe(409);
    expect((await create({ ...BODY, customerId: "bob" }, "key-bob-0002")).status).toBe(201);
  });

  it("concurrent duplicates create exactly one hold", async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => create(BODY)));
    const created = results.filter((r) => r.status === 201);
    const ids = new Set(created.map((r) => r.body.id));
    expect(ids.size).toBe(1);
    for (const r of results) {
      if (r.status !== 201) expect(r.body.error.code).toBe("REQUEST_IN_PROGRESS");
    }
  });

  it("an unexpected failure releases the key so the retry can succeed", async () => {
    const real = deps.reservations;
    deps.reservations = Object.create(real, { hold: { value: async () => { throw new Error("throttled"); } } });
    const failed = await create(BODY);
    expect(failed).toMatchObject({ status: 500, body: { error: { code: "INTERNAL" } } });
    expect(JSON.stringify(failed.body)).not.toContain("throttled");

    deps.reservations = real;
    expect((await create(BODY)).status).toBe(201);
  });

  it("a crashed request's lock is taken over once its lease runs out", async () => {
    await deps.idempotency.begin("alice", "key-00000001", "will-not-match", NOW);
    expect((await create(BODY)).status).toBe(422); // hash differs: not our request
    await deps.idempotency.abandon("alice", "key-00000001");

    // Simulate a Lambda that claimed the key with this exact request, then died.
    const { createHash } = await import("node:crypto");
    const hash = createHash("sha256").update(JSON.stringify(["court-1", "2026-12-02T15:00Z", "alice"])).digest("hex");
    await deps.idempotency.begin("alice", "key-00000001", hash, NOW);
    expect((await create(BODY)).body.error.code).toBe("REQUEST_IN_PROGRESS");
    clock = new Date(NOW.getTime() + LOCK_MS + 1);
    expect((await create(BODY)).status).toBe(201);
  });
});

describe("validation", () => {
  it.each([
    [{ ...BODY, start: "2026-12-02T15:30Z" }, 422, "NOT_ON_GRID"],
    [{ ...BODY, start: "2026-11-30T15:00Z" }, 422, "IN_PAST"],
    [{ ...BODY, start: "2026-12-02T10:00-05:00" }, 422, "BAD_FORMAT"],
    [{ ...BODY, resourceId: "court-9" }, 404, "UNKNOWN_RESOURCE"],
    [{ ...BODY, resourceId: "Court 1" }, 400, "BAD_REQUEST"],
    [{ ...BODY, customerId: "a/b" }, 400, "BAD_REQUEST"],
    [{ ...BODY, admin: true }, 400, "BAD_REQUEST"],
    [{ resourceId: "court-1" }, 400, "BAD_REQUEST"],
  ])("%j -> %i %s", async (body, status, code) => {
    expect(await create(body)).toMatchObject({ status, body: { error: { code } } });
  });

  it("requires a well-formed Idempotency-Key", async () => {
    expect((await call("POST", "/reservations", { body: BODY })).body.error.code).toBe("IDEMPOTENCY_KEY_REQUIRED");
    expect((await create(BODY, "short")).body.error.code).toBe("IDEMPOTENCY_KEY_REQUIRED");
  });

  it("rejects bad JSON and oversized bodies", async () => {
    expect((await call("POST", "/reservations", { body: "{nope", headers: { "idempotency-key": "key-00000001" } })).status).toBe(400);
    expect((await create({ ...BODY, pad: "x".repeat(5000) })).status).toBe(413);
  });

  it("decodes base64 bodies the way API Gateway sends them", async () => {
    const e = event("POST", "/reservations", { body: Buffer.from(JSON.stringify(BODY)).toString("base64"), headers: { "idempotency-key": "key-00000001" } });
    (e as { isBase64Encoded: boolean }).isBase64Encoded = true;
    expect((await createApp(deps)(e) as APIGatewayProxyStructuredResultV2).statusCode).toBe(201);
  });

  it("bad dates, unknown routes and garbage ids", async () => {
    expect((await call("GET", "/resources/court-1/availability", { query: { date: "2026-02-30" } })).status).toBe(400);
    expect((await call("GET", "/resources/nope/availability", { query: { date: "2026-12-02" } })).status).toBe(404);
    expect((await call("GET", "/reservations/not-an-id")).status).toBe(404);
    expect((await call("POST", "/reservations/not-an-id/confirm")).status).toBe(404);
    expect((await call("PATCH", "/reservations")).status).toBe(404);
    expect((await call("GET", "/customers/a%20b/reservations")).status).toBe(400);
  });
});

describe("logging", () => {
  it("logs one line per request and never the reservation id", async () => {
    const held = await create(BODY);
    await call("POST", `/reservations/${held.body.id}/confirm`);
    expect(logs).toHaveLength(2);
    expect(logs[1]).toMatchObject({ msg: "request", path: "/reservations/{id}/confirm", status: 200, requestId: "req-1" });
    expect(JSON.stringify(logs)).not.toContain(held.body.id);
  });

  it("redactPath only touches reservation paths", () => {
    expect(redactPath("/reservations/abc/confirm")).toBe("/reservations/{id}/confirm");
    expect(redactPath("/customers/alice/reservations")).toBe("/customers/alice/reservations");
  });
});
