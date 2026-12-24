import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { applySchemaDdl } from "../db/ddl.ts";

function columnsOf(db: Database.Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
}

describe("applySchemaDdl column migrations", () => {
  it("adds the media columns to a messages table created before they existed", () => {
    const db = new Database(":memory:");
    db.exec(
      `CREATE TABLE messages (id TEXT, chat_jid TEXT, sender TEXT, content TEXT, timestamp TEXT,
        is_from_me INTEGER, PRIMARY KEY (id, chat_jid));`,
    );

    applySchemaDdl(db);

    expect(columnsOf(db, "messages")).toEqual(
      expect.arrayContaining(["media_type", "file_length", "media_object_key"]),
    );
  });

  it("runs again on an up-to-date database without error", () => {
    const db = new Database(":memory:");
    applySchemaDdl(db);
    expect(() => applySchemaDdl(db)).not.toThrow();
    expect(columnsOf(db, "webhook_subscriptions")).toContain("include_from_me");
  });

  it("stops on a real failure instead of leaving the schema short", () => {
    const db = new Database(":memory:");
    db.exec(
      `CREATE TABLE messages (id TEXT, chat_jid TEXT, sender TEXT, content TEXT, timestamp TEXT,
        is_from_me INTEGER, PRIMARY KEY (id, chat_jid));`,
    );
    applySchemaDdl(db);
    db.exec("ALTER TABLE messages DROP COLUMN media_object_key;");
    db.pragma("query_only = ON");

    expect(() => applySchemaDdl(db)).toThrow();
  });
});
