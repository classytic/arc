import { createDrizzleAdapter, type DrizzleTableLike } from "@classytic/sqlitekit/adapter";
import { timestampPlugin } from "@classytic/sqlitekit/plugins/timestamp";
import { SqliteRepository } from "@classytic/sqlitekit/repository";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const sqlite = new Database(":memory:");
sqlite.exec(`
  CREATE TABLE tickets (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, priority TEXT NOT NULL,
    hours INTEGER, createdAt TEXT, updatedAt TEXT
  );
`);
const db = drizzle(sqlite);
// A drizzle table is not assignable to DrizzleTableLike under strict tsc.
const tableLike = (t: unknown) => t as DrizzleTableLike;

export const tickets = sqliteTable("tickets", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  priority: text("priority").notNull(),
  hours: integer("hours"),
  createdAt: text("createdAt"),
  updatedAt: text("updatedAt"),
});
export type Ticket = {
  id: string;
  title: string;
  priority: "low" | "normal" | "urgent";
  hours?: number | null;
};
export const ticketRepo = new SqliteRepository<Ticket>({
  db,
  table: tickets,
  plugins: [timestampPlugin()],
});
export const ticketAdapter = createDrizzleAdapter<Ticket>({
  table: tableLike(tickets),
  repository: ticketRepo,
});
