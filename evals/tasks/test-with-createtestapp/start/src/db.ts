import { createDrizzleAdapter, type DrizzleTableLike } from "@classytic/sqlitekit/adapter";
import { timestampPlugin } from "@classytic/sqlitekit/plugins/timestamp";
import { SqliteRepository } from "@classytic/sqlitekit/repository";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const sqlite = new Database(":memory:");
sqlite.exec(`
  CREATE TABLE coupons (
    id TEXT PRIMARY KEY, code TEXT NOT NULL, percentOff INTEGER NOT NULL, createdAt TEXT, updatedAt TEXT
  );
`);
const db = drizzle(sqlite);
// A drizzle table is not assignable to DrizzleTableLike under strict tsc.
const tableLike = (t: unknown) => t as DrizzleTableLike;

export const coupons = sqliteTable("coupons", {
  id: text("id").primaryKey(),
  code: text("code").notNull(),
  percentOff: integer("percentOff").notNull(),
  createdAt: text("createdAt"),
  updatedAt: text("updatedAt"),
});
export type Coupon = { id: string; code: string; percentOff: number };
export const couponRepo = new SqliteRepository<Coupon>({
  db,
  table: coupons,
  plugins: [timestampPlugin()],
});
export const couponAdapter = createDrizzleAdapter<Coupon>({
  table: tableLike(coupons),
  repository: couponRepo,
});
