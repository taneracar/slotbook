import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * A reservation id is a bearer capability: it names the slot (so no lookup
 * index is needed) and carries a random secret. Only the SHA-256 of the secret
 * is stored, so read access to the table (or to the change stream) is not
 * enough to confirm or cancel someone else's reservation.
 */
export interface ReservationRef {
  resourceId: string;
  start: string;
  secret: string;
}

const RESOURCE_ID = /^[a-z0-9-]{1,40}$/;

export function newReservationRef(resourceId: string, start: string): ReservationRef {
  return { resourceId, start, secret: randomBytes(18).toString("base64url") };
}

export function encodeReservationId(ref: ReservationRef): string {
  return Buffer.from(`${ref.resourceId}|${ref.start}|${ref.secret}`).toString("base64url");
}

export function decodeReservationId(id: string): ReservationRef | null {
  if (!/^[A-Za-z0-9_-]{10,200}$/.test(id)) return null;
  const parts = Buffer.from(id, "base64url").toString("utf8").split("|");
  if (parts.length !== 3) return null;
  const [resourceId, start, secret] = parts as [string, string, string];
  if (!RESOURCE_ID.test(resourceId) || !/^[A-Za-z0-9_-]{24}$/.test(secret)) return null;
  return { resourceId, start, secret };
}

export function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

export function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function isResourceId(s: string): boolean {
  return RESOURCE_ID.test(s);
}
