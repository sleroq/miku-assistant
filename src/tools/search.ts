import { z } from 'zod';
import type { AppConfig } from '../config.ts';

const REQUEST_TIMEOUT_MS = 15_000;

const radiusSchema = z.object({
  results: z.array(z.object({ title: z.string(), url: z.string(), text: z.string() })),
  provider: z.object({ attribution: z.string().optional() }).optional(),
});

const exaSchema = z.object({
  results: z.array(
    z.object({
      title: z.string().nullish(),
      url: z.string(),
      text: z.string().nullish(),
      highlights: z.array(z.string()).nullish(),
    }),
  ),
});

export type WebSearchFn = (query: string, signal?: AbortSignal) => Promise<string>;

function makeSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export function createWebSearch(config: AppConfig['search']): WebSearchFn | undefined {
  if (config.provider === 'none') return undefined;

  if (config.provider === 'radius') {
    const { token, url } = config;
    return async (query, signal) => {
      const response = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ query }),
        signal: makeSignal(signal),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Radius search failed (HTTP ${response.status})`);
      }
      const parsed = radiusSchema.parse(await response.json());
      const chunks = parsed.results.map((r) => `${r.title}\n${r.url}\n${r.text}`);
      if (parsed.provider?.attribution) chunks.push(parsed.provider.attribution);
      return chunks.join('\n\n').replaceAll(token, '[redacted]');
    };
  }

  const { apiKey } = config;
  return async (query, signal) => {
    const response = await fetch('https://api.exa.ai/search', {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        query,
        numResults: 5,
        contents: { highlights: { numSentences: 4, highlightsPerUrl: 2 } },
      }),
      signal: makeSignal(signal),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Exa search failed (HTTP ${response.status})`);
    }
    const parsed = exaSchema.parse(await response.json());
    return parsed.results
      .map((r) => {
        const snippet = r.highlights?.join(' ') ?? r.text?.slice(0, 600) ?? '';
        return `${r.title ?? r.url}\n${r.url}\n${snippet}`;
      })
      .join('\n\n')
      .replaceAll(apiKey, '[redacted]');
  };
}
