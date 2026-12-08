import { afterEach, describe, expect, test } from 'bun:test';
import { openAppDb, type AppDb } from '../db/index.ts';
import { createReminderStore } from './reminders-store.ts';

describe('reminder store (one-shot + recurring cron self-prompts)', () => {
  let db: AppDb;

  afterEach(() => {
    db?.close();
  });

  test('fires one-shot once and advances recurring cron to next schedule', () => {
    db = openAppDb(':memory:');
    const store = createReminderStore(db, 'UTC');
    const baseMs = Date.parse('2027-03-15T08:00:00Z');

    const once = store.scheduleOnce('Stretch your back', '2027-03-15T08:30:00+00:00', baseMs);
    const daily = store.scheduleRecurring(
      'Check Hacker News for new Rust audio projects and save notes silently',
      '0 9 * * *',
      baseMs,
    );

    expect(store.list().map((r) => r.id)).toEqual([once.id, daily.id]);

    // At 08:30, only the one-shot reminder is due.
    const firstDue = store.claimDue(Date.parse('2027-03-15T08:30:00Z'));
    expect(firstDue.map((r) => r.id)).toEqual([once.id]);
    expect(store.list().map((r) => r.id)).toEqual([daily.id]);

    // At 09:00, daily self-prompt fires and reschedules for tomorrow 09:00 UTC.
    const secondDue = store.claimDue(Date.parse('2027-03-15T09:00:00Z'));
    expect(secondDue.map((r) => r.id)).toEqual([daily.id]);
    const remaining = store.list();
    expect(remaining).toHaveLength(1);
    expect(new Date(remaining[0]!.nextRunAt).toISOString()).toBe('2027-03-16T09:00:00.000Z');

    expect(store.cancel(daily.id)).toBe(true);
    expect(store.list()).toHaveLength(0);
  });
});
