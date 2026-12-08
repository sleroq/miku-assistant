import { join } from 'node:path';
import { z } from 'zod';

const envSchema = z.object({
  MINI_HOST: z.string().min(1).default('station-mini.local'),
  MINI_PORT: z.coerce.number().int().min(1).max(65535).default(7800),
  DATA_DIR: z.string().min(1).default('./data'),
  LLM_PROVIDER: z.enum(['opencode-go', 'opencode', 'openai-codex']).default('opencode-go'),
  LLM_MODEL: z.string().min(1).default('deepseek-v4.1-flash'),
  LLM_REASONING_LEVEL: z
    .enum(['default', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
    .default('default'),
  OPENCODE_API_KEY: z.string().optional(),
  OPENAI_CODEX_AUTH_PATH: z.string().optional(),
  CONTEXT_ROTATION_PERCENT: z.coerce.number().int().min(10).max(95).default(70),
  CONTEXT_CACHE_TTL_MINUTES: z.coerce.number().int().min(1).max(1440).default(30),
  CONTEXT_SEED_RATIO: z.coerce.number().min(0.05).max(0.6).default(0.4),
  SEARCH_PROVIDER: z.enum(['exa', 'radius', 'none']).default('exa'),
  EXA_API_KEY: z.string().optional(),
  RADIUS_API_TOKEN: z.string().optional(),
  RADIUS_SEARCH_URL: z.url().default('https://radius.pi.dev/v1/search'),
  VOICE_SIDECAR_URL: z.url().default('http://127.0.0.1:7810'),
  TIMEZONE: z.string().min(1).default('Europe/Moscow'),
});

export type AppConfig = {
  mini: { host: string; port: number };
  paths: { dataDir: string; appDb: string; durableDb: string };
  llm: {
    provider: 'opencode-go' | 'opencode' | 'openai-codex';
    model: string;
    reasoningLevel: 'default' | 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
    opencodeApiKey?: string;
    openaiCodexAuthPath?: string;
  };
  context: {
    rotationPercent: number;
    cacheTtlMs: number;
    seedRatio: number;
  };
  search:
    | { provider: 'exa'; apiKey: string }
    | { provider: 'radius'; token: string; url: string }
    | { provider: 'none' };
  voiceSidecarUrl: string;
  timezone: string;
};

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const parsed = envSchema.parse(env);

  let search: AppConfig['search'] = { provider: 'none' };
  if (parsed.SEARCH_PROVIDER === 'exa' && parsed.EXA_API_KEY) {
    search = { provider: 'exa', apiKey: parsed.EXA_API_KEY };
  } else if (parsed.SEARCH_PROVIDER === 'radius' && parsed.RADIUS_API_TOKEN) {
    search = {
      provider: 'radius',
      token: parsed.RADIUS_API_TOKEN,
      url: parsed.RADIUS_SEARCH_URL,
    };
  }

  return {
    mini: { host: parsed.MINI_HOST, port: parsed.MINI_PORT },
    paths: {
      dataDir: parsed.DATA_DIR,
      appDb: join(parsed.DATA_DIR, 'miku.sqlite'),
      durableDb: join(parsed.DATA_DIR, 'durable.sqlite'),
    },
    llm: {
      provider: parsed.LLM_PROVIDER,
      model: parsed.LLM_MODEL,
      reasoningLevel: parsed.LLM_REASONING_LEVEL,
      opencodeApiKey: parsed.OPENCODE_API_KEY || undefined,
      openaiCodexAuthPath: parsed.OPENAI_CODEX_AUTH_PATH || undefined,
    },
    context: {
      rotationPercent: parsed.CONTEXT_ROTATION_PERCENT,
      cacheTtlMs: parsed.CONTEXT_CACHE_TTL_MINUTES * 60_000,
      seedRatio: parsed.CONTEXT_SEED_RATIO,
    },
    search,
    voiceSidecarUrl: parsed.VOICE_SIDECAR_URL,
    timezone: parsed.TIMEZONE,
  };
}
