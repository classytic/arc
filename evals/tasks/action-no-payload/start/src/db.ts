import { createDrizzleAdapter, type DrizzleTableLike } from "@classytic/sqlitekit/adapter";
import { timestampPlugin } from "@classytic/sqlitekit/plugins/timestamp";
import { SqliteRepository } from "@classytic/sqlitekit/repository";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const sqlite = new Database(":memory:");
sqlite.exec(`
  CREATE TABLE projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0,
    createdAt TEXT, updatedAt TEXT
  );
`);
const db = drizzle(sqlite);
// A drizzle table is not assignable to DrizzleTableLike under strict tsc.
const tableLike = (t: unknown) => t as DrizzleTableLike;

export const projects = sqliteTable("projects", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  archived: integer("archived", { mode: "boolean" }).notNull().default(false),
  createdAt: text("createdAt"),
  updatedAt: text("updatedAt"),
});
export type Project = { id: string; name: string; archived?: boolean };
export const projectRepo = new SqliteRepository<Project>({
  db,
  table: projects,
  plugins: [timestampPlugin()],
});
export const projectAdapter = createDrizzleAdapter<Project>({
  table: tableLike(projects),
  repository: projectRepo,
});
