/**
 * Single source of truth for the table layout. The CDK stack and the local
 * dev/test table are both built from these constants, and a test compares the
 * synthesized CloudFormation against them so the two cannot drift apart.
 *
 * Single-table design:
 *
 *   PK                      SK                  what
 *   RES#<resourceId>        SLOT#<startIso>     a reservation (HELD or BOOKED) for one slot
 *   IDEM#<customer>#<key>   IDEM                idempotency record for POST /reservations
 *
 * GSI1 is sparse: only BOOKED reservations carry GSI1PK/GSI1SK, so
 * "my bookings" never shows holds that are about to expire.
 *
 *   GSI1PK                  GSI1SK
 *   CUST#<customerId>       <startIso>#<resourceId>
 */
export const TABLE = {
  partitionKey: "PK",
  sortKey: "SK",
  gsi1: { name: "GSI1", partitionKey: "GSI1PK", sortKey: "GSI1SK" },
  /** Epoch seconds. DynamoDB TTL deletes lazily (often minutes, up to days later). */
  ttlAttribute: "ttl",
} as const;

export const keys = {
  slot: (resourceId: string, startIso: string) => ({
    PK: `RES#${resourceId}`,
    SK: `SLOT#${startIso}`,
  }),
  slotPrefixForDay: (date: string) => `SLOT#${date}T`,
  idempotency: (customerId: string, key: string) => ({
    PK: `IDEM#${customerId}#${key}`,
    SK: "IDEM",
  }),
  customer: (customerId: string) => `CUST#${customerId}`,
  customerSort: (startIso: string, resourceId: string) => `${startIso}#${resourceId}`,
};
