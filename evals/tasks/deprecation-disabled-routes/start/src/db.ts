import { createDrizzleAdapter, type DrizzleTableLike } from "@classytic/sqlitekit/adapter";
import { timestampPlugin } from "@classytic/sqlitekit/plugins/timestamp";
import { SqliteRepository } from "@classytic/sqlitekit/repository";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";

export const sqlite = new Database(":memory:");
sqlite.exec(`
  CREATE TABLE brands (id TEXT PRIMARY KEY, name TEXT NOT NULL, createdAt TEXT, updatedAt TEXT);
`);
const db = drizzle(sqlite);
// A drizzle table is not assignable to DrizzleTableLike under strict tsc.
const tableLike = (t: unknown) => t as DrizzleTableLike;

export const brands = sqliteTable("brands", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  createdAt: text("createdAt"),
  updatedAt: text("updatedAt"),
});
export type Brand = { id: string; name: string };
export const brandRepo = new SqliteRepository<Brand>({
  db,
  table: brands,
  plugins: [timestampPlugin()],
});
export const brandAdapter = createDrizzleAdapter<Brand>({
  table: tableLike(brands),
  repository: brandRepo,
});
