import { createApp } from "./app.js";
import { docClient } from "../store/client.js";
import { IdempotencyStore } from "../store/idempotency.js";
import { ReservationStore } from "../store/reservations.js";

const tableName = process.env.TABLE_NAME;
if (!tableName) throw new Error("TABLE_NAME is not set");

// Created once per execution environment and reused across warm invocations.
const db = docClient();

export const handler = createApp({
  reservations: new ReservationStore(db, tableName),
  idempotency: new IdempotencyStore(db, tableName),
  now: () => new Date(),
  log: (entry) => console.log(JSON.stringify(entry)),
});
