# slotbook

A serverless reservation API on **AWS Lambda + DynamoDB + API Gateway (HTTP API) + EventBridge**, defined with the **AWS CDK** in TypeScript.

Customers place a five-minute hold on a time slot (a tennis court, a studio), confirm it, or cancel it. The hard part is **no double booking under concurrency**, done with DynamoDB conditional writes and **no transactions**. It also has **idempotent retries**, cleanup of expired holds, and **domain events from the change stream**.

> **Status: not deployed.** I haven't deployed this to an AWS account yet. Everything below runs and is tested offline: against [dynalite](https://github.com/architect/dynalite) (an in-process DynamoDB emulator) on a laptop, and also against AWS's own [DynamoDB Local](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/DynamoDBLocal.html) in CI. `cdk synth` produces the CloudFormation template without credentials. No AWS cost or latency numbers appear here, because I haven't measured any.

```mermaid
flowchart LR
  C[Client] -->|HTTPS| G[API Gateway<br/>HTTP API, throttled]
  G --> A[ApiFn<br/>Lambda, Node 24, arm64]
  A -->|conditional writes| T[(DynamoDB<br/>single table + GSI1<br/>TTL, PITR)]
  T -->|stream: MODIFY/REMOVE only| S[StreamFn<br/>Lambda]
  S -->|PutEvents| E[EventBridge bus]
  S -.->|after 5 retries| Q[SQS DLQ + alarm]
```

## API

| Method | Path | What |
|---|---|---|
| GET | `/resources` | bookable resources (static catalog) |
| GET | `/resources/{id}/availability?date=YYYY-MM-DD` | each slot that day: `FREE`, `TAKEN` or `PAST` |
| POST | `/reservations` | hold a slot for 5 minutes. **Requires `Idempotency-Key`.** `201`, or `409 SLOT_TAKEN` |
| POST | `/reservations/{id}/confirm` | hold → booking. `410` if the hold expired |
| GET | `/reservations/{id}` | read one reservation |
| DELETE | `/reservations/{id}` | release a hold, or cancel a booking more than 60 min before start |
| GET | `/customers/{id}/reservations` | confirmed bookings, soonest first (eventually consistent) |

```bash
npm ci
npm run local          # API on :3070, backed by in-process dynalite
curl -X POST localhost:3070/reservations -H 'Idempotency-Key: demo-key-001' \
  -d '{"resourceId":"court-1","start":"2026-12-02T15:00Z","customerId":"taner"}'
```

## Design decisions

**One conditional write decides who gets the slot.** The slot start is part of the key (`PK=RES#court-1`, `SK=SLOT#2026-12-02T15:00Z`). A hold is a `PutItem` with the condition `attribute_not_exists(PK) OR (status = HELD AND expiresAtEpoch <= :now)`. DynamoDB checks the condition on the server, so when 25 concurrent requests race, exactly one wins. That case is tested.

**Expired holds are taken over in the write path. Nothing waits for TTL.** TTL deletes items lazily, often minutes later and sometimes much later. So the TTL attribute is only a garbage collector. Correctness comes from `expiresAtEpoch` in the condition and in every read. Confirming a hold `REMOVE`s the TTL attribute. Otherwise TTL would later delete a real booking.

**One canonical form for every timestamp.** `15:00Z`, `15:00:00Z` and `15:00:00.000Z` are the same instant. If they produced different keys, two people could hold "different" slots that are really one. Every input is normalised to `YYYY-MM-DDTHH:MMZ` before it touches a key, and the idempotency hash uses the normalised request too. Non-UTC offsets are rejected rather than converted.

**The reservation id is a capability, and only its hash is stored.** The id encodes `resource|start|random secret`, so it needs no lookup index. The table stores only `sha256(secret)`, and condition expressions compare that hash. Read access to the table, a backup, or the change stream is therefore not enough to confirm or cancel someone else's booking. Ids are also redacted from logs.

