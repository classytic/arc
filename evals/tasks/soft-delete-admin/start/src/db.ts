import { createDrizzleAdapter, type DrizzleTableLike } from "@classytic/sqlitekit/adapter";
import { softDeletePlugin } from "@classytic/sqlitekit/plugins/soft-delete";
import { timestampPlugin } from "@classytic/sqlitekit/plugins/timestamp";
import { SqliteRepository } from "@classytic/sqlitekit/repository";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";

export const sqlite = new Database(":memory:");
sqlite.exec(`
  CREATE TABLE authors (id TEXT PRIMARY KEY, name TEXT NOT NULL, createdAt TEXT, updatedAt TEXT);
  CREATE TABLE articles (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT,
    deletedAt TEXT, createdAt TEXT, updatedAt TEXT
  );
`);
const db = drizzle(sqlite);
// A drizzle table is not assignable to DrizzleTableLike under strict tsc.
const tableLike = (t: unknown) => t as DrizzleTableLike;

export const authors = sqliteTable("authors", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  createdAt: text("createdAt"),
  updatedAt: text("updatedAt"),
});
export type Author = { id: string; name: string };
export const authorRepo = new SqliteRepository<Author>({
  db,
  table: authors,
  plugins: [timestampPlugin()],
});
export const authorAdapter = createDrizzleAdapter<Author>({
  table: tableLike(authors),
  repository: authorRepo,
});

export const articles = sqliteTable("articles", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  body: text("body"),
  deletedAt: text("deletedAt"),
  createdAt: text("createdAt"),
  updatedAt: text("updatedAt"),
});
export type Article = { id: string; title: string; body?: string; deletedAt?: string | null };
export const articleRepo = new SqliteRepository<Article>({
  db,
  table: articles,
  plugins: [timestampPlugin(), softDeletePlugin()],
});
export const articleAdapter = createDrizzleAdapter<Article>({
  table: tableLike(articles),
  repository: articleRepo,
});
