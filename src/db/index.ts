import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { Database } from 'bun:sqlite';
import { z } from 'zod';

const transcriptRoleSchema = z.enum(['user', 'assistant', 'trigger']);
export type TranscriptRole = z.infer<typeof transcriptRoleSchema>;

export type TranscriptEvent = {
  id: number;
  role: TranscriptRole;
  source: string;
  text: string;
  createdAt: number;
};

export type AppDb = {
  raw: Database;
  appendTranscript(role: TranscriptRole, source: string, text: string, now?: number): TranscriptEvent;
  recentTranscript(limit: number): TranscriptEvent[];
  close(): void;
};

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS workspace_snapshots (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  snapshot BLOB NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS transcript_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  role TEXT NOT NULL,
  source TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS reminders (
  id TEXT PRIMARY KEY,
  prompt TEXT NOT NULL,
  schedule_kind TEXT NOT NULL CHECK (schedule_kind IN ('once', 'cron')),
  cron_expr TEXT,
  next_run_at INTEGER NOT NULL,
  last_run_at INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS reminders_due_idx ON reminders (enabled, next_run_at);

CREATE TABLE IF NOT EXISTS kv_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

export function openAppDb(path: string): AppDb {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
  }
  const raw = new Database(path, { create: true });
  raw.exec(SCHEMA);

  const insertTranscriptStmt = raw.query<
    { id: number },
    [string, string, string, number]
  >(
    'INSERT INTO transcript_events (role, source, text, created_at) VALUES (?1, ?2, ?3, ?4) RETURNING id',
  );

  const recentTranscriptStmt = raw.query<
    { id: number; role: string; source: string; text: string; created_at: number },
    [number]
  >(
    'SELECT id, role, source, text, created_at FROM transcript_events ORDER BY id DESC LIMIT ?1',
  );

  return {
    raw,
    appendTranscript(role, source, text, now = Date.now()) {
      const row = insertTranscriptStmt.get(role, source, text, now);
      if (!row) throw new Error('Failed to persist transcript event');
      return { id: row.id, role, source, text, createdAt: now };
    },
    recentTranscript(limit) {
      return recentTranscriptStmt
        .all(limit)
        .reverse()
        .map((row) => ({
          id: row.id,
          role: transcriptRoleSchema.parse(row.role),
          source: row.source,
          text: row.text,
          createdAt: row.created_at,
        }));
    },
    close() {
      raw.close();
    },
  };
}
