import { createHash } from "node:crypto";
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { z } from "zod";
import { RESOURCES, findResource } from "../domain/catalog.js";
import { decodeReservationId, isResourceId, type ReservationRef } from "../domain/ids.js";
import { checkSlot, isValidDate } from "../domain/slots.js";
import type { IdempotencyStore } from "../store/idempotency.js";
import type { Reservation, ReservationStore } from "../store/reservations.js";

export interface Deps {
  reservations: ReservationStore;
  idempotency: IdempotencyStore;
  now: () => Date;
  log: (entry: Record<string, unknown>) => void;
}

type Result = APIGatewayProxyStructuredResultV2;

const MAX_BODY_BYTES = 4096;
const CUSTOMER_ID = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,64}$/;

const CreateBody = z
  .object({
    resourceId: z.string().refine(isResourceId, "invalid resourceId"),
    start: z.string().max(40),
    customerId: z.string().regex(CUSTOMER_ID),
  })
  .strict();

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const json = (statusCode: number, body: unknown, headers: Record<string, string> = {}): Result => ({
  statusCode,
  headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  body: JSON.stringify(body),
});

const noContent = (): Result => ({ statusCode: 204, headers: { "cache-control": "no-store" } });

export function createApp(deps: Deps) {
  return async function handle(event: APIGatewayProxyEventV2): Promise<Result> {
    const method = event.requestContext.http.method.toUpperCase();
    const path = event.rawPath.replace(/\/+$/, "") || "/";
    const requestId = event.requestContext.requestId;
    const startedAt = Date.now();
    let res: Result;
    try {
      res = await route(method, path, event, deps);
    } catch (err) {
      if (err instanceof HttpError) {
        res = json(err.status, { error: { code: err.code, message: err.message } });
      } else {
        deps.log({ level: "error", msg: "unhandled", requestId, err: String((err as Error)?.stack ?? err) });
        res = json(500, { error: { code: "INTERNAL", message: "Internal error" } });
      }
    }
    deps.log({ level: "info", msg: "request", requestId, method, path: redactPath(path), status: res.statusCode, ms: Date.now() - startedAt });
    return res;
  };
}

async function route(method: string, path: string, event: APIGatewayProxyEventV2, deps: Deps): Promise<Result> {
  const seg = path.split("/").filter(Boolean).map(decodeURIComponent);

  if (seg[0] === "resources") {
    if (seg.length === 1 && method === "GET") return json(200, { resources: RESOURCES });
    if (seg.length === 3 && seg[2] === "availability" && method === "GET") {
      return availability(seg[1]!, event.queryStringParameters?.date, deps);
    }
  }

  if (seg[0] === "reservations") {
    if (seg.length === 1 && method === "POST") return createReservation(event, deps);
    if (seg.length === 2 && method === "GET") return getReservation(parseRef(seg[1]!), seg[1]!, deps);
    if (seg.length === 2 && method === "DELETE") return cancelReservation(parseRef(seg[1]!), deps);
    if (seg.length === 3 && seg[2] === "confirm" && method === "POST") {
      return confirmReservation(parseRef(seg[1]!), seg[1]!, deps);
    }
  }

  if (seg[0] === "customers" && seg.length === 3 && seg[2] === "reservations" && method === "GET") {
    if (!CUSTOMER_ID.test(seg[1]!)) throw new HttpError(400, "BAD_REQUEST", "invalid customerId");
    const bookings = await deps.reservations.listForCustomer(seg[1]!);
    return json(200, { reservations: bookings, consistency: "eventual" });
  }

  throw new HttpError(404, "NOT_FOUND", "No such route");
}

async function availability(resourceId: string, date: string | undefined, deps: Deps): Promise<Result> {
  const resource = findResource(resourceId);
  if (!resource) throw new HttpError(404, "UNKNOWN_RESOURCE", "Unknown resource");
  if (!date || !isValidDate(date)) throw new HttpError(400, "BAD_REQUEST", "date must be YYYY-MM-DD");
  const slots = await deps.reservations.availability(resource, date, deps.now());
  return json(200, { resourceId, date, slotMinutes: resource.slotMinutes, slots });
}

