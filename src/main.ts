import { loadConfig } from './config.ts';
import { openAppDb } from './db/index.ts';
import { MiniClient } from './mini/client.ts';
import { createPersistentSandbox } from './sandbox/index.ts';
import { createReminderStore } from './tools/reminders-store.ts';
import { createWebSearch } from './tools/search.ts';

async function main() {
  const config = loadConfig();
  const db = openAppDb(config.paths.appDb);
  const sandbox = createPersistentSandbox(db);
  const reminders = createReminderStore(db, config.timezone);
  const webSearch = createWebSearch(config.search);

  const mini = new MiniClient({
    host: config.mini.host,
    port: config.mini.port,
    onConnectionChange(connected) {
      console.log(`[mini] ${connected ? 'connected' : 'disconnected'} (${config.mini.host}:${config.mini.port})`);
    },
    onEvent(event) {
      console.log('[mini] event:', JSON.stringify(event));
    },
  });

  console.log('[miku] Base runtime initialized:', {
    provider: config.llm.provider,
    model: config.llm.model,
    search: webSearch ? config.search.provider : 'disabled',
    pendingReminders: reminders.list().length,
    hasAgentMd: Boolean(await sandbox.readAgentFile()),
  });

  mini.start();

  function shutdown() {
    console.log('[miku] shutting down');
    mini.setLed('idle');
    mini.close();
    db.close();
    process.exit(0);
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

await main();
