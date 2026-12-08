import { gunzipSync, gzipSync } from 'node:zlib';
import { Bash, InMemoryFs } from 'just-bash';
import { z } from 'zod';
import type { AppDb } from '../db/index.ts';

export const AGENT_FILE_PATH = '/home/user/agent.md';
const AGENT_FILE_LIMIT = 8_000;
const CONTENT_LIMIT_BYTES = 25_000_000;
const ENTRY_LIMIT = 10_000;
const DEFAULT_TIMEOUT_MS = 30_000;

const entrySchema = z.object({
  path: z.string().startsWith('/'),
  mode: z.number().int(),
  mtime: z.string(),
  type: z.enum(['directory', 'file', 'symlink', 'link']),
  content: z.string().optional(),
});
const snapshotSchema = z.array(entrySchema).max(ENTRY_LIMIT);
type FsEntry = z.infer<typeof entrySchema>;

export type SandboxResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

export type PersistentSandbox = {
  readAgentFile(): Promise<string | undefined>;
  execute(command: string, timeoutMs?: number): Promise<SandboxResult>;
  reset(): Promise<void>;
};

function extractAgentFile(entries: readonly FsEntry[] | undefined): string | undefined {
  const file = entries?.find((entry) => entry.path === AGENT_FILE_PATH);
  if (file?.type !== 'file' || !file.content) return undefined;
  const text = Buffer.from(file.content, 'base64').toString('utf8').trim();
  if (!text) return undefined;
  return text.length > AGENT_FILE_LIMIT
    ? `${text.slice(0, AGENT_FILE_LIMIT)}\n[agent.md truncated]`
    : text;
}

async function takeSnapshot(fs: InMemoryFs): Promise<FsEntry[]> {
  const paths = fs
    .getAllPaths()
    .filter((p) => p !== '/')
    .sort();
  if (paths.length > ENTRY_LIMIT) throw new Error('Sandbox file count limit exceeded');

  const entries: FsEntry[] = [];
  const identities = new Map<string, string>();
  for (const path of paths) {
    const stat = await fs.lstat(path);
    const common = { path, mode: stat.mode, mtime: stat.mtime.toISOString() };
    if (stat.isDirectory) {
      entries.push({ ...common, type: 'directory' });
    } else if (stat.isSymbolicLink) {
      entries.push({ ...common, type: 'symlink', content: await fs.readlink(path) });
    } else if (stat.isFile) {
      const existing = stat.identity && identities.get(stat.identity);
      if (existing) {
        entries.push({ ...common, type: 'link', content: existing });
      } else {
        if (stat.identity) identities.set(stat.identity, path);
        entries.push({
          ...common,
          type: 'file',
          content: Buffer.from(await fs.readFileBuffer(path)).toString('base64'),
        });
      }
    }
  }
  return entries;
}

async function restoreSnapshot(fs: InMemoryFs, entries: readonly FsEntry[]): Promise<void> {
  for (const name of await fs.readdir('/')) {
    await fs.rm(`/${name}`, { recursive: true });
  }
  const directories: FsEntry[] = [];
  for (const entry of entries) {
    if (entry.type === 'directory') {
      await fs.mkdir(entry.path);
      directories.push(entry);
    } else if (entry.type === 'symlink') {
      await fs.symlink(entry.content!, entry.path);
    } else if (entry.type === 'link') {
      await fs.link(entry.content!, entry.path);
    } else {
      await fs.writeFile(entry.path, Buffer.from(entry.content!, 'base64'));
    }
    if (entry.type !== 'symlink' && entry.type !== 'directory') {
      await fs.chmod(entry.path, entry.mode);
      const time = new Date(entry.mtime);
      await fs.utimes(entry.path, time, time);
    }
  }
  for (let i = directories.length - 1; i >= 0; i--) {
    const entry = directories[i]!;
    await fs.chmod(entry.path, entry.mode);
    const time = new Date(entry.mtime);
    await fs.utimes(entry.path, time, time);
  }
}

export function createPersistentSandbox(db: AppDb): PersistentSandbox {
  let queue: Promise<unknown> = Promise.resolve();
  let agentFileCache: string | undefined;
  let agentFileLoaded = false;

  const selectStmt = db.raw.query<{ snapshot: Uint8Array }, []>(
    'SELECT snapshot FROM workspace_snapshots WHERE id = 1',
  );
  const upsertStmt = db.raw.query<unknown, [Uint8Array, number]>(
    'INSERT INTO workspace_snapshots (id, snapshot, updated_at) VALUES (1, ?1, ?2) ON CONFLICT(id) DO UPDATE SET snapshot = excluded.snapshot, updated_at = excluded.updated_at',
  );
  const deleteStmt = db.raw.query('DELETE FROM workspace_snapshots WHERE id = 1');

  function serialized<T>(work: () => Promise<T>): Promise<T> {
    const next = queue.catch(() => {}).then(work);
    queue = next;
    return next;
  }

  function loadSnapshot(): FsEntry[] | undefined {
    const row = selectStmt.get();
    if (!row) return undefined;
    const json = gunzipSync(row.snapshot).toString('utf8');
    return snapshotSchema.parse(JSON.parse(json));
  }

  return {
    async readAgentFile() {
      if (agentFileLoaded) return agentFileCache;
      return serialized(async () => {
        if (agentFileLoaded) return agentFileCache;
        agentFileCache = extractAgentFile(loadSnapshot());
        agentFileLoaded = true;
        return agentFileCache;
      });
    },

    execute(command, timeoutMs = DEFAULT_TIMEOUT_MS) {
      return serialized(async () => {
        const fs = new InMemoryFs({}, { maxTotalBytes: CONTENT_LIMIT_BYTES });
        const bash = new Bash({
          fs,
          javascript: true,
          executionLimits: { maxExecutionTimeMs: timeoutMs },
        });

        const existing = loadSnapshot();
        let beforeJson: string | undefined;
        if (existing) {
          await restoreSnapshot(fs, existing);
          beforeJson = JSON.stringify(existing);
        } else {
          await takeSnapshot(fs);
        }

        let result: SandboxResult;
        try {
          const out = await bash.exec(command);
          result = { stdout: out.stdout, stderr: out.stderr, exitCode: out.exitCode };
        } catch (error) {
          if (
            !(error instanceof Error) ||
            (!error.message.startsWith('ENOSPC:') && !error.message.startsWith('EROFS:'))
          ) {
            throw error;
          }
          result = { stdout: '', stderr: `${error.message}\n`, exitCode: 1 };
        }

        const nextEntries = await takeSnapshot(fs);
        const afterJson = JSON.stringify(nextEntries);
        agentFileCache = extractAgentFile(nextEntries);
        agentFileLoaded = true;
        if (afterJson !== beforeJson) {
          upsertStmt.run(gzipSync(Buffer.from(afterJson, 'utf8')), Date.now());
        }

        return result;
      });
    },

    reset() {
      return serialized(async () => {
        deleteStmt.run();
        agentFileCache = undefined;
        agentFileLoaded = true;
      });
    },
  };
}
