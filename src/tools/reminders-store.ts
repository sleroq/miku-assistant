import { CronExpressionParser } from 'cron-parser';
import { z } from 'zod';
import type { AppDb } from '../db/index.ts';

const isoDateTime = z.iso.datetime({ offset: true });

export type ReminderRecord = {
  id: string;
  prompt: string;
  scheduleKind: 'once' | 'cron';
  cronExpr: string | null;
  nextRunAt: number;
  lastRunAt: number | null;
  enabled: boolean;
  createdAt: number;
};

type ReminderRow = {
  id: string;
  prompt: string;
  schedule_kind: 'once' | 'cron';
  cron_expr: string | null;
  next_run_at: number;
  last_run_at: number | null;
  enabled: number;
  created_at: number;
};

function mapRow(row: ReminderRow): ReminderRecord {
  return {
    id: row.id,
    prompt: row.prompt,
    scheduleKind: row.schedule_kind,
    cronExpr: row.cron_expr,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
  };
}

export function nextCronMs(cronExpr: string, timezone: string, fromMs: number): number {
  const expr = CronExpressionParser.parse(cronExpr, {
    currentDate: new Date(fromMs),
    tz: timezone,
  });
  return expr.next().toDate().getTime();
}

export function createReminderStore(db: AppDb, timezone: string) {
  const insertStmt = db.raw.query<
    unknown,
    [string, string, string, string | null, number, number]
  >(
    'INSERT INTO reminders (id, prompt, schedule_kind, cron_expr, next_run_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)',
  );
  const listStmt = db.raw.query<ReminderRow, []>(
    'SELECT * FROM reminders WHERE enabled = 1 ORDER BY next_run_at ASC',
  );
  const cancelStmt = db.raw.query<{ id: string }, [string]>(
    'UPDATE reminders SET enabled = 0 WHERE id = ?1 AND enabled = 1 RETURNING id',
  );
  const dueStmt = db.raw.query<ReminderRow, [number]>(
    'SELECT * FROM reminders WHERE enabled = 1 AND next_run_at <= ?1 ORDER BY next_run_at ASC',
  );
  const advanceStmt = db.raw.query<unknown, [number, number, number, string]>(
    'UPDATE reminders SET last_run_at = ?1, next_run_at = ?2, enabled = ?3 WHERE id = ?4',
  );

  function newId(): string {
    return `rem_${crypto.randomUUID().slice(0, 8)}`;
  }

  return {
    scheduleOnce(prompt: string, dueAtIso: string, now = Date.now()): ReminderRecord {
      const clean = prompt.trim();
      if (!clean) throw new Error('Reminder prompt must not be empty');
      const parsed = isoDateTime.safeParse(dueAtIso);
      if (!parsed.success) {
        throw new Error('dueAt must be an ISO 8601 timestamp with UTC offset');
      }
      const nextRunAt = Date.parse(parsed.data);
      if (!Number.isFinite(nextRunAt) || nextRunAt <= now) {
        throw new Error('dueAt must be in the future');
      }
      const id = newId();
      insertStmt.run(id, clean, 'once', null, nextRunAt, now);
      return {
        id,
        prompt: clean,
        scheduleKind: 'once',
        cronExpr: null,
        nextRunAt,
        lastRunAt: null,
        enabled: true,
        createdAt: now,
      };
    },

    scheduleRecurring(prompt: string, cronExpr: string, now = Date.now()): ReminderRecord {
      const clean = prompt.trim();
      if (!clean) throw new Error('Reminder prompt must not be empty');
      const trimmedCron = cronExpr.trim();
      const nextRunAt = nextCronMs(trimmedCron, timezone, now);
      const id = newId();
      insertStmt.run(id, clean, 'cron', trimmedCron, nextRunAt, now);
      return {
        id,
        prompt: clean,
        scheduleKind: 'cron',
        cronExpr: trimmedCron,
        nextRunAt,
        lastRunAt: null,
        enabled: true,
        createdAt: now,
      };
    },

    list(): ReminderRecord[] {
      return listStmt.all().map(mapRow);
    },

    cancel(id: string): boolean {
      return cancelStmt.get(id) !== null;
    },

    claimDue(now = Date.now()): ReminderRecord[] {
      const claimed: ReminderRecord[] = [];
      const tx = db.raw.transaction(() => {
        for (const row of dueStmt.all(now)) {
          const record = mapRow(row);
          if (record.scheduleKind === 'cron' && record.cronExpr) {
            const nextAt = nextCronMs(record.cronExpr, timezone, now);
            advanceStmt.run(now, nextAt, 1, record.id);
          } else {
            advanceStmt.run(now, record.nextRunAt, 0, record.id);
          }
          claimed.push(record);
        }
      });
      tx();
      return claimed;
    },
  };
}

export type ReminderStore = ReturnType<typeof createReminderStore>;
