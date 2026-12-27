import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "./config.ts";

fs.mkdirSync(config.dataDir, { recursive: true });

export const db = new DatabaseSync(path.join(config.dataDir, "pclock.db"));

db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA foreign_keys = ON");
db.exec("PRAGMA busy_timeout = 5000");

const migrations: string[] = [
  /* 1: initial schema */ `
  CREATE TABLE users (
    id            INTEGER PRIMARY KEY,
    username      TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    totp_secret   TEXT,
    totp_pending  TEXT,
    created_at    INTEGER NOT NULL
  );

  CREATE TABLE sessions (
    id         TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    last_seen  INTEGER NOT NULL,
    ip         TEXT,
    user_agent TEXT
  );

  CREATE TABLE api_tokens (
    id         INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    token_hash TEXT UNIQUE NOT NULL,
    prefix     TEXT NOT NULL,
    scopes     TEXT NOT NULL,
    device_ids TEXT,
    created_at INTEGER NOT NULL,
    last_used  INTEGER
  );

  CREATE TABLE devices (
    id             TEXT PRIMARY KEY,
    name           TEXT NOT NULL,
    key_hash       TEXT UNIQUE NOT NULL,
    hostname       TEXT,
    os             TEXT,
    version        TEXT,
    capabilities   TEXT,
    created_at     INTEGER NOT NULL,
    last_seen      INTEGER,
    last_ip        TEXT,
    last_telemetry TEXT
  );

  CREATE TABLE pairing (
    id              TEXT PRIMARY KEY,
    code            TEXT NOT NULL,
    poll_token_hash TEXT NOT NULL,
    hostname        TEXT,
    ip              TEXT,
    status          TEXT NOT NULL,
    device_id       TEXT,
    device_key      TEXT,
    created_at      INTEGER NOT NULL,
    expires_at      INTEGER NOT NULL
  );

  CREATE TABLE metrics (
    device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    ts        INTEGER NOT NULL,
    cpu       REAL,
    mem_used  INTEGER,
    mem_total INTEGER,
    temp      REAL,
    battery   REAL
  );
  CREATE INDEX metrics_device_ts ON metrics(device_id, ts);

  CREATE TABLE audit (
    id        INTEGER PRIMARY KEY,
    ts        INTEGER NOT NULL,
    actor     TEXT NOT NULL,
    ip        TEXT,
    action    TEXT NOT NULL,
    device_id TEXT,
    -- Name at the time of the event, so entries stay readable after a device is deleted.
    device_name TEXT,
    detail    TEXT
  );
  CREATE INDEX audit_ts ON audit(ts);
  `,
];

function migrate() {
  const { user_version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
  for (let v = user_version; v < migrations.length; v++) {
    db.exec("BEGIN");
    try {
      db.exec(migrations[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
}

migrate();

export function tx<T>(fn: () => T): T {
  db.exec("BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
