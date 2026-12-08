import { createDrizzleAdapter, type DrizzleTableLike } from "@classytic/sqlitekit/adapter";
import { timestampPlugin } from "@classytic/sqlitekit/plugins/timestamp";
import { SqliteRepository } from "@classytic/sqlitekit/repository";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";

export const sqlite = new Database(":memory:");
sqlite.exec(`
  CREATE TABLE documents (id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT, createdAt TEXT, updatedAt TEXT);
`);
const db = drizzle(sqlite);
// A drizzle table is not assignable to DrizzleTableLike under strict tsc.
const tableLike = (t: unknown) => t as DrizzleTableLike;

export const documents = sqliteTable("documents", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  body: text("body"),
  createdAt: text("createdAt"),
  updatedAt: text("updatedAt"),
});
export type Doc = { id: string; title: string; body?: string | null };
export const documentRepo = new SqliteRepository<Doc>({
  db,
  table: documents,
  plugins: [timestampPlugin()],
});
export const documentAdapter = createDrizzleAdapter<Doc>({
  table: tableLike(documents),
  repository: documentRepo,
});

/** Every document, oldest first. */
export function allDocuments(): Array<{ id: string; title: string }> {
  return sqlite.prepare("SELECT id, title FROM documents ORDER BY rowid").all() as Array<{
    id: string;
    title: string;
  }>;
}
