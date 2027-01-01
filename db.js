// Zentrale Datenbank (SQLite, in Node eingebaut)
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events(
  id TEXT PRIMARY KEY, home TEXT NOT NULL, away TEXT NOT NULL, league TEXT, ko INTEGER,
  extra TEXT, hidden INTEGER DEFAULT 0, created INTEGER);
CREATE INDEX IF NOT EXISTS events_ko ON events(ko);
CREATE TABLE IF NOT EXISTS aliases(
  provider TEXT, ext_id TEXT, event_id TEXT REFERENCES events(id), PRIMARY KEY(provider, ext_id));
CREATE TABLE IF NOT EXISTS quotes(
  event_id TEXT, book TEXT, market TEXT, provider TEXT, odds TEXT, src_ts INTEGER, seen_ts INTEGER,
  PRIMARY KEY(event_id, book, market));
CREATE TABLE IF NOT EXISTS history(
  id INTEGER PRIMARY KEY, event_id TEXT, book TEXT, market TEXT, provider TEXT, odds TEXT, ts INTEGER);
CREATE INDEX IF NOT EXISTS history_q ON history(event_id, book, market, ts);
CREATE TABLE IF NOT EXISTS review(
  provider TEXT, ext_id TEXT, home TEXT, away TEXT, ko INTEGER, reason TEXT, ts INTEGER, PRIMARY KEY(provider, ext_id));
CREATE TABLE IF NOT EXISTS runs(
  id INTEGER PRIMARY KEY, provider TEXT, league TEXT, ts INTEGER, ok INTEGER, cost INTEGER, remaining INTEGER, msg TEXT);
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT, ts INTEGER);
`;

export function openDb(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
  db.exec(SCHEMA);
  return db;
}

export const tx = (db, fn) => {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
};

export const getMeta = (db, key, maxAgeMs, now = Date.now()) => {
  const r = db.prepare('SELECT value, ts FROM meta WHERE key=?').get(key);
  return r && now - r.ts < maxAgeMs ? JSON.parse(r.value) : null;
};
export const setMeta = (db, key, value, now = Date.now()) =>
  db.prepare('INSERT OR REPLACE INTO meta VALUES(?,?,?)').run(key, JSON.stringify(value), now);
