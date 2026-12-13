// A store in one SQLite file, with the same calls as server/kv.cjs (get, set, del, list). For one server that
// must not lose a write: every set is on disk when it returns (WAL, synchronous=FULL), and only what changed is
// written, where the JSON file store rewrites the whole file.
//
//   const { sqliteKv } = require("yenrail/kv-sqlite");
//   const kv = sqliteKv("./data/yenrail.db");
//   createCheckout({ ..., store: scoped(kv, "shop:") });      // or createHosted({ kv })
//
// It uses node:sqlite, which ships with Node 22.5 and later (no dependency to install). For several servers, or a
// database your company already backs up, use server/kv-postgres.cjs.
"use strict";
const fs = require("node:fs");
const path = require("node:path");

/** The end of the range of ids that start with prefix: every id is ASCII, and this sorts after all of ASCII. */
const END = "\u{10FFFF}";

function sqliteKv(file) {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require("node:sqlite"));
  } catch (e) {
    throw new Error("sqliteKv needs Node 22.5 or later (node:sqlite). Use fileKv or postgresKv instead");
  }
  if (file !== ":memory:") {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    if (!fs.existsSync(file)) fs.closeSync(fs.openSync(file, "a", 0o600)); // the owner only: it holds sign-ins and settings
  }
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;");
  db.exec("CREATE TABLE IF NOT EXISTS kv (id TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL) WITHOUT ROWID");
  const q = {
    get: db.prepare("SELECT value FROM kv WHERE id = ?"),
    set: db.prepare("INSERT INTO kv (id, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"),
    del: db.prepare("DELETE FROM kv WHERE id = ?"),
    all: db.prepare("SELECT value FROM kv ORDER BY id"),
    range: db.prepare("SELECT value FROM kv WHERE id >= ? AND id < ? ORDER BY id"),
  };
  return {
    get(id) {
      const row = q.get.get(String(id));
      return row ? JSON.parse(row.value) : null;
    },
    set(id, v) {
      q.set.run(String(id), JSON.stringify(v), Date.now());
    },
    del(id) {
      q.del.run(String(id));
    },
    list(prefix = "") {
      const rows = prefix ? q.range.all(String(prefix), String(prefix) + END) : q.all.all();
      return rows.map((r) => JSON.parse(r.value));
    },
    /** A copy of the whole database in one file, safe to take while the server runs (for backups). */
    backup(to) {
      db.exec(`VACUUM INTO '${String(to).replace(/'/g, "''")}'`);
    },
    flush() {},
    close() {
      db.close();
    },
  };
}

module.exports = { sqliteKv };
