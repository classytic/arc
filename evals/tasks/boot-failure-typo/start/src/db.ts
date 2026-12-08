import { createDrizzleAdapter, type DrizzleTableLike } from "@classytic/sqlitekit/adapter";
import { timestampPlugin } from "@classytic/sqlitekit/plugins/timestamp";
import { SqliteRepository } from "@classytic/sqlitekit/repository";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const sqlite = new Database(":memory:");
sqlite.exec(`
  CREATE TABLE products (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, price INTEGER NOT NULL, createdAt TEXT, updatedAt TEXT
  );
`);
const db = drizzle(sqlite);
// A drizzle table is not assignable to DrizzleTableLike under strict tsc.
const tableLike = (t: unknown) => t as DrizzleTableLike;

export const products = sqliteTable("products", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  price: integer("price").notNull(),
  createdAt: text("createdAt"),
  updatedAt: text("updatedAt"),
});
export type Product = { id: string; name: string; price: number };
export const productRepo = new SqliteRepository<Product>({
  db,
  table: products,
  plugins: [timestampPlugin()],
});
export const productAdapter = createDrizzleAdapter<Product>({
  table: tableLike(products),
  repository: productRepo,
});
