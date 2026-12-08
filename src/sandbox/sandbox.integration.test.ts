import { afterEach, describe, expect, test } from 'bun:test';
import { openAppDb, type AppDb } from '../db/index.ts';
import { createPersistentSandbox } from './index.ts';

describe('persistent fake-FS sandbox', () => {
  let db: AppDb;

  afterEach(() => {
    db?.close();
  });

  test('persists files, agent.md, and js-exec outputs across executions without host access', async () => {
    db = openAppDb(':memory:');
    const sandbox = createPersistentSandbox(db);

    const writeRes = await sandbox.execute(
      `printf 'favorite color: teal\\n' > ~/memory.md && printf 'Always stay sharp.\\n' > ~/agent.md`,
    );
    expect(writeRes.exitCode).toBe(0);
    expect(await sandbox.readAgentFile()).toBe('Always stay sharp.');

    const jsRes = await sandbox.execute(
      `js-exec -c "const fs = require('fs'); const s = fs.readFileSync('/home/user/memory.md', 'utf8').trim(); fs.writeFileSync('/home/user/computed.txt', s.toUpperCase()); console.log(s);"`,
    );
    expect(jsRes.exitCode).toBe(0);
    expect(jsRes.stdout.trim()).toBe('favorite color: teal');

    // Fresh sandbox instance backed by the same SQLite DB reads the persisted files.
    const reloaded = createPersistentSandbox(db);
    const readRes = await reloaded.execute('cat ~/computed.txt');
    expect(readRes.exitCode).toBe(0);
    expect(readRes.stdout.trim()).toBe('FAVORITE COLOR: TEAL');
    expect(await reloaded.readAgentFile()).toBe('Always stay sharp.');
  });
});
