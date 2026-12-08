import { createDrizzleAdapter, type DrizzleTableLike } from "@classytic/sqlitekit/adapter";
import { timestampPlugin } from "@classytic/sqlitekit/plugins/timestamp";
import { SqliteRepository } from "@classytic/sqlitekit/repository";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const sqlite = new Database(":memory:");
sqlite.exec(`
  CREATE TABLE payments (
    id TEXT PRIMARY KEY, invoiceId TEXT NOT NULL, amount INTEGER NOT NULL, createdAt TEXT, updatedAt TEXT
  );
`);
const db = drizzle(sqlite);
// A drizzle table is not assignable to DrizzleTableLike under strict tsc.
const tableLike = (t: unknown) => t as DrizzleTableLike;

export const payments = sqliteTable("payments", {
  id: text("id").primaryKey(),
  invoiceId: text("invoiceId").notNull(),
  amount: integer("amount").notNull(),
  createdAt: text("createdAt"),
  updatedAt: text("updatedAt"),
});
export type Payment = { id: string; invoiceId: string; amount: number };
export const paymentRepo = new SqliteRepository<Payment>({
  db,
  table: payments,
  plugins: [timestampPlugin()],
});
export const paymentAdapter = createDrizzleAdapter<Payment>({
  table: tableLike(payments),
  repository: paymentRepo,
});