**Idempotency without transactions.** `TransactWriteItems` would be cleaner, but the pattern here is a claim-then-complete record (similar to Powertools' idempotency utility), and it works without them. The steps:
1. A conditional `PutItem` claims `IDEM#customer#key` as `IN_PROGRESS` with a 30 s lease. The lease is longer than the Lambda timeout.
2. The hold runs.
3. The response is stored as `COMPLETED` and replayed with an `Idempotent-Replayed: true` header. Both `201` and `409` are stored: the same key means the same request, even if the slot frees up later.
4. On an unexpected error the claim is deleted so the retry can run.

A Lambda that dies between steps leaves a lock. The next retry takes it over once the lease runs out. Reusing a key with a different body returns `422`.

**A sparse GSI for "my bookings".** Only confirmed items get `GSI1PK=CUST#…`, so the index never shows holds that are about to expire. The response says `consistency: "eventual"` because GSIs are eventually consistent.

**Events come from the stream, not from the API.** Writing to the table and publishing to EventBridge from the API would be a dual write: one can fail after the other succeeds. Instead, the stream Lambda turns two transitions into events: `HELD→BOOKED` becomes `ReservationConfirmed`, and a deleted `BOOKED` item becomes `ReservationCancelled`. Details of the stream handling:
- An event-source filter drops `INSERT`s (new holds) before they cost an invocation.
- PutEvents takes at most 10 entries per call, and it can fail *partially* with a 200, so the handler checks every entry.
- On failure the handler returns the **earliest** failed sequence number. Lambda then redelivers from there, so delivery is at-least-once. Each event carries the stream `eventID` so consumers can dedupe.
- Poison batches are bisected, retried 5 times, then sent to an SQS DLQ with an alarm.

**Least-privilege IAM, checked by tests.** The API function can read and write the table but cannot publish events. The stream function can read the stream and publish, but cannot write the table. Tests on the synthesized template assert both.

**One schema, two places.** `src/store/schema.ts` drives both the CDK table and the emulator table. A test compares the synthesized CloudFormation key schema and GSI with the local `CreateTable` input, so local tests can't pass against a table shape that production doesn't have.

**Bundling.** esbuild bundles each Lambda into one minified ESM file with source maps. The AWS SDK goes into the bundle instead of coming from the runtime, so the deployed code runs the same SDK version the tests ran. The runtime is Node 24 on arm64 (Graviton).

## How it was tested

`npm test` runs **83 Vitest tests**:

| File | Tests | Against |
|---|---|---|
| `domain.test.ts` | 18 | pure functions: timestamp normalisation, grid/hours/horizon rules, id encoding and tampering |
| `reservations.test.ts` | 17 | **a real DynamoDB API** (dynalite locally, DynamoDB Local in CI): 25-way concurrent hold race, expired-hold takeover at the exact boundary, forged secrets, cancel cutoff, sparse GSI, nothing secret in a table scan |
| `api.test.ts` | 27 | the HTTP layer with real stores: full lifecycle, alternate timestamp spellings, idempotent replay, key reuse, 10 concurrent duplicates → one hold, crash recovery via lease expiry, an injected failure releasing the key, validation, base64 bodies, log redaction |
| `stream.test.ts` | 10 | stream → events with **hand-built stream records** (labelled as fixtures; the emulators' streams are not wired in): transitions, chunking, partial PutEvents failure, checkpointing, dedupe ids |
| `infra.test.ts` | 10 | CDK `assertions` on the synthesized template: schema drift, TTL/stream/PITR/retention, IAM separation, event-source retry/DLQ/filter config, exact route list, throttling |
| `bundle.test.ts` | 1 | imports the **minified `dist/api/index.mjs`** and runs a hold → confirm → read against the emulator, configured only through env vars the way Lambda runs it |

I checked the tests by breaking the code on purpose. I made 21 deliberate mutations (dropping the hold condition, an off-by-one on expiry, keeping TTL on bookings, skipping the secret check, hashing the raw body for idempotency, a wrong stream checkpoint, giving the API function `events:PutEvents`, a local table without a sort key, and more), and all 21 fail the suite. One mutation first survived: treating any MODIFY as a confirmation. I added a test for it. The suite also passes on Node 22.18 and 24 locally. I curl-checked `npm run local` through the full lifecycle.

CI (`.github/workflows/ci.yml`) runs typecheck, tests and `cdk synth` on Node 22.18 and 24. A second job runs the same tests against the `amazon/dynamodb-local` service container. The CI uploads the synthesized CloudFormation template as an artifact.

## Deploying (needs an AWS account)

```bash
npx cdk bootstrap        # once per account/region
npm run deploy           # bundles, then cdk deploy; prints ApiUrl
npx cdk deploy -c retainData=false   # throwaway stack: table is deleted with it
```

By default the table has deletion protection and `RETAIN`. Deleting the stack keeps the data.

## Honest limits

- **Not deployed.** I haven't seen this run on AWS, and there are no real latency, cold-start or cost numbers. dynalite and DynamoDB Local emulate the API, not DynamoDB's distributed behaviour or throttling.
- **No authentication.** `customerId` comes from the request body. A real version would take it from a JWT authorizer (Cognito or similar) and scope the customer routes to the caller.
- **The booking list has no ids.** Only the hash of the secret is stored, so `/customers/{id}/reservations` can't return cancel links. With auth in place, cancel-by-owner would replace the bearer id for that path.
- **Static catalog, UTC only.** Resources and opening hours live in code, and slots are UTC. Local-time opening hours across DST are out of scope.
- **Stream tests use fixtures**, not a running stream. The retry/bisect/DLQ settings are verified as configuration on the template, not as behaviour.
- **One slot per hold.** There are no multi-slot bookings. Booking two adjacent slots atomically would need `TransactWriteItems`.
- The idempotency record keeps the response (including the reservation id) for 24 h, so it can be replayed. It lives in the same table, under the same IAM boundary as the reservation itself.

## Layout

```
src/domain/     slot rules, catalog, reservation ids (pure)
src/store/      DynamoDB access: reservations, idempotency, schema, local table
src/api/        router + Lambda entry
src/stream/     DynamoDB stream → EventBridge
src/local/      node:http adapter for local dev
infra/          CDK app and stack
scripts/        esbuild bundling
test/           Vitest suites
```