async function createReservation(event: APIGatewayProxyEventV2, deps: Deps): Promise<Result> {
  const raw = readBody(event);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, "BAD_REQUEST", "body must be JSON");
  }
  const body = CreateBody.safeParse(parsed);
  if (!body.success) {
    throw new HttpError(400, "BAD_REQUEST", body.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  }
  const key = header(event, "idempotency-key");
  if (!key || !IDEMPOTENCY_KEY.test(key)) {
    throw new HttpError(400, "IDEMPOTENCY_KEY_REQUIRED", "Idempotency-Key header (8-64 chars of [A-Za-z0-9_-]) is required");
  }

  const resource = findResource(body.data.resourceId);
  if (!resource) throw new HttpError(404, "UNKNOWN_RESOURCE", "Unknown resource");
  const now = deps.now();
  const slot = checkSlot(resource, body.data.start, now);
  if (!slot.ok) throw new HttpError(422, slot.error, `start rejected: ${slot.error}`);

  const { customerId } = body.data;
  // Hash the normalised request, so "15:00Z" and "15:00:00.000Z" count as the same request.
  const requestHash = sha256(JSON.stringify([resource.id, slot.start, customerId]));
  const begun = await deps.idempotency.begin(customerId, key, requestHash, now);
  switch (begun.kind) {
    case "replay":
      return json(begun.statusCode, begun.body, { "idempotent-replayed": "true" });
    case "in_progress":
      throw new HttpError(409, "REQUEST_IN_PROGRESS", "A request with this Idempotency-Key is still running; retry shortly");
    case "key_reused":
      throw new HttpError(422, "IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was used with a different request");
  }

  let status: number;
  let payload: unknown;
  try {
    const held = await deps.reservations.hold(resource, slot.start, customerId, now);
    if (held.ok) {
      status = 201;
      payload = { id: held.id, resourceId: resource.id, start: slot.start, status: "HELD", customerId, expiresAt: held.expiresAt };
    } else {
      status = 409;
      payload = { error: { code: "SLOT_TAKEN", message: "That slot is already held or booked" } };
    }
  } catch (err) {
    await deps.idempotency.abandon(customerId, key);
    throw err;
  }
  await deps.idempotency.complete(customerId, key, requestHash, status, payload);
  return json(status, payload);
}

async function getReservation(ref: ReservationRef, id: string, deps: Deps): Promise<Result> {
  const found = await deps.reservations.get(ref, deps.now());
  if (!found) throw new HttpError(404, "NOT_FOUND", "No such reservation");
  return json(200, view(id, found));
}

async function confirmReservation(ref: ReservationRef, id: string, deps: Deps): Promise<Result> {
  const res = await deps.reservations.confirm(ref, deps.now());
  if (res.ok) return json(200, view(id, res.reservation));
  if (res.error === "HOLD_EXPIRED") throw new HttpError(410, "HOLD_EXPIRED", "The hold expired before it was confirmed");
  throw new HttpError(404, "NOT_FOUND", "No such reservation");
}

async function cancelReservation(ref: ReservationRef, deps: Deps): Promise<Result> {
  const res = await deps.reservations.cancel(ref, deps.now());
  if (res.ok) return noContent();
  if (res.error === "TOO_LATE") throw new HttpError(409, "TOO_LATE", "Bookings cannot be cancelled this close to the start");
  throw new HttpError(404, "NOT_FOUND", "No such reservation");
}

function parseRef(id: string): ReservationRef {
  const ref = decodeReservationId(id);
  if (!ref) throw new HttpError(404, "NOT_FOUND", "No such reservation");
  return ref;
}

const view = (id: string, r: Reservation) => ({ id, ...r });

function readBody(event: APIGatewayProxyEventV2): string {
  const raw = event.body ?? "";
  const text = event.isBase64Encoded ? Buffer.from(raw, "base64").toString("utf8") : raw;
  if (Buffer.byteLength(text) > MAX_BODY_BYTES) throw new HttpError(413, "TOO_LARGE", "Body too large");
  return text;
}

function header(event: APIGatewayProxyEventV2, name: string): string | undefined {
  for (const [k, v] of Object.entries(event.headers ?? {})) if (k.toLowerCase() === name) return v;
  return undefined;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** Reservation ids are bearer secrets: never write them to logs. */
export function redactPath(path: string): string {
  return path.replace(/^\/reservations\/[^/]+/, "/reservations/{id}");
}

